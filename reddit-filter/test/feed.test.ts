import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { JSDOM } from 'jsdom'
import { renderUserscript } from '../src/userscript.ts'

/*
 * Runs both real clients, the userscript and the browser extension, against a page built the way Reddit's feed is built
 * (shreddit-feed > article > shreddit-post, with the post's data in attributes). This checks the clients' logic. It cannot
 * check that Reddit's live page still looks like this.
 */

const file = (path: string) =>
  readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), 'utf8')
const feed = file('extension/feed.js')
const userscript = renderUserscript(file('userscript/reddit-filter.user.js'), feed, '1.0.0', {
  baseUrl: 'https://rf.example.com',
  token: 'test-token-0123456789',
})
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

interface Sent {
  url: string
  headers: Record<string, string>
  body: any
}
type Reply = { status?: number; json?: unknown; delay?: number; fail?: 'error' | 'timeout' }
type Respond = (sent: Sent, n: number) => Reply

const CLIENTS = ['userscript', 'extension'] as const
type Client = (typeof CLIENTS)[number]

/** Registers a test once per client. */
function both(
  name: string,
  run: (page: (body: string, respond: Respond) => ReturnType<typeof open>) => Promise<void>,
): void {
  for (const client of CLIENTS) {
    // biome-ignore lint/suspicious/useExpect: the assertions are in run()
    test(`${client}: ${name}`, () => run((body, respond) => open(client, body, respond)))
  }
}

function open(client: Client, body: string, respond: Respond) {
  const dom = new JSDOM(`<!doctype html><html><body>${body}</body></html>`, {
    runScripts: 'outside-only',
    url: 'https://www.reddit.com/',
  })
  const sent: Sent[] = []
  const answer = (url: string, headers: Record<string, string>, data: string) => {
    const record = { body: JSON.parse(data), headers, url }
    sent.push(record)
    return respond(record, sent.length)
  }
  const extension = client === 'extension' ? loadExtension(dom, answer) : null
  if (client === 'userscript') {
    ;(dom.window as any).GM_xmlhttpRequest = (details: any) => {
      const reply = answer(details.url, details.headers, details.data)
      setTimeout(() => {
        if (reply.fail === 'error') details.onerror({})
        else if (reply.fail === 'timeout') details.ontimeout({})
        else
          details.onload({
            responseText: JSON.stringify(reply.json ?? {}),
            status: reply.status ?? 200,
          })
      }, reply.delay ?? 5)
    }
    dom.window.eval(userscript)
  }
  const doc = dom.window.document
  const article = (id: string) => doc.getElementById(id)!.closest('article') as HTMLElement
  return { article, close: () => dom.window.close(), doc, dom, extension, sent }
}

/** The content scripts in the page and the background script in a context of its own, joined by a stand-in for the browser's messaging. */
function loadExtension(
  dom: JSDOM,
  answer: (url: string, headers: Record<string, string>, data: string) => Reply,
) {
  const stored: Record<string, unknown> = {
    server: { base: 'https://rf.example.com', token: 'test-token-0123456789', user: 'me' },
  }
  const changed: Array<(changes: object, area: string) => void> = []
  const badge: string[] = []
  let onMessage: (message: unknown) => unknown = () => undefined
  const storage = {
    local: { get: async () => structuredClone(stored) },
    onChanged: {
      addListener: (f: (typeof changed)[number]) => {
        changed.push(f)
      },
    },
  }
  const set = (key: string, value: unknown) => {
    if (value === undefined) delete stored[key]
    else stored[key] = value
    for (const f of changed) f({ [key]: {} }, 'local')
  }

  vm.runInNewContext(file('extension/background.js'), {
    AbortSignal,
    browser: {
      action: {
        setBadgeText: async (d: { text: string }) => {
          badge.push(d.text)
        },
      },
      permissions: { contains: async () => true },
      runtime: {
        onInstalled: { addListener: () => {} },
        onMessage: {
          addListener: (f: typeof onMessage) => {
            onMessage = f
          },
        },
      },
      storage,
    },
    fetch: async (url: string, init: any) => {
      const reply = answer(url, init.headers, init.body ?? 'null')
      await sleep(reply.delay ?? 5)
      if (reply.fail) throw new Error(reply.fail)
      const status = reply.status ?? 200
      return { json: async () => reply.json ?? {}, ok: status >= 200 && status < 300, status }
    },
    URL,
  })

  const send = async (message: unknown) => onMessage(structuredClone(message))
  ;(dom.window as any).browser = { runtime: { sendMessage: send }, storage }
  dom.window.eval(`${feed}\n${file('extension/content.js')}`)
  return { badge, send, set }
}

