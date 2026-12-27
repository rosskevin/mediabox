import { readFileSync, statSync } from 'node:fs'

/**
 * Rules file. JSON, edited on the server, re-read when it changes (no restart).
 *
 * {
 *   "defaults": { "hide": {...}, "keep": {...}, "instructions": "...", "subreddits": {...} },   // applies to everyone
 *   "users":    { "<name>": { "hide": {...}, "keep": {...}, "instructions": "...", "subreddits": {...} } }
 * }
 *
 * "keep" lists exceptions: a post that matches one is always shown, whatever "hide" or the classifier
 * would say.
 *
 * Patterns: "/body/flags" is a regular expression; anything else is plain text, case-insensitive.
 * Plain text matches a subreddit or author exactly, a title or flair anywhere, and a domain together
 * with its subdomains.
 */

export type MatchMode = 'contains' | 'exact' | 'domain'

export interface Matcher {
  /** The pattern as written in the config, used in the reason shown to the reader. */
  source: string
  test(value: string): boolean
}

export interface RuleSet {
  subreddits: Matcher[]
  domains: Matcher[]
  titles: Matcher[]
  flairs: Matcher[]
  authors: Matcher[]
}

export interface SubredditConfig {
  /** Plain-English instructions for the classifier: the subreddit's own, then the general ones. Empty = none. */
  instructions: string
  /** The general instructions apply here. */
  general: boolean
  /** They are all there is, so posts from here can go in one request with other such subreddits. */
  shared: boolean
  /** Hide a recurring topic once this many posts on it have been shown. 0 = off. */
  repeatLimit: number
  /** Window for the repeat count, in days. */
  repeatDays: number
  /** Rules that apply only inside this subreddit. `subreddits` is always empty in both. */
  hide: RuleSet
  /** Exceptions inside this subreddit: always shown, and never sent to the classifier. */
  keep: RuleSet
}

export interface UserConfig {
  name: string
  hide: RuleSet
  /** Exceptions: a post matching any of these is always shown. */
  keep: RuleSet
  /** Keyed by lower-case subreddit name. */
  subreddits: Map<string, SubredditConfig>
  /** Every subreddit that is not in `subreddits`. */
  elsewhere: SubredditConfig
}

export interface Config {
  defaults: UserConfig
  users: Map<string, UserConfig>
}

export class ConfigError extends Error {}

interface RawHide {
  subreddits?: unknown
  domains?: unknown
  titles?: unknown
  flairs?: unknown
  authors?: unknown
}
interface RawSubreddit {
  general?: unknown
  instructions?: unknown
  repeat?: unknown
  hide?: unknown
  keep?: unknown
}
interface RawProfile {
  instructions?: unknown
  hide?: unknown
  keep?: unknown
  subreddits?: unknown
}

const REGEX_SYNTAX = /^\/(.+)\/([a-z]*)$/s
const HIDE_KEYS = ['subreddits', 'domains', 'titles', 'flairs', 'authors'] as const
const MODES: Record<(typeof HIDE_KEYS)[number], MatchMode> = {
  authors: 'exact',
  domains: 'domain',
  flairs: 'contains',
  subreddits: 'exact',
  titles: 'contains',
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

export function compilePattern(pattern: string, mode: MatchMode, where: string): Matcher {
  const source = pattern.trim()
  if (source === '') throw new ConfigError(`${where}: empty pattern`)
  const re = REGEX_SYNTAX.exec(source)
  if (re) {
    let regex: RegExp
    try {
      // g and y make test() stateful; they add nothing to a yes/no match.
      regex = new RegExp(re[1] ?? '', (re[2] ?? '').replace(/[gy]/g, ''))
    } catch (err) {
      throw new ConfigError(
        `${where}: "${source}" is not a valid regular expression (${(err as Error).message})`,
      )
    }
    return { source, test: (value) => regex.test(value) }
  }
  const needle = source.toLowerCase()
  if (mode === 'exact') return { source, test: (value) => value.toLowerCase() === needle }
  if (mode === 'domain') {
    const host = needle.replace(/^\*?\./, '')
    return {
      source,
      test: (value) => {
        const v = value.toLowerCase()
        return v === host || v.endsWith(`.${host}`)
      },
    }
  }
  return { source, test: (value) => value.toLowerCase().includes(needle) }
}

function stringList(value: unknown, where: string): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string'))
    throw new ConfigError(`${where}: expected a list of strings`)
  return value as string[]
}

function rawHide(value: unknown, where: string): Record<(typeof HIDE_KEYS)[number], string[]> {
  if (value !== undefined && !isObject(value)) throw new ConfigError(`${where}: expected an object`)
  const h = (value ?? {}) as RawHide & Record<string, unknown>
  for (const key of Object.keys(h)) {
    if (!(HIDE_KEYS as readonly string[]).includes(key))
      throw new ConfigError(`${where}: unknown key "${key}" (use ${HIDE_KEYS.join(', ')})`)
  }
  return {
    authors: stringList(h.authors, `${where}.authors`),
    domains: stringList(h.domains, `${where}.domains`),
    flairs: stringList(h.flairs, `${where}.flairs`),
    subreddits: stringList(h.subreddits, `${where}.subreddits`),
    titles: stringList(h.titles, `${where}.titles`),
  }
}

