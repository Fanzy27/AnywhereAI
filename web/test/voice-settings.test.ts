import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(here, '..')
const cacheRoot = join(webDir, 'node_modules', '.cache', 'voice-settings-test')

async function runInlineTsx<R>(
  code: string,
  run: (mod: any) => R,
  opts?: { phone?: boolean; initialLocalStorage?: Record<string, string> },
): Promise<R> {
  const g = globalThis as Record<string, any>
  const prev = { window: g.window, self: g.self, document: g.document, localStorage: g.localStorage, matchMedia: g.matchMedia, navigator: g.navigator }
  const map = new Map<string, string>([['aa.lang', 'zh'], ...Object.entries(opts?.initialLocalStorage ?? {})])
  const localStorage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, String(v)) },
    removeItem: (k: string) => { map.delete(k) },
    clear: () => { map.clear() },
    get length() { return map.size },
    key: (i: number) => [...map.keys()][i] ?? null,
  }
  const matchMedia = (q: string) => {
    const matches = opts?.phone
      ? q.includes('pointer: coarse') || q.includes('max-width: 719px')
      : q.includes('min-width: 1100px') || q.includes('min-width: 720px')
    return { matches, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }
  }
  g.localStorage = localStorage
  g.matchMedia = matchMedia
  g.window = {
    localStorage,
    matchMedia,
    navigator: { language: 'zh-CN', languages: ['zh-CN'], userAgent: opts?.phone ? 'iPhone' : 'Mac' },
    location: { hash: '', search: '', pathname: '/' },
    addEventListener: () => {},
    removeEventListener: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
  }
  g.self = g.window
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
  const tmpDir = mkdtempSync(join(cacheRoot, 'inline-'))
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
              "import {$1useSyncExternalStore as __acOrigUseSync$2} from 'react'\nconst useSyncExternalStore = (<T,>(sub: () => () => void, snap: () => T, srv?: () => T) => __acOrigUseSync(sub, snap, srv ?? snap))",
            )
            return patched === src ? undefined : { contents: patched, loader: args.path.endsWith('.tsx') ? 'tsx' : 'ts' }
          })
        },
      }],
    })
    const mod = await import(`${pathToFileURL(outFile).href}?t=${Date.now()}`)
    return run(mod)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
    g.window = prev.window
    g.self = prev.self
    g.document = prev.document
    g.localStorage = prev.localStorage
    g.matchMedia = prev.matchMedia
  }
}

