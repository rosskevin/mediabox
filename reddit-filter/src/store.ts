import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import type { Want } from './types.ts'

export interface StoredVerdict {
  hide: boolean
  topic: string
  reason: string
}

export interface Correction {
  subreddit: string
  title: string
  flair: string
  want: Want
}

/** A browser connected through single sign-on. */
export interface KeyRow {
  id: number
  label: string
  created: number
  used: number
}

/** A post that was hidden from someone, for their history page. */
export interface HiddenPost {
  postId: string
  subreddit: string
  title: string
  reason: string
  /** When it was first hidden. */
  ts: number
  /** The reader has since asked to see it ("show this"). */
  broughtBack: boolean
}

export interface UsageRow {
  day: string
  model: string
  calls: number
  posts: number
  inputTokens: number
  outputTokens: number
}

/** How long the history page goes back. Short, because it is a list of what somebody's feed contained. */
export const HISTORY_DAYS = 7

const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000
const hashOf = (token: string): string => createHash('sha256').update(token).digest('hex')
const today = (now: number): string => new Date(now).toISOString().slice(0, 10)

/**
 * Everything the service remembers, in one SQLite file:
 *  - verdicts: the classifier's answer per post, so nothing is classified (or paid for) twice;
 *  - seen:     which topic each reader has already been shown, for the repeat limit;
 *  - feedback: the reader's own corrections, which override everything else for that post;
 *  - usage:    real token counts per day, from the API's own response;
 *  - hidden:   what was hidden from whom and why, for the history page; kept for HISTORY_DAYS;
 *  - keys:     the browsers people connected by signing in. Only a hash of each key is kept.
 */