function compileHide(lists: Record<(typeof HIDE_KEYS)[number], string[]>, where: string): RuleSet {
  const out = {} as RuleSet
  for (const key of HIDE_KEYS) {
    const unique = [...new Set(lists[key].map((p) => p.trim()))]
    out[key] = unique.map((p, i) => compilePattern(p, MODES[key], `${where}.${key}[${i}]`))
  }
  return out
}

function rawInstructions(value: unknown, where: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new ConfigError(`${where}.instructions: expected text`)
  return value.trim().slice(0, 2000)
}

interface FlatSubreddit {
  general: boolean
  instructions: string
  repeatLimit: number
  repeatDays: number
  hide: Record<(typeof HIDE_KEYS)[number], string[]>
  keep: Record<(typeof HIDE_KEYS)[number], string[]>
}

type RawSub = Partial<FlatSubreddit> & { hide: FlatSubreddit['hide']; keep: FlatSubreddit['keep'] }

function rawSubreddit(value: unknown, where: string): RawSub {
  if (!isObject(value)) throw new ConfigError(`${where}: expected an object`)
  const s = value as RawSubreddit & Record<string, unknown>
  for (const key of Object.keys(s)) {
    if (!['instructions', 'general', 'repeat', 'hide', 'keep'].includes(key))
      throw new ConfigError(
        `${where}: unknown key "${key}" (use instructions, general, repeat, hide, keep)`,
      )
  }
  const out: RawSub = {
    hide: rawHide(s.hide, `${where}.hide`),
    keep: rawHide(s.keep, `${where}.keep`),
  }
  if (out.hide.subreddits.length)
    throw new ConfigError(`${where}.hide.subreddits: not allowed inside a subreddit`)
  if (out.keep.subreddits.length)
    throw new ConfigError(`${where}.keep.subreddits: not allowed inside a subreddit`)
  out.instructions = rawInstructions(s.instructions, where)
  if (s.general !== undefined) {
    if (typeof s.general !== 'boolean')
      throw new ConfigError(`${where}.general: expected true or false`)
    out.general = s.general
  }
  if (s.repeat !== undefined) {
    if (!isObject(s.repeat))
      throw new ConfigError(`${where}.repeat: expected { "limit": n, "days": n }`)
    const { limit, days } = s.repeat as { limit?: unknown; days?: unknown }
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 0)
      throw new ConfigError(`${where}.repeat.limit: expected a whole number, 0 or more`)
    if (days !== undefined && (typeof days !== 'number' || !(days > 0)))
      throw new ConfigError(`${where}.repeat.days: expected a number above 0`)
    out.repeatLimit = limit
    out.repeatDays = (days as number | undefined) ?? 7
  }
  return out
}

