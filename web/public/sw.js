/* AnywhereAI Service Worker — RFC 8291/8292 Web Push receiver & notification click router. */

const DEFAULT_HASH = '#/inbox'
const MAX_TITLE_CHARS = 160
const MAX_BODY_CHARS = 500
const MAX_TAG_CHARS = 80
const SAFE_HASH_RE = /^#\/(?!\/)[^\s\x00-\x1f\x7f\\]{0,480}$/

function sanitizeHash(raw) {
  if (typeof raw !== 'string') return DEFAULT_HASH
  const trimmed = raw.trim()
  if (!SAFE_HASH_RE.test(trimmed)) return DEFAULT_HASH
  return trimmed
}

function boundText(raw, maxLen) {
  if (typeof raw !== 'string') return ''
  const s = raw.trim()
  if (s.length <= maxLen) return s
  return s.slice(0, maxLen)
}

function isAppWindowClient(client) {
  if (!client || typeof client.url !== 'string') return false
  try {
    const u = new URL(client.url)
    const scopeUrl = new URL((self.registration && self.registration.scope) || './', self.location.href)
    if (u.origin !== scopeUrl.origin) return false
    // Never target the untrusted HTML document preview sandbox iframe/tab.
    if (/\/html-sandbox\.html$/i.test(u.pathname)) return false
    return u.pathname.startsWith(scopeUrl.pathname)
  } catch {
    return false
  }
}

function rankAppClients(clientList) {
  return clientList.filter(isAppWindowClient).sort((a, b) => {
    const score = (c) => (c.focused ? 4 : 0) + (c.visibilityState === 'visible' ? 2 : 0)
    return score(b) - score(a)
  })
}

function resolveSameOriginTargetUrl(hash) {
  const safeHash = sanitizeHash(hash)
  const scope = (self.registration && self.registration.scope) || self.location.href
  const resolved = new URL('./' + safeHash, scope)
  if (resolved.origin !== self.location.origin) {
    return new URL('./' + DEFAULT_HASH, self.location.origin).href
  }
  return resolved.href
}

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting())
})

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim())
})

self.addEventListener('push', (event) => {
  let payload = { title: 'AnywhereAI', body: '', tag: 'aa-push', url: DEFAULT_HASH }
  if (event.data) {
    try {
      const parsed = event.data.json()
      if (parsed && typeof parsed === 'object') {
        const title = boundText(parsed.title, MAX_TITLE_CHARS)
        const tag = boundText(parsed.tag, MAX_TAG_CHARS)
        payload = {
          title: title || 'AnywhereAI',
          body: boundText(parsed.body, MAX_BODY_CHARS),
          tag: tag || 'aa-push',
          url: sanitizeHash(parsed.url),
        }
      } else if (typeof parsed === 'string') {
        payload.body = boundText(parsed, MAX_BODY_CHARS)
      }
    } catch {
      try {
        const text = event.data.text()
        if (text) payload.body = boundText(text, MAX_BODY_CHARS)
      } catch {
        // ignore malformed payload
      }
    }
  }

  event.waitUntil(
    Promise.allSettled([
      self.registration.showNotification(payload.title, {
        body: payload.body,
        icon: './icon.svg',
        badge: './icon.svg',
        tag: payload.tag,
        renotify: true,
        data: { url: payload.url },
      }),
      // Wake any open PWA/browser app windows (never sandbox tabs) to pull SSE deltas immediately.
      self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
        for (const client of clientList.filter(isAppWindowClient)) {
          try { client.postMessage({ type: 'aa:sync' }) } catch { /* ignore */ }
        }
      }),
    ]),
  )
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const rawUrl = event.notification && event.notification.data && event.notification.data.url
  const targetHash = sanitizeHash(rawUrl)

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (clientList) => {
      const candidates = rankAppClients(clientList)
      for (const client of candidates) {
        try {
          if ('focus' in client) await client.focus()
          client.postMessage({ type: 'aa:navigate', hash: targetHash })
          return
        } catch {
          // try next app client
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(resolveSameOriginTargetUrl(targetHash))
      }
      return undefined
    }),
  )
})

self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(
    (async () => {
      try {
        const appServerKey = event.oldSubscription && event.oldSubscription.options && event.oldSubscription.options.applicationServerKey
        if (appServerKey && self.registration && self.registration.pushManager && self.registration.pushManager.subscribe) {
          await self.registration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: appServerKey,
          })
        }
      } catch {
        // Re-subscription may require a fresh VAPID key fetch from an open window.
      }
      try {
        const clientList = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
        for (const client of clientList.filter(isAppWindowClient)) {
          try { client.postMessage({ type: 'aa:push-subscription-changed' }) } catch { /* ignore */ }
        }
      } catch {
        // best effort
      }
    })(),
  )
})
