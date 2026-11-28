import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { build } from 'esbuild'
import enLive from '../src/i18n/en/live.ts'
import zhLive from '../src/i18n/zh/live.ts'
import enFirstRun from '../src/i18n/en/firstRun.ts'
import zhFirstRun from '../src/i18n/zh/firstRun.ts'

const here = dirname(fileURLToPath(import.meta.url))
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

// Pure mirror of Onboarding/MobileOnboarding/Server base-URL resolution for bare connection codes.
function resolveConnectFallbackUrl(candidateUrl?: string, origin?: string, protocol?: string): string | undefined {
  const trimmed = candidateUrl?.trim() ?? ''
  if (trimmed && trimmed !== '/') return trimmed
  if (protocol && protocol.startsWith('http') && origin) return origin
  return undefined
}

test('cold-start P0-1: bare connection code resolves against HTTP origin even when serverUrl is "/"', async () => {
  const join = await loadTs<typeof import('../src/lib/api/join.ts')>('../src/lib/api/join.ts')

  // Previously, serverUrl="/" passed "/" directly to parseConnectionCode -> normalizeHubUrl("/") === "" -> null!
  assert.equal(join.parseConnectionCode('ABCD-EFGH', '/'), null)

  const fallbackOnWeb = resolveConnectFallbackUrl('/', 'https://hub.example.com', 'https:')
  assert.equal(fallbackOnWeb, 'https://hub.example.com')
  assert.deepEqual(join.parseConnectionCode('abcd-efgh', fallbackOnWeb), {
    url: 'https://hub.example.com',
    code: 'ABCD-EFGH',
  })

  // Explicit server URL overrides window.location.origin
  const explicit = resolveConnectFallbackUrl('https://other.example.com:8443', 'https://hub.example.com', 'https:')
  assert.deepEqual(join.parseConnectionCode('ABCD-EFGH', explicit), {
    url: 'https://other.example.com:8443',
    code: 'ABCD-EFGH',
  })

  // Non-HTTP shell without explicit URL yields undefined so bare codes are rejected cleanly
  assert.equal(resolveConnectFallbackUrl('', 'null', 'file:'), undefined)
  assert.equal(join.parseConnectionCode('ABCD-EFGH', resolveConnectFallbackUrl('', 'null', 'file:')), null)
})

test('cold-start P0-2: extractConnectCodeFromUrl & pending connect code queue work for ?connect= and anywhereai://', async () => {
  const join = await loadTs<typeof import('../src/lib/api/join.ts')>('../src/lib/api/join.ts')

  const extractedQuery = join.extractConnectCodeFromUrl('https://hub.example.com/?connect=ABCD-1234#/today')
  assert.equal(extractedQuery, 'ABCD-1234')

  const extractedDeep = join.extractConnectCodeFromUrl('anywhereai://connect?url=https%3A%2F%2Fhub.example.com&code=WXYZ-9876')
  assert.equal(extractedDeep, 'anywhereai://connect?url=https%3A%2F%2Fhub.example.com&code=WXYZ-9876')
  assert.deepEqual(join.parseConnectionCode(extractedDeep!), {
    url: 'https://hub.example.com',
    code: 'WXYZ-9876',
  })

  const received: string[] = []
  const off = join.subscribePendingConnectCode((code) => received.push(code))
  join.setPendingConnectCode('  CODE-1111  ')
  assert.deepEqual(received, ['CODE-1111'])
  assert.equal(join.consumePendingConnectCode(), 'CODE-1111')
  assert.equal(join.consumePendingConnectCode(), null)
  off()

  // Stripping ?connect= preserves unrelated query params and hash, preventing post-onboarding hashchange hijack.
  assert.equal(join.stripConnectParamFromUrl('https://hub.example.com/?connect=GHYKB-6EKWS'), '/')
  assert.equal(
    join.stripConnectParamFromUrl('https://hub.example.com/app/?foo=1&connect=GHYKB-6EKWS&bar=2#/today'),
    '/app/?foo=1&bar=2#/today',
  )
  assert.equal(join.stripConnectParamFromUrl('https://hub.example.com/#/today?connect=GHYKB-6EKWS&x=1'), '/#/today?x=1')
  assert.equal(join.stripConnectParamFromUrl('https://hub.example.com/?foo=1#/today'), null)
  assert.equal(join.stripConnectParamFromUrl('anywhereai://connect?url=https%3A%2F%2Fhub.example.com&code=ABC'), null)
})