function rawProfile(value: unknown, where: string) {
  if (value !== undefined && !isObject(value)) throw new ConfigError(`${where}: expected an object`)
  const p = (value ?? {}) as RawProfile & Record<string, unknown>
  for (const key of Object.keys(p)) {
    if (!['hide', 'keep', 'instructions', 'subreddits'].includes(key))
      throw new ConfigError(
        `${where}: unknown key "${key}" (use hide, keep, instructions, subreddits)`,
      )
  }
  if (p.subreddits !== undefined && !isObject(p.subreddits))
    throw new ConfigError(`${where}.subreddits: expected an object keyed by subreddit name`)
  const subreddits = new Map<string, ReturnType<typeof rawSubreddit>>()
  for (const [name, sub] of Object.entries((p.subreddits ?? {}) as Record<string, unknown>)) {
    const key = name
      .trim()
      .replace(/^\/?r\//i, '')
      .toLowerCase()
    if (!/^[a-z0-9_]{1,40}$/.test(key))
      throw new ConfigError(`${where}.subreddits: "${name}" is not a subreddit name`)
    subreddits.set(key, rawSubreddit(sub, `${where}.subreddits.${key}`))
  }
  return {
    hide: rawHide(p.hide, `${where}.hide`),
    instructions: rawInstructions(p.instructions, where),
    keep: rawHide(p.keep, `${where}.keep`),
    subreddits,
  }
}

type Profile = ReturnType<typeof rawProfile>

/** A user's profile on top of the defaults: lists add up; instructions and repeat settings replace. */
function merge(base: Profile, user: Profile): Profile {
  const add = (a: Profile['hide'], b: Profile['hide']) => {
    const out = {} as Profile['hide']
    for (const key of HIDE_KEYS) out[key] = [...a[key], ...b[key]]
    return out
  }
  const subreddits = new Map(base.subreddits)
  for (const [name, sub] of user.subreddits) {
    const b = subreddits.get(name)
    if (!b) {
      subreddits.set(name, sub)
      continue
    }
    subreddits.set(name, {
      general: sub.general ?? b.general,
      hide: add(b.hide, sub.hide),
      instructions: sub.instructions ?? b.instructions,
      keep: add(b.keep, sub.keep),
      repeatDays: sub.repeatDays ?? b.repeatDays,
      repeatLimit: sub.repeatLimit ?? b.repeatLimit,
    })
  }
  return {
    hide: add(base.hide, user.hide),
    instructions: user.instructions ?? base.instructions,
    keep: add(base.keep, user.keep),
    subreddits,
  }
}

function compileProfile(name: string, profile: Profile, where: string): UserConfig {
  const everywhere = profile.instructions ?? ''
  const compileSub = (s: RawSub, at: string): SubredditConfig => {
    const own = s.instructions ?? ''
    const general = everywhere !== '' && s.general !== false
    const repeatLimit = s.repeatLimit ?? 0
    return {
      general,
      hide: compileHide(s.hide, `${at}.hide`),
      instructions: [own, general ? everywhere : ''].filter(Boolean).join('\n'),
      keep: compileHide(s.keep, `${at}.keep`),
      repeatDays: s.repeatDays ?? 7,
      repeatLimit,
      shared: general && own === '' && repeatLimit === 0,
    }
  }
  const subreddits = new Map<string, SubredditConfig>()
  for (const [sub, s] of profile.subreddits)
    subreddits.set(sub, compileSub(s, `${where}.subreddits.${sub}`))
  return {
    elsewhere: compileSub(
      { hide: rawHide(undefined, where), keep: rawHide(undefined, where) },
      where,
    ),
    hide: compileHide(profile.hide, `${where}.hide`),
    keep: compileHide(profile.keep, `${where}.keep`),
    name,
    subreddits,
  }
}

export function parseConfig(raw: unknown): Config {
  if (!isObject(raw)) throw new ConfigError('config: expected a JSON object')
  for (const key of Object.keys(raw)) {
    if (!['defaults', 'users'].includes(key))
      throw new ConfigError(`config: unknown key "${key}" (use defaults, users)`)
  }
  if (raw.users !== undefined && !isObject(raw.users))
    throw new ConfigError('users: expected an object keyed by user name')
  const base = rawProfile(raw.defaults, 'defaults')
  const users = new Map<string, UserConfig>()
  for (const [name, profile] of Object.entries((raw.users ?? {}) as Record<string, unknown>)) {
    users.set(
      name,
      compileProfile(name, merge(base, rawProfile(profile, `users.${name}`)), `users.${name}`),
    )
  }
  return { defaults: compileProfile('', base, 'defaults'), users }
}

export const emptyConfig = (): Config => parseConfig({})

/** The profile for a token's user: their own entry, or the defaults if they have none. */
export function userConfig(config: Config, name: string): UserConfig {
  return config.users.get(name) ?? { ...config.defaults, name }
}

export const subredditConfig = (user: UserConfig, subreddit: string): SubredditConfig =>
  user.subreddits.get(subreddit.toLowerCase()) ?? user.elsewhere

/** Does this subreddit need the classifier at all? */
export const needsClassifier = (sub: SubredditConfig): boolean =>
  sub.instructions !== '' || sub.repeatLimit > 0

/**
 * Holds the parsed config and re-reads the file when its modification time changes. A file that is
 * missing or broken never takes the service down: the last good config (or an empty one) stays in use
 * and the problem is logged once.
 */
export class ConfigStore {
  #path: string
  #config: Config = emptyConfig()
  #mtime = -1
  #checked = 0
  #lastError = ''
  #log: (message: string) => void

  constructor(path: string, log: (message: string) => void = console.log) {
    this.#path = path
    this.#log = log
    this.#reload()
  }

  get(): Config {
    const now = Date.now()
    if (now - this.#checked > 2000) this.#reload()
    return this.#config
  }

  #reload(): void {
    this.#checked = Date.now()
    try {
      const mtime = statSync(this.#path).mtimeMs
      if (mtime === this.#mtime) return
      this.#mtime = mtime
      this.#config = parseConfig(JSON.parse(readFileSync(this.#path, 'utf8')))
      this.#lastError = ''
      this.#log(`config: loaded ${this.#path} (${this.#config.users.size} user profile(s))`)
    } catch (err) {
      const message =
        (err as NodeJS.ErrnoException).code === 'ENOENT'
          ? `config: ${this.#path} not found; running with no rules until it exists`
          : `config: ${this.#path} not applied, keeping the previous rules: ${(err as Error).message}`
      if (message !== this.#lastError) this.#log(message)
      this.#lastError = message
    }
  }
}
