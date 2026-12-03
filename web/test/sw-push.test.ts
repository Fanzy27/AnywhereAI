/**
 * Regression & adversarial tests for `web/public/sw.js`:
 *  - Lifecycle (`install` waitUntil skipWaiting, `activate` waitUntil clients.claim)
 *  - No `fetch` interception that could break API/SSE streams or cache authenticated responses
 *  - Push payload parsing: valid JSON, malformed JSON -> plain text fallback, JSON string fallback,
 *    missing/whitespace title/body/tag, long text truncation, icon/badge paths
 *  - `notificationclick`: closes notification, strict same-origin hash sanitization (blocks external URLs,
 *    `javascript:`, `#javascript:`, `#//evil.com`, control chars, backslashes), skips `html-sandbox.html`
 *    and prefers visible/focused app clients, falls back to same-origin `clients.openWindow`
 *  - `pushsubscriptionchange`: attempts resubscribe when applicationServerKey available & notifies app windows
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const swSource = readFileSync(resolve(here, '..', 'public', 'sw.js'), 'utf8')

interface MockWindowClient {
  id: string
  url: string
  focused?: boolean
  visibilityState?: 'visible' | 'hidden'
  focusCalls: number
  failFocus?: boolean
  messages: unknown[]
  focus: () => Promise<MockWindowClient>
  postMessage: (msg: unknown) => void
}

function makeClient(opts: {
  id: string
  url: string
  focused?: boolean
  visibilityState?: 'visible' | 'hidden'
  failFocus?: boolean
}): MockWindowClient {
  const c: MockWindowClient = {
    id: opts.id,
    url: opts.url,
    focused: opts.focused ?? false,
    visibilityState: opts.visibilityState ?? 'hidden',
    focusCalls: 0,
    failFocus: opts.failFocus,
    messages: [],
    async focus() {
      c.focusCalls++
      if (c.failFocus) throw new Error('focus blocked')
      return c
    },
    postMessage(msg: unknown) {
      // Simulate real structuredClone across SW -> Window realms
      c.messages.push(JSON.parse(JSON.stringify(msg)))
    },
  }
  return c
}

function loadSw(opts: {
  scope?: string
  clients?: MockWindowClient[]
  subscribeImpl?: (o: unknown) => Promise<unknown>
} = {}) {
  const scope = opts.scope ?? 'https://app.example.com/'
  const origin = new URL(scope).origin
  const listeners = new Map<string, Array<(ev: any) => void>>()
  const shownNotifications: Array<{ title: string; options: any }> = []
  const openedWindows: string[] = []
  let skipWaitingCalled = 0
  let claimCalled = 0
  const subscribeCalls: unknown[] = []

  const clientList = opts.clients ?? []

  const selfObj: any = {
    location: new URL(`${scope}sw.js`),
    addEventListener(type: string, fn: (ev: any) => void) {
      const arr = listeners.get(type) ?? []
      arr.push(fn)
      listeners.set(type, arr)
    },
    skipWaiting() {
      skipWaitingCalled++
      return Promise.resolve()
    },
    registration: {
      scope,
      showNotification(title: string, options: any) {
        shownNotifications.push({ title, options })
        return Promise.resolve()
      },
      pushManager: {
        async subscribe(o: unknown) {
          subscribeCalls.push(o)
          if (opts.subscribeImpl) return opts.subscribeImpl(o)
          return { endpoint: 'https://fcm.googleapis.com/fcm/send/rotated' }
        },
      },
    },
    clients: {
      claim() {
        claimCalled++
        return Promise.resolve()
      },
      async matchAll() {
        return [...clientList]
      },
      async openWindow(url: string) {
        openedWindows.push(url)
        return makeClient({ id: 'opened', url: new URL(url, scope).href, focused: true, visibilityState: 'visible' })
      },
    },
  }

  const sandbox = {
    self: selfObj,
    URL,
    Promise,
    console,
  }
  vm.runInNewContext(swSource, sandbox, { filename: 'sw.js' })

  async function dispatch(type: string, event: Record<string, any> = {}) {
    const waited: Promise<unknown>[] = []
    const ev = {
      ...event,
      waitUntil(p: Promise<unknown>) {
        waited.push(Promise.resolve(p))
      },
    }
    for (const fn of listeners.get(type) ?? []) {
      fn(ev)
    }
    await Promise.all(waited)
    return { waitedCount: waited.length }
  }

  return {
    origin,
    scope,
    listeners,
    shownNotifications,
    openedWindows,
    subscribeCalls,
    get skipWaitingCalled() { return skipWaitingCalled },
    get claimCalled() { return claimCalled },
    dispatch,
  }
}

test('sw.js lifecycle: install awaits skipWaiting, activate awaits clients.claim, and no fetch handler intercepts API/SSE', async () => {
  const sw = loadSw()
  assert.equal(sw.listeners.has('fetch'), false, 'push-only SW must not register a fetch handler that could break API/SSE or cache auth')

  const inst = await sw.dispatch('install')
  assert.equal(sw.skipWaitingCalled, 1)
  assert.equal(inst.waitedCount, 1, 'install handler must pass skipWaiting() promise to event.waitUntil')

  const act = await sw.dispatch('activate')
  assert.equal(sw.claimCalled, 1)
  assert.equal(act.waitedCount, 1)
})

test('sw.js push payload parsing: malformed JSON fallback, JSON string fallback, whitespace/long fields, and URL sanitization', async () => {
  const appClient = makeClient({ id: 'app-1', url: 'https://app.example.com/#/today', visibilityState: 'visible' })
  const sandboxClient = makeClient({ id: 'sb-1', url: 'https://app.example.com/html-sandbox.html?sid=1', visibilityState: 'visible' })
  const sw = loadSw({ clients: [sandboxClient, appClient] })

  // 1. Malformed JSON -> plain text fallback
  await sw.dispatch('push', {
    data: {
      json() { throw new SyntaxError('Unexpected token') },
      text() { return 'Plain text push body' },
    },
  })
  assert.equal(sw.shownNotifications.length, 1)
  assert.equal(sw.shownNotifications[0]!.title, 'AnywhereAI')
  assert.equal(sw.shownNotifications[0]!.options.body, 'Plain text push body')
  assert.equal(sw.shownNotifications[0]!.options.tag, 'aa-push')
  assert.equal(sw.shownNotifications[0]!.options.data.url, '#/inbox')
  assert.equal(sw.shownNotifications[0]!.options.icon, './icon.svg')
  assert.equal(sw.shownNotifications[0]!.options.badge, './icon.svg')
  // aa:sync must reach the real app window and NEVER be posted into html-sandbox.html
  assert.deepEqual(appClient.messages, [{ type: 'aa:sync' }])
  assert.deepEqual(sandboxClient.messages, [], 'html-sandbox.html must never receive aa:sync messages')

  // 2. JSON string primitive -> used as body
  await sw.dispatch('push', {
    data: {
      json() { return 'String JSON body' },
      text() { return '"String JSON body"' },
    },
  })
  assert.equal(sw.shownNotifications[1]!.options.body, 'String JSON body')

  // 3. Long fields, whitespace-only tag, malicious URLs sanitized to #/inbox
  const dangerousUrls = [
    'https://evil.com/phish',
    'javascript:alert(1)',
    '#javascript:alert(1)',
    '#//evil.com/phish',
    '#https://evil.com',
    '#',
    '#/inbox\r\nX-Injected: 1',
    '#/inbox\\..\\evil',
    '#/inbox?a=1 b=2',
  ]
  for (const badUrl of dangerousUrls) {
    await sw.dispatch('push', {
      data: {
        json() {
          return {
            title: 'T'.repeat(500),
            body: 'B'.repeat(2000),
            tag: '   ',
            url: badUrl,
          }
        },
        text() { return '' },
      },
    })
    const n = sw.shownNotifications[sw.shownNotifications.length - 1]!
    assert.ok(n.title.length <= 200, 'title must be bounded')
    assert.ok(n.options.body.length <= 600, 'body must be bounded')
    assert.equal(n.options.tag, 'aa-push', 'whitespace-only tag must fall back to aa-push')
    assert.equal(n.options.data.url, '#/inbox', `unsafe URL must be sanitized: ${JSON.stringify(badUrl)}`)
  }

  // 4. Valid deep hash route preserved
  await sw.dispatch('push', {
    data: {
      json() { return { title: 'Approval', body: 'Need OK', tag: 'req:1', url: '#/chat/ses_123' } },
      text() { return '' },
    },
  })
  const validNotif = sw.shownNotifications[sw.shownNotifications.length - 1]!
  assert.equal(validNotif.options.data.url, '#/chat/ses_123')
  assert.equal(validNotif.options.tag, 'req:1')
})

test('sw.js notificationclick: closes notification, skips html-sandbox.html, prefers visible/focused app client, sanitizes URL, falls back to openWindow', async () => {
  // Case A: sandbox client is first, hidden app client second, visible app client third -> must pick visible app client!
  const sandboxClient = makeClient({ id: 'sb', url: 'https://app.example.com/html-sandbox.html?sid=x', focused: true, visibilityState: 'visible' })
  const hiddenApp = makeClient({ id: 'app-hidden', url: 'https://app.example.com/#/today', focused: false, visibilityState: 'hidden' })
  const visibleApp = makeClient({ id: 'app-vis', url: 'https://app.example.com/#/docs/a', focused: true, visibilityState: 'visible' })
  const swA = loadSw({ clients: [sandboxClient, hiddenApp, visibleApp] })

  let closed = 0
  await swA.dispatch('notificationclick', {
    notification: {
      close() { closed++ },
      data: { url: '#/chat/ses_99' },
    },
  })
  assert.equal(closed, 1, 'notification.close() must always be called')
  assert.equal(sandboxClient.focusCalls, 0, 'must never focus html-sandbox.html')
  assert.equal(sandboxClient.messages.length, 0)
  assert.equal(visibleApp.focusCalls, 1, 'should prefer visible/focused app client')
  assert.deepEqual(visibleApp.messages, [{ type: 'aa:navigate', hash: '#/chat/ses_99' }])
  assert.equal(hiddenApp.focusCalls, 0)
  assert.equal(swA.openedWindows.length, 0)

  // Case B: ONLY html-sandbox.html is open -> must NOT post to sandbox; must openWindow with same-origin app URL!
  const onlySandbox = makeClient({ id: 'sb-only', url: 'https://app.example.com/html-sandbox.html?sid=y', visibilityState: 'visible' })
  const swB = loadSw({ scope: 'https://app.example.com/sub/', clients: [onlySandbox] })
  await swB.dispatch('notificationclick', {
    notification: {
      close() {},
      data: { url: 'https://evil.com/steal' },
    },
  })
  assert.equal(onlySandbox.messages.length, 0)
  assert.equal(swB.openedWindows.length, 1)
  assert.equal(swB.openedWindows[0], 'https://app.example.com/sub/#/inbox', 'openWindow must stay same-origin with sanitized hash')

  // Case C: Poisoned notification.data.url with #javascript: or #//evil.com sanitized on click too
  const appC = makeClient({ id: 'app-c', url: 'https://app.example.com/#/today', visibilityState: 'visible' })
  const swC = loadSw({ clients: [appC] })
  for (const poisoned of ['#javascript:alert(1)', '#//evil.com', 'javascript:alert(1)', '#/bad\nline']) {
    appC.messages.length = 0
    await swC.dispatch('notificationclick', {
      notification: { close() {}, data: { url: poisoned } },
    })
    assert.deepEqual(appC.messages, [{ type: 'aa:navigate', hash: '#/inbox' }], `click must sanitize ${JSON.stringify(poisoned)}`)
  }
})

test('sw.js pushsubscriptionchange: resubscribes with previous applicationServerKey and notifies app windows', async () => {
  const appClient = makeClient({ id: 'app-1', url: 'https://app.example.com/#/settings/notifications', visibilityState: 'visible' })
  const sandboxClient = makeClient({ id: 'sb-1', url: 'https://app.example.com/html-sandbox.html', visibilityState: 'visible' })
  const sw = loadSw({ clients: [sandboxClient, appClient] })

  const appServerKey = new Uint8Array(65).fill(7)
  await sw.dispatch('pushsubscriptionchange', {
    oldSubscription: { options: { applicationServerKey: appServerKey } },
  })
  assert.equal(sw.subscribeCalls.length, 1, 'should re-subscribe using old applicationServerKey')
  assert.deepEqual(appClient.messages, [{ type: 'aa:push-subscription-changed' }])
  assert.deepEqual(sandboxClient.messages, [])
})
