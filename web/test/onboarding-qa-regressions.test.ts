import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { build } from 'esbuild'
import zhLive from '../src/i18n/zh/live.ts'
import enLive from '../src/i18n/en/live.ts'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')

const loadTs = async <T = Record<string, unknown>>(rel: string): Promise<T> => {
  const entry = resolve(here, rel)
  const out = await build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<T>
}

test('parseConnectionCode handles real-world copy-pasted formats (Chinese quotes, backticks, fullwidth pipe, spaces, zero-width chars, labeled multiline) and rejects malformed URLs', async () => {
  const join = await loadTs<typeof import('../src/lib/api/join.ts')>('../src/lib/api/join.ts')

  // Wrapped in Chinese quotes / corner brackets / ASCII quotes / backticks / angle brackets
  const wrappedInputs = [
    '“https://hub.example.com|ABCD-1234”',
    '「https://hub.example.com|ABCD-1234」',
    '『https://hub.example.com|ABCD-1234』',
    '"https://hub.example.com|ABCD-1234"',
    "'https://hub.example.com|ABCD-1234'",
    '`https://hub.example.com|ABCD-1234`',
    '<https://hub.example.com|ABCD-1234>',
    'https://hub.example.com｜ABCD-1234',
    '  https://hub.example.com | abcd-1234。 ',
    'https://hub.example.com|\u200BABCD-1234\uFEFF',
    'https://hub.example.com ABCD-1234',
    '“anywhereai://connect?url=https%3A%2F%2Fhub.example.com&code=ABCD-1234”',
    '`anywhereai://connect?url=https%3A%2F%2Fhub.example.com&code=ABCD-1234`',
    '服务器地址：https://hub.example.com\r\n电脑连接码：ABCD-1234',
    'URL: https://hub.example.com\nCode: abcd-1234',
    '- **电脑连接码**：`https://hub.example.com|ABCD-1234`',
  ]
  for (const raw of wrappedInputs) {
    assert.deepEqual(
      join.parseConnectionCode(raw),
      { url: 'https://hub.example.com', code: 'ABCD-1234' },
      `Failed to parse real-world input: ${JSON.stringify(raw)}`,
    )
  }

  // HTTP with explicit port works too
  assert.deepEqual(
    join.parseConnectionCode('http://10.20.30.40:8787｜WXYZ-9876'),
    { url: 'http://10.20.30.40:8787', code: 'WXYZ-9876' },
  )

  // Malformed / unsafe inputs MUST still be rejected
  const invalidInputs = [
    '',
    '   ',
    'not a code at all',
    'ftp://hub.example.com|ABCD-1234',
    'https://user:pass@hub.example.com|ABCD-1234',
    'https://hub.example.com|AB',
    'https://hub.example.com|BAD CODE!',
    'anywhereai://connect?url=javascript:alert(1)&code=ABCD-1234',
  ]
  for (const bad of invalidInputs) {
    assert.equal(join.parseConnectionCode(bad), null, `Must reject invalid input: ${JSON.stringify(bad)}`)
  }
})

test('Onboarding/Server/QuickApiModal error codes resolve to localized messages (never generic E_* fallback)', async () => {
  const { errText } = await loadTs<typeof import('../src/features/live/errors.ts')>('../src/features/live/errors.ts')
  const makeT = (dict: Record<string, string>) => (k: string, p?: Record<string, string | number>) => {
    let s = dict[k] ?? k
    if (p) for (const [pk, pv] of Object.entries(p)) s = s.split(`{${pk}}`).join(String(pv))
    return s
  }
  const tZh = makeT(zhLive)
  const tEn = makeT(enLive)

  for (const code of ['E_HTTPS_REQUIRED', 'E_CONNECTION_FAILED', 'E_MODEL_CONNECTION', 'E_SETUP_FAILED', 'E_BUSY'] as const) {
    const zhMsg = errText(tZh, code)
    const enMsg = errText(tEn, code)
    assert.ok(!zhMsg.includes(code), `zh errText(${code}) fell back to raw code: ${zhMsg}`)
    assert.ok(!enMsg.includes(code), `en errText(${code}) fell back to raw code: ${enMsg}`)
    assert.notEqual(zhMsg, enMsg)
  }
})

