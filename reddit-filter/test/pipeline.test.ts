import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ClassifierError } from '../src/classifier.ts'
import { Pipeline } from '../src/pipeline.ts'
import { Store } from '../src/store.ts'
import { configStore, FakeClassifier, post } from './helpers.ts'

function setup(
  options: {
    classifier?: FakeClassifier | null
    config?: unknown
    dailyPostLimit?: number
    history?: Set<string>
    now?: () => number
  } = {},
) {
  const store = new Store(':memory:')
  const classifier = options.classifier === undefined ? new FakeClassifier() : options.classifier
  const logs: string[] = []
  const pipeline = new Pipeline({
    classifier,
    config: configStore(options.config),
    dailyPostLimit: options.dailyPostLimit ?? 1000,
    history: options.history,
    log: (m) => logs.push(m),
    now: options.now,
    store,
  })
  return { classifier, logs, pipeline, store }
}

test('rules answer at once and never reach the classifier', async () => {
  const { pipeline, classifier } = setup()
  const anime = post({ subreddit: 'Animemes' })
  const plain = post({ subreddit: 'woodworking' })
  const r = await pipeline.filter('kevin', [anime, plain])
  assert.deepEqual(r.verdicts[anime.id], { hide: true, reason: 'subreddit /anime/i' })
  assert.deepEqual(r.verdicts[plain.id], { hide: false })
  assert.deepEqual(r.pending, [])
  assert.equal(classifier!.calls.length, 0)
})

test('a subreddit with instructions: pending first, then the classifier verdict, then cached', async () => {
  const { pipeline, classifier, store } = setup()
  classifier!.decide = (p) =>
    /which wheel/i.test(p.title)
      ? { hide: true, reason: 'beginner hardware question', topic: 'beginner-wheel-choice' }
      : { hide: false, topic: '' }
  const wheel = post({ title: 'Which wheel for a beginner?' })
  const news = post({ title: 'Patch notes are out' })

  const first = await pipeline.filter('kevin', [wheel, news], 0)
  assert.deepEqual(first.pending.sort(), [news.id, wheel.id].sort())
  assert.deepEqual(first.verdicts, {})

  const second = await pipeline.filter('kevin', [wheel, news], 2000)
  assert.deepEqual(second.pending, [])
  assert.deepEqual(second.verdicts[wheel.id], {
    hide: true,
    reason: 'classifier: beginner hardware question',
  })
  assert.deepEqual(second.verdicts[news.id], { hide: false })
  assert.equal(classifier!.calls.length, 1, 'both posts went in one request')
  assert.equal(
    classifier!.calls[0]!.instructions,
    'Hide beginner questions about which hardware to buy.',
  )

  await pipeline.filter('kevin', [wheel, news], 2000)
  assert.equal(classifier!.calls.length, 1, 'answers are cached; nothing is classified twice')
  assert.deepEqual(
    store.usage(1).map((u) => [u.calls, u.posts, u.inputTokens, u.outputTokens]),
    [[1, 2, 200, 40]],
  )
})

test('what was hidden is remembered once, with its reason, and only for people with a history page', async () => {
  let now = Date.UTC(2026, 11, 27)
  const { pipeline, classifier, store } = setup({ history: new Set(['kevin']), now: () => now })
  classifier!.decide = () => ({ hide: true, reason: 'beginner question', topic: '' })
  const anime = post({ subreddit: 'Animemes' })
  const wheel = post()
  const plain = post({ subreddit: 'woodworking' })
  await pipeline.filter('kevin', [anime, plain, wheel])
  assert.deepEqual(
    store.hidden('kevin', 200, now).posts.map((p) => p.postId),
    [anime.id],
    'a post still with the classifier is not hidden yet',
  )
  const first = now
  now += 60_000
  await pipeline.filter('kevin', [anime, plain, wheel], 2000)
  await pipeline.filter('partner', [anime])
  const { posts, total } = store.hidden('kevin', 200, now)
  assert.equal(total, 2)
  assert.deepEqual(
    posts.map((p) => [p.postId, p.reason, p.ts]),
    [
      [wheel.id, 'classifier: beginner question', now],
      [anime.id, 'subreddit /anime/i', first],
    ],
  )
  assert.equal(store.hidden('partner', 200, now).total, 0)

  pipeline.feedback('kevin', anime, 'keep')
  assert.deepEqual(
    store.hidden('kevin', 200, now).posts.map((p) => p.broughtBack),
    [false, true],
  )
  assert.equal(store.hidden('kevin', 1, now).posts.length, 1)

  now += 8 * 86_400_000
  assert.equal(store.hidden('kevin', 200, now).total, 0, 'gone from the page after a week')
  store.prune(now)
  assert.equal(store.hidden('kevin', 200, first).total, 0, 'and from the database')
})