const postHtml = (id: string, sub: string, title: string, extra = '') =>
  `<article><shreddit-post id="${id}" post-title="${title}" subreddit-name="${sub}" subreddit-prefixed-name="r/${sub}" domain="self.${sub.toLowerCase()}" author="someone" post-type="text" score="12" comment-count="3">${extra}</shreddit-post></article><hr>`

const FEED = `<shreddit-feed>
  ${postHtml('t3_a1', 'Animemes', 'An anime meme', '<shreddit-post-flair>  Meme  </shreddit-post-flair>')}
  ${postHtml('t3_a2', 'woodworking', 'A walnut table')}
  <shreddit-ad-post id="ad"></shreddit-ad-post>
</shreddit-feed>
<shreddit-post id="t3_open" post-title="The post you opened" subreddit-name="Animemes"></shreddit-post>`

both('asks the server about feed posts and hides what it is told to', async (page) => {
  const p = page(FEED, () => ({
    json: {
      pending: [],
      verdicts: { t3_a1: { hide: true, reason: 'subreddit /anime/i' }, t3_a2: { hide: false } },
    },
  }))
  await sleep(250)

  assert.equal(p.sent.length, 1)
  assert.equal(p.sent[0]!.url, 'https://rf.example.com/v1/filter')
  assert.equal(p.sent[0]!.headers.Authorization, 'Bearer test-token-0123456789')
  assert.deepEqual(p.sent[0]!.body, {
    posts: [
      {
        author: 'someone',
        comments: 3,
        domain: 'self.animemes',
        flair: 'Meme',
        id: 't3_a1',
        score: 12,
        subreddit: 'Animemes',
        title: 'An anime meme',
        type: 'text',
      },
      {
        author: 'someone',
        comments: 3,
        domain: 'self.woodworking',
        flair: '',
        id: 't3_a2',
        score: 12,
        subreddit: 'woodworking',
        title: 'A walnut table',
        type: 'text',
      },
    ],
    wait: 0,
  })

  assert.equal(p.article('t3_a1').style.display, 'none')
  assert.equal(p.article('t3_a1').getAttribute('data-rf'), 'hide')
  assert.equal(
    (p.article('t3_a1').nextElementSibling as HTMLElement).style.display,
    'none',
    'the rule under a hidden post goes with it',
  )
  assert.equal((p.article('t3_a2').nextElementSibling as HTMLElement).style.display, '')
  assert.equal(p.article('t3_a2').style.display, '')
  assert.equal(p.article('t3_a2').style.visibility, '')
  assert.equal(
    (p.doc.getElementById('ad') as HTMLElement).style.display,
    'none',
    'ad posts are hidden without asking',
  )
  const opened = p.doc.getElementById('t3_open') as HTMLElement
  assert.equal(opened.style.display, '')
  assert.equal(opened.hasAttribute('data-rf'), false, 'a post outside a feed is never touched')
  p.close()
})

both('new posts are blank only until the first answer', async (page) => {
  const p = page(FEED, () => ({
    delay: 150,
    json: { pending: [], verdicts: { t3_a1: { hide: true } } },
  }))
  await sleep(100)
  assert.equal(p.article('t3_a2').style.visibility, 'hidden', 'held while the answer is on its way')
  await sleep(250)
  assert.equal(p.article('t3_a2').style.visibility, '')
  assert.equal(p.article('t3_a1').style.display, 'none')
  p.close()
})

both(
  'a slow server never keeps posts blank: they appear after the hold, then hide if told to',
  async (page) => {
    const p = page(FEED, () => ({
      delay: 800,
      json: { pending: [], verdicts: { t3_a1: { hide: true } } },
    }))
    await sleep(650)
    assert.equal(p.article('t3_a1').style.visibility, '', 'shown once the hold runs out')
    assert.equal(p.article('t3_a1').style.display, '')
    await sleep(450)
    assert.equal(p.article('t3_a1').style.display, 'none')
    p.close()
  },
)