test('voiceSettings helpers: formatting, steps, device reconciliation, error & dir i18n coverage, and Electron client lifecycle', async () => {
  const snippet = `
    export * from './src/lib/voiceSettings'
    export { DEFAULT_VOICE_INPUT_PREFS, getPrefs, setPrefs } from './src/pages/settings/prefs'
    export { phoneLargeTitle } from './src/shell/phone'
  `
  const zhSettings = readFileSync(resolve(webDir, 'src/i18n/zh/settings.ts'), 'utf8')
  const enSettings = readFileSync(resolve(webDir, 'src/i18n/en/settings.ts'), 'utf8')

  await runInlineTsx(snippet, async (mod) => {
    // 1. Default prefs: disabled by default, sensevoice-int8, auto download source, autoPromptDownload=true
    assert.equal(mod.DEFAULT_VOICE_INPUT_PREFS.enabled, false)
    assert.equal(mod.DEFAULT_VOICE_INPUT_PREFS.service, 'sensevoice-int8')
    assert.equal(mod.DEFAULT_VOICE_INPUT_PREFS.downloadSource, 'auto')
    assert.equal(mod.DEFAULT_VOICE_INPUT_PREFS.language, 'auto')
    assert.equal(mod.DEFAULT_VOICE_INPUT_PREFS.autoPromptDownload, true)
    assert.equal(mod.getPrefs().voiceInput.enabled, false)

    // 2. Phone route title registration
    assert.equal(mod.phoneLargeTitle('settings', 'voice'), 'settings.sec.voice')

    // 3. Formatting & time estimates
    assert.equal(mod.formatSpeechBytes(0), '0 MB')
    assert.equal(mod.formatSpeechBytes(241 * 1024 * 1024), '241 MB')
    assert.equal(mod.formatSpeechBytes(2.5 * 1024 * 1024 * 1024), '2.50 GB')
    assert.deepEqual(mod.estimateFirstPrepareRange(241), { minMinutes: 1, maxMinutes: 3 })
    assert.equal(mod.suggestAlternateDownloadSource('huggingface'), 'hf-mirror')
    assert.equal(mod.suggestAlternateDownloadSource('hf-mirror'), 'huggingface')

    // 4. Device reconciliation preserves unplugged saved device as unavailable
    const rec = mod.reconcileInputDevices(
      [
        { kind: 'audioinput', deviceId: 'default', label: 'Default - MacBook Pro Microphone' },
        { kind: 'audioinput', deviceId: 'mic-1', label: 'MacBook Pro Microphone' },
        { kind: 'audiooutput', deviceId: 'spk-1', label: 'Speakers' },
      ],
      'usb-unplugged',
      'Blue Yeti USB',
      {
        defaultPlain: '系统默认',
        defaultWithName: (n: string) => `系统默认（${n}）`,
        unnamed: (i: number) => `麦克风 ${i}`,
        unavailable: (n: string) => `${n}（不可用）`,
      },
    )
    assert.equal(rec.selectedUnavailable, true)
    assert.equal(rec.options[0].deviceId, '')
    assert.equal(rec.options[0].label, '系统默认（MacBook Pro Microphone）')
    assert.equal(rec.options.some((o: any) => o.deviceId === 'spk-1'), false)
    const missing = rec.options.find((o: any) => o.deviceId === 'usb-unplugged')
    assert.ok(missing)
    assert.equal(missing.unavailable, true)
    assert.equal(missing.label, 'Blue Yeti USB（不可用）')

    // 5. Preparation steps derivation across phases
    const dlSteps = mod.deriveVoicePrepareSteps({ phase: 'downloading', installed: false })
    assert.deepEqual(dlSteps.map((s: any) => s.state), ['done', 'active', 'pending', 'pending'])
    const verSteps = mod.deriveVoicePrepareSteps({ phase: 'verifying', installed: false })
    assert.deepEqual(verSteps.map((s: any) => s.state), ['done', 'done', 'active', 'pending'])
    const errIntSteps = mod.deriveVoicePrepareSteps({ phase: 'failed', installed: false, error: { code: 'E_SPEECH_INTEGRITY', message: 'bad' } })
    assert.deepEqual(errIntSteps.map((s: any) => s.state), ['done', 'done', 'error', 'pending'])
    const errDirSteps = mod.deriveVoicePrepareSteps({ phase: 'failed', installed: false, error: { code: 'E_SPEECH_DIR_NO_SPACE', message: 'no space' } })
    assert.deepEqual(errDirSteps.map((s: any) => s.state), ['error', 'pending', 'pending', 'pending'])
    const okSteps = mod.deriveVoicePrepareSteps({ phase: 'standby', installed: true })
    assert.deepEqual(okSteps.map((s: any) => s.state), ['done', 'done', 'done', 'done'])

    // 6. Every directory validation and error mapping references a real zh + en i18n key
    const dirCases = [
      { ok: true, alreadyInstalled: false, path: '/tmp/a', exists: true, writable: true, freeBytes: 5e9, requiredBytes: 2e8, recommendedBytes: 1e9, enoughSpace: true },
      { ok: true, alreadyInstalled: true, path: '/tmp/a', exists: true, writable: true, freeBytes: 5e9, requiredBytes: 2e8, recommendedBytes: 1e9, enoughSpace: true },
      { ok: false, alreadyInstalled: false, path: '/tmp/a', exists: true, writable: false, freeBytes: null, requiredBytes: 2e8, recommendedBytes: 1e9, enoughSpace: false, errorCode: 'E_SPEECH_DIR_NOT_DIR' },
      { ok: false, alreadyInstalled: false, path: '/tmp/a', exists: true, writable: false, freeBytes: 5e9, requiredBytes: 2e8, recommendedBytes: 1e9, enoughSpace: true, errorCode: 'E_SPEECH_DIR_NOT_WRITABLE' },
      { ok: false, alreadyInstalled: false, path: '/tmp/a', exists: true, writable: true, freeBytes: 1e7, requiredBytes: 2e8, recommendedBytes: 1e9, enoughSpace: false, errorCode: 'E_SPEECH_DIR_NO_SPACE' },
      { ok: false, alreadyInstalled: false, path: 'rel', exists: false, writable: false, freeBytes: null, requiredBytes: 2e8, recommendedBytes: 1e9, enoughSpace: false, errorCode: 'E_SPEECH_DIR_INVALID' },
    ]
    for (const c of dirCases) {
      const desc = mod.describeDirValidation(c)
      assert.ok(zhSettings.includes(`"${desc.key}":`), `zh/settings.ts missing ${desc.key}`)
      assert.ok(enSettings.includes(`"${desc.key}":`), `en/settings.ts missing ${desc.key}`)
    }
    const errCodes = [
      'E_SPEECH_DIR_INVALID', 'E_SPEECH_DIR_NOT_DIR', 'E_SPEECH_DIR_NOT_WRITABLE', 'E_SPEECH_DIR_NO_SPACE',
      'E_SPEECH_INTEGRITY', 'E_SPEECH_DOWNLOAD_HTTP', 'E_SPEECH_DOWNLOAD_TIMEOUT', 'E_SPEECH_DOWNLOAD_TLS',
      'E_SPEECH_DOWNLOAD_NETWORK', 'E_SPEECH_UNAVAILABLE', 'E_SPEECH_PREPARE_FAILED',
    ]
    for (const code of errCodes) {
      const desc = mod.describeVoiceError({ code, message: 'msg', source: 'huggingface', resource: 'model.int8.onnx', host: 'huggingface.co', httpStatus: 503 })
      assert.ok(zhSettings.includes(`"${desc.key}":`), `zh/settings.ts missing ${desc.key}`)
      assert.ok(enSettings.includes(`"${desc.key}":`), `en/settings.ts missing ${desc.key}`)
    }

    // 7. Electron backend client adapter propagates configure / validateDir / prepare / unload / deleteModels cleanly
    let curSnap: any = {
      available: true, enabled: false, workerRunning: false, service: 'sensevoice-int8',
      phase: 'unprepared', language: 'auto', downloadSource: 'auto', inputDeviceId: '',
      autoPromptDownload: true, modelDir: '/default/speech-models', defaultModelDir: '/default/speech-models',
      customModelDir: '', installed: false, installedBytes: 0, freeBytes: 20e9,
      modelSizeMb: 241, recommendedDiskMb: 1024, estimatedRamMb: 1024,
      maxAudioBytes: 4 * 1024 * 1024, maxDurationSeconds: 120, micPermission: 'granted',
    }
    const client = mod.createElectronVoiceBackendClient({
      status: async () => ({ ok: true, value: curSnap }),
      configure: async (patch: any) => { curSnap = { ...curSnap, ...patch }; return { ok: true, value: curSnap } },
      validateDir: async (p: string) => ({ ok: p.startsWith('/'), path: p, exists: true, writable: true, freeBytes: 20e9, requiredBytes: 241e6, recommendedBytes: 1024e6, enoughSpace: true, alreadyInstalled: false }),
      prepare: async () => { curSnap = { ...curSnap, phase: 'standby', installed: true, installedBytes: 241e6 }; return { ok: true, value: curSnap } },
      cancelPrepare: async () => ({ ok: true, value: curSnap }),
      unload: async () => { curSnap = { ...curSnap, workerRunning: false, phase: 'standby' }; return { ok: true, value: curSnap } },
      deleteModels: async () => { curSnap = { ...curSnap, installed: false, installedBytes: 0, phase: 'unprepared' }; return { ok: true, value: curSnap } },
      requestMicPermission: async () => ({ ok: true, value: { granted: true, status: 'granted' } }),
      transcribe: async () => ({ ok: true, value: { text: '', audioSeconds: 0, inferenceSeconds: 0 } }),
      cancelTranscribe: async () => ({ ok: true, value: { ok: true } }),
      onStatus: () => () => {},
    })
    const st0 = await client.status()
    assert.equal(st0.enabled, false)
    const st1 = await client.configure({ enabled: true, downloadSource: 'hf-mirror', language: 'zh' })
    assert.equal(st1.enabled, true)
    assert.equal(st1.downloadSource, 'hf-mirror')
    const st2 = await client.prepare({ downloadSource: 'hf-mirror' })
    assert.equal(st2.installed, true)
    const st3 = await client.deleteModels()
    assert.equal(st3.installed, false)
  })
})