test('cold-start P1-2: all 6 new error codes resolve via errText in both en and zh without generic fallback', async () => {
  const { errText } = await loadTs<typeof import('../src/features/live/errors.ts')>('../src/features/live/errors.ts')
  const codes = [
    'E_PAIRING_INVALID',
    'E_AGENT_ACCESS',
    'E_SHARD_PATH',
    'E_SESSION_ARCHIVED',
    'E_ANALYSIS_UNAVAILABLE',
    'E_CONNECTOR_AUTH',
  ] as const

  const makeT = (dict: Record<string, string>) => (k: string, p?: Record<string, string | number>) => {
    let s = dict[k] ?? k
    if (p) for (const [pk, pv] of Object.entries(p)) s = s.split(`{${pk}}`).join(String(pv))
    return s
  }

  const tEn = makeT(enLive)
  const tZh = makeT(zhLive)
  for (const code of codes) {
    const enMsg = errText(tEn, code)
    const zhMsg = errText(tZh, code)
    assert.ok(!enMsg.includes(code), `en errText(${code}) fell back to generic: ${enMsg}`)
    assert.ok(!zhMsg.includes(code), `zh errText(${code}) fell back to generic: ${zhMsg}`)
    assert.notEqual(enMsg, zhMsg)
  }
})

test('cold-start P2-1: live.ts and firstRun.ts keys are 1:1 symmetric and jargon-free', () => {
  const enLiveKeys = Object.keys(enLive).sort()
  const zhLiveKeys = Object.keys(zhLive).sort()
  assert.deepEqual(enLiveKeys, zhLiveKeys)

  const enFirstKeys = Object.keys(enFirstRun).sort()
  const zhFirstKeys = Object.keys(zhFirstRun).sort()
  assert.deepEqual(enFirstKeys, zhFirstKeys)

  const forbidden = [/\bDSH\b/, /\bCLI(s)?\b/, /Agent 令牌/, /read \+ write/]
  for (const [k, v] of [...Object.entries(enFirstRun), ...Object.entries(zhFirstRun)]) {
    for (const re of forbidden) {
      assert.equal(re.test(v), false, `Jargon matched ${re} in ${k}: ${v}`)
    }
  }
})

test('cold-start Iter 4: setupDocuments passes validate() for both en and zh across all 4 starter packs', async () => {
  const { setupDocuments } = await loadTs<typeof import('../src/lib/setupDocs.ts')>('../src/lib/setupDocs.ts')
  const { PACK_IDS } = await loadTs<typeof import('../src/lib/presets.ts')>('../src/lib/presets.ts')
  const { validate } = await loadTs<typeof import('../../packages/docs/src/validate.ts')>('../../packages/docs/src/validate.ts')
  const docTypes = ['project', 'daily', 'note', 'tasks', 'paper', 'person'] as const
  const now = new Date('2026-11-28T12:00:00Z')
  for (const pack of PACK_IDS) {
    for (const lang of ['zh', 'en'] as const) {
      const docs = setupDocuments(pack, lang, now, docTypes)
      assert.ok(docs.length >= 4, `${pack}/${lang} generated fewer than 4 docs`)
      for (const d of docs) {
        const issues = validate(d.body)
        assert.deepEqual(issues, [], `${pack}/${lang} ${d.path} failed validate(): ${JSON.stringify(issues)}`)
      }
    }
  }
})
