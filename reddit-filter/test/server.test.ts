import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Pipeline } from '../src/pipeline.ts'
import { createApp, parseTokens } from '../src/server.ts'
import { Store } from '../src/store.ts'
import { renderUserscript, versionFor } from '../src/userscript.ts'
import { configStore, FakeClassifier } from './helpers.ts'

const KEVIN = 'kevin-token-0123456789abcdef'
const PARTNER = 'partner-token-0123456789abcdef'
const at = (path: string) => fileURLToPath(new URL(`../${path}`, import.meta.url))

const store = new Store(':memory:')
const classifier = new FakeClassifier()
const pipeline = new Pipeline({
  classifier,
  config: configStore(),
  dailyPostLimit: 1000,
  log: () => {},
  store,
})
const logs: string[] = []
const app = createApp({
  log: (m) => logs.push(m),
  pipeline,
  prices: { input: 0.1, output: 0.5 },
  publicUrl: 'https://reddit-filter.example.com',
  store,
  tokens: parseTokens(`kevin:${KEVIN}, partner:${PARTNER}`),
  userscript: { feed: at('extension/feed.js'), template: at('userscript/reddit-filter.user.js') },
})
let base = ''

before(async () => {
  await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`
})
after(() => {
  app.close()
})

const call = (
  path: string,
  token: string | null,
  body?: unknown,
  method = body === undefined ? 'GET' : 'POST',
) =>
  fetch(base + path, {
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      'content-type': 'application/json',
    },
    method,
  })

test('health check needs no token', async () => {
  const r = await call('/healthz', null)
  assert.equal(r.status, 200)
  assert.equal(await r.text(), 'ok')
})

test('everything under /v1 needs a valid token', async () => {
  assert.equal((await call('/v1/usage', null)).status, 401)
  assert.equal((await call('/v1/usage', 'wrong-token-0123456789abcdef')).status, 401)
  assert.equal((await call('/v1/filter', null, { posts: [] })).status, 401)
  assert.equal((await call('/v1/usage', KEVIN)).status, 200)
  assert.equal((await call('/v1/nothing', KEVIN)).status, 404)
  assert.equal((await call('/anything-else', null)).status, 404)
})

test('filter: rules answer at once, malformed posts are skipped, each token gets its own profile', async () => {
  const posts = [
    { id: 't3_s1', subreddit: 'Animemes', title: 'a' },
    { domain: 'www.irishstar.com', id: 't3_s2', subreddit: 'news', title: 'Senator slams bill' },
    { id: 't3_s3', subreddit: 'politics', title: 'b' },
    { id: 'garbage', subreddit: 'news', title: 'c' },
    { id: 't3_s4', subreddit: 'woodworking', title: 'A walnut table' },
  ]
  const kevin = (await (await call('/v1/filter', KEVIN, { posts })).json()) as {
    verdicts: Record<string, { hide: boolean; reason?: string }>
    pending: string[]
  }
  assert.deepEqual(kevin.verdicts, {
    t3_s1: { hide: true, reason: 'subreddit /anime/i' },
    t3_s2: { hide: true, reason: 'domain irishstar.com' },
    t3_s3: { hide: true, reason: 'subreddit politics' },
    t3_s4: { hide: false },
  })
  assert.deepEqual(kevin.pending, [])
  const partner = (await (await call('/v1/filter', PARTNER, { posts })).json()) as typeof kevin
  assert.deepEqual(partner.verdicts.t3_s3, { hide: false }, 'politics is hidden for kevin only')
})

test('filter: classifier posts come back pending, then decided on the waiting call', async () => {
  classifier.decide = (p) => ({
    hide: /beginner/i.test(p.title),
    reason: 'beginner question',
    topic: '',
  })
  const posts = [
    { id: 't3_c1', subreddit: 'iRacing', title: 'Beginner wheel advice?' },
    { id: 't3_c2', subreddit: 'iRacing', title: 'Daytona results' },
  ]
  const first = (await (await call('/v1/filter', KEVIN, { posts, wait: 0 })).json()) as {
    verdicts: object
    pending: string[]
  }
  assert.deepEqual(first.pending.sort(), ['t3_c1', 't3_c2'])
  const second = (await (await call('/v1/filter', KEVIN, { posts, wait: 5000 })).json()) as {
    verdicts: Record<string, unknown>
    pending: string[]
  }
  assert.deepEqual(second, {
    pending: [],
    verdicts: {
      t3_c1: { hide: true, reason: 'classifier: beginner question' },
      t3_c2: { hide: false },
    },
  })
})

test('without sign-in configured there is no way to ask for a key', async () => {
  assert.equal((await call('/v1/connect', null, { verifier: 'x'.repeat(43) })).status, 404)
})

test('feedback overrides the decision for that person', async () => {
  const p = { id: 't3_c1', subreddit: 'iRacing', title: 'Beginner wheel advice?' }
  assert.equal((await call('/v1/feedback', KEVIN, { post: p, want: 'sometimes' })).status, 400)
  assert.equal(
    (await call('/v1/feedback', KEVIN, { post: { id: 'bad' }, want: 'keep' })).status,
    400,
  )
  assert.equal((await call('/v1/feedback', KEVIN, { post: p, want: 'keep' })).status, 200)
  const r = (await (await call('/v1/filter', KEVIN, { posts: [p] })).json()) as {
    verdicts: Record<string, unknown>
  }
  assert.deepEqual(r.verdicts.t3_c1, { hide: false, reason: 'your feedback' })
})

test('usage reports the real token counts and what they cost', async () => {
  const r = (await (await call('/v1/usage', KEVIN)).json()) as {
    user: string
    status: { classifier: string }
    days: Array<Record<string, unknown>>
  }
  assert.equal(r.user, 'kevin')
  assert.equal(r.status.classifier, 'fake-model')
  assert.equal(r.days.length, 1)
  const day = r.days[0]!
  assert.deepEqual([day.calls, day.posts, day.inputTokens, day.outputTokens], [1, 2, 200, 40])
  assert.equal(day.costUsd, Number(((200 * 0.1 + 40 * 0.5) / 1e6).toFixed(4)))
})

test('bad bodies are refused without taking the server down', async () => {
  assert.equal((await call('/v1/filter', KEVIN, '{ not json')).status, 400)
  assert.equal(
    (await call('/v1/filter', KEVIN, JSON.stringify({ posts: 'x'.repeat(300 * 1024) }))).status,
    413,
  )
  const empty = await (await call('/v1/filter', KEVIN, { posts: 'not a list' })).json()
  assert.deepEqual(empty, { pending: [], verdicts: {} })
  assert.equal((await call('/healthz', null)).status, 200)
})

test('at most 100 posts are looked at per request', async () => {
  const posts = Array.from({ length: 150 }, (_, i) => ({
    id: `t3_m${i}`,
    subreddit: 'woodworking',
    title: 'x',
  }))
  const r = (await (await call('/v1/filter', KEVIN, { posts })).json()) as { verdicts: object }
  assert.equal(Object.keys(r.verdicts).length, 100)
})

test('the userscript is served per person, with their token and this server baked in', async () => {
  assert.equal(
    (await call('/u/wrong-token-0123456789abcdef/reddit-filter.user.js', null)).status,
    404,
  )
  const r = await call(`/u/${KEVIN}/reddit-filter.user.js`, null)
  assert.equal(r.status, 200)
  assert.match(r.headers.get('content-type') ?? '', /^text\/javascript/)
  assert.equal(r.headers.get('cache-control'), 'no-store')
  const text = await r.text()
  assert.match(text, /^\/\/ ==UserScript==/)
  assert.match(text, /\/\/ @version +1\.\d{8}\.\d+\n/)
  assert.ok(
    text.includes(
      `// @updateURL    https://reddit-filter.example.com/u/${KEVIN}/reddit-filter.user.js`,
    ),
  )
  assert.ok(text.includes('// @connect      reddit-filter.example.com'))
  assert.ok(text.includes('const BASE = "https://reddit-filter.example.com"'))
  assert.ok(text.includes(`const TOKEN = "${KEVIN}"`))
  assert.equal(/__RF_[A-Z_]+__/.test(text), false, 'no placeholder left behind')
  assert.equal(text.includes(PARTNER), false)
})