both('posts with the classifier are dimmed, asked about once more, then settled', async (page) => {
  const p = page(FEED, (_sent, n) =>
    n === 1
      ? { json: { pending: ['t3_a1'], verdicts: { t3_a2: { hide: false } } } }
      : {
          delay: 120,
          json: {
            pending: [],
            verdicts: { t3_a1: { hide: true, reason: 'classifier: beginner question' } },
          },
        },
  )
  await sleep(220)
  assert.equal(p.article('t3_a1').style.opacity, '0.45')
  assert.equal(p.article('t3_a1').style.display, '')
  await sleep(250)
  assert.equal(p.sent.length, 2)
  assert.deepEqual(
    p.sent[1]!.body.posts.map((x: any) => x.id),
    ['t3_a1'],
  )
  assert.equal(p.sent[1]!.body.wait, 7000)
  assert.equal(p.article('t3_a1').style.display, 'none')
  assert.equal(p.article('t3_a1').style.opacity, '')
  p.close()
})

both('if the second ask fails, pending posts are simply shown', async (page) => {
  const p = page(FEED, (_sent, n) =>
    n === 1 ? { json: { pending: ['t3_a1', 't3_a2'], verdicts: {} } } : { fail: 'timeout' },
  )
  await sleep(300)
  for (const id of ['t3_a1', 't3_a2']) {
    assert.equal(p.article(id).style.opacity, '')
    assert.equal(p.article(id).style.display, '')
    assert.equal(p.article(id).getAttribute('data-rf'), 'keep')
  }
  p.close()
})

both(
  'when the server is unreachable everything is shown, and after two failures posts are no longer held',
  async (page) => {
    const p = page(
      `<shreddit-feed id="feed">${postHtml('t3_b1', 'news', 'One')}</shreddit-feed>`,
      () => ({ fail: 'error' }),
    )
    await sleep(250)
    assert.equal(p.article('t3_b1').style.visibility, '')
    assert.equal(p.article('t3_b1').style.display, '')

    p.doc.getElementById('feed')!.insertAdjacentHTML('beforeend', postHtml('t3_b2', 'news', 'Two'))
    await sleep(250)
    assert.equal(p.sent.length, 2, 'one more try')

    p.doc
      .getElementById('feed')!
      .insertAdjacentHTML('beforeend', postHtml('t3_b3', 'news', 'Three'))
    await sleep(100)
    assert.equal(
      p.article('t3_b3').style.visibility,
      '',
      'not held at all while the server is down',
    )
    await sleep(150)
    assert.equal(p.sent.length, 2, 'and no request made')
    p.close()
  },
)

both('posts that arrive later (infinite scroll) are picked up', async (page) => {
  const p = page('<shreddit-feed id="feed"></shreddit-feed>', (sent) => ({
    json: {
      pending: [],
      verdicts: Object.fromEntries(
        sent.body.posts.map((x: any) => [
          x.id,
          { hide: x.subreddit === 'gtaonline', reason: 'subreddit /^gta/i' },
        ]),
      ),
    },
  }))
  await sleep(100)
  assert.equal(p.sent.length, 0)
  p.doc
    .getElementById('feed')!
    .insertAdjacentHTML(
      'beforeend',
      postHtml('t3_c1', 'gtaonline', 'Heist') + postHtml('t3_c2', 'iRacing', 'Daytona'),
    )
  await sleep(250)
  assert.equal(p.sent.length, 1)
  assert.equal(p.article('t3_c1').style.display, 'none')
  assert.equal(p.article('t3_c2').style.display, '')
  p.close()
})

both(
  'a post missing the expected attributes is left alone, and picked up if they are filled in later',
  async (page) => {
    const p = page(
      '<shreddit-feed><article><shreddit-post id="t3_d1"></shreddit-post></article></shreddit-feed>',
      () => ({
        json: { pending: [], verdicts: { t3_d1: { hide: true, reason: 'subreddit /^gta/i' } } },
      }),
    )
    await sleep(250)
    assert.equal(p.sent.length, 0)
    assert.equal(p.article('t3_d1').hasAttribute('data-rf'), false)

    const el = p.doc.getElementById('t3_d1')!
    el.setAttribute('subreddit-name', 'gtaonline')
    el.setAttribute('post-title', 'Heist')
    await sleep(250)
    assert.equal(p.sent.length, 1)
    assert.equal(p.article('t3_d1').style.display, 'none')
    p.close()
  },
)

