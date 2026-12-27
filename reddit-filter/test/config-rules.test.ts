import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  ConfigError,
  ConfigStore,
  compilePattern,
  parseConfig,
  subredditConfig,
  userConfig,
} from '../src/config.ts'
import { evaluateRules } from '../src/rules.ts'
import { parsePost } from '../src/types.ts'
import { EXAMPLE_CONFIG, post } from './helpers.ts'

const config = parseConfig(EXAMPLE_CONFIG)
const kevin = userConfig(config, 'kevin')
const partner = userConfig(config, 'partner')
const guest = userConfig(config, 'someone-with-a-token-but-no-profile')

const hidden = (p: ReturnType<typeof post>, user = kevin) => {
  const m = evaluateRules(p, user)
  return m?.action === 'hide' ? m.reason : null
}
const kept = (p: ReturnType<typeof post>, user = kevin) => {
  const m = evaluateRules(p, user)
  return m?.action === 'keep' ? m.reason : null
}

test('the india rule: India anywhere in the name, but not Indiana', () => {
  const india = [
    'india',
    'IndiaSpeaks',
    'IndianGaming',
    'indiasocial',
    'IndianDankMemes',
    'AskIndia',
    'developersIndia',
    'TwoXIndia',
    'unitedstatesofindia',
    'IndianArmy',
  ]
  for (const name of india)
    assert.equal(hidden(post({ subreddit: name })), 'subreddit /[Ii]ndia(?!na)/', name)
  const notIndia = [
    'Indiana',
    'indianapolis',
    'IndianaUniversity',
    'indianajones',
    'IndianaHoosiers',
    'Indie',
    'indieheads',
  ]
  for (const name of notIndia)
    assert.equal(evaluateRules(post({ subreddit: name }), kevin), null, name)
})

test('an exception keeps a subreddit that a pattern would otherwise hide', () => {
  assert.equal(kept(post({ subreddit: 'IndianCountry' })), 'keep: subreddit IndianCountry')
  assert.equal(
    kept(post({ subreddit: 'indiancountry' })),
    'keep: subreddit IndianCountry',
    'plain names ignore case',
  )
  assert.equal(kept(post({ subreddit: 'IndianGaming' })), null)
})

test('gta at the start, anime anywhere', () => {
  for (const name of ['gtaonline', 'GTA6', 'GTA', 'anime', 'Animemes', 'goodanimemes']) {
    assert.match(hidden(post({ subreddit: name })) ?? '', /^subreddit /, name)
  }
  for (const name of ['iRacing', 'simracing', 'woodworking', 'vintagegta', 'Animals']) {
    assert.equal(evaluateRules(post({ subreddit: name }), kevin), null, name)
  }
})

test('plain subreddit names match exactly, whatever the case', () => {
  assert.equal(hidden(post({ subreddit: 'Politics' })), 'subreddit politics')
  assert.equal(evaluateRules(post({ subreddit: 'geopolitics' }), kevin), null)
  assert.equal(
    evaluateRules(post({ subreddit: 'Politics' }), partner),
    null,
    'a rule in one profile does not leak into another',
  )
})

test('domains match the host and its subdomains only', () => {
  assert.equal(hidden(post({ domain: 'irishstar.com', subreddit: 'news' })), 'domain irishstar.com')
  assert.equal(
    hidden(post({ domain: 'www.dailybeast.com', subreddit: 'news' })),
    'domain dailybeast.com',
  )
  assert.equal(evaluateRules(post({ domain: 'notirishstar.com', subreddit: 'news' }), kevin), null)
  assert.equal(evaluateRules(post({ domain: 'reuters.com', subreddit: 'news' }), kevin), null)
})

test('title words match as whole words, any case', () => {
  assert.match(
    hidden(post({ subreddit: 'news', title: 'Senator SLAMS new bill' })) ?? '',
    /^title /,
  )
  assert.match(
    hidden(post({ subreddit: 'news', title: 'Company quietly removes feature' })) ?? '',
    /^title /,
  )
  assert.equal(
    evaluateRules(post({ subreddit: 'news', title: 'Islamabad hosts summit' }), kevin),
    null,
  )
})

