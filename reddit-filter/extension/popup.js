'use strict'

const $ = (id) => document.getElementById(id)

const SERVER = {
  'no-permission': (s) =>
    `Firefox is not allowing access to ${s.host}. Open Settings, disconnect, and connect again.`,
  'not-connected': () => 'Not connected to a server yet. Open Settings.',
  ok: (s) => `Connected to ${s.host} as ${s.user}.`,
  'signed-out': () =>
    'This browser is no longer connected. Open Settings, disconnect, and connect again.',
  unreachable: (s) => `No answer from ${s.host}. Everything is shown unfiltered.`,
}

function classifierText(c) {
  if (!c.classifier) return 'Classifier: off, fixed rules only.'
  if (c.paused)
    return `Classifier: paused until ${new Date(c.pausedUntil).toLocaleTimeString()} (${c.pausedReason}). Rules still apply.`
  if (c.classifiedToday >= c.dailyPostLimit)
    return `Classifier: today's limit of ${c.dailyPostLimit} posts is used up. Rules still apply.`
  return `Classifier: running, ${c.classifiedToday} of ${c.dailyPostLimit} posts used today.`
}

$('enabled').addEventListener('change', () => {
  browser.storage.local.set({ enabled: $('enabled').checked })
})
$('settings').addEventListener('click', () => {
  browser.runtime.openOptionsPage().then(() => {
    window.close()
  })
})

browser.storage.local.get('enabled').then((s) => {
  $('enabled').checked = s.enabled !== false
})

browser.runtime.sendMessage({ type: 'status' }).then((s) => {
  $('server').textContent = SERVER[s.state](s)
  $('server').className = s.state === 'ok' ? '' : 'problem'
  if (s.state !== 'ok') return
  $('classifier').textContent = classifierText(s.classifier)
  $('classifier').className = s.classifier.paused ? 'problem' : 'quiet'
  $('classifier').hidden = false
})
