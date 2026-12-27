/* Runs feed.js on Reddit. Requests go through the background script, which holds the key and may reach the server. */
;(() => {
  'use strict'

  const feed = redditFilterFeed({
    // async, so that a throw from an extension that was just updated or removed is a failed request like any other.
    request: async (path, body, timeoutMs) => {
      const answer = await browser.runtime.sendMessage({
        body: body,
        path: path,
        timeoutMs: timeoutMs,
        type: 'api',
      })
      if (!answer?.ok) throw new Error(answer?.error || 'no answer')
      return answer.json
    },
  })

  function apply() {
    browser.storage.local.get(['server', 'enabled']).then(
      (s) => {
        feed.setEnabled(Boolean(s.server) && s.enabled !== false)
      },
      () => {},
    )
  }

  browser.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && (changes.server || changes.enabled)) apply()
  })
  apply()
})()
