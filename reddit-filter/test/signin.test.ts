import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { Pipeline } from '../src/pipeline.ts'
import { createApp, parseTokens } from '../src/server.ts'
import { browserLabel, codeFor, createSignIn, Grants, parseUsers } from '../src/signin.ts'
import { Store } from '../src/store.ts'
import { configStore } from './helpers.ts'

/*
 * The whole sign-in: the extension's real connect.js against the real API and sign-in servers. Single sign-on itself is
 * stood in for by setting the header Traefik would set.
 */

const PUBLIC = 'https://reddit-filter.example.com'
const store = new Store(':memory:')
const users = parseUsers(
  'kevin:Kevin@example.com, partner:partner@example.com, partner:other@example.com',
)
const people = new Set(users.values())
let now = Date.UTC(2026, 11, 26)
const grants = new Grants(store, () => now)
const logs: string[] = []
const log = (m: string) => {
  logs.push(m)
}
const signIn = createSignIn({ grants, log, publicUrl: PUBLIC, store, users })
const at = (path: string) => fileURLToPath(new URL(`../${path}`, import.meta.url))
const app = createApp({
  log,
  pipeline: new Pipeline({
    classifier: null,
    config: configStore(),
    dailyPostLimit: 10,
    log,
    store,
  }),
  prices: { input: 1, output: 1 },
  publicUrl: PUBLIC,
  signIn: { grants, people },
  store,
  tokens: parseTokens('byhand:by-hand-token-0123456789'),
  userscript: { feed: at('extension/feed.js'), template: at('userscript/reddit-filter.user.js') },
})
let api = ''
let page = ''

before(async () => {
  const listen = async (s: Server) => {
    await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve))
    return `http://localhost:${(s.address() as AddressInfo).port}`.replace('localhost', '127.0.0.1')
  }
  api = await listen(app)
  page = await listen(signIn)
})
after(() => {
  app.close()
  signIn.close()
})

const connect = vm.runInNewContext(
  `${readFileSync(at('extension/connect.js'), 'utf8')}\n;({ parseServer, newPending, claim, checkToken })`,
  { AbortSignal, btoa, crypto, Date, fetch, TextEncoder, Uint8Array, URL },
)

const FIREFOX = 'Mozilla/5.0 (Android 16; Mobile; rv:146.0) Gecko/146.0 Firefox/146.0'
const get = (path: string, email: string | null) =>
  fetch(page + path, {
    headers: { ...(email ? { 'x-forwarded-user': email } : {}), 'user-agent': FIREFOX },
  })
const post = (form: Record<string, string>, email: string | null, origin: string | null = PUBLIC) =>
  fetch(`${page}/connect`, {
    body: new URLSearchParams(form),
    headers: {
      ...(email ? { 'x-forwarded-user': email } : {}),
      ...(origin ? { origin } : {}),
      'user-agent': FIREFOX,
    },
    method: 'POST',
  })
const usage = (token: string) =>
  fetch(`${api}/v1/usage`, { headers: { authorization: `Bearer ${token}` } })
const challengeOf = (pending: { page: string }) => new URL(pending.page).searchParams.get('c')!

test('signing in gives the browser a key of its own, which can be taken away again', async () => {
  const pending = await connect.newPending(api)
  assert.equal(await connect.claim(pending), null, 'nothing before it is allowed')

  const ask = await get(`/connect?c=${challengeOf(pending)}`, 'kevin@example.com')
  const html = await ask.text()
  assert.equal(ask.status, 200)
  assert.match(html, /Connect this browser as kevin\?/)
  assert.ok(html.includes(`>${pending.code}<`), 'both sides show the same number')
  assert.equal(await connect.claim(pending), null, 'opening the page allows nothing')

  assert.equal((await post({ allow: challengeOf(pending) }, 'kevin@example.com')).status, 200)
  const server = await connect.claim(pending)
  assert.equal(server.user, 'kevin')
  assert.match(server.token, /^[A-Za-z0-9_-]{43}$/)
  assert.equal(await connect.claim(pending), null, 'a key is handed out once')

  const answer = await usage(server.token)
  assert.equal(answer.status, 200)
  assert.equal(((await answer.json()) as { user: string }).user, 'kevin')
  assert.deepEqual(
    { ...(await connect.checkToken(api, server.token)) },
    { base: api, token: server.token, user: 'kevin' },
  )

  const list = await (await get('/connect', 'kevin@example.com')).text()
  assert.match(list, /Firefox on Android/)
  assert.doesNotMatch(
    await (await get('/connect', 'partner@example.com')).text(),
    /Firefox on Android/,
    'people see only their own',
  )
  const [key] = store.keys('kevin')
  await post({ remove: String(key!.id) }, 'partner@example.com')
  assert.equal((await usage(server.token)).status, 200, 'and can remove only their own')
  await post({ remove: String(key!.id) }, 'kevin@example.com')
  assert.equal((await usage(server.token)).status, 401)
  assert.equal(
    logs.some((m) => m.includes(server.token) || m.includes(pending.verifier)),
    false,
    'keys are never logged',
  )
})

