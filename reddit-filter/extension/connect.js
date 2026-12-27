/* Connecting this browser to a server. The other half, and why it works this way, is in src/signin.ts. */
'use strict'

const PENDING_MS = 10 * 60 * 1000

/** Accepts a server address, with or without https://, or a personal link (.../u/<token>/reddit-filter.user.js). */
function parseServer(text) {
  const trimmed = text.trim()
  if (!trimmed) throw new Error('Enter the address of your server.')
  let url
  try {
    url = new URL(/^[a-z]+:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`)
  } catch (err) {
    throw new Error('That is not a web address.')
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === 'localhost'))
    throw new Error('The address has to start with https://.')
  const link = /^\/u\/([A-Za-z0-9_-]{16,128})(\/|$)/.exec(url.pathname)
  return {
    base: url.origin,
    pattern: `${url.protocol}//${url.hostname}/*`,
    token: link ? link[1] : null,
  }
}

async function challengeFor(verifier) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('')
}

/** The number to compare with the sign-in page. Same sum in src/signin.ts. */
function codeFor(challenge) {
  return String(parseInt(challenge.slice(0, 8), 16) % 10000).padStart(4, '0')
}

async function newPending(base) {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  const verifier = btoa(String.fromCharCode.apply(null, bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
  const challenge = await challengeFor(verifier)
  return {
    base: base,
    code: codeFor(challenge),
    expires: Date.now() + PENDING_MS,
    page: `${base}/connect?c=${challenge}`,
    verifier: verifier,
  }
}

async function ask(url, init) {
  const options = Object.assign(
    {
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    },
    init,
  )
  try {
    return await fetch(url, options)
  } catch (err) {
    throw new Error(
      `No answer from ${new URL(url).host}. Check the address, and that this device can reach it.`,
    )
  }
}

/** One look at whether the sign-in was allowed: { base, token, user } once it was, null until then. */
async function claim(pending) {
  const response = await ask(`${pending.base}/v1/connect`, {
    body: JSON.stringify({ verifier: pending.verifier }),
    headers: { 'Content-Type': 'application/json' },
    method: 'POST',
  })
  if (response.status === 202) return null
  if (response.status === 404)
    throw new Error('This server has no sign-in page. Paste your personal link here instead.')
  if (!response.ok) throw new Error(`The server answered with an error (HTTP ${response.status}).`)
  const key = await response.json()
  return { base: pending.base, token: key.token, user: key.user }
}

/** Checks a token from a personal link and finds out whose it is. */
async function checkToken(base, token) {
  const response = await ask(`${base}/v1/usage`, { headers: { Authorization: `Bearer ${token}` } })
  if (response.status === 401) throw new Error('The server does not know that link. Copy it again.')
  if (!response.ok) throw new Error(`The server answered with an error (HTTP ${response.status}).`)
  return { base: base, token: token, user: (await response.json()).user }
}
