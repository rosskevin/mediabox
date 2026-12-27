import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Classifier, ClassifyRequest, ClassifyResponse } from '../src/classifier.ts'
import { ConfigStore } from '../src/config.ts'
import type { PostIn } from '../src/types.ts'

let counter = 0

export function post(overrides: Partial<PostIn> = {}): PostIn {
  counter++
  return {
    author: 'someone',
    comments: 2,
    domain: 'self.iracing',
    flair: '',
    id: `t3_p${counter}`,
    score: 10,
    subreddit: 'iRacing',
    title: `Post number ${counter}`,
    type: 'text',
    ...overrides,
  }
}

/** Kevin's own examples from the conversation that produced this project. */
export const EXAMPLE_CONFIG = {
  defaults: {
    hide: {
      domains: ['irishstar.com', 'dailybeast.com'],
      subreddits: ['/[Ii]ndia(?!na)/', '/^gta/i', '/anime/i'],
      titles: ['/\\b(quietly|slams)\\b/i'],
    },
    keep: { domains: ['apnews.com'], subreddits: ['IndianCountry'] },
    subreddits: {
      iracing: {
        hide: { flairs: ['meme'] },
        instructions: 'Hide beginner questions about which hardware to buy.',
        keep: { flairs: ['Release Notes'] },
        repeat: { days: 7, limit: 2 },
      },
    },
  },
  users: {
    kevin: { hide: { subreddits: ['politics'] }, keep: { subreddits: ['IndiaInvestments'] } },
    partner: { subreddits: { iracing: { instructions: 'Hide everything about pricing.' } } },
  },
}

export function configStore(config: unknown = EXAMPLE_CONFIG): ConfigStore {
  const dir = mkdtempSync(join(tmpdir(), 'rf-config-'))
  const path = join(dir, 'config.json')
  writeFileSync(path, JSON.stringify(config))
  return new ConfigStore(path, () => {})
}

export class FakeClassifier implements Classifier {
  readonly model = 'fake-model'
  calls: ClassifyRequest[] = []
  /** Decide per post; return null to leave a post out of the reply. */
  decide: (
    p: PostIn,
    request: ClassifyRequest,
  ) => { hide: boolean; topic: string; reason?: string } | null = () => ({ hide: false, topic: '' })
  fail: Error | null = null
  delayMs = 0

  async classify(request: ClassifyRequest): Promise<ClassifyResponse> {
    this.calls.push(request)
    if (this.delayMs) await new Promise((resolve) => setTimeout(resolve, this.delayMs))
    if (this.fail) throw this.fail
    const results = []
    for (const p of request.posts) {
      const d = this.decide(p, request)
      if (d) results.push({ hide: d.hide, id: p.id, reason: d.reason ?? '', topic: d.topic })
    }
    return {
      inputTokens: 100 * request.posts.length,
      outputTokens: 20 * request.posts.length,
      results,
    }
  }
}