test('rules inside a subreddit apply only there', () => {
  assert.equal(hidden(post({ flair: 'Meme', subreddit: 'iRacing' })), 'r/iRacing flair meme')
  assert.equal(evaluateRules(post({ flair: 'Meme', subreddit: 'simracing' }), kevin), null)
})

test('exceptions win over hide rules, globally and inside a subreddit', () => {
  // inside r/iRacing, release notes are always kept, even with a title word that is otherwise hidden
  assert.equal(
    kept(
      post({ flair: 'Release Notes', subreddit: 'iRacing', title: 'iRacing quietly ships hotfix' }),
    ),
    'keep: flair Release Notes',
  )
  assert.equal(
    kept(post({ flair: 'Release Notes', subreddit: 'simracing' })),
    null,
    'a subreddit exception stays in its subreddit',
  )
  // a global exception by domain beats a global title rule
  assert.equal(
    kept(post({ domain: 'apnews.com', subreddit: 'news', title: 'Senator slams bill' })),
    'keep: domain apnews.com',
  )
  assert.match(
    hidden(post({ domain: 'example.com', subreddit: 'news', title: 'Senator slams bill' })) ?? '',
    /^title /,
  )
})

test('profiles: defaults for everyone, lists add up, instructions replace', () => {
  assert.equal(
    kevin.subreddits.get('iracing')?.instructions,
    'Hide beginner questions about which hardware to buy.',
  )
  assert.equal(partner.subreddits.get('iracing')?.instructions, 'Hide everything about pricing.')
  assert.equal(
    partner.subreddits.get('iracing')?.repeatLimit,
    2,
    'repeat settings are inherited when not overridden',
  )
  assert.equal(partner.subreddits.get('iracing')?.hide.flairs.length, 1)
  assert.equal(
    partner.subreddits.get('iracing')?.keep.flairs.length,
    1,
    'exceptions are inherited too',
  )
  assert.equal(
    kevin.keep.subreddits.length,
    2,
    "a person's exceptions are added to the default ones",
  )
  assert.equal(
    kept(post({ subreddit: 'IndiaInvestments' }), kevin),
    'keep: subreddit IndiaInvestments',
  )
  assert.equal(
    hidden(post({ subreddit: 'IndiaInvestments' }), partner),
    'subreddit /[Ii]ndia(?!na)/',
  )
  assert.equal(guest.hide.subreddits.length, 3, 'a token with no profile gets the defaults')
  assert.equal(guest.name, 'someone-with-a-token-but-no-profile')
})

test('general instructions: a person can replace or switch off the defaults, and a subreddit can opt out', () => {
  const config = parseConfig({
    defaults: { instructions: 'Hide junk.', subreddits: { a: { instructions: 'Hide a.' } } },
    users: {
      own: { instructions: 'Hide trolls.', subreddits: { a: { general: false } } },
      without: { instructions: '' },
    },
  })
  const of = (user: string, sub: string) => subredditConfig(userConfig(config, user), sub)
  assert.equal(of('guest', 'Anything').instructions, 'Hide junk.')
  assert.equal(of('guest', 'A').instructions, 'Hide a.\nHide junk.')
  assert.equal(of('own', 'anything').instructions, 'Hide trolls.')
  assert.equal(of('own', 'a').instructions, 'Hide a.')
  assert.equal(of('without', 'anything').instructions, '')
  assert.equal(of('without', 'a').instructions, 'Hide a.')
  assert.throws(() => parseConfig({ defaults: { instructions: 1 } }), /defaults\.instructions/)
  assert.throws(
    () => parseConfig({ defaults: { subreddits: { a: { general: 'no' } } } }),
    /a\.general: expected true or false/,
  )
})