test('filtering carries on when the history cannot be saved', async () => {
  const { logs, pipeline, store } = setup({ history: new Set(['kevin']) })
  store.recordHidden = () => {
    throw new Error('disk is full')
  }
  const anime = post({ subreddit: 'Animemes' })
  const r = await pipeline.filter('kevin', [anime])
  assert.equal(r.verdicts[anime.id]!.hide, true)
  assert.match(logs.join(), /history: could not save 1 post\(s\): disk is full/)
})

test('one long wait is enough: the request returns as soon as the batch is done', async () => {
  const { pipeline, classifier } = setup()
  classifier!.delayMs = 30
  const p = post()
  const started = Date.now()
  const r = await pipeline.filter('kevin', [p], 5000)
  assert.deepEqual(r.verdicts[p.id], { hide: false })
  assert.ok(Date.now() - started < 1500, 'did not sit out the whole wait')
})

test('a classifier slower than the wait leaves the post pending, not hidden', async () => {
  const { pipeline, classifier } = setup()
  classifier!.delayMs = 300
  const p = post()
  const r = await pipeline.filter('kevin', [p], 20)
  assert.deepEqual(r.pending, [p.id])
  assert.equal(r.verdicts[p.id], undefined)
})

test('repeat limit: the first two posts on a topic are shown, later ones are hidden, and decisions stick', async () => {
  const { pipeline, classifier } = setup()
  classifier!.decide = () => ({ hide: false, topic: 'beginner-wheel-choice' })
  const a = post(),
    b = post(),
    c = post(),
    d = post()

  const r1 = await pipeline.filter('kevin', [a, b, c], 2000)
  assert.deepEqual(
    [r1.verdicts[a.id]!.hide, r1.verdicts[b.id]!.hide, r1.verdicts[c.id]!.hide],
    [false, false, true],
  )
  assert.equal(r1.verdicts[c.id]!.reason, 'repeat: beginner-wheel-choice')

  const r2 = await pipeline.filter('kevin', [c, b, a, d], 2000)
  assert.deepEqual(
    [
      r2.verdicts[a.id]!.hide,
      r2.verdicts[b.id]!.hide,
      r2.verdicts[c.id]!.hide,
      r2.verdicts[d.id]!.hide,
    ],
    [false, false, true, true],
    'a reload does not flip earlier decisions, and the next repeat is hidden too',
  )

  const other = await pipeline.filter('partner', [a, b, c], 2000)
  assert.deepEqual(
    [other.verdicts[a.id]!.hide, other.verdicts[b.id]!.hide, other.verdicts[c.id]!.hide],
    [false, false, true],
    'each person has their own count',
  )
})

test('repeat limit: the window moves on', async () => {
  let now = Date.UTC(2026, 11, 1)
  const { pipeline, classifier } = setup({ now: () => now })
  classifier!.decide = () => ({ hide: false, topic: 'netcode-complaint' })
  const a = post(),
    b = post(),
    c = post()
  await pipeline.filter('kevin', [a, b], 2000)
  now += 8 * 86_400_000
  const r = await pipeline.filter('kevin', [c], 2000)
  assert.equal(r.verdicts[c.id]!.hide, false, 'posts shown more than 7 days ago no longer count')
})