both('review mode shows what was hidden and why, and sends corrections', async (page) => {
  const p = page(FEED, (sent) =>
    sent.url.endsWith('/v1/feedback')
      ? { json: { ok: true } }
      : {
          json: {
            pending: [],
            verdicts: {
              t3_a1: { hide: true, reason: 'subreddit /anime/i' },
              t3_a2: { hide: false },
            },
          },
        },
  )
  await sleep(250)
  const badge = [...p.doc.querySelectorAll('button')].find((b) =>
    /hidden/.test(b.textContent ?? ''),
  )!
  assert.equal(badge.textContent, '1 hidden')

  badge.click()
  await sleep(30)
  const hidden = p.article('t3_a1')
  assert.equal(hidden.style.display, '', 'visible again while reviewing')
  assert.match(hidden.style.outline, /dashed/)
  assert.equal(hidden.firstElementChild!.firstChild!.textContent, 'hidden · subreddit /anime/i')
  assert.equal(p.article('t3_a2').firstElementChild!.lastChild!.textContent, 'hide this')
  assert.equal(badge.textContent, 'reviewing · 1 hidden')

  ;(hidden.firstElementChild!.lastChild as HTMLElement).click()
  await sleep(30)
  const feedback = p.sent.find((s) => s.url.endsWith('/v1/feedback'))!
  assert.equal(feedback.body.want, 'keep')
  assert.equal(feedback.body.post.id, 't3_a1')
  assert.equal(hidden.getAttribute('data-rf'), 'keep')

  badge.click()
  await sleep(30)
  assert.equal(hidden.style.display, '', 'stays shown after the correction')
  assert.equal(hidden.querySelector('button'), null, 'review controls are removed again')
  assert.equal(badge.textContent, '0 hidden')
  p.close()
})

/** A post's three-dot menu, as Reddit built it in December 2026. */
function addMenu(p: ReturnType<typeof open>, id: string) {
  const menu = p.doc.createElement('shreddit-post-overflow-menu')
  const item = (name: string, label: string) =>
    `<li id="post-overflow-${name}" role="presentation"><div role="menuitem" class="flex"><span><span><svg></svg></span><span><span class="text-body-2">${label}</span><span class="text-caption-1"></span></span></span></div></li>`
  menu.attachShadow({
    mode: 'open',
  }).innerHTML = `<div><rpl-dropdown open><button>...</button><faceplate-menu slot="content">${item('save', 'Save')}${item('hide', 'Hide')}${item('report', 'Report')}</faceplate-menu></rpl-dropdown></div>`
  p.doc.getElementById(id)!.appendChild(menu)
  const root = menu.shadowRoot!
  return {
    items: () => [...root.querySelectorAll('li')].map((li) => li.textContent),
    ours: () => root.querySelector<HTMLElement>('[data-rf-item] [role=menuitem]'),
    root,
    tap: () => root.querySelector('button')!.click(),
  }
}

both(
  "a post's own menu gets a Low quality item, which hides the post and tells the server",
  async (page) => {
    const p = page(FEED, (sent) =>
      sent.url.endsWith('/v1/feedback') ? { json: { ok: true } } : HIDE_A1,
    )
    const menu = addMenu(p, 't3_a2')
    const opened = addMenu(p, 't3_open')
    await sleep(250)
    assert.deepEqual(
      menu.items(),
      ['Save', 'Hide', 'Report'],
      'nothing is added until it is opened',
    )

    menu.tap()
    menu.tap()
    assert.deepEqual(menu.items(), ['Save', 'Hide', 'Low quality', 'Report'], 'and then once')
    assert.equal(menu.root.querySelectorAll('#post-overflow-hide').length, 1)
    opened.tap()
    assert.equal(opened.ours(), null, 'not on a post outside a feed')

    let reachedPost = 0
    let reachedMenu = 0
    p.doc.getElementById('t3_a2')!.addEventListener('click', () => {
      reachedPost++
    })
    menu.root.querySelector('rpl-dropdown')!.addEventListener('click', () => {
      reachedMenu++
    })
    menu.ours()!.click()
    await sleep(120)
    assert.deepEqual(
      [reachedMenu, reachedPost],
      [1, 0],
      'the menu can close, the post does not open',
    )
    assert.equal(menu.root.querySelector('rpl-dropdown')!.hasAttribute('open'), false)
    const feedback = p.sent.filter((s) => s.url.endsWith('/v1/feedback'))
    assert.deepEqual(
      feedback.map((s) => [s.body.want, s.body.post.id]),
      [['hide', 't3_a2']],
    )
    assert.equal(p.article('t3_a2').style.display, 'none')
    p.close()
  },
)

