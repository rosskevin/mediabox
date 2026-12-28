/*
 * The feed logic shared by the browser extension (loaded as a content script) and the userscript (pasted in by the server).
 * A plain script defining one function, because neither of them can load a module here.
 *
 * It holds no rules: it reads each feed post's attributes, asks the server what to do, and hides what it is told to.
 * If the server does not answer, everything is shown.
 *
 * Everything it knows about Reddit's page is in SEL and ATTR below. If filtering stops after a Reddit redesign, those two
 * objects are the place to look.
 *
 * options.request(path, body, timeoutMs) sends one call to the server and resolves to its JSON, or rejects.
 */
function redditFilterFeed(options) {
  'use strict'

  const SEL = {
    ad: 'shreddit-ad-post',
    feed: 'shreddit-feed',
    flair: 'shreddit-post-flair',
    // A post's three-dot menu, and the items in it that ours goes after: the first one there is.
    menu: 'shreddit-post-overflow-menu',
    menuItem: '#post-overflow-hide, #post-overflow-report',
    post: 'shreddit-post',
    // Where the menu's items are on a phone, and how to tell that it is open and close it.
    sheet: '#post-overflow-menu-bottom-sheet',
    sheetClose: 'faceplate-bottom-sheet-header button',
    sheetOpen: '.dialog-open',
    sheetOverlay: '.dialog-overlay',
    wrap: 'article',
  }
  const ATTR = {
    author: 'author',
    comments: 'comment-count',
    domain: 'domain',
    id: 'id',
    score: 'score',
    subreddit: 'subreddit-name',
    subredditPrefixed: 'subreddit-prefixed-name',
    title: 'post-title',
    type: 'post-type',
  }

  const HOLD_MS = 400 // longest a new post stays blank while the first answer is on its way
  const BATCH_MS = 80 // collect the posts of one page load into one request
  const FAST_TIMEOUT_MS = 2500
  const SLOW_WAIT_MS = 7000 // how long the server may wait for the classifier on the second ask
  const SLOW_TIMEOUT_MS = 10000
  const BREAK_MS = 60000 // after two failures in a row, stop holding posts for this long

  const MENU_MS = 100 // a menu that is still loading is looked at again this often,
  const MENU_TRIES = 30 // and up to this many times
  const SHEET_MS = 400 // how long the menu on a phone gets to close before the next way is tried

  const READ_TRIES = 20 // a post whose attributes are not there yet is looked at again, up to this often

  const request = options.request
  let seen = new WeakSet()
  let tries = new WeakMap()
  const entries = new Map() // post id -> { el, wrap, data, state, reason, bar }
  let queue = []
  let flushTimer = 0
  let scanTimer = 0
  let badgeTimer = 0
  let menuTimer = 0
  let failures = 0
  let brokenUntil = 0
  let review = false
  let badge = null
  let observer = null // set while the filter is on
  let run = 0 // rises when the filter is switched off, so answers still on their way are ignored

  function read(el) {
    const id = el.getAttribute(ATTR.id) || ''
    let subreddit = el.getAttribute(ATTR.subreddit) || ''
    if (!subreddit) {
      const prefixed = el.getAttribute(ATTR.subredditPrefixed) || ''
      subreddit =
        prefixed.indexOf('u/') === 0 ? `u_${prefixed.slice(2)}` : prefixed.replace(/^r\//, '')
    }
    const title = el.getAttribute(ATTR.title) || ''
    if (!/^t3_[a-z0-9]+$/i.test(id) || !subreddit || !title) return null
    const flair = el.querySelector(SEL.flair)
    const number = (name) => {
      const n = parseInt(el.getAttribute(name) || '', 10)
      return Number.isFinite(n) ? n : null
    }
    return {
      author: el.getAttribute(ATTR.author) || '',
      comments: number(ATTR.comments),
      domain: el.getAttribute(ATTR.domain) || '',
      flair: flair ? (flair.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 100) : '',
      id: id,
      score: number(ATTR.score),
      subreddit: subreddit,
      title: title,
      type: el.getAttribute(ATTR.type) || '',
    }
  }

  // States: hold (blank, waiting for the first answer), pending (dimmed, with the classifier),
  // keep, hide. Styles are set through the style object, which a page's content policy cannot block.
  function setState(e, state, reason) {
    e.state = state
    e.reason = reason || ''
    const s = e.wrap.style
    const hidden = state === 'hide'
    e.wrap.setAttribute('data-rf', state)
    s.visibility = state === 'hold' ? 'hidden' : ''
    s.display = hidden && !review ? 'none' : ''
    s.opacity = state === 'pending' ? '0.45' : hidden && review ? '0.6' : ''
    s.outline = hidden && review ? '2px dashed #c60' : ''
    // Reddit draws a rule between posts; hide it with the post so hidden posts leave no stack of lines.
    const rule = e.wrap.nextElementSibling
    if (rule && rule.tagName === 'HR') rule.style.display = hidden && !review ? 'none' : ''
    renderBar(e)
    if (!badgeTimer) badgeTimer = setTimeout(renderBadge, 0)
  }

  function renderBar(e) {
    const show = review && (e.state === 'hide' || e.state === 'keep')
    if (!show) {
      if (e.bar) {
        e.bar.remove()
        e.bar = null
      }
      return
    }
    if (!e.bar) {
      const bar = document.createElement('div')
      bar.style.cssText =
        'font:12px/1.4 system-ui,sans-serif;padding:4px 8px;display:flex;gap:10px;align-items:center;color:inherit;'
      const label = document.createElement('span')
      const button = document.createElement('button')
      button.type = 'button'
      button.style.cssText =
        'font:inherit;padding:2px 8px;border:1px solid currentColor;border-radius:10px;background:transparent;color:inherit;cursor:pointer;'
      button.addEventListener('click', (ev) => {
        ev.preventDefault()
        ev.stopPropagation()
        sendFeedback(e)
      })
      bar.appendChild(label)
      bar.appendChild(button)
      e.wrap.insertBefore(bar, e.wrap.firstChild)
      e.bar = bar
    }
    e.bar.firstChild.textContent =
      e.state === 'hide'
        ? `hidden · ${e.reason || 'rule'}`
        : `shown${e.reason ? ` · ${e.reason}` : ''}`
    e.bar.lastChild.textContent = e.state === 'hide' ? 'show this' : 'hide this'
  }

  // Reddit builds a post's menu in a shadow root, where the observer does not see it, or on a phone in a sheet outside the
  // post, once it is opened. So the item is added then, and looked after while the menu loads.
  function onClick(ev) {
    const path = ev.composedPath()
    const menu = path.find((n) => n.localName === SEL.menu)
    const post = menu && path.find((n) => n.localName === SEL.post)
    if (!post) return
    clearTimeout(menuTimer)
    addMenuItem(menu, post.getAttribute(ATTR.id), MENU_TRIES)
  }

  function addMenuItem(menu, id, triesLeft) {
    const e = entries.get(id)
    if (!observer || !e) return
    for (const place of [menu.shadowRoot, ...document.querySelectorAll(SEL.sheet)]) {
      const old = place?.querySelector('[data-rf-item]')
      // Every post uses the same sheet, so an item in it may be another post's.
      if (old && e.state !== 'hide' && old.getAttribute('data-rf-item') === id) continue
      old?.remove()
      const like = e.state === 'hide' ? null : place?.querySelector(SEL.menuItem)
      const item = like && menuItem(like, id)
      if (!item) continue
      const wrapper = like.parentElement
      ;(wrapper?.localName === 'faceplate-tracker' ? wrapper : like).after(item)
    }
    // The menu itself may see a click on the item, to close; the post around it would take it as "open this post".
    if (!menu.hasAttribute('data-rf-menu')) {
      menu.setAttribute('data-rf-menu', '')
      menu.addEventListener('click', (ev) => {
        if (ev.composedPath().some((n) => n.hasAttribute?.('data-rf-item'))) ev.stopPropagation()
      })
    }
    if (triesLeft > 0) menuTimer = setTimeout(addMenuItem, MENU_MS, menu, id, triesLeft - 1)
  }

  // A copy of Reddit's own item looks right in any theme and layout. Its click handler is not copied.
  function menuItem(like, id) {
    const item = like.cloneNode(true)
    item.removeAttribute('id')
    item.setAttribute('data-rf-item', id)
    const label = [...item.querySelectorAll('*')].find(
      (n) => !n.children.length && (n.textContent || '').trim(),
    )
    if (!label) return null
    label.textContent = 'Low quality'
    const icon = item.querySelector('svg')
    if (icon) icon.replaceWith(thumbDown())
    item.addEventListener('click', () => {
      // After Reddit has seen the click, which may be enough to close the menu. The page cannot scroll until it is closed.
      setTimeout(() => {
        item.closest('[open]')?.removeAttribute('open')
        const sheet = item.closest(SEL.sheet)
        if (sheet) closeSheet(sheet, 0)
        const e = entries.get(id)
        if (e && e.state !== 'hide') sendFeedback(e)
      }, 50)
    })
    return item
  }

  // The ways a person would close it, one after the other for as long as it stays open.
  function closeSheet(sheet, step) {
    const root = sheet.shadowRoot
    if (!sheet.isConnected || !root?.querySelector(SEL.sheetOpen)) return
    if (step === 0)
      (sheet.querySelector(SEL.sheetClose) || root.querySelector(SEL.sheetClose))?.click()
    else if (step === 1) root.querySelector(SEL.sheetOverlay)?.click()
    else if (step === 2)
      sheet.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, composed: true, key: 'Escape' }),
      )
    else return
    setTimeout(closeSheet, SHEET_MS, sheet, step + 1)
  }

  function thumbDown() {
    const ns = 'http://www.w3.org/2000/svg'
    const svg = document.createElementNS(ns, 'svg')
    const attributes = {
      'aria-hidden': 'true',
      fill: 'none',
      height: '20',
      stroke: 'currentColor',
      'stroke-width': '1.8',
      viewBox: '0 0 24 24',
      width: '20',
    }
    for (const k of Object.keys(attributes)) svg.setAttribute(k, attributes[k])
    const path = document.createElementNS(ns, 'path')
    path.setAttribute(
      'd',
      'M10 15v4a3 3 0 0 0 3 3l4-9V2H5.7a2 2 0 0 0-2 1.7l-1.4 9a2 2 0 0 0 2 2.3zM17 2h2.7A2.3 2.3 0 0 1 22 4v7a2.3 2.3 0 0 1-2.3 2H17',
    )
    svg.appendChild(path)
    return svg
  }

  function sendFeedback(e) {
    const want = e.state === 'hide' ? 'keep' : 'hide'
    setState(e, want, 'your feedback')
    request('/v1/feedback', { post: e.data, want: want }, FAST_TIMEOUT_MS).catch(() => {})
  }

  function renderBadge() {
    badgeTimer = 0
    let hidden = 0
    entries.forEach((e, id) => {
      if (!e.wrap.isConnected) entries.delete(id)
      else if (e.state === 'hide') hidden++
    })
    if (!badge) {
      if (!hidden || !document.body) return
      badge = document.createElement('button')
      badge.type = 'button'
      badge.title = 'reddit-filter: tap to review what was hidden'
      badge.style.cssText =
        'position:fixed;left:10px;bottom:10px;z-index:2147483000;font:12px/1 system-ui,sans-serif;padding:6px 10px;border:0;border-radius:12px;background:rgba(0,0,0,.65);color:#fff;cursor:pointer;opacity:.75;'
      badge.addEventListener('click', () => {
        review = !review
        entries.forEach((e) => {
          setState(e, e.state, e.reason)
        })
      })
      document.body.appendChild(badge)
    }
    badge.textContent = `${(review ? 'reviewing · ' : '') + hidden} hidden`
  }

  function apply(batch, response, allowPending) {
    const verdicts = response?.verdicts || {}
    const pending =
      allowPending && response && Array.isArray(response.pending) ? response.pending : []
    const still = []
    batch.forEach((e) => {
      const v = verdicts[e.data.id.toLowerCase()] || verdicts[e.data.id]
      if (v?.hide) setState(e, 'hide', v.reason)
      else if (pending.indexOf(e.data.id.toLowerCase()) !== -1) {
        setState(e, 'pending')
        still.push(e)
      } else setState(e, 'keep', v?.reason)
    })
    return still
  }

  function showAll(batch) {
    batch.forEach((e) => {
      if (e.state === 'hold' || e.state === 'pending') setState(e, 'keep')
    })
  }

  function flush() {
    flushTimer = 0
    const batch = queue.splice(0, 100)
    if (queue.length) flushTimer = setTimeout(flush, BATCH_MS)
    if (!batch.length) return
    const mine = run
    const posts = (list) => list.map((e) => e.data)
    request('/v1/filter', { posts: posts(batch), wait: 0 }, FAST_TIMEOUT_MS)
      .then((first) => {
        if (mine !== run) return
        failures = 0
        const pending = apply(batch, first, true)
        if (!pending.length) return
        return request('/v1/filter', { posts: posts(pending), wait: SLOW_WAIT_MS }, SLOW_TIMEOUT_MS)
          .then((second) => {
            if (mine === run) apply(pending, second, false)
          })
          .catch(() => {
            if (mine === run) showAll(pending)
          })
      })
      .catch(() => {
        if (mine !== run) return
        failures++
        if (failures >= 2) brokenUntil = Date.now() + BREAK_MS
        showAll(batch)
      })
  }

  function scan() {
    scanTimer = 0
    const ads = document.querySelectorAll(SEL.ad)
    for (let i = 0; i < ads.length; i++) ads[i].style.display = 'none'

    const posts = document.querySelectorAll(SEL.post)
    for (let i = 0; i < posts.length; i++) {
      const el = posts[i]
      if (seen.has(el)) continue
      if (!el.closest(SEL.feed)) {
        seen.add(el)
        continue
      } // only feeds; a post you opened is never touched
      const data = read(el)
      if (!data) {
        const n = (tries.get(el) || 0) + 1
        tries.set(el, n)
        if (n >= READ_TRIES) seen.add(el)
        continue
      }
      seen.add(el)
      const e = {
        bar: null,
        data: data,
        el: el,
        reason: '',
        state: '',
        wrap: el.closest(SEL.wrap) || el,
      }
      entries.set(data.id, e)
      if (Date.now() < brokenUntil) {
        setState(e, 'keep')
        continue
      }
      setState(e, 'hold')
      setTimeout(() => {
        if (e.state === 'hold') setState(e, 'keep')
      }, HOLD_MS)
      queue.push(e)
      if (!flushTimer) flushTimer = setTimeout(flush, BATCH_MS)
    }
  }

  function scheduleScan() {
    if (observer && !scanTimer) scanTimer = setTimeout(scan, 50)
  }

  function start() {
    // New posts arrive as added nodes; the attribute filter also catches a post filled in after it was added.
    observer = new MutationObserver(scheduleScan)
    observer.observe(document, {
      attributeFilter: [ATTR.title],
      attributes: true,
      childList: true,
      subtree: true,
    })
    document.addEventListener('DOMContentLoaded', scheduleScan)
    document.addEventListener('click', onClick, true)
    scheduleScan()
  }

  function stop() {
    observer.disconnect()
    observer = null
    document.removeEventListener('DOMContentLoaded', scheduleScan)
    document.removeEventListener('click', onClick, true)
    clearTimeout(menuTimer)
    document.querySelectorAll(`${SEL.menu}, ${SEL.sheet}`).forEach((el) => {
      for (const place of [el, el.shadowRoot]) place?.querySelector('[data-rf-item]')?.remove()
    })
    run++
    clearTimeout(scanTimer)
    clearTimeout(flushTimer)
    review = false
    queue = []
    entries.forEach((e) => {
      setState(e, 'keep')
      e.wrap.removeAttribute('data-rf')
    })
    clearTimeout(badgeTimer)
    scanTimer = flushTimer = badgeTimer = failures = brokenUntil = 0
    entries.clear()
    seen = new WeakSet()
    tries = new WeakMap()
    if (badge) {
      badge.remove()
      badge = null
    }
    document.querySelectorAll(SEL.ad).forEach((ad) => {
      ad.style.display = ''
    })
  }

  return {
    setEnabled: (on) => {
      try {
        if (on && !observer) start()
        else if (!on && observer) stop()
      } catch (err) {
        // Never let the filter get in the way of the page.
      }
    },
  }
}