test('config mistakes are reported with where they are', () => {
  assert.throws(
    () => parseConfig({ defaults: { hide: { titles: ['/(unclosed/'] } } }),
    /defaults\.hide\.titles\[0\].*not a valid regular expression/,
  )
  assert.throws(
    () => parseConfig({ defaults: { keep: { subreddits: ['/(unclosed/'] } } }),
    /defaults\.keep\.subreddits\[0\]/,
  )
  assert.throws(() => parseConfig({ defaults: { hide: { title: ['x'] } } }), /unknown key "title"/)
  assert.throws(
    () => parseConfig({ defaults: { show: {} } }),
    /unknown key "show" \(use hide, keep, instructions, subreddits\)/,
  )
  assert.throws(
    () => parseConfig({ users: { a: { subreddits: { 'not a name!': {} } } } }),
    /not a subreddit name/,
  )
  assert.throws(
    () => parseConfig({ defaults: { subreddits: { x: { keep: { subreddits: ['y'] } } } } }),
    /keep\.subreddits: not allowed inside a subreddit/,
  )
  assert.throws(
    () => parseConfig({ defaults: { subreddits: { x: { repeat: { limit: -1 } } } } }),
    ConfigError,
  )
  assert.throws(() => parseConfig([]), ConfigError)
})

test('patterns: regex flags, and g/y do not make matching stateful', () => {
  const m = compilePattern('/slams/gi', 'contains', 't')
  assert.equal(m.test('SLAMS'), true)
  assert.equal(m.test('SLAMS'), true)
  assert.equal(compilePattern('Which Wheel', 'contains', 't').test('so which wheel then?'), true)
})

test('the shipped example config is valid and does what the docs say', () => {
  const example = parseConfig(
    JSON.parse(
      readFileSync(fileURLToPath(new URL('../config.example.json', import.meta.url)), 'utf8'),
    ),
  )
  const me = userConfig(example, 'me')
  assert.equal(evaluateRules(post({ subreddit: 'IndianGaming' }), me)?.action, 'hide')
  assert.equal(evaluateRules(post({ subreddit: 'Indianapolis' }), me), null)
  assert.equal(evaluateRules(post({ subreddit: 'IndianCountry' }), me)?.action, 'keep')
  assert.equal(
    evaluateRules(post({ subreddit: 'news', title: 'Mayor slams plan' }), me)?.action,
    'hide',
  )
  assert.equal(
    evaluateRules(post({ flair: 'Release Notes', subreddit: 'iRacing' }), me)?.action,
    'keep',
  )
  assert.ok(me.subreddits.get('iracing')!.instructions.length > 0)
})

test('the config file is re-read when it changes, and a broken edit keeps the last good rules', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rf-reload-'))
  const path = join(dir, 'config.json')
  const messages: string[] = []
  const realNow = Date.now
  let clock = realNow()
  // ConfigStore looks at the file at most every 2 seconds; move its clock instead of sleeping.
  const edit = (text: string) => {
    clock += 5000
    writeFileSync(path, text)
    utimesSync(path, new Date(clock), new Date(clock))
  }
  Date.now = () => clock
  try {
    const store = new ConfigStore(path, (m) => messages.push(m))
    assert.equal(store.get().users.size, 0)
    assert.match(messages[0] ?? '', /not found; running with no rules/)

    edit(JSON.stringify({ users: { a: {} } }))
    assert.equal(store.get().users.size, 1)

    edit('{ broken')
    assert.equal(store.get().users.size, 1, 'previous rules stay in force')
    assert.ok(messages.some((m) => /not applied, keeping the previous rules/.test(m)))

    edit(JSON.stringify({ users: { a: {}, b: {} } }))
    assert.equal(store.get().users.size, 2)
  } finally {
    Date.now = realNow
  }
})

test('posts from the page are validated and bounded', () => {
  assert.equal(parsePost(null), null)
  assert.equal(
    parsePost({ id: 'abc', subreddit: 'x', title: 'y' }),
    null,
    'id must be a t3_ fullname',
  )
  assert.equal(parsePost({ id: 't3_abc', subreddit: 'has space', title: 'y' }), null)
  assert.equal(parsePost({ id: 't3_abc', subreddit: 'x', title: '   ' }), null)
  const p = parsePost({
    comments: 4.9,
    domain: 'Example.COM',
    extra: 1,
    id: 'T3_ABC',
    score: 'lots',
    subreddit: 'iRacing',
    title: 'x'.repeat(1000),
  })
  assert.deepEqual(
    p && {
      comments: p.comments,
      domain: p.domain,
      id: p.id,
      score: p.score,
      subreddit: p.subreddit,
      title: p.title.length,
    },
    {
      comments: 4,
      domain: 'example.com',
      id: 't3_abc',
      score: null,
      subreddit: 'iRacing',
      title: 400,
    },
  )
})
