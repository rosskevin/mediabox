import { ConfigStore } from './config.ts'
import { classifierFrom, settings } from './env.ts'
import { Pipeline } from './pipeline.ts'
import { createApp, parseTokens } from './server.ts'
import { createSignIn, Grants, parseUsers } from './signin.ts'
import { Store } from './store.ts'

const log = (message: string) => console.log(`${new Date().toISOString()} ${message}`)

const s = settings()
const tokens = parseTokens(s.tokens)
const users = parseUsers(s.users)
let store: Store
try {
  store = new Store(s.dbPath)
} catch (err) {
  log(`reddit-filter: cannot open ${s.dbPath}: ${(err as Error).message}`)
  log(
    'reddit-filter: the data directory must exist and be writable by the user the container runs as (PUID:PGID); see reddit-filter/README.md',
  )
  process.exit(1)
}
const classifier = classifierFrom(s)
const pipeline = new Pipeline({
  classifier,
  config: new ConfigStore(s.configPath, log),
  dailyPostLimit: s.dailyPostLimit,
  // Only people who can sign in have a history page to read it on.
  history: new Set(users.values()),
  log,
  store,
})
const grants = new Grants(store)
const signIn =
  users.size > 0 ? createSignIn({ grants, log, publicUrl: s.publicUrl, store, users }) : null
const app = createApp({
  log,
  pipeline,
  prices: s.prices,
  publicUrl: s.publicUrl,
  signIn: signIn ? { grants, people: new Set(users.values()) } : undefined,
  store,
  tokens,
  userscript: s.userscript,
})

store.prune()
setInterval(() => store.prune(), 24 * 3_600_000).unref()

app.listen(s.port, () => {
  log(`reddit-filter: listening on :${s.port}, public URL ${s.publicUrl}`)
  const people = [...new Set([...tokens.values(), ...users.values()])]
  log(
    `reddit-filter: ${people.length} person(s): ${people.join(', ') || 'none; set REDDIT_FILTER_USERS or REDDIT_FILTER_TOKENS'}`,
  )
  log(
    classifier
      ? `reddit-filter: classifier ${classifier.model}, up to ${s.dailyPostLimit} posts a day`
      : 'reddit-filter: no ANTHROPIC_API_KEY, running on fixed rules only',
  )
})

signIn?.listen(s.signInPort, () =>
  log(`reddit-filter: sign-in page on :${s.signInPort}, for single sign-on only`),
)

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    signIn?.close()
    app.close(() => {
      store.close()
      process.exit(0)
    })
    setTimeout(() => process.exit(0), 3000).unref()
  })
}
