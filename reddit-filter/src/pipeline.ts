import { createHash } from 'node:crypto'
import { type Classifier, ClassifierError } from './classifier.ts'
import {
  type ConfigStore,
  needsClassifier,
  type SubredditConfig,
  subredditConfig,
  type UserConfig,
  userConfig,
} from './config.ts'
import { evaluateRules } from './rules.ts'
import type { Store, StoredVerdict } from './store.ts'
import type { PostIn, Verdict, Want } from './types.ts'

export interface PipelineOptions {
  config: ConfigStore
  store: Store
  /** null = rules only (no API key configured). */
  classifier: Classifier | null
  /** Most posts sent to the classifier per UTC day. Past it, posts are shown unclassified. */
  dailyPostLimit: number
  /** Whose hidden posts to remember for the history page. Nobody by default. */
  history?: Set<string>
  batchSize?: number
  concurrency?: number
  log?: (message: string) => void
  now?: () => number
}

export interface FilterResult {
  verdicts: Record<string, Verdict>
  /** Posts still with the classifier. The userscript asks once more, then shows them. */
  pending: string[]
}

interface Job {
  key: string
  post: PostIn
  promise: Promise<void>
  resolve: () => void
}

interface Group {
  /** Empty when the posts are from various subreddits that have only the general instructions. */
  subreddit: string
  /** The general instructions are part of these, so corrections from any subreddit are examples. */
  general: boolean
  instructions: string
  ihash: string
  /** Set when this reader has corrections that apply here; their examples go into the prompt. */
  correctionsUser: string
  jobs: Job[]
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms).unref()
  })

/**
 * Decides what happens to each post, cheapest check first:
 *   1. the reader's own correction for that exact post;
 *   2. the fixed rules: exceptions ("keep") first, then "hide";
 *   3. a cached classifier verdict, then the repeat limit;
 *   4. otherwise the post is queued for the classifier and reported as pending.
 *
 * Whatever goes wrong (no key, API down, budget spent, bad reply), the answer degrades to "show it".
 */
export class Pipeline {
  #config: ConfigStore
  #store: Store
  #classifier: Classifier | null
  #dailyPostLimit: number
  #history: Set<string>
  #batchSize: number
  #concurrency: number
  #log: (message: string) => void
  #now: () => number

  #jobs = new Map<string, Job>()
  #groups = new Map<string, Group>()
  #batches: Group[] = []
  #attempts = new Map<string, number>()
  #timer: NodeJS.Timeout | null = null
  #active = 0
  #cooldownUntil = 0
  #cooldownReason = ''

  constructor(options: PipelineOptions) {
    this.#config = options.config
    this.#store = options.store
    this.#classifier = options.classifier
    this.#dailyPostLimit = options.dailyPostLimit
    this.#history = options.history ?? new Set()
    // The model takes about 2 s for 10 posts and 3.5 s for 25, and a browser waits 7 s: several small requests at once
    // get through a full page in time, where a few large ones would not.
    this.#batchSize = options.batchSize ?? 10
    this.#concurrency = options.concurrency ?? 4
    this.#log = options.log ?? console.log
    this.#now = options.now ?? Date.now
  }

  async filter(userName: string, posts: PostIn[], waitMs = 0): Promise<FilterResult> {
    const user = userConfig(this.#config.get(), userName)
    const verdicts: Record<string, Verdict> = {}
    let waiting = this.#evaluate(user, posts, verdicts, true)
    if (waiting.length > 0 && waitMs > 0) {
      await Promise.race([Promise.all(waiting.map((job) => job.promise)), sleep(waitMs)])
      waiting = this.#evaluate(
        user,
        waiting.map((job) => job.post),
        verdicts,
        false,
      )
    }
    this.#remember(user.name, posts, verdicts)
    return { pending: waiting.map((job) => job.post.id), verdicts }
  }

  /** Notes what was hidden for the history page. That is a nicety: if it fails, filtering carries on. */
  #remember(userName: string, posts: PostIn[], verdicts: Record<string, Verdict>): void {
    if (!this.#history.has(userName)) return
    const hidden = posts.flatMap((post) => {
      const v = verdicts[post.id]
      return v?.hide
        ? [{ id: post.id, reason: v.reason ?? '', subreddit: post.subreddit, title: post.title }]
        : []
    })
    try {
      this.#store.recordHidden(userName, hidden, this.#now())
    } catch (err) {
      this.#log(`history: could not save ${hidden.length} post(s): ${(err as Error).message}`)
    }
  }

