/**
 * Regression tests for Settings > Voice Input (`web/src/pages/settings/VoiceInput.tsx`):
 *  - Mode switching across Desktop Electron (`aaSpeech`), Hub live backend, Mobile Capacitor (`device-native` vs `sensevoice-int8`), and offline web
 *  - Mic preview retry trigger increments deterministically (fixes dead button after tab hide or denied/missing retry)
 *  - Backend configure failure rolls back optimistic local `voiceInput` prefs (no drift between prefs & backend status)
 *  - Permission state rendering & accessibility attributes (`role="meter"`, `aria-valuenow`, `role="switch"`, `role="alert"`)
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(here, '..')
const cacheRoot = join(webDir, 'node_modules', '.cache', 'voice-input-reg-test')

async function runVoiceHarness<R>(
  code: string,
  run: (mod: any) => R | Promise<R>,
  opts: {
    capacitorPlatform?: 'ios' | 'android'
    aaNative?: boolean
    aaSpeech?: boolean
    liveHub?: boolean
    voicePrefs?: Record<string, unknown>
  } = {},
): Promise<R> {
  const g = globalThis as Record<string, any>
  const prev = { window: g.window, self: g.self, document: g.document, localStorage: g.localStorage, matchMedia: g.matchMedia, navigator: g.navigator }
  const map = new Map<string, string>([['aa.lang', 'en']])
  if (opts.liveHub) {
    map.set('aa.hub', JSON.stringify({ url: 'http://127.0.0.1:19660', token: 'test-token-12345678901234567890' }))
  }
  if (opts.voicePrefs) {
    map.set('aa.settings.v1', JSON.stringify({ voiceInput: opts.voicePrefs }))
  }
  const localStorage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, String(v)) },
    removeItem: (k: string) => { map.delete(k) },
    clear: () => { map.clear() },
    get length() { return map.size },
    key: (i: number) => [...map.keys()][i] ?? null,
  }
  const matchMedia = (q: string) => ({
    matches: opts.capacitorPlatform ? q.includes('max-width: 719px') : q.includes('min-width: 1100px'),
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
  })
  const nav: Record<string, any> = {
    language: 'en-US',
    languages: ['en-US'],
    userAgent: opts.capacitorPlatform === 'ios' ? 'iPhone' : opts.capacitorPlatform === 'android' ? 'Android' : 'Mac',
  }
  const win: Record<string, any> = {
    localStorage,
    matchMedia,
    navigator: nav,
    location: { hash: '#/settings/voice', search: '', pathname: '/' },
    addEventListener: () => {},
    removeEventListener: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
  }
  if (opts.aaNative) {
    win.aaNative = { platform: 'darwin', version: '0.1.0', notify: async () => true, setBadge: () => {}, onCapture: () => () => {}, onNavigate: () => () => {}, openExternal: () => {} }
  }
  if (opts.aaSpeech) {
    win.aaSpeech = {
      status: async () => ({ ok: true, value: { available: true, enabled: true, phase: 'standby', modelSizeMb: 241, maxAudioBytes: 4e6, maxDurationSeconds: 120, micPermission: 'granted' } }),
      configure: async () => ({ ok: true, value: { available: true, enabled: true, phase: 'standby', modelSizeMb: 241, maxAudioBytes: 4e6, maxDurationSeconds: 120, micPermission: 'granted' } }),
      requestMicPermission: async () => ({ ok: true, value: { granted: true, status: 'granted' } }),
      prepare: async () => ({ ok: true, value: { available: true, enabled: true, phase: 'standby', modelSizeMb: 241, maxAudioBytes: 4e6, maxDurationSeconds: 120, micPermission: 'granted' } }),
      cancelPrepare: async () => ({ ok: true, value: { available: true, enabled: true, phase: 'standby', modelSizeMb: 241, maxAudioBytes: 4e6, maxDurationSeconds: 120, micPermission: 'granted' } }),
      transcribe: async () => ({ ok: true, value: { text: '', audioSeconds: 0, inferenceSeconds: 0 } }),
      cancelTranscribe: async () => ({ ok: true, value: { ok: true } }),
      onStatus: () => () => {},
    }
  }
  if (opts.capacitorPlatform) {
    win.Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => opts.capacitorPlatform,
      Plugins: {
        AnywhereSpeech: {
          getCapabilities: async () => ({ platform: opts.capacitorPlatform, hasMicrophone: true, onDeviceAvailable: true, micPermission: 'granted' }),
        },
      },
    }
  }
  g.localStorage = localStorage
  g.matchMedia = matchMedia
  g.window = win
  g.self = win
  Object.defineProperty(g, 'navigator', { value: nav, configurable: true, writable: true })
  g.document = {
    body: {},
    documentElement: { style: {}, dataset: {} },
    activeElement: null,
    visibilityState: 'visible',
    hidden: false,
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: () => null,
  }

  mkdirSync(cacheRoot, { recursive: true })
  const tmpDir = mkdtempSync(join(cacheRoot, 'vreg-'))
  const outFile = join(tmpDir, 'bundle.mjs')
  try {
    await build({
      stdin: { contents: code, resolveDir: webDir, loader: 'tsx' },
      outfile: outFile,
      bundle: true,
      format: 'esm',
      platform: 'node',
      external: ['react', 'react-dom', 'react-dom/*', 'lucide-react', 'zustand', 'zod', 'qrcode'],
      logLevel: 'silent',
      jsx: 'automatic',
      define: { 'import.meta.env': '{}' },
      plugins: [{
        name: 'stub-assets',
        setup(b) {
          b.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: 'empty-css' }))
          b.onLoad({ filter: /.*/, namespace: 'empty-css' }, () => ({ contents: 'export default {}', loader: 'js' }))
          b.onResolve({ filter: /\?raw$/ }, (args) => ({ path: args.path, namespace: 'raw-stub' }))
          b.onLoad({ filter: /.*/, namespace: 'raw-stub' }, () => ({ contents: 'export default ""', loader: 'js' }))
          b.onLoad({ filter: /\.(svg|png|woff2|md)$/ }, () => ({ contents: 'export default ""', loader: 'js' }))
          b.onLoad({ filter: /web[\\/]src[\\/]lib[\\/]i18n\.tsx$/ }, (args) => {
            let src = readFileSync(args.path, 'utf8')
            const namespaces = ['chat', 'common', 'live', 'projects', 'settings', 'todoLaunch', 'today', 'inbox', 'docs', 'calendar', 'sources', 'console', 'mcp', 'firstRun', 'onboarding', 'browser', 'workbench']
            const block = (lang: 'zh' | 'en', varName: string) =>
              namespaces.map((ns) => `import ${lang}_${ns} from '../i18n/${lang}/${ns}.ts'`).join('\n')
              + `\nconst ${varName}: Record<string, Record<string, string>> = {\n`
              + namespaces.map((ns) => `  '../i18n/${lang}/${ns}.ts': ${lang}_${ns},`).join('\n')
              + '\n}'
            src = block('zh', 'zhFiles') + '\n' + block('en', 'enFiles') + '\n' + src
            src = src.replace(/const zhFiles = import\.meta\.glob[^\n]+/, '// inlined')
            src = src.replace(/const enFiles = import\.meta\.glob[^\n]+/, '// inlined')
            return { contents: src, loader: 'tsx' }
          })
          b.onLoad({ filter: /web[\\/]src[\\/].*\.(ts|tsx)$/ }, (args) => {
            const src = readFileSync(args.path, 'utf8')
            if (!src.includes('useSyncExternalStore')) return undefined
            const patched = src.replace(
              /import\s*\{([^}]*)\buseSyncExternalStore\b([^}]*)\}\s*from\s*['"]react['"]/,
              "import {$1useSyncExternalStore as __acOrigUseSync$2} from 'react'\nconst useSyncExternalStore = (<T,>(sub: () => () => void, snap: () => T) => __acOrigUseSync(sub, snap, snap))",
            )
            return patched === src ? undefined : { contents: patched, loader: args.path.endsWith('.tsx') ? 'tsx' : 'ts' }
          })
        },
      }],
    })
    const mod = await import(`${pathToFileURL(outFile).href}?t=${Date.now()}_${Math.random()}`)
    return await run(mod)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
    g.window = prev.window
    g.self = prev.self
    g.document = prev.document
    g.localStorage = prev.localStorage
    g.matchMedia = prev.matchMedia
    Object.defineProperty(g, 'navigator', { value: prev.navigator, configurable: true, writable: true })
  }
}

