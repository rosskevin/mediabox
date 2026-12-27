// ==UserScript==
// @name         reddit-filter
// @namespace    __RF_BASE_TEXT__
// @version      __RF_VERSION__
// @description  Hides Reddit feed posts according to rules held on your own server.
// @match        https://www.reddit.com/*
// @match        https://sh.reddit.com/*
// @grant        GM_xmlhttpRequest
// @connect      __RF_HOST__
// @run-at       document-start
// @noframes
// @updateURL    __RF_SELF__
// @downloadURL  __RF_SELF__
// ==/UserScript==

/*
 * The userscript client. The server fills in the address and key, and pastes in the feed logic it shares with the browser
 * extension (extension/feed.js); only the way requests are sent is specific to a userscript manager.
 */
;(() => {
  'use strict'

  const BASE = __RF_BASE__
  const TOKEN = __RF_TOKEN__

  function request(path, body, timeoutMs) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        anonymous: true,
        data: JSON.stringify(body),
        headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
        method: 'POST',
        onerror: () => {
          reject(new Error('network error'))
        },
        onload: (r) => {
          if (r.status < 200 || r.status >= 300) return reject(new Error(`HTTP ${r.status}`))
          try {
            resolve(JSON.parse(r.responseText))
          } catch (err) {
            reject(err)
          }
        },
        ontimeout: () => {
          reject(new Error('timeout'))
        },
        timeout: timeoutMs,
        url: BASE + path,
      })
    })
  }

  __RF_FEED__

  redditFilterFeed({ request: request }).setEnabled(true)
})()
