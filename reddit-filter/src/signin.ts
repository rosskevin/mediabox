import { createHash, randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { HISTORY_DAYS, type Store } from './store.ts'

/*
 * Gives a browser its own key after its owner signs in, so nobody has to copy a token around.
 *
 *   1. The extension makes up a secret and opens /connect?c=<sha256 of the secret>.
 *   2. Traefik sends that page through single sign-on, which adds X-Forwarded-User. The person taps Allow.
 *   3. The extension, polling POST /v1/connect with the secret itself, is handed a new key, once.
 *
 * Step 2 has its own listener because the header is only trustworthy behind single sign-on. The API is reachable without
 * it, so if one port served both, anyone who got a request for this page past the proxy's path matching could claim to be
 * anyone.
 *
 * The history page is here for the same reason: it is for a person in a browser tab, so single sign-on says who is asking.
 */

const GRANT_MS = 10 * 60_000
const MAX_FORM_BYTES = 4096
const CHALLENGE = /^[0-9a-f]{64}$/
const VERIFIER = /^[A-Za-z0-9_-]{43}$/

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')

/** REDDIT_FILTER_USERS="me:me@example.com,partner:partner@example.com". One name may have several addresses. */
export function parseUsers(value: string | undefined): Map<string, string> {
  const users = new Map<string, string>()
  for (const entry of (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)) {
    const i = entry.indexOf(':')
    const name = entry.slice(0, i)
    const email = entry
      .slice(i + 1)
      .trim()
      .toLowerCase()
    if (i < 1 || !/^[A-Za-z0-9_-]{1,32}$/.test(name))
      throw new Error(
        'REDDIT_FILTER_USERS: each entry must be name:email, with a name of letters, digits, _ or -',
      )
    if (!/^[^\s@,]+@[^\s@,]+$/.test(email))
      throw new Error(`REDDIT_FILTER_USERS: the entry for "${name}" needs an email address`)
    if (users.has(email))
      throw new Error('REDDIT_FILTER_USERS: an email address can only be listed once')
    users.set(email, name)
  }
  return users
}

/** Approvals waiting to be collected. In memory: they last minutes, and a restart only means tapping Connect again. */
export class Grants {
  #store: Store
  #now: () => number
  #open = new Map<string, { user: string; label: string; expires: number }>()

  constructor(store: Store, now: () => number = Date.now) {
    this.#store = store
    this.#now = now
  }

  allow(challenge: string, user: string, label: string): void {
    const now = this.#now()
    for (const [c, g] of this.#open) if (g.expires <= now) this.#open.delete(c)
    this.#open.set(challenge, { expires: now + GRANT_MS, label, user })
  }

  /** Hands over a new key for an approved secret, once. null = not approved (yet). */
  claim(verifier: unknown): { token: string; user: string } | null {
    if (typeof verifier !== 'string' || !VERIFIER.test(verifier)) return null
    const challenge = sha256(verifier)
    const grant = this.#open.get(challenge)
    if (!grant || grant.expires <= this.#now()) return null
    this.#open.delete(challenge)
    const token = randomBytes(32).toString('base64url')
    this.#store.addKey(token, grant.user, grant.label, this.#now())
    return { token, user: grant.user }
  }
}

/** The number shown both here and in the extension, so a sign-in page somebody else sent stands out. Same sum in extension/connect.js. */
export const codeFor = (challenge: string): string =>
  String(parseInt(challenge.slice(0, 8), 16) % 10_000).padStart(4, '0')

export function browserLabel(userAgent: string | undefined): string {
  const ua = userAgent ?? ''
  const on = /Android/.test(ua)
    ? 'Android'
    : /iPhone|iPad/.test(ua)
      ? 'iOS'
      : /Windows/.test(ua)
        ? 'Windows'
        : /Macintosh/.test(ua)
          ? 'Mac'
          : /Linux|X11/.test(ua)
            ? 'Linux'
            : ''
  return `${/Firefox\//.test(ua) ? 'Firefox' : 'Browser'}${on ? ` on ${on}` : ''}`
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

const STYLE = `:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1rem}
h1{font-size:1.3rem}button{font:inherit;padding:.5rem 1.2rem;border-radius:.5rem;border:1px solid;background:transparent;color:inherit;cursor:pointer}
.code{font-size:2rem;font-weight:600;letter-spacing:.2em}li{display:flex;gap:1rem;align-items:center;justify-content:space-between;margin:.6rem 0}ul{padding:0}small{opacity:.7}h2{font-size:1.1rem;margin-top:2rem}li span{overflow-wrap:anywhere}`

function page(res: ServerResponse, status: number, heading: string, body: string): void {
  res.writeHead(status, {
    'cache-control': 'no-store',
    'content-security-policy':
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    'content-type': 'text/html; charset=utf-8',
    // Not no-referrer: that makes the browser send "Origin: null" with the forms below, and they are checked by origin.
    'referrer-policy': 'same-origin',
    'x-content-type-options': 'nosniff',
  })
  res.end(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>reddit-filter</title><style>${STYLE}</style><h1>${escapeHtml(heading)}</h1>${body}</html>`,
  )
}

async function readForm(req: IncomingMessage): Promise<URLSearchParams | null> {
  let text = ''
  for await (const chunk of req) {
    text += String(chunk)
    if (text.length > MAX_FORM_BYTES) return null
  }
  return new URLSearchParams(text)
}

export interface SignInOptions {
  /** email -> user name. */
  users: Map<string, string>
  store: Store
  grants: Grants
  publicUrl: string
  log?: (message: string) => void
}

export function createSignIn(options: SignInOptions): Server {
  const log = options.log ?? console.log
  const origin = new URL(options.publicUrl).origin

  function overview(user: string): string {
    const keys = options.store.keys(user)
    if (keys.length === 0) return '<p>No browsers are connected yet.</p>'
    const day = (ms: number) => new Date(ms).toISOString().slice(0, 10)
    return `<h2>Your connected browsers</h2><ul>${keys
      .map(
        (
          k,
        ) => `<li><span>${escapeHtml(k.label)}<br><small>connected ${day(k.created)}, last used ${day(k.used)}</small></span>
      <form method="post" action="/connect"><input type="hidden" name="remove" value="${k.id}"><button>Remove</button></form></li>`,
      )
      .join('')}</ul>`
  }

  function history(user: string): string {
    const { posts, total } = options.store.hidden(user)
    const browsers = '<p><a href="/connect">Connected browsers</a></p>'
    if (posts.length === 0)
      return `<p>Nothing was hidden in the last ${HISTORY_DAYS} days.</p>${browsers}`
    // In the server's time zone (TZ), since the page has no script to ask the browser for its own.
    const day = new Intl.DateTimeFormat('en', { day: 'numeric', month: 'long', weekday: 'long' })
    const time = new Intl.DateTimeFormat('en', { hour: 'numeric', minute: '2-digit' })
    const days = new Map<string, string[]>()
    for (const p of posts) {
      const items = days.get(day.format(p.ts)) ?? []
      days.set(day.format(p.ts), items)
      items.push(
        `<li><span><a href="https://www.reddit.com/comments/${encodeURIComponent(p.postId.replace(/^t3_/, ''))}/" target="_blank" rel="noreferrer">${escapeHtml(p.title)}</a><br><small>${time.format(p.ts)} · r/${escapeHtml(p.subreddit)} · ${escapeHtml(p.reason)}${p.broughtBack ? ' · you chose to show it' : ''}</small></span></li>`,
      )
    }
    const older = total > posts.length ? ` These are the newest ${posts.length}.` : ''
    return `<p>${total} post${total === 1 ? '' : 's'} hidden in the last ${HISTORY_DAYS} days.${older}</p>${[
      ...days,
    ]
      .map(([name, items]) => `<h2>${name}</h2><ul>${items.join('')}</ul>`)
      .join('')}${browsers}`
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (url.pathname !== '/connect' && url.pathname !== '/history')
      return page(res, 404, 'Not found', '')

    const header = req.headers['x-forwarded-user']
    const email = (typeof header === 'string' ? header : '').trim().toLowerCase()
    if (!email)
      return page(
        res,
        403,
        'Not signed in',
        '<p>This page has to be reached through single sign-on. Check that <code>reddit-filter-oauth.yml</code> is in <code>COMPOSE_FILE</code>.</p>',
      )
    const user = options.users.get(email)
    if (!user)
      return page(
        res,
        403,
        'Not on the list',
        `<p>You are signed in as ${escapeHtml(email)}, which is not in this server's <code>REDDIT_FILTER_USERS</code>.</p>`,
      )

    if (url.pathname === '/history')
      return req.method === 'GET'
        ? page(res, 200, `Hidden from ${user}`, history(user))
        : page(res, 405, 'Not allowed', '')

    if (req.method === 'GET') {
      const challenge = url.searchParams.get('c') ?? ''
      if (!CHALLENGE.test(challenge))
        return page(
          res,
          200,
          `Signed in as ${user}`,
          `<p>To connect a browser, open the reddit-filter extension's settings in it.</p><p><a href="/history">What was hidden lately</a></p>${overview(user)}`,
        )
      return page(
        res,
        200,
        `Connect this browser as ${user}?`,
        `<p>The extension's settings page should be showing this number. If it isn't, or you didn't ask for this, close this page.</p>
        <p class="code">${codeFor(challenge)}</p><form method="post" action="/connect"><input type="hidden" name="allow" value="${challenge}"><button>Allow</button></form>`,
      )
    }

    if (req.method === 'POST') {
      // The sign-in cookie travels with a form another site submits, so only this page's own forms count.
      if (req.headers.origin !== origin)
        return page(res, 403, 'Refused', '<p>That request did not come from this page.</p>')
      const form = await readForm(req)
      const allow = form?.get('allow') ?? ''
      const remove = Number(form?.get('remove') ?? NaN)
      if (CHALLENGE.test(allow)) {
        const label = browserLabel(req.headers['user-agent'])
        options.grants.allow(allow, user, label)
        log(`sign-in: ${user} connected ${label}`)
        return page(
          res,
          200,
          'Connected',
          '<p>You can close this page. The extension finishes on its own within a few seconds.</p>',
        )
      }
      if (Number.isInteger(remove)) {
        if (options.store.removeKey(user, remove)) log(`sign-in: ${user} removed a browser`)
        return page(
          res,
          200,
          `Signed in as ${user}`,
          `<p>Removed. That browser now shows everything unfiltered.</p>${overview(user)}`,
        )
      }
      return page(
        res,
        400,
        'Something is missing',
        "<p>Start again from the extension's settings.</p>",
      )
    }

    return page(res, 405, 'Not allowed', '')
  }

  return createServer((req, res) => {
    handle(req, res).catch((err: Error) => {
      log(`sign-in: ${req.method} failed: ${err.message}`)
      if (!res.headersSent) page(res, 500, 'Something went wrong', '')
      else res.end()
    })
  })
}
