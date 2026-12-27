import { readFileSync, statSync } from 'node:fs'

export interface UserscriptValues {
  /** Public origin of this service, e.g. https://reddit-filter.example.com (no trailing slash). */
  baseUrl: string
  token: string
}

/**
 * A version that rises whenever the script changes, so userscript managers pick up an edit made
 * on the server without anyone bumping a number: 1.<yyyymmdd>.<hhmmss of the file's last change, UTC>.
 */
export function versionFor(mtimeMs: number): string {
  const d = new Date(mtimeMs)
  const pad = (n: number) => String(n).padStart(2, '0')
  const date = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`
  const time = d.getUTCHours() * 10000 + d.getUTCMinutes() * 100 + d.getUTCSeconds()
  return `1.${date}.${time}`
}

export function renderUserscript(
  template: string,
  feed: string,
  version: string,
  values: UserscriptValues,
): string {
  const base = values.baseUrl.replace(/\/+$/, '')
  const self = `${base}/u/${values.token}/reddit-filter.user.js`
  return template
    .replace('__RF_FEED__', () => feed.trim())
    .replaceAll('__RF_BASE_TEXT__', base)
    .replaceAll('__RF_VERSION__', version)
    .replaceAll('__RF_HOST__', new URL(base).host)
    .replaceAll('__RF_SELF__', self)
    .replaceAll('__RF_BASE__', JSON.stringify(base))
    .replaceAll('__RF_TOKEN__', JSON.stringify(values.token))
}

export interface UserscriptPaths {
  template: string
  /** The feed logic shared with the extension. */
  feed: string
}

/** Reads both files from disk on each request, so an edited script is served without a restart. */
export function loadUserscript(paths: UserscriptPaths, values: UserscriptValues): string {
  const changed = Math.max(statSync(paths.template).mtimeMs, statSync(paths.feed).mtimeMs)
  return renderUserscript(
    readFileSync(paths.template, 'utf8'),
    readFileSync(paths.feed, 'utf8'),
    versionFor(changed),
    values,
  )
}