/** The same on a phone: one sheet outside the posts, filled for whichever post's menu was opened. */
function addSheet(p: ReturnType<typeof open>, ids: string[], closesOn: 'button' | 'overlay') {
  const body = p.doc.body
  const app = p.doc.createElement('shreddit-app')
  body.appendChild(app)
  let sheet: HTMLElement | null = null
  const close = () => {
    sheet?.remove()
    sheet = null
    body.classList.remove('rpl-scroll-lock')
  }
  const buttons = new Map<string, HTMLElement>()
  for (const id of ids) {
    const menu = p.doc.createElement('shreddit-post-overflow-menu')
    menu.attachShadow({ mode: 'open' }).innerHTML =
      '<div><slot></slot><rpl-bottom-sheet></rpl-bottom-sheet></div><button></button>'
    p.doc.getElementById(id)!.appendChild(menu)
    const button = menu.shadowRoot!.querySelector('button')!
    buttons.set(id, button)
    button.addEventListener('click', () => {
      setTimeout(() => {
        sheet ??= p.doc.createElement('div')
        sheet.id = 'post-overflow-menu-bottom-sheet'
        sheet.innerHTML =
          '<faceplate-bottom-sheet-header>Options<span slot="trailing"><button></button></span></faceplate-bottom-sheet-header><div><li id="post-overflow-hide"><div role="menuitem"><svg></svg><span>Hide</span></div></li><li id="post-overflow-report"><div role="menuitem"><span>Report</span></div></li></div>'
        if (!sheet.shadowRoot)
          sheet.attachShadow({ mode: 'open' }).innerHTML =
            '<div class="dialog dialog-open"><div class="dialog-overlay"></div><slot></slot></div>'
        if (closesOn === 'button') sheet.querySelector('button')!.addEventListener('click', close)
        else sheet.shadowRoot!.querySelector('.dialog-overlay')!.addEventListener('click', close)
        app.appendChild(sheet)
        body.classList.add('rpl-scroll-lock')
      }, 60)
    })
  }
  return {
    items: () => [...(sheet?.querySelectorAll('li') ?? [])].map((li) => li.textContent),
    locked: () => body.classList.contains('rpl-scroll-lock'),
    ours: () => sheet?.querySelector<HTMLElement>('[data-rf-item] [role=menuitem]'),
    tap: (id: string) => buttons.get(id)!.click(),
  }
}

for (const closesOn of ['button', 'overlay'] as const)
  both(
    `on a phone the item is in the sheet, for the post it was opened on, and closes it (${closesOn})`,
    async (page) => {
      const p = page(
        `<shreddit-feed>${postHtml('t3_m1', 'news', 'One')}${postHtml('t3_m2', 'news', 'Two')}</shreddit-feed>`,
        () => ({ json: { ok: true, pending: [], verdicts: {} } }),
      )
      const sheet = addSheet(p, ['t3_m1', 't3_m2'], closesOn)
      await sleep(250)
      sheet.tap('t3_m1')
      await sleep(250)
      assert.deepEqual(sheet.items(), ['Hide', 'Low quality', 'Report'])
      sheet.tap('t3_m2')
      await sleep(250)
      assert.deepEqual(sheet.items(), ['Hide', 'Low quality', 'Report'])
      assert.equal(sheet.locked(), true)

      sheet.ours()!.click()
      await sleep(closesOn === 'button' ? 120 : 600)
      assert.equal(sheet.locked(), false, 'the page can scroll again')
      assert.deepEqual(
        p.sent.filter((s) => s.url.endsWith('/v1/feedback')).map((s) => s.body.post.id),
        ['t3_m2'],
      )
      assert.equal(p.article('t3_m2').style.display, 'none')
      assert.equal(p.article('t3_m1').style.display, '')
      p.close()
    },
  )

both('a menu that is still loading gets its item once it is there', async (page) => {
  const p = page(FEED, () => HIDE_A1)
  const menu = addMenu(p, 't3_a2')
  const items = menu.root.querySelector('faceplate-menu')!
  const html = items.innerHTML
  items.innerHTML = ''
  await sleep(250)
  menu.tap()
  assert.equal(menu.ours(), null)
  items.innerHTML = html
  await sleep(150)
  assert.deepEqual(menu.items(), ['Save', 'Hide', 'Low quality', 'Report'])
  p.close()
})

