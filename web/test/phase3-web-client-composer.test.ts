import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')

async function loadTs<T = Record<string, unknown>>(relFromWebRoot: string): Promise<T> {
  const entry = resolve(webRoot, relFromWebRoot)
  const out = await build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    define: { 'import.meta.env': '{}', 'process.env.NODE_ENV': '"production"' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<T>
}

test('ANW-KI-03 [Part 2]: HubClient.raw() never auto-retries E_OUTCOME_UNKNOWN on 502/503/504 for idempotent writes', async () => {
  const { HubClient, isRetryableIdempotentWriteResponse } = await loadTs<typeof import('../src/lib/api/client.ts')>(
    'src/lib/api/client.ts',
  )

  assert.equal(isRetryableIdempotentWriteResponse(502, 'E_OUTCOME_UNKNOWN'), false)
  assert.equal(isRetryableIdempotentWriteResponse(503, 'E_OUTCOME_UNKNOWN'), false)
  assert.equal(isRetryableIdempotentWriteResponse(504, 'E_OUTCOME_UNKNOWN'), false)

  for (const mode of [true, 'safe_status_only'] as const) {
    for (const status of [502, 503, 504] as const) {
      for (const body of [
        { error: { code: 'E_OUTCOME_UNKNOWN', message: 'connection lost' } },
        { ok: false, code: 'E_OUTCOME_UNKNOWN', message: 'connection lost' },
      ]) {
        let calls = 0
        const client = new HubClient({
          hub: () => ({ url: 'http://hub.test', token: 'tok' }),
          sleep: async () => {},
          fetch: (async () => {
            calls++
            return new Response(JSON.stringify(body), { status })
          }) as typeof fetch,
        })

        await assert.rejects(
          client.post('/api/v1/sessions/s1/messages', { text: 'hi', clientMessageId: 'cm_1' }, { idempotentRetry: mode, retries: 2 }),
          (e: unknown) => (e as { code?: string })?.code === 'E_OUTCOME_UNKNOWN',
        )
        assert.equal(calls, 1, `E_OUTCOME_UNKNOWN (status=${status}, mode=${String(mode)}) must never auto-retry`)
      }
    }
  }
})

test('ANW-KI-03 [Part 2]: HubClient.raw() excludes all non-retryable protocol codes, unknown codes, E_INTERNAL, and E_APPROVAL_REQUIRED on idempotent writes', async () => {
  const { HubClient, isRetryableIdempotentWriteResponse } = await loadTs<typeof import('../src/lib/api/client.ts')>(
    'src/lib/api/client.ts',
  )
  const { ERROR_CODES, isRetryable } = await loadTs<typeof import('../../packages/protocol/src/errors.ts')>(
    '../packages/protocol/src/errors.ts',
  )

  for (const code of ERROR_CODES) {
    if (!isRetryable(code)) {
      for (const status of [502, 503, 504] as const) {
        assert.equal(
          isRetryableIdempotentWriteResponse(status, code),
          false,
          `non-retryable protocol code ${code} on HTTP ${status} must not retry idempotent writes`,
        )
      }
    }
  }

  for (const code of ['E_SUBAGENT_UNAVAILABLE', 'E_BROWSER_UNAVAILABLE', 'E_CONFLICT', 'E_VALIDATION', 'E_APPROVAL_REQUIRED', 'E_INTERNAL', 'E_UNKNOWN_FUTURE_CODE']) {
    for (const mode of [true, 'safe_status_only'] as const) {
      let calls = 0
      const client = new HubClient({
        hub: () => ({ url: 'http://hub.test', token: 'tok' }),
        sleep: async () => {},
        fetch: (async () => {
          calls++
          return new Response(JSON.stringify({ error: { code, message: 'fail' } }), { status: 503 })
        }) as typeof fetch,
      })

      await assert.rejects(
        client.post('/api/v1/sessions', { agentId: 'a1' }, { idempotentRetry: mode, retries: 2 }),
        (e: unknown) => (e as { code?: string })?.code === code,
      )
      assert.equal(calls, 1, `${code} (mode=${String(mode)}) must not auto-retry`)
    }
  }
})

test('ANW-KI-03 [Part 2]: HubClient.raw() still retries bare gateway 502/503/504 and retryable upstream codes on idempotent writes, respecting safe_status_only for transport errors', async () => {
  const { HubClient } = await loadTs<typeof import('../src/lib/api/client.ts')>('src/lib/api/client.ts')

  // 1) Bare reverse-proxy 502/503/504 (non-JSON body, no protocol error code) retries for both modes
  for (const mode of [true, 'safe_status_only'] as const) {
    for (const status of [502, 503, 504] as const) {
      let calls = 0
      const client = new HubClient({
        hub: () => ({ url: 'http://hub.test', token: 'tok' }),
        sleep: async () => {},
        fetch: (async () => {
          calls++
          if (calls === 1) return new Response('<html>Bad Gateway</html>', { status })
          return new Response(JSON.stringify({ ok: true }), { status: 200 })
        }) as typeof fetch,
      })
      const out = await client.post<{ ok: boolean }>('/api/v1/sessions/s1/messages', { clientMessageId: 'cm_2' }, { idempotentRetry: mode, retries: 2 })
      assert.equal(out.ok, true)
      assert.equal(calls, 2, `bare gateway ${status} (mode=${String(mode)}) should retry once`)
    }
  }

  // 2) Explicitly retryable upstream protocol codes (E_DEVICE_OFFLINE, E_AGENT_UNAVAILABLE, E_TIMEOUT) retry
  for (const [status, code] of [[503, 'E_DEVICE_OFFLINE'], [503, 'E_AGENT_UNAVAILABLE'], [504, 'E_TIMEOUT']] as const) {
    let calls = 0
    const client = new HubClient({
      hub: () => ({ url: 'http://hub.test', token: 'tok' }),
      sleep: async () => {},
      fetch: (async () => {
        calls++
        if (calls === 1) return new Response(JSON.stringify({ error: { code, message: 'transient' } }), { status })
        return new Response(JSON.stringify({ landed: 'prompt' }), { status: 200 })
      }) as typeof fetch,
    })
    const out = await client.post<{ landed: string }>('/api/v1/sessions/s1/messages', { clientMessageId: 'cm_3' }, { idempotentRetry: 'safe_status_only', retries: 2 })
    assert.equal(out.landed, 'prompt')
    assert.equal(calls, 2, `${status}/${code} should retry once on idempotent write`)
  }

  // 3) Transport drop: safe_status_only fails fast as E_OUTCOME_UNKNOWN; idempotentRetry: true retries
  let safeCalls = 0
  const safeClient = new HubClient({
    hub: () => ({ url: 'http://hub.test', token: 'tok' }),
    sleep: async () => {},
    fetch: (async () => { safeCalls++; throw new TypeError('socket hang up') }) as typeof fetch,
  })
  await assert.rejects(
    safeClient.post('/api/v1/sessions', {}, { idempotentRetry: 'safe_status_only', retries: 2 }),
    (e: unknown) => (e as { code?: string })?.code === 'E_OUTCOME_UNKNOWN',
  )
  assert.equal(safeCalls, 1, 'safe_status_only must not retry transport drops')

  let retryCalls = 0
  const retryClient = new HubClient({
    hub: () => ({ url: 'http://hub.test', token: 'tok' }),
    sleep: async () => {},
    fetch: (async () => {
      retryCalls++
      if (retryCalls === 1) throw new TypeError('socket hang up')
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as typeof fetch,
  })
  const ok = await retryClient.post<{ ok: boolean }>('/api/v1/sessions/s1/messages', { clientMessageId: 'cm_4' }, { idempotentRetry: true, retries: 2 })
  assert.equal(ok.ok, true)
  assert.equal(retryCalls, 2)
})

test('CUX-07 [Composer]: shouldSubmitOnEnterKey integrates ui/ime createImeGuard with 60ms Safari post-compositionend grace window', async () => {
  const { shouldSubmitOnEnterKey } = await loadTs<typeof import('../src/features/chat/composerKeys.ts')>(
    'src/features/chat/composerKeys.ts',
  )
  const { createImeGuard, DEFAULT_IME_GRACE_MS } = await loadTs<typeof import('../src/ui/ime.ts')>(
    'src/ui/ime.ts',
  )

  assert.equal(DEFAULT_IME_GRACE_MS, 60)

  let now = 1_000
  const guard = createImeGuard({ now: () => now })
  const enter = { key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, isComposing: false, keyCode: 13 }
  const cmdEnter = { ...enter, metaKey: true }

  // Normal state: desktop Enter and mobile Cmd+Enter submit
  assert.equal(shouldSubmitOnEnterKey(enter, false, guard), true)
  assert.equal(shouldSubmitOnEnterKey(cmdEnter, true, guard), true)

  // Active IME composition blocks both desktop Enter and mobile Cmd+Enter
  guard.onCompositionStart({ isConnected: true })
  assert.equal(shouldSubmitOnEnterKey(enter, false, guard), false)
  assert.equal(shouldSubmitOnEnterKey(cmdEnter, true, guard), false)

  // macOS Safari/WebKit race: compositionend fires right before confirming Enter (0ms..60ms)
  guard.onCompositionEnd()
  assert.equal(shouldSubmitOnEnterKey(enter, false, guard), false, '0ms after compositionend must be blocked')
  assert.equal(shouldSubmitOnEnterKey(cmdEnter, true, guard), false, '0ms after compositionend Cmd+Enter must be blocked')

  now = 1_040
  assert.equal(shouldSubmitOnEnterKey(enter, false, guard), false, '40ms after compositionend must still be blocked')
  assert.equal(shouldSubmitOnEnterKey(cmdEnter, true, guard), false, '40ms after compositionend Cmd+Enter must still be blocked')

  now = 1_060
  assert.equal(shouldSubmitOnEnterKey(enter, false, guard), false, '60ms boundary must still be blocked')

  // Past 60ms grace window: normal Enter submits again
  now = 1_061
  assert.equal(shouldSubmitOnEnterKey(enter, false, guard), true, '61ms after compositionend should submit')
  assert.equal(shouldSubmitOnEnterKey(cmdEnter, true, guard), true, '61ms after compositionend Cmd+Enter should submit')

  // Blur reset clears an active composition immediately
  guard.onCompositionStart({ isConnected: true })
  assert.equal(shouldSubmitOnEnterKey(enter, false, guard), false)
  guard.reset()
  assert.equal(shouldSubmitOnEnterKey(enter, false, guard), true)

  // Direct IME signals without guard still block submission
  assert.equal(shouldSubmitOnEnterKey({ ...enter, nativeEvent: { isComposing: true } }, false), false)
  assert.equal(shouldSubmitOnEnterKey({ ...enter, nativeEvent: { keyCode: 229 } }, false), false)
  assert.equal(shouldSubmitOnEnterKey({ ...enter, key: 'Process' }, false), false)
  assert.equal(shouldSubmitOnEnterKey({ ...enter, imeActive: true }, false), false)
})

test('CUX-07 [Composer]: Composer.tsx wires ui/ime createImeGuard + isImeEvent while preserving resolveSlashTabCompletion and non-disabled textarea', () => {
  const src = readFileSync(resolve(webRoot, 'src/features/chat/Composer.tsx'), 'utf8')

  assert.match(src, /import\s*\{[^}]*\bcreateImeGuard\b[^}]*\bisImeEvent\b[^}]*\}\s*from\s*'\.\.\/\.\.\/ui\/ime'/, 'Composer.tsx must import createImeGuard and isImeEvent from ui/ime')
  assert.match(src, /const\s+imeRef\s*=\s*useRef<ImeGuard>\(createImeGuard\(\)\)/, 'Composer.tsx must instantiate a per-textarea createImeGuard ref')
  assert.match(src, /onCompositionStart=\{\(e\)\s*=>\s*imeRef\.current\.onCompositionStart\(e\.currentTarget\)\}/, 'Composer textarea must wire onCompositionStart')
  assert.match(src, /onCompositionEnd=\{\([^)]*\)\s*=>\s*(?:\{\s*)?imeRef\.current\.onCompositionEnd\(\)/, 'Composer textarea must wire onCompositionEnd')
  assert.match(src, /onBlur=\{\(\)\s*=>\s*\{\s*imeRef\.current\.reset\(\);\s*flushDraftNow\(\)\s*\}\}/, 'Composer textarea onBlur must reset IME guard and flush draft')
  assert.match(src, /if\s*\(isImeEvent\(e\)\s*\|\|\s*imeRef\.current\.shouldIgnore\(e\)\)\s*return/, 'Composer onKeyDown must guard against IME events and Safari compositionend grace window')
  assert.match(src, /shouldSubmitOnEnterKey\([\s\S]*?imeRef\.current\)/, 'Composer must pass imeRef.current into shouldSubmitOnEnterKey')
  assert.match(src, /resolveSlashTabCompletion\(chosen\)/, 'Composer must preserve fe6a3da resolveSlashTabCompletion on Tab')

  const textareaMatch = src.match(/<textarea\b[^>]*className="chat-input"[^>]*>/)
  assert.ok(textareaMatch, 'Composer must render textarea.chat-input')
  assert.ok(!/\bdisabled\s*=/.test(textareaMatch[0]!), 'Composer textarea must never be disabled')
})
