import { randomBytes } from 'node:crypto'
import { classifierFrom, settings } from './env.ts'
import { Store } from './store.ts'

/**
 * Small helpers, run inside the container:
 *   node src/cli.ts token   print a new random token for REDDIT_FILTER_TOKENS
 *   node src/cli.ts check   make one real classifier call and print the result and its token usage
 *   node src/cli.ts usage   print the recorded token usage per day
 */
const command = process.argv[2]
const s = settings()

if (command === 'token') {
  console.log(randomBytes(24).toString('base64url'))
} else if (command === 'check') {
  const classifier = classifierFrom(s)
  if (!classifier) {
    console.error(
      'ANTHROPIC_API_KEY is not set, so there is nothing to check: the service runs on fixed rules only.',
    )
    process.exit(1)
  }
  const started = Date.now()
  try {
    const response = await classifier.classify({
      corrections: [],
      instructions: 'Hide beginner questions about which hardware to buy.',
      knownTopics: [],
      posts: [
        {
          author: '',
          comments: 12,
          domain: 'self.iracing',
          flair: 'Question/Help',
          id: 't3_check1',
          score: 3,
          subreddit: 'iRacing',
          title: 'Which wheel should I buy as a complete beginner?',
          type: 'text',
        },
        {
          author: '',
          comments: 240,
          domain: 'iracing.com',
          flair: 'Release Notes',
          id: 't3_check2',
          score: 512,
          subreddit: 'iRacing',
          title: 'Season 1 patch notes are out',
          type: 'link',
        },
      ],
      subreddit: 'iRacing',
    })
    console.log(`model:   ${classifier.model} (effort ${s.effort}, thinking ${s.thinking})`)
    console.log(`time:    ${Date.now() - started} ms`)
    console.log(`tokens:  ${response.inputTokens} in, ${response.outputTokens} out`)
    for (const r of response.results)
      console.log(`${r.id}  hide=${r.hide}  topic=${r.topic || '-'}  ${r.reason}`)
    if (response.results.length !== 2) {
      console.error('The call worked but did not label both posts; see the output above.')
      process.exit(1)
    }
    console.log('OK: the classifier is reachable and answers in the expected shape.')
  } catch (err) {
    console.error(`The classifier call failed: ${(err as Error).message}`)
    process.exit(1)
  }
} else if (command === 'usage') {
  const store = new Store(s.dbPath)
  const rows = store.usage(30)
  if (rows.length === 0) console.log('No classifier calls recorded yet.')
  for (const r of rows) {
    const cost = (r.inputTokens * s.prices.input + r.outputTokens * s.prices.output) / 1_000_000
    console.log(
      `${r.day}  ${r.model}  calls ${r.calls}  posts ${r.posts}  tokens ${r.inputTokens} in / ${r.outputTokens} out  $${cost.toFixed(4)}`,
    )
  }
  store.close()
} else {
  console.error('usage: node src/cli.ts <token|check|usage>')
  process.exit(1)
}