test('one-of-a-kind posts (empty topic) never count as repeats', async () => {
  const { pipeline } = setup()
  const posts = [post(), post(), post(), post()]
  const r = await pipeline.filter('kevin', posts, 2000)
  assert.ok(posts.every((p) => r.verdicts[p.id]!.hide === false))
})

test("the reader's own correction wins over rules and classifier, and is sent as an example", async () => {
  const { pipeline, classifier } = setup()
  classifier!.decide = () => ({ hide: true, reason: 'looked like a beginner question', topic: '' })
  const p = post({ title: 'Which wheel did the pros use at Daytona?' })
  const ruleHidden = post({ subreddit: 'Animemes' })

  assert.equal((await pipeline.filter('kevin', [p], 2000)).verdicts[p.id]!.hide, true)
  pipeline.feedback('kevin', p, 'keep')
  pipeline.feedback('kevin', ruleHidden, 'keep')
  const r = await pipeline.filter('kevin', [p, ruleHidden], 2000)
  assert.deepEqual(r.verdicts[p.id], { hide: false, reason: 'your feedback' })
  assert.deepEqual(r.verdicts[ruleHidden.id], { hide: false, reason: 'your feedback' })

  const next = post({ title: 'Which pedals did the pros use?' })
  await pipeline.filter('kevin', [next], 2000)
  const last = classifier!.calls.at(-1)!
  assert.deepEqual(last.corrections, [
    { flair: '', subreddit: 'iracing', title: p.title, want: 'keep' },
  ])

  // someone else's feed is unaffected by kevin's correction
  assert.equal((await pipeline.filter('partner', [p], 2000)).verdicts[p.id]!.hide, true)
})

const GENERAL = {
  users: {
    kevin: {
      hide: { subreddits: ['/anime/i'] },
      instructions: 'Hide low-effort posts.',
      subreddits: {
        funny: { general: false },
        iracing: { instructions: 'Hide wheel questions.' },
        simracing: { repeat: { limit: 1 } },
      },
    },
  },
}

test('general instructions cover every subreddit, asked about together; one with its own is asked about by itself', async () => {
  const { pipeline, classifier } = setup({ config: GENERAL })
  classifier!.decide = (p) => ({ hide: p.title === 'Thoughts?', reason: 'says nothing', topic: '' })
  const bad = post({ subreddit: 'woodworking', title: 'Thoughts?' })
  const good = post({ subreddit: 'news' })
  const own = post()
  const repeat = post({ subreddit: 'simracing' })
  const off = post({ subreddit: 'funny', title: 'Thoughts?' })
  const ruled = post({ subreddit: 'Animemes' })
  const { pending, verdicts } = await pipeline.filter(
    'kevin',
    [bad, good, own, repeat, off, ruled],
    2000,
  )
  assert.deepEqual(pending, [])
  assert.deepEqual(verdicts[bad.id], { hide: true, reason: 'classifier: says nothing' })
  assert.equal(verdicts[good.id]!.hide, false)
  assert.equal(verdicts[off.id]!.hide, false, 'this subreddit opted out')
  assert.equal(verdicts[ruled.id]!.reason, 'subreddit /anime/i')
  assert.deepEqual(
    classifier!.calls.map((c) => [c.instructions, c.posts.map((p) => p.subreddit)]),
    [
      ['Hide low-effort posts.', ['woodworking', 'news']],
      ['Hide wheel questions.\nHide low-effort posts.', ['iRacing']],
      ['Hide low-effort posts.', ['simracing']],
    ],
  )

  await pipeline.filter('partner', [post({ subreddit: 'news', title: 'Thoughts?' })], 2000)
  assert.equal(classifier!.calls.length, 3, 'nobody else has general instructions')
})

