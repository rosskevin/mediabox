import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type Classifier, createAnthropicClassifier } from './classifier.ts'

const here = fileURLToPath(new URL('.', import.meta.url))

/** Every setting comes from the environment; see .env.template in the repo root for the ones to set. */
export function settings(env: NodeJS.ProcessEnv = process.env) {
  const dataDir = env.DATA_DIR ?? './data'
  return {
    // Only for pointing at a gateway or a test double; leave unset to use the Claude API directly.
    apiBaseUrl: env.ANTHROPIC_BASE_URL ?? '',
    apiKey: env.ANTHROPIC_API_KEY ?? '',
    configPath: env.CONFIG_PATH ?? './config/config.json',
    dailyPostLimit: Number(env.CLASSIFIER_DAILY_POST_LIMIT || 3000),
    dbPath: join(dataDir, 'reddit-filter.db'),
    effort: env.CLASSIFIER_EFFORT || 'low',
    model: env.CLASSIFIER_MODEL || 'claude-haiku-5-5',
    port: Number(env.PORT ?? 8080),
    // List price of the default model, USD per million tokens. Only used to turn the token counts in
    // /v1/usage into dollars; change these if you change the model.
    prices: {
      input: Number(env.PRICE_INPUT_PER_MTOK || 0.1),
      output: Number(env.PRICE_OUTPUT_PER_MTOK || 0.5),
    },
    publicUrl: (env.PUBLIC_URL ?? `http://localhost:${env.PORT ?? 8080}`).replace(/\/+$/, ''),
    signInPort: Number(env.SIGN_IN_PORT ?? 8081),
    thinking: env.CLASSIFIER_THINKING || 'disabled',
    tokens: env.REDDIT_FILTER_TOKENS,
    users: env.REDDIT_FILTER_USERS,
    userscript: {
      feed: join(here, '..', 'extension', 'feed.js'),
      template: join(here, '..', 'userscript', 'reddit-filter.user.js'),
    },
    workspaceId: env.ANTHROPIC_WORKSPACE_ID ?? '',
  }
}

export type Settings = ReturnType<typeof settings>

export function classifierFrom(s: Settings): Classifier | null {
  if (!s.apiKey) return null
  return createAnthropicClassifier({
    apiKey: s.apiKey,
    baseUrl: s.apiBaseUrl || undefined,
    effort: s.effort,
    model: s.model,
    thinking: s.thinking,
    workspaceId: s.workspaceId || undefined,
  })
}
