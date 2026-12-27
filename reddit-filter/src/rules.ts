import type { RuleSet, UserConfig } from './config.ts'
import type { PostIn } from './types.ts'

export interface RuleMatch {
  /** keep = an exception: always show, and do not ask the classifier. */
  action: 'hide' | 'keep'
  reason: string
}

function firstMatch(rules: RuleSet, post: PostIn): string | null {
  for (const m of rules.subreddits) if (m.test(post.subreddit)) return `subreddit ${m.source}`
  if (post.domain)
    for (const m of rules.domains) if (m.test(post.domain)) return `domain ${m.source}`
  for (const m of rules.titles) if (m.test(post.title)) return `title ${m.source}`
  if (post.flair) for (const m of rules.flairs) if (m.test(post.flair)) return `flair ${m.source}`
  if (post.author)
    for (const m of rules.authors) if (m.test(post.author)) return `author ${m.source}`
  return null
}

/**
 * The fixed rules: instant, free, and applied before anything goes to the classifier.
 * Exceptions ("keep") are checked first and win. Returns null when no rule has an opinion, which
 * leaves the decision to the next stage.
 */
export function evaluateRules(post: PostIn, user: UserConfig): RuleMatch | null {
  const sub = user.subreddits.get(post.subreddit.toLowerCase())

  const kept = firstMatch(user.keep, post) ?? (sub ? firstMatch(sub.keep, post) : null)
  if (kept) return { action: 'keep', reason: `keep: ${kept}` }

  const hidden = firstMatch(user.hide, post)
  if (hidden) return { action: 'hide', reason: hidden }
  const scoped = sub ? firstMatch(sub.hide, post) : null
  return scoped ? { action: 'hide', reason: `r/${post.subreddit} ${scoped}` } : null
}
