import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  buildUserMessage,
  ClassifierError,
  type ClassifyRequest,
  createAnthropicClassifier,
  normaliseTopic,
  parseResults,
  RESULT_SCHEMA,
  SYSTEM_PROMPT,
} from '../src/classifier.ts'
import { post } from './helpers.ts'

const a = post({ flair: 'Question', title: 'Which wheel should I buy?' })
const b = post({ title: 'Patch notes' })
const request: ClassifyRequest = {
  corrections: [
    { flair: '', subreddit: 'iracing', title: 'Which wheel do pros use?', want: 'keep' },
  ],
  instructions: 'Hide beginner hardware questions.',
  knownTopics: ['beginner-wheel-choice'],
  posts: [a, b],
}

const reply = (results: unknown, extra: Record<string, unknown> = {}) =>
  new Response(
    JSON.stringify({
      content: [{ text: JSON.stringify({ results }), type: 'text' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 321, output_tokens: 45 },
      ...extra,
    }),
    { status: 200 },
  )

function client(responses: Array<Response | Error>, overrides: Record<string, unknown> = {}) {
  const seen: Array<{ url: string; init: RequestInit }> = []
  const classifier = createAnthropicClassifier({
    apiKey: 'sk-test-key',
    effort: 'low',
    fetch: (async (url: string, init: RequestInit) => {
      seen.push({ init, url })
      const next = responses.shift()
      if (!next) throw new Error('no more fake responses')
      if (next instanceof Error) throw next
      return next
    }) as unknown as typeof fetch,
    model: 'claude-haiku-5-5',
    sleep: async () => {},
    thinking: 'disabled',
    ...overrides,
  })
  return { classifier, seen }
}

test('the request has the documented shape', async () => {
  const { classifier, seen } = client([
    reply([
      {
        hide: true,
        id: a.id,
        reason: 'beginner hardware question',
        topic: 'Beginner Wheel Choice',
      },
      { hide: false, id: b.id, reason: 'news', topic: '' },
    ]),
  ])
  const response = await classifier.classify(request)

  assert.equal(seen[0]!.url, 'https://api.anthropic.com/v1/messages')
  const headers = seen[0]!.init.headers as Record<string, string>
  assert.equal(headers.authorization, 'Bearer sk-test-key')
  assert.equal(headers['anthropic-version'], '2026-10-21')
  assert.equal(headers['anthropic-workspace-id'], undefined)

  const body = JSON.parse(String(seen[0]!.init.body))
  assert.equal(body.model, 'claude-haiku-5-5')
  assert.equal(body.system, SYSTEM_PROMPT)
  assert.deepEqual(body.thinking, { type: 'disabled' })
  assert.deepEqual(body.output_config, {
    effort: 'low',
    format: { schema: RESULT_SCHEMA, type: 'json_schema' },
  })
  // 2026-10-21 rejects sampling parameters outright
  for (const gone of ['temperature', 'top_p', 'top_k']) assert.equal(gone in body, false)

  const sent = JSON.parse(body.messages[0].content)
  assert.equal(body.messages[0].role, 'user')
  assert.deepEqual(Object.keys(sent), ['instructions', 'corrections', 'known_topics', 'posts'])
  assert.deepEqual(sent.corrections, [
    {
      flair: '',
      reader_wanted: 'keep',
      subreddit: 'iracing',
      title: 'Which wheel do pros use?',
    },
  ])
  assert.deepEqual(sent.posts[0], {
    domain: 'self.iracing',
    flair: 'Question',
    id: a.id,
    subreddit: 'iRacing',
    title: a.title,
    type: 'text',
  })
  assert.equal('author' in sent.posts[0], false, 'usernames are not sent to the model')

  assert.deepEqual(response, {
    inputTokens: 321,
    outputTokens: 45,
    results: [
      {
        hide: true,
        id: a.id,
        reason: 'beginner hardware question',
        topic: 'beginner-wheel-choice',
      },
      { hide: false, id: b.id, reason: 'news', topic: '' },
    ],
  })
})

test('thinking is left to the model unless disabled, and a workspace id is passed when set', async () => {
  const { classifier, seen } = client([reply([])], {
    baseUrl: 'http://localhost:9/',
    thinking: 'adaptive',
    workspaceId: 'wrkspc_1',
  })
  await classifier.classify(request)
  assert.equal('thinking' in JSON.parse(String(seen[0]!.init.body)), false)
  assert.equal(
    (seen[0]!.init.headers as Record<string, string>)['anthropic-workspace-id'],
    'wrkspc_1',
  )
  assert.equal(seen[0]!.url, 'http://localhost:9/v1/messages')
})

test('replies are filtered to well-formed results for the posts that were asked about', () => {
  const text = JSON.stringify({
    results: [
      { hide: true, id: a.id.toUpperCase(), reason: 'r'.repeat(500), topic: 'x' },
      { hide: false, id: a.id, reason: '', topic: 'duplicate' },
      { hide: true, id: 't3_notasked', reason: '', topic: '' },
      { hide: 'yes', id: b.id, reason: '', topic: '' },
      'nonsense',
    ],
  })
  const results = parseResults(text, request)
  assert.equal(results.length, 1)
  assert.equal(results[0]!.id, a.id)
  assert.equal(results[0]!.hide, true)
  assert.equal(results[0]!.reason.length, 80)
  assert.throws(() => parseResults('not json', request), /did not return JSON/)
  assert.throws(() => parseResults('{"oops":1}', request), /no "results" list/)
})

test('topics are normalised to short kebab-case labels', () => {
  assert.equal(normaliseTopic('  Beginner: Wheel/Pedal choice?! '), 'beginner-wheel-pedal-choice')
  assert.equal(normaliseTopic(null), '')
  assert.equal(normaliseTopic('x'.repeat(100)).length, 48)
})

test('errors are mapped to what the pipeline needs to know', async () => {
  const error = (
    status: number,
    type: string,
    details?: unknown,
    headers: Record<string, string> = {},
  ) =>
    new Response(JSON.stringify({ error: { details, message: 'nope', type }, type: 'error' }), {
      headers,
      status,
    })
  const code = async (responses: Array<Response | Error>) => {
    try {
      await client(responses).classifier.classify(request)
      return 'no error'
    } catch (err) {
      return err instanceof ClassifierError ? err.code : `other: ${String(err)}`
    }
  }
  assert.equal(await code([error(401, 'authentication_error')]), 'auth')
  assert.equal(await code([error(403, 'permission_error')]), 'auth')
  assert.equal(await code([error(402, 'billing_error')]), 'billing')
  assert.equal(await code([error(400, 'invalid_request_error')]), 'bad_request')
  assert.equal(
    await code([error(429, 'rate_limit_error', { error_code: 'enforced_spend_limit_reached' })]),
    'spend_limit',
  )
  assert.equal(
    await code([error(429, 'rate_limit_error', undefined, { 'retry-after': '60' })]),
    'rate_limit',
  )
  assert.equal(
    await code([error(529, 'overloaded_error'), error(529, 'overloaded_error')]),
    'unavailable',
  )
  assert.equal(
    await code([error(500, 'api_error', undefined, { 'x-should-retry': 'false' })]),
    'bad_request',
  )
  assert.equal(
    await code([new Error('socket hang up'), new Error('socket hang up')]),
    'unavailable',
  )
  assert.equal(
    await code([
      new Response(JSON.stringify({ content: [], stop_reason: 'refusal' }), { status: 200 }),
    ]),
    'bad_response',
  )
})

test('one retry on a transient failure, none on a failure that needs a person', async () => {
  const overloaded = new Response(
    JSON.stringify({ error: { message: 'busy', type: 'overloaded_error' } }),
    { status: 529 },
  )
  const ok = client([overloaded, reply([{ hide: false, id: a.id, reason: '', topic: '' }])])
  assert.equal((await ok.classifier.classify(request)).results.length, 1)
  assert.equal(ok.seen.length, 2)

  const denied = client([
    new Response('{"error":{"type":"authentication_error","message":"bad key"}}', { status: 401 }),
    reply([]),
  ])
  await assert.rejects(denied.classifier.classify(request), /401 authentication_error: bad key/)
  assert.equal(denied.seen.length, 1)
})

test('the prompt and the answer keep their key order, which the model works through in turn', () => {
  assert.deepEqual(Object.keys(RESULT_SCHEMA.properties.results.items.properties), [
    'id',
    'hide',
    'topic',
    'reason',
  ])
  const message = JSON.parse(buildUserMessage(request)) as Record<string, unknown> & {
    posts: object[]
  }
  assert.deepEqual(Object.keys(message), ['instructions', 'corrections', 'known_topics', 'posts'])
  assert.deepEqual(Object.keys(message.posts[0]!), [
    'id',
    'subreddit',
    'title',
    'flair',
    'type',
    'domain',
  ])
})