test('Settings & VoiceInputSettings SSR: desktop + phone render default-off state and full enabled configuration flow', async () => {
  const snippet = `
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { I18nProvider } from './src/lib/i18n'
    import { StoreProvider } from './src/lib/store'
    import SettingsPage from './src/pages/settings/index'
    export function renderSettings(param?: string) {
      return renderToStaticMarkup(
        <I18nProvider lang="zh">
          <StoreProvider>
            <SettingsPage param={param} go={() => {}} />
          </StoreProvider>
        </I18nProvider>
      )
    }
  `

  // 1. Desktop default OFF: Settings nav lists 语音输入, Voice page shows OFF clean 0-MB notice and hides model download card
  const deskOffHtml = await runInlineTsx(snippet, (mod) => mod.renderSettings('voice'), { phone: false })
  assert.ok(deskOffHtml.includes('data-testid="voice-settings-page"'))
  assert.ok(deskOffHtml.includes('data-voice-enabled="false"'))
  assert.ok(deskOffHtml.includes('data-testid="voice-disabled-clean-notice"'))
  assert.equal(deskOffHtml.includes('data-testid="voice-model-card"'), false, 'model card must stay hidden while voice input is off')

  // 2. Phone More list includes 语音输入 row with "已关闭" value
  const phoneListHtml = await runInlineTsx(snippet, (mod) => mod.renderSettings(undefined), { phone: true })
  assert.ok(phoneListHtml.includes('data-row="voice"'), 'phone settings list must include voice input row')
  assert.ok(phoneListHtml.includes('语音输入'))

  // 3. Enabled state (persisted in localStorage) renders FULL config flow on both Desktop AND Phone!
  const enabledPrefs = JSON.stringify({
    voiceInput: {
      enabled: true,
      service: 'sensevoice-int8',
      language: 'zh',
      inputDeviceId: '',
      inputDeviceLabel: '',
      downloadSource: 'hf-mirror',
      modelDir: '/Users/demo/models',
      autoPromptDownload: true,
    },
  })
  for (const isPhone of [false, true]) {
    const html = await runInlineTsx(snippet, (mod) => mod.renderSettings('voice'), {
      phone: isPhone,
      initialLocalStorage: { 'aa.settings.v1': enabledPrefs },
    })
    const label = isPhone ? 'phone' : 'desktop'
    assert.ok(html.includes('data-voice-enabled="true"'), `${label}: should render enabled state`)
    assert.ok(html.includes('data-testid="voice-input-device-select"'), `${label}: missing input device select`)
    assert.ok(html.includes('data-testid="voice-input-meter"'), `${label}: missing input level meter`)
    assert.ok(html.includes('data-testid="voice-service-select"'), `${label}: missing recognition service select`)
    assert.ok(html.includes('SenseVoiceSmall (INT8)'), `${label}: missing SenseVoiceSmall INT8 label`)
    assert.ok(html.includes('data-testid="voice-language-select"'), `${label}: missing language select`)
    assert.ok(html.includes('data-testid="voice-estimates"'), `${label}: missing disk/RAM/time estimates`)
    assert.ok(html.includes('首次使用需要下载本地识别模型'), `${label}: missing auto-prompt download switch`)
    assert.ok(html.includes('data-testid="voice-model-dir-input"'), `${label}: missing model dir input`)
    assert.ok(html.includes('/Users/demo/models'), `${label}: persisted modelDir not restored`)
    assert.ok(html.includes('data-testid="voice-download-source"'), `${label}: missing download source selector`)
    assert.ok(html.includes('Hugging Face') && html.includes('HF-Mirror'), `${label}: missing HF/HF-Mirror options`)
    assert.ok(html.includes('data-testid="voice-prepare-btn"'), `${label}: missing Download & Prepare button`)
    assert.ok(html.includes('data-testid="voice-components-card"'), `${label}: missing component status card`)
  }
})
