/** One feed post as the userscript reports it. Every field is page content: treat it as untrusted. */
export interface PostIn {
  /** Reddit fullname, e.g. `t3_1abcde`. */
  id: string
  /** Subreddit name without the `r/` prefix, original case. */
  subreddit: string
  title: string
  /** Link host (`irishstar.com`) or `self.<subreddit>` for text posts. Lower case. */
  domain: string
  flair: string
  author: string
  /** Reddit's post type: text, link, image, video, gallery... */
  type: string
  score: number | null
  comments: number | null
}

/** What the userscript is told to do with one post. */
export interface Verdict {
  hide: boolean
  /** Short human-readable cause, shown in the userscript's review mode. */
  reason?: string
}

export type Want = 'hide' | 'keep'

const ID_RE = /^t3_[a-z0-9]{1,16}$/i
const SUBREDDIT_RE = /^[A-Za-z0-9_]{1,40}$/

const str = (v: unknown, max: number): string =>
  typeof v === 'string' ? v.trim().slice(0, max) : ''
const num = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : null

/**
 * Validates and bounds one post from a request body. Returns null for anything malformed, so a bad
 * entry is skipped (and therefore shown) rather than failing the whole batch.
 */
export function parsePost(raw: unknown): PostIn | null {
  if (typeof raw !== 'object' || raw === null) return null
  const r = raw as Record<string, unknown>
  const id = str(r.id, 20)
  const subreddit = str(r.subreddit, 40)
  const title = str(r.title, 400)
  if (!ID_RE.test(id) || !SUBREDDIT_RE.test(subreddit) || title === '') return null
  return {
    author: str(r.author, 40),
    comments: num(r.comments),
    domain: str(r.domain, 100).toLowerCase(),
    flair: str(r.flair, 100),
    id: id.toLowerCase(),
    score: num(r.score),
    subreddit,
    title,
    type: str(r.type, 20).toLowerCase(),
  }
}