  /** The reader overrides the decision for one post. It wins from now on and teaches the classifier. */
  feedback(userName: string, post: PostIn, want: Want): void {
    this.#store.putFeedback(
      userName,
      post.id,
      post.subreddit,
      post.title,
      post.flair,
      want,
      this.#now(),
    )
  }

  status() {
    const paused = this.#now() < this.#cooldownUntil
    return {
      classifiedToday: this.#store.postsClassifiedToday(this.#now()),
      classifier: this.#classifier?.model ?? null,
      dailyPostLimit: this.#dailyPostLimit,
      paused,
      pausedReason: paused ? this.#cooldownReason : '',
      pausedUntil: paused ? new Date(this.#cooldownUntil).toISOString() : null,
      queued: this.#jobs.size,
    }
  }

  #evaluate(
    user: UserConfig,
    posts: PostIn[],
    verdicts: Record<string, Verdict>,
    enqueue: boolean,
  ): Job[] {
    const waiting: Job[] = []
    const now = this.#now()
    const canClassify = this.#classifier !== null && now >= this.#cooldownUntil
    let budget =
      enqueue && canClassify
        ? this.#dailyPostLimit - this.#store.postsClassifiedToday(now) - this.#jobs.size
        : 0
    const hashes = new Map<string, { ihash: string; correctionsUser: string }>()

    for (const post of posts) {
      const own = this.#store.getFeedback(user.name, post.id)
      if (own) {
        verdicts[post.id] = { hide: own === 'hide', reason: 'your feedback' }
        continue
      }

      const rule = evaluateRules(post, user)
      if (rule) {
        verdicts[post.id] = { hide: rule.action === 'hide', reason: rule.reason }
        continue
      }

      const subKey = post.subreddit.toLowerCase()
      const sub = subredditConfig(user, subKey)
      if (!needsClassifier(sub) || !this.#classifier) {
        verdicts[post.id] = { hide: false }
        continue
      }

      let h = hashes.get(subKey)
      if (!h) {
        const correctionsUser = this.#store.hasCorrections(user.name, subKey, sub.general)
          ? user.name
          : ''
        h = {
          correctionsUser,
          ihash: hashOf(this.#classifier.model, sub.instructions, correctionsUser),
        }
        hashes.set(subKey, h)
      }

      const cached = this.#store.getVerdict(h.ihash, post.id)
      if (cached) {
        verdicts[post.id] = this.#decide(user.name, sub, post, cached, now)
        continue
      }

      const key = `${h.ihash}:${post.id}`
      let job = this.#jobs.get(key)
      if (!job && enqueue && canClassify && budget > 0) {
        job = this.#enqueue(key, post, sub, h.ihash, h.correctionsUser)
        budget--
      }
      if (job) waiting.push(job)
      else verdicts[post.id] = { hide: false }
    }
    return waiting
  }

  #decide(
    userName: string,
    sub: SubredditConfig,
    post: PostIn,
    v: StoredVerdict,
    now: number,
  ): Verdict {
    if (v.hide)
      return { hide: true, reason: `classifier: ${v.reason || 'matches your instructions'}` }
    if (sub.repeatLimit > 0 && v.topic !== '') {
      let seen = this.#store.getSeen(userName, post.id)
      if (!seen) {
        const shown = this.#store.countTopicShown(
          userName,
          post.subreddit,
          v.topic,
          sub.repeatDays,
          now,
        )
        seen = { repeatHidden: shown >= sub.repeatLimit }
        this.#store.recordSeen(userName, post.id, post.subreddit, v.topic, seen.repeatHidden, now)
      }
      if (seen.repeatHidden) return { hide: true, reason: `repeat: ${v.topic}` }
    }
    return { hide: false }
  }

  #enqueue(
    key: string,
    post: PostIn,
    sub: SubredditConfig,
    ihash: string,
    correctionsUser: string,
  ): Job {
    let resolve!: () => void
    const promise = new Promise<void>((r) => {
      resolve = r
    })
    const job: Job = { key, post, promise, resolve }
    this.#jobs.set(key, job)
    const subreddit = sub.shared ? '' : post.subreddit
    const groupKey = `${subreddit.toLowerCase()}|${ihash}`
    let group = this.#groups.get(groupKey)
    if (!group) {
      group = {
        correctionsUser,
        general: sub.general,
        ihash,
        instructions: sub.instructions,
        jobs: [],
        subreddit,
      }
      this.#groups.set(groupKey, group)
    }
    group.jobs.push(job)
    // A short delay lets the posts of one page load land in the same request to the model.
    this.#timer ??= setTimeout(() => this.#flush(), 25)
    return job
  }

  #flush(): void {
    this.#timer = null
    for (const group of this.#groups.values()) {
      for (let i = 0; i < group.jobs.length; i += this.#batchSize) {
        this.#batches.push({ ...group, jobs: group.jobs.slice(i, i + this.#batchSize) })
      }
    }
    this.#groups.clear()
    this.#pump()
  }

  #pump(): void {
    while (this.#active < this.#concurrency) {
      const batch = this.#batches.shift()
      if (!batch) return
      this.#active++
      void this.#run(batch).finally(() => {
        for (const job of batch.jobs) {
          this.#jobs.delete(job.key)
          job.resolve()
        }
        this.#active--
        this.#pump()
      })
    }
  }

  async #run(batch: Group): Promise<void> {
    const classifier = this.#classifier
    if (!classifier || this.#now() < this.#cooldownUntil) return
    try {
      const response = await classifier.classify({
        corrections: batch.correctionsUser
          ? this.#store.corrections(batch.correctionsUser, batch.subreddit, batch.general)
          : [],
        instructions: batch.instructions,
        knownTopics: batch.subreddit
          ? this.#store.knownTopics(batch.subreddit, 30, 40, this.#now())
          : [],
        posts: batch.jobs.map((job) => job.post),
      })
      const now = this.#now()
      this.#store.addUsage(
        classifier.model,
        batch.jobs.length,
        response.inputTokens,
        response.outputTokens,
        now,
      )
      const answered = new Set<string>()
      const from = new Map(batch.jobs.map((job) => [job.post.id, job.post.subreddit]))
      for (const r of response.results) {
        answered.add(r.id)
        // With no instructions the model is only asked for topics; it has nothing to hide on.
        const hide = batch.instructions === '' ? false : r.hide
        this.#store.putVerdict(
          batch.ihash,
          r.id,
          from.get(r.id) ?? batch.subreddit,
          { hide, reason: r.reason, topic: r.topic },
          now,
        )
      }
      for (const job of batch.jobs) {
        if (answered.has(job.post.id)) this.#attempts.delete(job.key)
        else this.#unanswered(batch, job, now)
      }
    } catch (err) {
      if (!(err instanceof ClassifierError) || err.code !== 'bad_response') return this.#pause(err)
      // The API works; it is this batch the model would not answer properly (a refusal, say). Pausing would stop every
      // other subreddit too, again each time these posts come round.
      const now = this.#now()
      this.#store.addUsage(
        classifier.model,
        batch.jobs.length,
        err.usage.inputTokens,
        err.usage.outputTokens,
        now,
      )
      this.#log(
        `classifier: no usable answer for ${batch.jobs.length} post(s) ${batch.subreddit ? `in r/${batch.subreddit}` : 'from various subreddits'}, they are shown (${err.message})`,
      )
      for (const job of batch.jobs) this.#unanswered(batch, job, now)
    }
  }

  /** The model gave no verdict on this post. Ask once more on a later request, then settle on "show". */
  #unanswered(batch: Group, job: Job, now: number): void {
    const tries = (this.#attempts.get(job.key) ?? 0) + 1
    if (tries >= 2) {
      this.#attempts.delete(job.key)
      this.#store.putVerdict(
        batch.ihash,
        job.post.id,
        job.post.subreddit,
        { hide: false, reason: '', topic: '' },
        now,
      )
    } else {
      this.#attempts.set(job.key, tries)
    }
  }

  #pause(err: unknown): void {
    const code = err instanceof ClassifierError ? err.code : 'unavailable'
    // Problems that need a person (key, credits, request shape) wait longer than blips.
    const needsPerson =
      code === 'auth' || code === 'billing' || code === 'spend_limit' || code === 'bad_request'
    const ms = needsPerson ? 15 * 60_000 : 60_000
    this.#cooldownUntil = this.#now() + ms
    this.#cooldownReason = `${code}: ${(err as Error)?.message ?? String(err)}`
    this.#log(
      `classifier: paused for ${ms / 1000}s, posts are shown unclassified meanwhile (${this.#cooldownReason})`,
    )
  }
}

function hashOf(model: string, instructions: string, correctionsUser: string): string {
  return createHash('sha256')
    .update([model, instructions, correctionsUser].join('\n'))
    .digest('hex')
    .slice(0, 16)
}
