/* AnywhereAI Service Worker — RFC 8291/8292 Web Push receiver & notification click router. */

self.addEventListener('install', () => {
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim())
})

self.addEventListener('push', (event) => {
  let payload = { title: 'AnywhereAI', body: '', tag: 'aa-push', url: '#/inbox' }
  if (event.data) {
    try {
      const parsed = event.data.json()
      if (parsed && typeof parsed === 'object') {
        payload = {
          title: typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title : 'AnywhereAI',
          body: typeof parsed.body === 'string' ? parsed.body : '',
          tag: typeof parsed.tag === 'string' && parsed.tag ? parsed.tag : 'aa-push',
          url: typeof parsed.url === 'string' && parsed.url.startsWith('#') ? parsed.url : '#/inbox',
        }
      }
    } catch {
      try {
        const text = event.data.text()
        if (text) payload.body = text
      } catch {
        // ignore malformed payload
      }
    }
  }

  event.waitUntil(
    Promise.all([
      self.registration.showNotification(payload.title, {
        body: payload.body,
        icon: './icon.svg',
        badge: './icon.svg',
        tag: payload.tag,
        renotify: true,
        data: { url: payload.url },
      }),
      // Wake any open PWA/browser windows to immediately pull SSE deltas when a background push arrives.
      self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
        for (const client of clientList) {
          try { client.postMessage({ type: 'aa:sync' }) } catch { /* ignore */ }
        }
      }).catch(() => undefined),
    ]),
  )
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const rawUrl = event.notification && event.notification.data && event.notification.data.url
  const targetHash = typeof rawUrl === 'string' && rawUrl.startsWith('#') ? rawUrl : '#/inbox'

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (clientList) => {
      for (const client of clientList) {
        try {
          if ('focus' in client) await client.focus()
          client.postMessage({ type: 'aa:navigate', hash: targetHash })
          return
        } catch {
          // try next client
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow('./' + targetHash)
      }
      return undefined
    }),
  )
})