test('extension: switching it off takes the menu item away', async () => {
  const p = open('extension', FEED, () => HIDE_A1)
  const menu = addMenu(p, 't3_a2')
  await sleep(250)
  menu.tap()
  assert.ok(menu.ours())
  p.extension!.set('enabled', false)
  await sleep(30)
  menu.tap()
  assert.deepEqual(menu.items(), ['Save', 'Hide', 'Report'])
  p.close()
})

both('a post opened outside a feed page makes no request at all', async (page) => {
  const p = page(
    '<shreddit-post id="t3_open" post-title="The post you opened" subreddit-name="Animemes"></shreddit-post>',
    () => ({}),
  )
  await sleep(200)
  assert.equal(p.sent.length, 0)
  p.close()
})

const HIDE_A1: Reply = {
  json: {
    pending: [],
    verdicts: { t3_a1: { hide: true, reason: 'subreddit /anime/i' }, t3_a2: { hide: false } },
  },
}

test('extension: switching it off puts the page back as it was, and switching it on filters again', async () => {
  const p = open('extension', FEED, () => HIDE_A1)
  await sleep(250)
  assert.equal(p.article('t3_a1').style.display, 'none')

  p.extension!.set('enabled', false)
  await sleep(30)
  assert.equal(p.article('t3_a1').style.display, '')
  assert.equal(p.article('t3_a1').hasAttribute('data-rf'), false)
  assert.equal((p.article('t3_a1').nextElementSibling as HTMLElement).style.display, '')
  assert.equal((p.doc.getElementById('ad') as HTMLElement).style.display, '')
  assert.equal([...p.doc.querySelectorAll('button')].length, 0, 'the pill is gone')
  p.doc
    .querySelector('shreddit-feed')!
    .insertAdjacentHTML('beforeend', postHtml('t3_a3', 'news', 'Later'))
  await sleep(200)
  assert.equal(p.sent.length, 1, 'nothing is asked while it is off')

  p.extension!.set('enabled', true)
  await sleep(250)
  assert.equal(p.sent.length, 2)
  assert.equal(p.sent[1]!.body.posts.length, 3)
  assert.equal(p.article('t3_a1').style.display, 'none')
  p.close()
})

test('extension: an answer that arrives after it was switched off changes nothing', async () => {
  const p = open('extension', FEED, () => ({ ...HIDE_A1, delay: 200 }))
  await sleep(180)
  assert.equal(p.sent.length, 1)
  p.extension!.set('enabled', false)
  await sleep(250)
  assert.equal(p.article('t3_a1').style.display, '')
  assert.equal(p.article('t3_a1').hasAttribute('data-rf'), false)
  p.close()
})

test('extension: until it is connected it does nothing, then starts without a reload', async () => {
  const p = open('extension', FEED, () => HIDE_A1)
  p.extension!.set('server', undefined)
  await sleep(200)
  assert.equal(p.sent.length, 0)
  assert.equal(p.article('t3_a1').style.visibility, '')
  p.extension!.set('server', {
    base: 'https://rf.example.com',
    token: 'another-token-0123456789',
    user: 'me',
  })
  await sleep(250)
  assert.equal(p.sent[0]!.headers.Authorization, 'Bearer another-token-0123456789')
  assert.equal(p.article('t3_a1').style.display, 'none')
  p.close()
})

test('extension: the toolbar button shows when the server is not answering', async () => {
  let up = false
  const p = open('extension', FEED, (sent) =>
    up
      ? { json: sent.url.endsWith('/v1/usage') ? { status: { classifier: null } } : {} }
      : { fail: 'error' },
  )
  await sleep(250)
  assert.equal(p.extension!.badge.at(-1), '!')
  assert.equal(((await p.extension!.send({ type: 'status' })) as any).state, 'unreachable')
  up = true
  assert.equal(((await p.extension!.send({ type: 'status' })) as any).state, 'ok')
  assert.equal(p.extension!.badge.at(-1), '')
  p.close()
})

test('extension: a page script cannot use the background script for other calls', async () => {
  const p = open('extension', FEED, () => HIDE_A1)
  await sleep(200)
  const before = p.sent.length
  assert.equal(
    ((await p.extension!.send({ body: {}, path: '/v1/usage', timeoutMs: 100, type: 'api' })) as any)
      .ok,
    false,
  )
  assert.equal(p.sent.length, before)
  p.close()
})