test('with general instructions, a correction in one subreddit is an example in all of them', async () => {
  let now = Date.UTC(2026, 11, 27)
  const { pipeline, classifier } = setup({ config: GENERAL, now: () => now })
  const news = post({ subreddit: 'news' })
  const race = post()
  pipeline.feedback('kevin', race, 'keep')
  now += 1000
  pipeline.feedback('kevin', news, 'hide')
  const sent = () => classifier!.calls.at(-1)!.corrections.map((c) => [c.subreddit, c.want])

  await pipeline.filter('kevin', [post({ subreddit: 'technology' })], 2000)
  assert.deepEqual(sent(), [
    ['news', 'hide'],
    ['iracing', 'keep'],
  ])
  await pipeline.filter('kevin', [post()], 2000)
  assert.deepEqual(
    sent(),
    [
      ['iracing', 'keep'],
      ['news', 'hide'],
    ],
    "a subreddit's own corrections come first",
  )
})

test('a full page of posts is split into small requests that run at the same time', async () => {
  const { pipeline, classifier } = setup({ config: GENERAL })
  classifier!.delayMs = 50
  const posts = Array.from({ length: 40 }, (_, i) => post({ subreddit: `sub${i}` }))
  const started = Date.now()
  assert.deepEqual((await pipeline.filter('kevin', posts, 5000)).pending, [])
  assert.deepEqual(
    classifier!.calls.map((c) => c.posts.length),
    [10, 10, 10, 10],
  )
  assert.ok(Date.now() - started < 190, 'not one after the other')
})

test('an exception is shown at once and never sent to the classifier', async () => {
  const { pipeline, classifier } = setup()
  classifier!.decide = () => ({ hide: true, reason: 'would have been hidden', topic: '' })
  const notes = post({
    flair: 'Release Notes',
    title: 'Which wheel settings changed in this build?',
  })
  const country = post({ subreddit: 'IndianCountry' })
  const r = await pipeline.filter('kevin', [notes, country], 2000)
  assert.deepEqual(r.verdicts[notes.id], { hide: false, reason: 'keep: flair Release Notes' })
  assert.deepEqual(r.verdicts[country.id], { hide: false, reason: 'keep: subreddit IndianCountry' })
  assert.equal(classifier!.calls.length, 0)
  // the reader's own "hide this" still beats an exception
  pipeline.feedback('kevin', notes, 'hide')
  assert.deepEqual((await pipeline.filter('kevin', [notes], 0)).verdicts[notes.id], {
    hide: true,
    reason: 'your feedback',
  })
})

test('no API key: rules only, nothing pending', async () => {
  const { pipeline } = setup({ classifier: null })
  const p = post()
  const hidden = post({ subreddit: 'gtaonline' })
  const r = await pipeline.filter('kevin', [p, hidden], 2000)
  assert.deepEqual(r.pending, [])
  assert.equal(r.verdicts[p.id]!.hide, false)
  assert.equal(r.verdicts[hidden.id]!.hide, true)
  assert.equal(pipeline.status().classifier, null)
})

test('when the classifier fails, posts are shown and it is left alone for a while', async () => {
  const { pipeline, classifier, logs } = setup()
  classifier!.fail = new ClassifierError('auth', 401, '401 authentication_error: invalid key')
  const a = post()
  const r1 = await pipeline.filter('kevin', [a], 2000)
  assert.deepEqual(r1.verdicts[a.id], { hide: false })
  assert.deepEqual(r1.pending, [])
  assert.equal(pipeline.status().paused, true)
  assert.match(logs.join('\n'), /paused for 900s.*auth/)

  const b = post()
  const r2 = await pipeline.filter('kevin', [b], 2000)
  assert.deepEqual(r2.verdicts[b.id], { hide: false })
  assert.equal(classifier!.calls.length, 1, 'no further calls during the pause')
})

test('a blip pauses for a minute, then classification resumes', async () => {
  let now = Date.UTC(2026, 11, 1)
  const { pipeline, classifier } = setup({ now: () => now })
  classifier!.fail = new ClassifierError('unavailable', 529, '529 overloaded_error')
  await pipeline.filter('kevin', [post()], 2000)
  classifier!.fail = null
  now += 61_000
  const p = post()
  classifier!.decide = () => ({ hide: true, reason: 'x', topic: '' })
  assert.equal((await pipeline.filter('kevin', [p], 2000)).verdicts[p.id]!.hide, true)
})