test('tokens never appear in the log', async () => {
  await call('/v1/filter', KEVIN, '{ not json')
  assert.equal(
    logs.some((m) => m.includes(KEVIN) || m.includes(PARTNER)),
    false,
  )
})

test('token settings are validated', () => {
  assert.equal(parseTokens(undefined).size, 0)
  assert.equal(parseTokens(' a:aaaaaaaaaaaaaaaa , b:bbbbbbbbbbbbbbbb ').size, 2)
  assert.throws(() => parseTokens('a:short'), /16 to 128 characters/)
  assert.throws(() => parseTokens('no-colon-here-at-all-0123'), /name:token/)
  assert.throws(() => parseTokens('a:aaaaaaaaaaaaaaaa,b:aaaaaaaaaaaaaaaa'), /cannot share/)
})

test('the script version rises with the file time, so an edit on the server reaches the browsers', () => {
  assert.equal(versionFor(Date.UTC(2026, 11, 26, 0, 5, 9)), '1.20261226.509')
  assert.equal(versionFor(Date.UTC(2026, 11, 26, 17, 55, 30)), '1.20261226.175530')
  const out = renderUserscript(
    '// @version __RF_VERSION__\n// @namespace __RF_BASE_TEXT__\nconst BASE = __RF_BASE__; const TOKEN = __RF_TOKEN__;__RF_FEED__',
    " /* $& $' */ ",
    '1.2.3',
    { baseUrl: 'https://x.example.com/', token: 'tok' },
  )
  assert.equal(
    out,
    '// @version 1.2.3\n// @namespace https://x.example.com\nconst BASE = "https://x.example.com"; const TOKEN = "tok";/* $& $\' */',
  )
})