test('VoiceInput UI: mode rendering (offline web, Hub live, Electron desktop, Capacitor mobile device-native) & accessibility', async () => {
  const snippet = `
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { I18nProvider } from './src/lib/i18n'
    import { StoreProvider } from './src/lib/store'
    import { VoiceInputSettings, applyVoicePrefWithRollback, shouldRunMicPreview } from './src/pages/settings/VoiceInput'
    import { getPrefs } from './src/pages/settings/prefs'
    export { applyVoicePrefWithRollback, shouldRunMicPreview, getPrefs }
    export function renderVoice() {
      return renderToStaticMarkup(
        <I18nProvider lang="en">
          <StoreProvider>
            <VoiceInputSettings go={() => {}} />
          </StoreProvider>
        </I18nProvider>
      )
    }
  `

  // 1. Offline web (enabled) -> shows offline banner, SenseVoice Hub option, accessible meter & switches
  const offlineHtml = await runVoiceHarness(snippet, (m) => m.renderVoice(), {
    liveHub: false,
    voicePrefs: { enabled: true, service: 'sensevoice-int8', language: 'en' },
  })
  assert.ok(offlineHtml.includes('data-testid="voice-offline-banner"'))
  assert.ok(offlineHtml.includes('role="meter"'))
  assert.ok(offlineHtml.includes('aria-valuemin="0"'))
  assert.ok(offlineHtml.includes('aria-valuemax="100"'))
  assert.ok(offlineHtml.includes('role="switch"'))

  // 2. Capacitor mobile native (iOS) -> exposes BOTH SenseVoice Hub AND device-native recognition service options
  const mobileHtml = await runVoiceHarness(snippet, (m) => m.renderVoice(), {
    capacitorPlatform: 'ios',
    liveHub: true,
    voicePrefs: { enabled: true, service: 'device-native', language: 'auto' },
  })
  assert.ok(mobileHtml.includes('value="device-native"'), 'Capacitor mobile must offer device-native service option')
  assert.ok(mobileHtml.includes('value="sensevoice-int8"'), 'Capacitor mobile must also offer SenseVoice Hub option')
  assert.equal(mobileHtml.includes('data-testid="voice-offline-banner"'), false, 'live Hub mobile must not show offline banner')

  // 3. Electron desktop (`aaSpeech`) -> uses Electron backend (no offline banner)
  const desktopHtml = await runVoiceHarness(snippet, (m) => m.renderVoice(), {
    aaNative: true,
    aaSpeech: true,
    voicePrefs: { enabled: true, service: 'sensevoice-int8', language: 'zh' },
  })
  assert.equal(desktopHtml.includes('data-testid="voice-offline-banner"'), false)
  assert.equal(desktopHtml.includes('value="device-native"'), false, 'desktop must not show mobile device-native service')
})