test('only a signed-in person on the list gets anywhere', async () => {
  const c = challengeOf(await connect.newPending(api))
  assert.equal((await get(`/connect?c=${c}`, null)).status, 403)
  assert.equal((await post({ allow: c }, null)).status, 403)
  const stranger = await get(`/connect?c=${c}`, 'stranger@example.com')
  assert.equal(stranger.status, 403)
  assert.match(await stranger.text(), /not in this server/)
  assert.equal((await post({ allow: c }, 'stranger@example.com')).status, 403)
  assert.equal(
    (await get('/v1/usage', 'kevin@example.com')).status,
    404,
    'the sign-in port serves nothing else',
  )
})

test('the history page shows a signed-in person their own hidden posts, as text', async () => {
  store.recordHidden('kevin', [
    {
      id: 't3_abc123',
      reason: 'title /slams/i',
      subreddit: 'news',
      title: '<script>alert(1)</script> "Senator" slams bill',
    },
  ])
  const mine = await get('/history', 'kevin@example.com')
  const html = await mine.text()
  assert.equal(mine.status, 200)
  assert.match(html, /1 post hidden in the last 7 days/)
  assert.match(html, /href="https:\/\/www\.reddit\.com\/comments\/abc123\/"/)
  assert.match(html, /r\/news · title \/slams\/i/)
  assert.equal(html.includes('<script'), false, 'a title is page content, never markup')

  const theirs = await (await get('/history', 'partner@example.com')).text()
  assert.match(theirs, /Nothing was hidden/)
  assert.equal((await get('/history', null)).status, 403)
  assert.equal((await get('/history', 'stranger@example.com')).status, 403)
  const headers = { 'x-forwarded-user': 'kevin@example.com' }
  assert.equal((await fetch(`${api}/history`, { headers })).status, 404, 'not on the API port')
  assert.equal((await fetch(`${page}/history`, { headers, method: 'POST' })).status, 405)
})

test('the API never believes the single sign-on header', async () => {
  const headers = { 'x-forwarded-user': 'kevin@example.com' }
  assert.equal((await fetch(`${api}/v1/usage`, { headers })).status, 401)
  assert.equal((await fetch(`${api}/connect`, { headers })).status, 404)
})

test('another site cannot submit the form for you', async () => {
  const pending = await connect.newPending(api)
  for (const origin of ['https://evil.example', 'null', null]) {
    assert.equal(
      (await post({ allow: challengeOf(pending) }, 'kevin@example.com', origin)).status,
      403,
    )
  }
  assert.equal(await connect.claim(pending), null)
  assert.match(
    (await get('/connect', 'kevin@example.com')).headers.get('content-security-policy') ?? '',
    /frame-ancestors 'none'/,
  )
})

test('an approval that is not collected runs out', async () => {
  const pending = await connect.newPending(api)
  await post({ allow: challengeOf(pending) }, 'kevin@example.com')
  now += 11 * 60_000
  assert.equal(await connect.claim(pending), null)
})

test('a key stops working when its owner is taken off the list, and only its hash is stored', () => {
  store.addKey('a-key-that-is-long-enough', 'kevin', 'x', now)
  assert.equal(store.keyUser('a-key-that-is-long-enough', now), 'kevin')
  assert.equal(JSON.stringify(store.keys('kevin')).includes('a-key-that'), false)
})

test('taking someone off the list shuts out their browsers', async () => {
  store.addKey('partner-key-0123456789', 'partner', 'x', now)
  assert.equal((await usage('partner-key-0123456789')).status, 200)
  people.delete('partner')
  assert.equal((await usage('partner-key-0123456789')).status, 401)
  people.add('partner')
  assert.equal(
    (await usage('by-hand-token-0123456789')).status,
    200,
    'tokens set by hand still work',
  )
})

test('the address box takes an address or a personal link', () => {
  const parse = (s: string) => ({ ...connect.parseServer(s) })
  assert.deepEqual(parse(' rf.example.com '), {
    base: 'https://rf.example.com',
    pattern: 'https://rf.example.com/*',
    token: null,
  })
  assert.deepEqual(
    parse('https://rf.example.com/u/by-hand-token-0123456789/reddit-filter.user.js'),
    {
      base: 'https://rf.example.com',
      pattern: 'https://rf.example.com/*',
      token: 'by-hand-token-0123456789',
    },
  )
  assert.deepEqual(parse('http://localhost:8080'), {
    base: 'http://localhost:8080',
    pattern: 'http://localhost/*',
    token: null,
  })
  assert.throws(() => parse(''), /address/)
  assert.throws(() => parse('http://rf.example.com'), /https/)
  assert.throws(() => parse('not an address'), /not a web address/)
})

test('user settings are validated', () => {
  assert.equal(parseUsers(undefined).size, 0)
  assert.equal(users.get('kevin@example.com'), 'kevin')
  assert.equal(users.get('other@example.com'), 'partner')
  assert.throws(() => parseUsers('me@example.com'), /name:email/)
  assert.throws(() => parseUsers('me:not-an-email'), /email/)
  assert.throws(() => parseUsers('a:x@example.com,b:X@example.com'), /once/)
})

test('small helpers', () => {
  assert.equal(codeFor(`00000007${'0'.repeat(56)}`), '0007')
  assert.equal(
    browserLabel(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:146.0) Gecko/20100101 Firefox/146.0',
    ),
    'Firefox on Mac',
  )
  assert.equal(browserLabel(undefined), 'Browser')
})