test('Desktop Onboarding & Server connect/modal invariants: no loopback fallback, no code->manual fallthrough, IME guards, and clean modal state', () => {
  const onbSrc = readFileSync(resolve(webRoot, 'src/pages/settings/Onboarding.tsx'), 'utf8')
  const srvSrc = readFileSync(resolve(webRoot, 'src/pages/settings/Server.tsx'), 'utf8')
  const modalSrc = readFileSync(resolve(webRoot, 'src/pages/settings/SetupAgentModal.tsx'), 'utf8')
  const quickSrc = readFileSync(resolve(webRoot, 'src/pages/settings/QuickApiModal.tsx'), 'utf8')

  // 1. Onboarding connectExisting must NOT fall through from empty 'code' tab into manual mode
  assert.ok(
    !onbSrc.includes("if (connectMethod === 'code' && joinInput.trim() !== '')"),
    'Onboarding.connectExisting must check connectMethod === "code" without falling through to manual branch when joinInput is empty',
  )

  // 2. Desktop Onboarding & Server must NEVER use Electron loopback window.location.origin as fallback URL for bare codes
  assert.ok(
    onbSrc.includes('isLoopbackUrl(origin)') || onbSrc.includes('if (desktop)'),
    'Onboarding must guard against falling back to Electron loopback origin for bare connection codes',
  )
  assert.ok(
    srvSrc.includes('desktop') && (srvSrc.includes('!isLoopbackUrl') || srvSrc.includes('publicUrl')),
    'Server.tsx must guard against falling back to Electron loopback origin/hub.url for bare connection codes',
  )

  // 3. SetupAgentModal & QuickApiModal must guard IME composition on Escape/Enter
  assert.ok(
    /Escape[\s\S]{0,120}isComposing/.test(modalSrc),
    'SetupAgentModal Escape listener must guard IME composition',
  )
  assert.ok(
    /Escape[\s\S]{0,120}isComposing/.test(quickSrc),
    'QuickApiModal Escape listener must guard IME composition',
  )

  // 4. QuickApiModal must clear sensitive key & stale error state when closed
  assert.ok(
    /if \(!open\)[\s\S]{0,300}setKey\(''\)/.test(quickSrc),
    'QuickApiModal must wipe API key and reset stale error/fetch state on close',
  )

  // 5. Onboarding connect/local overlays must block close while busy
  assert.ok(
    onbSrc.includes("open={sheet === 'connect'} onClose={() => { if (!busy) setSheet(null) }}"),
    'Onboarding connect overlay must not close while busy',
  )
  assert.ok(
    onbSrc.includes("open={sheet === 'local'} onClose={() => { if (!busy) setSheet(null) }}"),
    'Onboarding local overlay must not close while busy',
  )

  // 6. Connection-code textareas use readOnly (not disabled) while connecting so macOS Electron paste/responder focus never breaks across retries,
  //    and Onboarding provides an inline Paste button alongside Scan.
  const onbJoinBlock = onbSrc.match(/id="setup-join"[\s\S]{0,800}?\/>/)?.[0] ?? ''
  assert.ok(onbJoinBlock.includes('readOnly={busy}') && !onbJoinBlock.includes('disabled={busy}'), 'Onboarding #setup-join must use readOnly={busy} instead of disabled={busy}')
  assert.ok(onbSrc.includes('pasteJoinCode') && onbSrc.includes('ClipboardPaste'), 'Onboarding connect overlay must provide an inline Paste button')

  const srvJoinBlock = srvSrc.match(/id="server-join-code"[\s\S]{0,800}?\/>/)?.[0] ?? ''
  assert.ok(srvJoinBlock.includes('readOnly={connectBusy}') && !srvJoinBlock.includes('disabled={connectBusy}'), 'Server #server-join-code must use readOnly={connectBusy} instead of disabled={connectBusy}')

  // 7. Desktop Auto-Local First-Run keeps ModelApiForm and lands directly on 'chat' (not 'today')
  assert.ok(onbSrc.includes('startAutoLocal') && onbSrc.includes('bridge.startLocal()'), 'Desktop Onboarding must auto-start Local Edition')
  assert.ok(onbSrc.includes('<ModelApiForm'), 'Desktop Onboarding must keep first-class ModelApiForm')
  assert.ok(onbSrc.includes("go(bp === 'phone' && cur.mobileLayoutStyle === 'roster' ? 'today' : 'chat')"), 'Onboarding finishAndEnter must navigate directly to chat on desktop while keeping phone layout choice intact')
})

test('readClipboardText distinguishes trimmed clipboard text, empty clipboard, and denied permission cleanly', async () => {
  const { readClipboardText } = await loadTs<typeof import('../src/lib/clipboard.ts')>('../src/lib/clipboard.ts')
  const prevDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const setNav = (val: unknown) => Object.defineProperty(globalThis, 'navigator', { value: val, configurable: true, writable: true })
  try {
    setNav({ clipboard: { readText: async () => '  https://hub.example.com|ABCD-1234 \n' } })
    assert.deepEqual(await readClipboardText(), { ok: true, text: 'https://hub.example.com|ABCD-1234' })

    setNav({ clipboard: { readText: async () => '   ' } })
    assert.deepEqual(await readClipboardText(), { ok: false, reason: 'empty' })

    setNav({ clipboard: { readText: async () => { throw new Error('NotAllowedError') } } })
    assert.deepEqual(await readClipboardText(), { ok: false, reason: 'denied' })

    setNav({})
    assert.deepEqual(await readClipboardText(), { ok: false, reason: 'denied' })
  } finally {
    if (prevDesc) Object.defineProperty(globalThis, 'navigator', prevDesc)
    else delete (globalThis as Record<string, unknown>).navigator
  }
})
