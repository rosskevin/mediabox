'use strict'

const POLL_MS = 2000
const $ = (id) => document.getElementById(id)
let polling = 0 // identifies the wait in progress; a new one, or cancelling, makes the old one stop

function show(section, problem) {
  ;['connected', 'waiting', 'form'].forEach((id) => {
    $(id).hidden = id !== section
  })
  $('problem').textContent = problem || ''
}

function showConnected(server) {
  $('host').textContent = new URL(server.base).host
  $('user').textContent = server.user
  show('connected')
}

async function finish(server) {
  await browser.storage.local.set({ server: server })
  await browser.storage.local.remove('pending')
  showConnected(server)
}

async function giveUp(problem) {
  polling++
  await browser.storage.local.remove('pending')
  show('form', problem)
}

async function wait(pending) {
  const mine = ++polling
  $('code').textContent = pending.code
  $('reopen').onclick = () => {
    browser.tabs.create({ url: pending.page })
  }
  show('waiting')
  while (mine === polling) {
    if (Date.now() > pending.expires) return giveUp('The sign-in took too long. Try again.')
    // A failed look is not the end: a phone drops its connection when you switch tabs.
    const server = await claim(pending).catch(() => null)
    if (mine !== polling) return
    if (server) return finish(server)
    await new Promise((resolve) => {
      setTimeout(resolve, POLL_MS)
    })
  }
}

async function connect(target) {
  if (target.token) return finish(await checkToken(target.base, target.token))
  const pending = await newPending(target.base)
  await claim(pending) // finds a wrong address or a server without sign-in before a page is opened
  await browser.storage.local.set({ pending: pending })
  await browser.tabs.create({ url: pending.page })
  return wait(pending)
}

$('form').addEventListener('submit', (ev) => {
  ev.preventDefault()
  $('problem').textContent = ''
  let target
  let granted
  try {
    target = parseServer($('address').value)
    // Before anything asynchronous: Firefox only shows this prompt straight from a click.
    granted = browser.permissions.request({ origins: [target.pattern] })
  } catch (err) {
    $('problem').textContent = err.message
    return
  }
  granted
    .then((ok) => {
      if (!ok) throw new Error('Without that permission the extension cannot reach your server.')
      return connect(target)
    })
    .catch((err) => {
      show('form', err.message)
    })
})

$('cancel').addEventListener('click', () => {
  giveUp('')
})

$('disconnect').addEventListener('click', () => {
  browser.storage.local.remove('server').then(() => {
    show('form')
  })
})

browser.storage.local.get(['server', 'pending']).then((s) => {
  if (s.pending && s.pending.expires > Date.now()) return wait(s.pending)
  if (s.server) return showConnected(s.server)
  return show('form')
})