test('one batch the model will not answer does not stop the others, is counted, and is asked about only twice', async () => {
  const { pipeline, classifier, store, logs } = setup()
  const refused = post(),
    other = post()
  const refusal = new ClassifierError(
    'bad_response',
    200,
    'no text in the reply (stop_reason: refusal)',
  )
  refusal.usage = { inputTokens: 500, outputTokens: 3 }

  classifier!.fail = refusal
  assert.deepEqual((await pipeline.filter('kevin', [refused], 2000)).verdicts[refused.id], {
    hide: false,
  })
  assert.equal(pipeline.status().paused, false)
  assert.match(logs.join('\n'), /no usable answer for 1 post\(s\) in r\/iRacing.*refusal/)

  classifier!.fail = null
  classifier!.decide = () => ({ hide: true, reason: 'x', topic: '' })
  assert.equal(
    (await pipeline.filter('kevin', [other], 2000)).verdicts[other.id]!.hide,
    true,
    'classification goes on',
  )

  classifier!.fail = refusal
  await pipeline.filter('kevin', [refused], 2000)
  await pipeline.filter('kevin', [refused], 2000)
  assert.equal(classifier!.calls.length, 3)
  assert.deepEqual(
    store.usage(1).map((u) => [u.calls, u.posts, u.inputTokens, u.outputTokens]),
    [[3, 3, 1100, 26]],
  )
})

test('the daily budget stops classification, not the feed', async () => {
  const { pipeline, classifier } = setup({ dailyPostLimit: 2 })
  const a = post(),
    b = post(),
    c = post()
  const r = await pipeline.filter('kevin', [a, b, c], 2000)
  assert.equal(classifier!.calls[0]!.posts.length, 2)
  assert.deepEqual(r.verdicts[c.id], { hide: false }, 'the post over budget is simply shown')
  const later = post()
  assert.deepEqual((await pipeline.filter('kevin', [later], 2000)).verdicts[later.id], {
    hide: false,
  })
  assert.equal(classifier!.calls.length, 1)
})

test('a post the model skips is asked about once more, then settled as shown', async () => {
  const { pipeline, classifier } = setup()
  classifier!.decide = () => null
  const p = post()
  assert.deepEqual((await pipeline.filter('kevin', [p], 2000)).verdicts[p.id], { hide: false })
  assert.deepEqual((await pipeline.filter('kevin', [p], 2000)).verdicts[p.id], { hide: false })
  await pipeline.filter('kevin', [p], 2000)
  assert.equal(classifier!.calls.length, 2)
})

test("a subreddit with only a repeat limit asks for topics and never hides on the model's say-so", async () => {
  const store = new Store(':memory:')
  const classifier = new FakeClassifier()
  classifier.decide = () => ({ hide: true, topic: 'same-thing' })
  const pipeline = new Pipeline({
    classifier,
    config: configStore({ defaults: { subreddits: { simracing: { repeat: { limit: 1 } } } } }),
    dailyPostLimit: 100,
    log: () => {},
    store,
  })
  const a = post({ subreddit: 'simracing' }),
    b = post({ subreddit: 'simracing' })
  const r = await pipeline.filter('anyone', [a, b], 2000)
  assert.equal(r.verdicts[a.id]!.hide, false)
  assert.deepEqual(r.verdicts[b.id], { hide: true, reason: 'repeat: same-thing' })
  assert.equal(classifier.calls[0]!.instructions, '')
})

test('known topics are offered back to the model so labels stay stable', async () => {
  const { pipeline, classifier } = setup()
  classifier!.decide = () => ({ hide: false, topic: 'netcode-complaint' })
  await pipeline.filter('kevin', [post()], 2000)
  await pipeline.filter('kevin', [post()], 2000)
  assert.deepEqual(classifier!.calls[1]!.knownTopics, ['netcode-complaint'])
})