export class Store {
  #db: DatabaseSync
  #stmt = new Map<string, StatementSync>()

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.#db = new DatabaseSync(path)
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS verdicts (
        ihash TEXT NOT NULL, post_id TEXT NOT NULL, subreddit TEXT NOT NULL,
        hide INTEGER NOT NULL, topic TEXT NOT NULL, reason TEXT NOT NULL, ts INTEGER NOT NULL,
        PRIMARY KEY (ihash, post_id)
      );
      CREATE INDEX IF NOT EXISTS verdicts_topic ON verdicts (subreddit, ts);
      CREATE TABLE IF NOT EXISTS seen (
        user TEXT NOT NULL, post_id TEXT NOT NULL, subreddit TEXT NOT NULL,
        topic TEXT NOT NULL, repeat_hidden INTEGER NOT NULL, ts INTEGER NOT NULL,
        PRIMARY KEY (user, post_id)
      );
      CREATE INDEX IF NOT EXISTS seen_topic ON seen (user, subreddit, topic, ts);
      CREATE TABLE IF NOT EXISTS feedback (
        user TEXT NOT NULL, post_id TEXT NOT NULL, subreddit TEXT NOT NULL,
        title TEXT NOT NULL, flair TEXT NOT NULL, want TEXT NOT NULL, ts INTEGER NOT NULL,
        PRIMARY KEY (user, post_id)
      );
      CREATE INDEX IF NOT EXISTS feedback_sub ON feedback (user, subreddit, ts);
      CREATE TABLE IF NOT EXISTS usage (
        day TEXT NOT NULL, model TEXT NOT NULL, calls INTEGER NOT NULL, posts INTEGER NOT NULL,
        input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL,
        PRIMARY KEY (day, model)
      );
      CREATE TABLE IF NOT EXISTS hidden (
        user TEXT NOT NULL, post_id TEXT NOT NULL, subreddit TEXT NOT NULL,
        title TEXT NOT NULL, reason TEXT NOT NULL, ts INTEGER NOT NULL,
        PRIMARY KEY (user, post_id)
      );
      CREATE INDEX IF NOT EXISTS hidden_ts ON hidden (user, ts);
      CREATE TABLE IF NOT EXISTS keys (
        id INTEGER PRIMARY KEY AUTOINCREMENT, hash TEXT NOT NULL UNIQUE, user TEXT NOT NULL,
        label TEXT NOT NULL, created INTEGER NOT NULL, used INTEGER NOT NULL
      );
    `)
  }

  #q(sql: string): StatementSync {
    let s = this.#stmt.get(sql)
    if (!s) {
      s = this.#db.prepare(sql)
      this.#stmt.set(sql, s)
    }
    return s
  }

  getVerdict(ihash: string, postId: string): StoredVerdict | null {
    const row = this.#q(
      'SELECT hide, topic, reason FROM verdicts WHERE ihash = ? AND post_id = ?',
    ).get(ihash, postId)
    return row
      ? { hide: row.hide === 1, reason: String(row.reason), topic: String(row.topic) }
      : null
  }

  putVerdict(
    ihash: string,
    postId: string,
    subreddit: string,
    v: StoredVerdict,
    now = Date.now(),
  ): void {
    this.#q(
      'INSERT OR REPLACE INTO verdicts (ihash, post_id, subreddit, hide, topic, reason, ts) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(ihash, postId, subreddit.toLowerCase(), v.hide ? 1 : 0, v.topic, v.reason, now)
  }

  /** Topic labels already in use for a subreddit, most common first, so the classifier reuses them. */
  knownTopics(subreddit: string, days = 30, limit = 40, now = Date.now()): string[] {
    return this.#q(
      "SELECT topic, COUNT(*) AS c FROM verdicts WHERE subreddit = ? AND topic <> '' AND ts > ? GROUP BY topic ORDER BY c DESC, topic LIMIT ?",
    )
      .all(subreddit.toLowerCase(), now - days * DAY_MS, limit)
      .map((r) => String(r.topic))
  }

  /** The repeat decision already made for this reader and post, if any. It never changes afterwards. */
  getSeen(user: string, postId: string): { repeatHidden: boolean } | null {
    const row = this.#q('SELECT repeat_hidden FROM seen WHERE user = ? AND post_id = ?').get(
      user,
      postId,
    )
    return row ? { repeatHidden: row.repeat_hidden === 1 } : null
  }

  /** How many posts on this topic the reader has been shown inside the window. */
  countTopicShown(
    user: string,
    subreddit: string,
    topic: string,
    days: number,
    now = Date.now(),
  ): number {
    const row = this.#q(
      'SELECT COUNT(*) AS c FROM seen WHERE user = ? AND subreddit = ? AND topic = ? AND repeat_hidden = 0 AND ts > ?',
    ).get(user, subreddit.toLowerCase(), topic, now - days * DAY_MS)
    return Number(row?.c ?? 0)
  }

  recordSeen(
    user: string,
    postId: string,
    subreddit: string,
    topic: string,
    repeatHidden: boolean,
    now = Date.now(),
  ): void {
    this.#q(
      'INSERT OR IGNORE INTO seen (user, post_id, subreddit, topic, repeat_hidden, ts) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(user, postId, subreddit.toLowerCase(), topic, repeatHidden ? 1 : 0, now)
  }

  getFeedback(user: string, postId: string): Want | null {
    const row = this.#q('SELECT want FROM feedback WHERE user = ? AND post_id = ?').get(
      user,
      postId,
    )
    return row ? (row.want === 'hide' ? 'hide' : 'keep') : null
  }

  putFeedback(
    user: string,
    postId: string,
    subreddit: string,
    title: string,
    flair: string,
    want: Want,
    now = Date.now(),
  ): void {
    this.#q(
      'INSERT OR REPLACE INTO feedback (user, post_id, subreddit, title, flair, want, ts) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(user, postId, subreddit.toLowerCase(), title, flair, want, now)
  }

  /**
   * The reader's most recent corrections in a subreddit, newest first: examples for the classifier. With `everywhere`,
   * those from other subreddits fill what is left of the limit.
   */
  corrections(user: string, subreddit: string, everywhere = false, limit = 20): Correction[] {
    const sub = subreddit.toLowerCase()
    return this.#q(
      `SELECT subreddit, title, flair, want FROM feedback WHERE user = ? AND (subreddit = ? OR ?)
       ORDER BY subreddit = ? DESC, ts DESC LIMIT ?`,
    )
      .all(user, sub, everywhere ? 1 : 0, sub, limit)
      .map((r) => ({
        flair: String(r.flair),
        subreddit: String(r.subreddit),
        title: String(r.title),
        want: r.want === 'hide' ? ('hide' as const) : ('keep' as const),
      }))
  }

  hasCorrections(user: string, subreddit: string, everywhere = false): boolean {
    return (
      this.#q('SELECT 1 AS x FROM feedback WHERE user = ? AND (subreddit = ? OR ?) LIMIT 1').get(
        user,
        subreddit.toLowerCase(),
        everywhere ? 1 : 0,
      ) !== undefined
    )
  }

  addUsage(
    model: string,
    posts: number,
    inputTokens: number,
    outputTokens: number,
    now = Date.now(),
  ): void {
    this.#q(`INSERT INTO usage (day, model, calls, posts, input_tokens, output_tokens) VALUES (?, ?, 1, ?, ?, ?)
             ON CONFLICT (day, model) DO UPDATE SET calls = calls + 1, posts = posts + excluded.posts,
               input_tokens = input_tokens + excluded.input_tokens, output_tokens = output_tokens + excluded.output_tokens`).run(
      today(now),
      model,
      posts,
      inputTokens,
      outputTokens,
    )
  }

  postsClassifiedToday(now = Date.now()): number {
    const row = this.#q('SELECT COALESCE(SUM(posts), 0) AS p FROM usage WHERE day = ?').get(
      today(now),
    )
    return Number(row?.p ?? 0)
  }

  usage(days = 30, now = Date.now()): UsageRow[] {
    return this.#q(
      'SELECT day, model, calls, posts, input_tokens, output_tokens FROM usage WHERE day >= ? ORDER BY day DESC, model',
    )
      .all(today(now - (days - 1) * DAY_MS))
      .map((r) => ({
        calls: Number(r.calls),
        day: String(r.day),
        inputTokens: Number(r.input_tokens),
        model: String(r.model),
        outputTokens: Number(r.output_tokens),
        posts: Number(r.posts),
      }))
  }

  /** Adds to a reader's history. A post already in it keeps its first time and reason, so reloading a page writes nothing. */
  recordHidden(
    user: string,
    posts: { id: string; subreddit: string; title: string; reason: string }[],
    now = Date.now(),
  ): void {
    if (posts.length === 0) return
    // One transaction: a page of posts is one write to the disk, not one each.
    this.#db.exec('BEGIN')
    try {
      for (const p of posts)
        this.#q(
          'INSERT OR IGNORE INTO hidden (user, post_id, subreddit, title, reason, ts) VALUES (?, ?, ?, ?, ?, ?)',
        ).run(user, p.id, p.subreddit, p.title, p.reason, now)
      this.#db.exec('COMMIT')
    } catch (err) {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK')
      throw err
    }
  }

  /** What was hidden from a reader, newest first, and how many there are beyond the limit. */
  hidden(user: string, limit = 200, now = Date.now()): { posts: HiddenPost[]; total: number } {
    const since = now - HISTORY_DAYS * DAY_MS
    const count = this.#q('SELECT COUNT(*) AS c FROM hidden WHERE user = ? AND ts > ?').get(
      user,
      since,
    )
    const posts = this.#q(
      `SELECT h.post_id, h.subreddit, h.title, h.reason, h.ts, f.want FROM hidden h
       LEFT JOIN feedback f ON f.user = h.user AND f.post_id = h.post_id
       WHERE h.user = ? AND h.ts > ? ORDER BY h.ts DESC, h.rowid DESC LIMIT ?`,
    )
      .all(user, since, limit)
      .map((r) => ({
        broughtBack: r.want === 'keep',
        postId: String(r.post_id),
        reason: String(r.reason),
        subreddit: String(r.subreddit),
        title: String(r.title),
        ts: Number(r.ts),
      }))
    return { posts, total: Number(count?.c ?? 0) }
  }

  addKey(token: string, user: string, label: string, now = Date.now()): void {
    this.#q('INSERT INTO keys (hash, user, label, created, used) VALUES (?, ?, ?, ?, ?)').run(
      hashOf(token),
      user,
      label,
      now,
      now,
    )
  }

  /** Whose key this is, or null. Notes when it was last used, at most hourly to spare the disk. */
  keyUser(token: string, now = Date.now()): string | null {
    const row = this.#q('SELECT id, user, used FROM keys WHERE hash = ?').get(hashOf(token))
    if (!row) return null
    if (now - Number(row.used) > HOUR_MS)
      this.#q('UPDATE keys SET used = ? WHERE id = ?').run(now, Number(row.id))
    return String(row.user)
  }

  keys(user: string): KeyRow[] {
    return this.#q(
      'SELECT id, label, created, used FROM keys WHERE user = ? ORDER BY created DESC, id DESC',
    )
      .all(user)
      .map((r) => ({
        created: Number(r.created),
        id: Number(r.id),
        label: String(r.label),
        used: Number(r.used),
      }))
  }

  removeKey(user: string, id: number): boolean {
    return this.#q('DELETE FROM keys WHERE user = ? AND id = ?').run(user, id).changes > 0
  }

  /** Drops what is too old to matter. Feedback is kept: it is small and it is the reader's own input. */
  prune(now = Date.now()): void {
    this.#q('DELETE FROM verdicts WHERE ts < ?').run(now - 60 * DAY_MS)
    this.#q('DELETE FROM seen WHERE ts < ?').run(now - 60 * DAY_MS)
    this.#q('DELETE FROM hidden WHERE ts < ?').run(now - HISTORY_DAYS * DAY_MS)
    this.#q('DELETE FROM usage WHERE day < ?').run(today(now - 400 * DAY_MS))
  }

  close(): void {
    this.#stmt.clear()
    this.#db.close()
  }
}
