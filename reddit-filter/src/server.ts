import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Pipeline } from './pipeline.ts'
import type { Grants } from './signin.ts'
import type { Store } from './store.ts'
import { type PostIn, parsePost } from './types.ts'
import { loadUserscript, type UserscriptPaths } from './userscript.ts'

export interface AppOptions {
  /** token -> user name, for the tokens set by hand in REDDIT_FILTER_TOKENS. */
  tokens: Map<string, string>
  /** Set when people can sign in: hands out keys, which only work while their owner is still in `people`. */
  signIn?: { grants: Grants; people: Set<string> }
  pipeline: Pipeline
  store: Store
  /** Public origin, baked into the served userscript. */
  publicUrl: string
  userscript: UserscriptPaths
  /** USD per million tokens, for the cost column of /v1/usage. */
  prices: { input: number; output: number }
  log?: (message: string) => void
}

const MAX_BODY_BYTES = 256 * 1024
const MAX_POSTS = 100
const MAX_WAIT_MS = 8000
const REQUESTS_PER_MINUTE = 600
const SCRIPT_PATH = /^\/u\/([A-Za-z0-9_-]{16,128})\/reddit-filter\.user\.js$/

const digest = (value: string) => createHash('sha256').update(value).digest()

/**
 * REDDIT_FILTER_TOKENS="kevin:<token>,partner:<token>". A token is what identifies a person, so it is
 * long, random and never logged.
 */
export function parseTokens(value: string | undefined): Map<string, string> {
  const tokens = new Map<string, string>()
  for (const entry of (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)) {
    const i = entry.indexOf(':')
    const name = entry.slice(0, i)
    const token = entry.slice(i + 1)
    if (i < 1 || !/^[A-Za-z0-9_-]{1,32}$/.test(name))
      throw new Error(
        'REDDIT_FILTER_TOKENS: each entry must be name:token, with a name of letters, digits, _ or -',
      )
    if (!/^[A-Za-z0-9_-]{16,128}$/.test(token))
      throw new Error(
        `REDDIT_FILTER_TOKENS: the token for "${name}" must be 16 to 128 characters of letters, digits, _ or -`,
      )
    if (tokens.has(token)) throw new Error('REDDIT_FILTER_TOKENS: two people cannot share a token')
    tokens.set(token, name)
  }
  return tokens
}

function send(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  res.writeHead(status, {
    'cache-control': 'no-store',
    'content-type':
      typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
    'x-content-type-options': 'nosniff',
    ...headers,
  })
  res.end(text)
}

function readJson(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let tooLarge = false
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size <= MAX_BODY_BYTES) {
        chunks.push(chunk)
        return
      }
      // Answer 413 now, but keep reading (and discarding) for a while so the client gets to see the
      // answer instead of a reset connection. Past a hard cap, just hang up.
      if (!tooLarge) {
        tooLarge = true
        chunks.length = 0
        reject(Object.assign(new Error('body too large'), { status: 413 }))
      }
      if (size > 8 * MAX_BODY_BYTES) req.destroy()
    })
    req.on('end', () => {
      if (tooLarge) return
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        reject(Object.assign(new Error('body is not JSON'), { status: 400 }))
      }
    })
    req.on('error', reject)
  })
}

export function createApp(options: AppOptions): Server {
  const log = options.log ?? console.log
  const known = [...options.tokens].map(([token, user]) => ({ hash: digest(token), user }))
  const windows = new Map<string, { start: number; count: number }>()

  /** Compares against every known token in constant time, so timing says nothing about a guess. */
  function userFor(token: string): string | null {
    const candidate = digest(token)
    let found: string | null = null
    for (const k of known) if (timingSafeEqual(candidate, k.hash)) found = k.user
    if (found || !options.signIn) return found
    const owner = options.store.keyUser(token)
    return owner && options.signIn.people.has(owner) ? owner : null
  }

  function limited(user: string): boolean {
    const now = Date.now()
    let w = windows.get(user)
    if (!w || now - w.start >= 60_000) {
      w = { count: 0, start: now }
      windows.set(user, w)
    }
    w.count++
    return w.count > REQUESTS_PER_MINUTE
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname
    const method = req.method ?? 'GET'

    if (path === '/healthz' && method === 'GET') return send(res, 200, 'ok')

    const token = SCRIPT_PATH.exec(path)?.[1]
    if (token && method === 'GET') {
      if (!userFor(token)) return send(res, 404, 'not found')
      return send(
        res,
        200,
        loadUserscript(options.userscript, { baseUrl: options.publicUrl, token }),
        {
          'content-type': 'text/javascript; charset=utf-8',
        },
      )
    }

    if (!path.startsWith('/v1/')) return send(res, 404, 'not found')

    if (path === '/v1/connect' && method === 'POST') {
      if (!options.signIn) return send(res, 404, { error: 'sign-in is not set up' })
      if (limited(':connect')) return send(res, 429, { error: 'too many requests' })
      const body = (await readJson(req)) as { verifier?: unknown } | null
      const claimed = options.signIn.grants.claim(body?.verifier)
      return claimed ? send(res, 200, claimed) : send(res, 202, { pending: true })
    }

    const key = /^Bearer\s+([A-Za-z0-9_-]{16,128})$/.exec(req.headers.authorization ?? '')?.[1]
    const user = key ? userFor(key) : null
    if (!user) return send(res, 401, { error: 'unauthorized' })
    if (limited(user)) return send(res, 429, { error: 'too many requests' })

    if (path === '/v1/filter' && method === 'POST') {
      const body = (await readJson(req)) as { posts?: unknown; wait?: unknown } | null
      const raw = Array.isArray(body?.posts) ? body.posts.slice(0, MAX_POSTS) : []
      const posts = raw.map(parsePost).filter((p): p is PostIn => p !== null)
      const wait = Math.min(Math.max(Number(body?.wait) || 0, 0), MAX_WAIT_MS)
      return send(res, 200, await options.pipeline.filter(user, posts, wait))
    }

    if (path === '/v1/feedback' && method === 'POST') {
      const body = (await readJson(req)) as { post?: unknown; want?: unknown } | null
      const post = parsePost(body?.post)
      if (!post || (body?.want !== 'hide' && body?.want !== 'keep'))
        return send(res, 400, { error: 'expected { post, want: "hide" | "keep" }' })
      options.pipeline.feedback(user, post, body.want)
      return send(res, 200, { ok: true })
    }

    if (path === '/v1/usage' && method === 'GET') {
      const days = options.store.usage(30).map((row) => ({
        ...row,
        costUsd: Number(
          (
            (row.inputTokens * options.prices.input + row.outputTokens * options.prices.output) /
            1_000_000
          ).toFixed(4),
        ),
      }))
      return send(res, 200, {
        days,
        pricesPerMillionTokens: options.prices,
        status: options.pipeline.status(),
        user,
      })
    }

    return send(res, 404, { error: 'not found' })
  }

  return createServer((req, res) => {
    handle(req, res).catch((err: Error & { status?: number }) => {
      if (!err.status)
        log(
          `server: ${req.method} ${new URL(req.url ?? '/', 'http://localhost').pathname.replace(SCRIPT_PATH, '/u/<token>/reddit-filter.user.js')} failed: ${err.message}`,
        )
      if (!res.headersSent)
        send(
          res,
          err.status ?? 500,
          { error: err.status ? err.message : 'internal error' },
          err.status === 413 ? { connection: 'close' } : {},
        )
      else res.end()
    })
  })
}
