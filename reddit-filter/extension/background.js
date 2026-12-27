/*
 * Talks to the server. Only this script and the extension's own pages use the key; a page never sees it.
 * storage.local: server { base, token, user }, enabled (absent = on), pending (a sign-in under way, see connect.js).
 */
'use strict'

const PATHS = ['/v1/filter', '/v1/feedback']

async function settings() {
  const s = await browser.storage.local.get(['server', 'enabled'])
  return { enabled: s.enabled !== false, server: s.server || null }
}

async function call(server, method, path, body, timeoutMs) {
  const response = await fetch(server.base + path, {
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: 'no-store',
    credentials: 'omit',
    headers: { Authorization: `Bearer ${server.token}`, 'Content-Type': 'application/json' },
    method: method,
    redirect: 'error', // a redirect means something else, such as a login page, is answering for the server
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok)
    throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status })
  return response.json()
}

/** "!" on the toolbar button while requests fail, since a page looks the same with nothing hidden as with no server. */
function mark(failed) {
  Promise.resolve(browser.action.setBadgeText({ text: failed ? '!' : '' })).catch(() => {})
}

async function api(message) {
  if (PATHS.indexOf(message.path) === -1) return { error: 'not allowed', ok: false }
  const s = await settings()
  if (!s.server) return { error: 'not connected', ok: false }
  try {
    const json = await call(s.server, 'POST', message.path, message.body, message.timeoutMs)
    mark(false)
    return { json: json, ok: true }
  } catch (err) {
    mark(true)
    return { error: String(err?.message), ok: false }
  }
}

async function status() {
  const s = await settings()
  const answer = {
    classifier: null,
    enabled: s.enabled,
    host: '',
    state: 'not-connected',
    user: '',
  }
  if (!s.server) return answer
  const url = new URL(s.server.base)
  answer.host = url.host
  answer.user = s.server.user
  if (!(await browser.permissions.contains({ origins: [`${url.protocol}//${url.hostname}/*`] }))) {
    answer.state = 'no-permission'
    return answer
  }
  try {
    const usage = await call(s.server, 'GET', '/v1/usage', undefined, 5000)
    answer.state = 'ok'
    answer.classifier = usage.status
    mark(false)
  } catch (err) {
    answer.state = err && err.status === 401 ? 'signed-out' : 'unreachable'
    mark(true)
  }
  return answer
}

browser.runtime.onMessage.addListener((message) => {
  if (message && message.type === 'api') return api(message)
  if (message && message.type === 'status') return status()
  return undefined
})

browser.runtime.onInstalled.addListener((details) => {
  if (details.reason === 'install') browser.runtime.openOptionsPage()
})