test('VoiceInput UI: backend configure failure rolls back optimistic local prefs & mic preview re-arms after tab hide / retry', async () => {
  const snippet = `
    export { applyVoicePrefWithRollback, shouldRunMicPreview } from './src/pages/settings/VoiceInput'
    export { getPrefs, setPrefs } from './src/pages/settings/prefs'
  `
  await runVoiceHarness(snippet, async (mod) => {
    // 1. Optimistic update rolls back cleanly when backend.configure rejects!
    assert.equal(mod.getPrefs().voiceInput.enabled, false)
    assert.equal(mod.getPrefs().voiceInput.language, 'auto')

    let caughtErr: unknown = null
    try {
      await mod.applyVoicePrefWithRollback(
        { enabled: true },
        async () => { throw new Error('Hub 503 unavailable') },
      )
    } catch (e) {
      caughtErr = e
    }
    assert.ok(caughtErr instanceof Error)
    assert.equal(mod.getPrefs().voiceInput.enabled, false, 'failed backend.configure must roll back optimistic enabled pref')

    // Language change rollback on failure
    try {
      await mod.applyVoicePrefWithRollback(
        { language: 'ja' },
        async () => { throw new Error('Network down') },
      )
    } catch { /* expected */ }
    assert.equal(mod.getPrefs().voiceInput.language, 'auto', 'failed backend.configure must roll back optimistic language pref')

    // Successful backend.configure keeps new value
    await mod.applyVoicePrefWithRollback(
      { language: 'zh' },
      async () => ({ ok: true }),
    )
    assert.equal(mod.getPrefs().voiceInput.language, 'zh')

    // 2. Mic preview activation predicate handles visibility & retry attempt counter cleanly
    assert.equal(mod.shouldRunMicPreview({ effectiveEnabled: true, selectedUnavailable: false, micPermission: undefined, meterAttempt: 0, pageHidden: false }), false)
    assert.equal(mod.shouldRunMicPreview({ effectiveEnabled: true, selectedUnavailable: false, micPermission: undefined, meterAttempt: 1, pageHidden: false }), true)
    assert.equal(mod.shouldRunMicPreview({ effectiveEnabled: true, selectedUnavailable: false, micPermission: 'granted', meterAttempt: 0, pageHidden: true }), false, 'must stop when tab is hidden')
    assert.equal(mod.shouldRunMicPreview({ effectiveEnabled: true, selectedUnavailable: false, micPermission: 'granted', meterAttempt: 0, pageHidden: false }), true, 'must resume when tab becomes visible again')
    assert.equal(mod.shouldRunMicPreview({ effectiveEnabled: false, selectedUnavailable: false, micPermission: 'granted', meterAttempt: 2, pageHidden: false }), false)
  })
})
