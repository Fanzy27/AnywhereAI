import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(here, '..')
const cacheRoot = join(webDir, 'node_modules', '.cache', 'composer-voice-enter-test')

async function runInlineTsx<R>(code: string, run: (mod: any) => R, opts?: { phone?: boolean }): Promise<R> {
  const g = globalThis as Record<string, any>
  const prev = { window: g.window, document: g.document, localStorage: g.localStorage, matchMedia: g.matchMedia }
  const map = new Map<string, string>()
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
      ? q.includes('pointer: coarse')
      : q.includes('min-width: 1100px') || q.includes('min-width: 720px')
    return { matches, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }
  }
  g.localStorage = localStorage
  g.matchMedia = matchMedia
  g.window = {
    localStorage,
    matchMedia,
    navigator: { language: 'zh-CN', languages: ['zh-CN'] },
    location: { hash: '', search: '', pathname: '/' },
    addEventListener: () => {},
    removeEventListener: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
  }
  g.document = { body: {}, activeElement: null, visibilityState: 'visible', addEventListener: () => {}, removeEventListener: () => {}, querySelector: () => null }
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
            const namespaces = ['chat', 'common', 'live', 'projects', 'settings', 'todoLaunch']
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
    g.document = prev.document
    g.localStorage = prev.localStorage
    g.matchMedia = prev.matchMedia
  }
}

async function loadTs<T = Record<string, any>>(rel: string): Promise<T> {
  const out = await build({
    entryPoints: [resolve(webDir, rel)],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<T>
}

interface MockTrack {
  stopped: boolean
  stop: () => void
  addEventListener: (type: string, fn: () => void) => void
  removeEventListener: (type: string, fn: () => void) => void
  emitEnded: () => void
}

function makeMockTrack(): MockTrack {
  const listeners = new Set<() => void>()
  const track: MockTrack = {
    stopped: false,
    stop() { this.stopped = true },
    addEventListener(type, fn) { if (type === 'ended') listeners.add(fn) },
    removeEventListener(type, fn) { if (type === 'ended') listeners.delete(fn) },
    emitEnded() { for (const fn of [...listeners]) fn() },
  }
  return track
}

function makeMockRecognitionCtor(opts?: { availableStatus?: string; onInstance?: (inst: any) => void }) {
  const instances: any[] = []
  class MockRecognition {
    lang = ''
    interimResults = false
    continuous = false
    maxAlternatives = 1
    processLocally?: boolean
    started = false
    stopped = false
    aborted = false
    onstart: (() => void) | null = null
    onresult: ((e: any) => void) | null = null
    onerror: ((e: any) => void) | null = null
    onend: (() => void) | null = null

    constructor() {
      instances.push(this)
      opts?.onInstance?.(this)
    }

    start() {
      this.started = true
      queueMicrotask(() => this.onstart?.())
    }

    stop() {
      this.stopped = true
    }

    abort() {
      this.aborted = true
    }

    emitResult(list: Array<{ text: string; isFinal: boolean }>) {
      const results = list.map((x) => Object.assign([{ transcript: x.text }], { isFinal: x.isFinal }))
      this.onresult?.({ resultIndex: 0, results })
    }

    emitError(error: string, message?: string) {
      this.onerror?.({ error, message })
    }

    emitEnd() {
      this.onend?.()
    }
  }
  if (opts?.availableStatus !== undefined) {
    ;(MockRecognition as any).available = async () => opts.availableStatus
  }
  return { Ctor: MockRecognition as any, instances }
}

const flush = () => new Promise<void>((r) => setTimeout(r, 15))

test('composerKeys: mobile Enter inserts newline while desktop Enter submits', async () => {
  const { shouldEnterInsertNewline, shouldSubmitOnEnterKey } = await loadTs('src/features/chat/composerKeys.ts')

  assert.equal(shouldEnterInsertNewline({ phoneBreakpoint: false, nativeMobile: false, coarseTouchOnly: false }), false)
  assert.equal(shouldEnterInsertNewline({ phoneBreakpoint: true, nativeMobile: false, coarseTouchOnly: false }), true)
  assert.equal(shouldEnterInsertNewline({ phoneBreakpoint: false, nativeMobile: true, coarseTouchOnly: false }), true)
  assert.equal(shouldEnterInsertNewline({ phoneBreakpoint: false, nativeMobile: false, coarseTouchOnly: true }), true)

  const baseEnter = { key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, isComposing: false, keyCode: 13 }

  // Mobile: plain Enter & Shift+Enter never submit; Cmd/Ctrl+Enter submits explicitly; IME guarded
  assert.equal(shouldSubmitOnEnterKey(baseEnter, true), false)
  assert.equal(shouldSubmitOnEnterKey({ ...baseEnter, shiftKey: true }, true), false)
  assert.equal(shouldSubmitOnEnterKey({ ...baseEnter, altKey: true }, true), false)
  assert.equal(shouldSubmitOnEnterKey({ ...baseEnter, metaKey: true }, true), true)
  assert.equal(shouldSubmitOnEnterKey({ ...baseEnter, ctrlKey: true }, true), true)
  assert.equal(shouldSubmitOnEnterKey({ ...baseEnter, metaKey: true, shiftKey: true }, true), false)
  assert.equal(shouldSubmitOnEnterKey({ ...baseEnter, metaKey: true, isComposing: true }, true), false)
  assert.equal(shouldSubmitOnEnterKey({ ...baseEnter, metaKey: true, keyCode: 229 }, true), false)

  // Desktop: plain Enter submits; Shift+Enter inserts newline; Alt+Enter & IME do not submit
  assert.equal(shouldSubmitOnEnterKey(baseEnter, false), true)
  assert.equal(shouldSubmitOnEnterKey({ ...baseEnter, shiftKey: true }, false), false)
  assert.equal(shouldSubmitOnEnterKey({ ...baseEnter, altKey: true }, false), false)
  assert.equal(shouldSubmitOnEnterKey({ ...baseEnter, isComposing: true }, false), false)
  assert.equal(shouldSubmitOnEnterKey({ ...baseEnter, keyCode: 229 }, false), false)
  assert.equal(shouldSubmitOnEnterKey({ ...baseEnter, key: 'a' }, false), false)
})

test('voiceInput: preflight errors (insecure context, unsupported web/capacitor, permission denied, missing mic)', async () => {
  const { startBrowserVoiceSession } = await loadTs('src/features/chat/voiceInput.ts')

  // 1. Insecure context
  let fail: any = null
  startBrowserVoiceSession({
    lang: 'zh',
    mobile: false,
    env: { isSecureContext: false, runtimeKind: 'web', speechCtor: makeMockRecognitionCtor().Ctor },
    callbacks: { onPhase: () => {}, onInterim: () => {}, onComplete: () => {}, onFailure: (f: any) => { fail = f } },
  })
  assert.equal(fail?.kind, 'insecure_context')
  assert.equal(fail?.retryable, false)

  // 2. Unsupported web vs Capacitor WebView
  fail = null
  startBrowserVoiceSession({
    lang: 'zh',
    mobile: false,
    env: { isSecureContext: true, runtimeKind: 'web', speechCtor: undefined },
    callbacks: { onPhase: () => {}, onInterim: () => {}, onComplete: () => {}, onFailure: (f: any) => { fail = f } },
  })
  assert.equal(fail?.kind, 'unsupported')

  fail = null
  startBrowserVoiceSession({
    lang: 'zh',
    mobile: true,
    env: { isSecureContext: true, runtimeKind: 'capacitor', speechCtor: undefined },
    callbacks: { onPhase: () => {}, onInterim: () => {}, onComplete: () => {}, onFailure: (f: any) => { fail = f } },
  })
  assert.equal(fail?.kind, 'capacitor_unsupported')

  // 3. No microphone permission (NotAllowedError)
  fail = null
  startBrowserVoiceSession({
    lang: 'zh',
    mobile: false,
    env: {
      isSecureContext: true,
      runtimeKind: 'web',
      speechCtor: makeMockRecognitionCtor().Ctor,
      mediaDevices: { getUserMedia: async () => { throw Object.assign(new Error('denied'), { name: 'NotAllowedError' }) } },
    },
    callbacks: { onPhase: () => {}, onInterim: () => {}, onComplete: () => {}, onFailure: (f: any) => { fail = f } },
  })
  await flush()
  assert.equal(fail?.kind, 'permission')
  assert.equal(fail?.retryable, true)

  // 4. Missing microphone device (NotFoundError)
  fail = null
  startBrowserVoiceSession({
    lang: 'zh',
    mobile: true,
    env: {
      isSecureContext: true,
      runtimeKind: 'web',
      speechCtor: makeMockRecognitionCtor().Ctor,
      mediaDevices: { getUserMedia: async () => { throw Object.assign(new Error('no mic'), { name: 'NotFoundError' }) } },
    },
    callbacks: { onPhase: () => {}, onInterim: () => {}, onComplete: () => {}, onFailure: (f: any) => { fail = f } },
  })
  await flush()
  assert.equal(fail?.kind, 'device_missing')
  assert.equal(fail?.retryable, true)

  // 5. Electron desktop SpeechRecognition network failure -> electron_unavailable
  fail = null
  const elec = makeMockRecognitionCtor()
  startBrowserVoiceSession({
    lang: 'zh',
    mobile: false,
    env: {
      isSecureContext: true,
      runtimeKind: 'electron',
      speechCtor: elec.Ctor,
      mediaDevices: undefined,
    },
    callbacks: { onPhase: () => {}, onInterim: () => {}, onComplete: () => {}, onFailure: (f: any) => { fail = f } },
  })
  await flush()
  elec.instances[0]!.emitError('network')
  assert.equal(fail?.kind, 'electron_unavailable')
  assert.equal(fail?.retryable, false)
})

test('voiceInput: desktop happy path with live meter, interim text, processLocally, and full cleanup', async () => {
  const { startBrowserVoiceSession } = await loadTs('src/features/chat/voiceInput.ts')
  const track = makeMockTrack()
  let audioClosed = false
  const mock = makeMockRecognitionCtor({ availableStatus: 'available' })
  const phases: string[] = []
  const interims: string[] = []
  let completed = ''
  let failure: any = null

  const ctrl = startBrowserVoiceSession({
    lang: 'zh',
    mobile: false,
    env: {
      isSecureContext: true,
      runtimeKind: 'web',
      speechCtor: mock.Ctor,
      mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }) },
      createAudioContext: () => ({
        state: 'running',
        createAnalyser: () => ({
          fftSize: 256,
          getFloatTimeDomainData: (arr: Float32Array) => { arr.fill(0.25) },
        }),
        createMediaStreamSource: () => ({ connect: () => {} }),
        close: async () => { audioClosed = true },
      }),
    },
    callbacks: {
      onPhase: (p: string) => phases.push(p),
      onInterim: (t: string) => interims.push(t),
      onComplete: (t: string) => { completed = t },
      onFailure: (f: any) => { failure = f },
    },
  })

  await flush()
  assert.equal(mock.instances.length, 1)
  assert.equal(mock.instances[0]!.lang, 'zh-CN')
  assert.equal(mock.instances[0]!.continuous, true)
  assert.equal(mock.instances[0]!.processLocally, true)
  assert.equal(ctrl.hasMeter(), true)
  assert.ok(ctrl.amplitude() > 0.5)

  mock.instances[0]!.emitResult([{ text: '帮我看看', isFinal: false }])
  assert.deepEqual(interims, ['帮我看看'])
  mock.instances[0]!.emitResult([{ text: '帮我看看这个问题', isFinal: true }])

  ctrl.stop()
  assert.ok(phases.includes('transcribing'))
  assert.equal(track.stopped, true)
  mock.instances[0]!.emitEnd()

  assert.equal(failure, null)
  assert.equal(completed, '帮我看看这个问题')
  assert.equal(audioClosed, true)
  assert.deepEqual(phases, ['requesting', 'recording', 'transcribing'])
})

test('voiceInput: mobile releases preflight mic stream before starting SpeechRecognition', async () => {
  const { startBrowserVoiceSession } = await loadTs('src/features/chat/voiceInput.ts')
  const track = makeMockTrack()
  let trackStoppedAtRecStart = false
  const mock = makeMockRecognitionCtor({
    onInstance: () => { trackStoppedAtRecStart = track.stopped },
  })
  let completed = ''

  const ctrl = startBrowserVoiceSession({
    lang: 'en',
    mobile: true,
    env: {
      isSecureContext: true,
      runtimeKind: 'web',
      speechCtor: mock.Ctor,
      mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }) },
    },
    callbacks: {
      onPhase: () => {},
      onInterim: () => {},
      onComplete: (t: string) => { completed = t },
      onFailure: () => {},
    },
  })

  await flush()
  assert.equal(trackStoppedAtRecStart, true, 'mobile preflight track must be stopped before SpeechRecognition starts')
  assert.equal(mock.instances[0]!.continuous, false)
  assert.equal(mock.instances[0]!.lang, 'en-US')
  assert.equal(ctrl.hasMeter(), false)

  mock.instances[0]!.emitResult([{ text: 'Hello world', isFinal: true }])
  mock.instances[0]!.emitEnd()
  assert.equal(completed, 'Hello world')
})

test('voiceInput: silent recording reports silent error; partial speech survives trailing no-speech', async () => {
  const { startBrowserVoiceSession } = await loadTs('src/features/chat/voiceInput.ts')

  // Case A: completely silent -> silent failure
  const mockA = makeMockRecognitionCtor()
  let failA: any = null
  const ctrlA = startBrowserVoiceSession({
    lang: 'zh',
    mobile: false,
    env: { isSecureContext: true, runtimeKind: 'web', speechCtor: mockA.Ctor, mediaDevices: undefined },
    callbacks: { onPhase: () => {}, onInterim: () => {}, onComplete: () => {}, onFailure: (f: any) => { failA = f } },
  })
  await flush()
  ctrlA.stop()
  mockA.instances[0]!.emitError('no-speech')
  mockA.instances[0]!.emitEnd()
  assert.equal(failA?.kind, 'silent')
  assert.equal(failA?.retryable, true)

  // Case B: spoken text followed by pause (no-speech + onend) -> preserves transcript
  const mockB = makeMockRecognitionCtor()
  let doneB = ''
  let failB: any = null
  startBrowserVoiceSession({
    lang: 'zh',
    mobile: false,
    env: { isSecureContext: true, runtimeKind: 'web', speechCtor: mockB.Ctor, mediaDevices: undefined },
    callbacks: { onPhase: () => {}, onInterim: () => {}, onComplete: (t: string) => { doneB = t }, onFailure: (f: any) => { failB = f } },
  })
  await flush()
  mockB.instances[0]!.emitResult([{ text: '先查一下日志', isFinal: true }])
  mockB.instances[0]!.emitError('no-speech')
  mockB.instances[0]!.emitEnd()
  assert.equal(failB, null)
  assert.equal(doneB, '先查一下日志')
})

test('voiceInput: cancel during pending permission releases late tracks; track disconnect emits interrupted', async () => {
  const { startBrowserVoiceSession } = await loadTs('src/features/chat/voiceInput.ts')

  // Late permission grant after cancel
  const lateTrack = makeMockTrack()
  let resolveGUM!: (s: any) => void
  const gumPromise = new Promise<any>((r) => { resolveGUM = r })
  const mock1 = makeMockRecognitionCtor()
  let gotFailure = false
  const ctrl1 = startBrowserVoiceSession({
    lang: 'zh',
    mobile: false,
    env: {
      isSecureContext: true,
      runtimeKind: 'web',
      speechCtor: mock1.Ctor,
      mediaDevices: { getUserMedia: () => gumPromise },
    },
    callbacks: { onPhase: () => {}, onInterim: () => {}, onComplete: () => {}, onFailure: () => { gotFailure = true } },
  })
  ctrl1.cancel()
  resolveGUM({ getTracks: () => [lateTrack], getAudioTracks: () => [lateTrack] })
  await flush()
  assert.equal(lateTrack.stopped, true, 'late-granted mic track must be stopped immediately after cancel')
  assert.equal(mock1.instances.length, 0)
  assert.equal(gotFailure, false)

  // Mid-recording mic disconnect -> interrupted
  const liveTrack = makeMockTrack()
  const mock2 = makeMockRecognitionCtor()
  let fail2: any = null
  startBrowserVoiceSession({
    lang: 'zh',
    mobile: false,
    env: {
      isSecureContext: true,
      runtimeKind: 'web',
      speechCtor: mock2.Ctor,
      mediaDevices: { getUserMedia: async () => ({ getTracks: () => [liveTrack], getAudioTracks: () => [liveTrack] }) },
    },
    callbacks: { onPhase: () => {}, onInterim: () => {}, onComplete: () => {}, onFailure: (f: any) => { fail2 = f } },
  })
  await flush()
  liveTrack.emitEnded()
  assert.equal(fail2?.kind, 'interrupted')
  assert.equal(mock2.instances[0]!.aborted, true)
})

test('voiceInput: caret insertion, CJK/Latin spacing, draft conflict protection, and custom engine seam', async () => {
  const { insertVoiceTranscript, collectRecognitionTranscript, registerVoiceEngine, startVoiceSession, voiceFailureKey } =
    await loadTs('src/features/chat/voiceInput.ts')

  // Smart CJK & Latin spacing
  assert.deepEqual(
    insertVoiceTranscript('请检查', { baseText: '请检查', start: 3, end: 3 }, '接口返回'),
    { ok: true, text: '请检查接口返回', caret: 7 },
  )
  assert.deepEqual(
    insertVoiceTranscript('hello', { baseText: 'hello', start: 5, end: 5 }, 'world'),
    { ok: true, text: 'hello world', caret: 11 },
  )
  // Replace middle selection
  assert.deepEqual(
    insertVoiceTranscript('alpha beta gamma', { baseText: 'alpha beta gamma', start: 6, end: 10 }, 'delta'),
    { ok: true, text: 'alpha delta gamma', caret: 11 },
  )
  // Concurrent draft edit triggers conflict protection (DSH behavior)
  assert.deepEqual(
    insertVoiceTranscript('user edited draft', { baseText: 'original', start: 8, end: 8 }, 'spoken text'),
    { ok: false, pending: 'spoken text' },
  )
  // Explicit forceInsert overrides conflict at current span
  assert.deepEqual(
    insertVoiceTranscript('user edited', { baseText: 'user edited', start: 11, end: 11 }, 'spoken', true),
    { ok: true, text: 'user edited spoken', caret: 18 },
  )

  // Duplicate Android final segment guard + Latin spacing
  const collected = collectRecognitionTranscript([
    Object.assign([{ transcript: 'hello' }], { isFinal: true }),
    Object.assign([{ transcript: 'hello' }], { isFinal: true }),
    Object.assign([{ transcript: 'world' }], { isFinal: false }),
  ])
  assert.equal(collected.finalText, 'hello')
  assert.equal(collected.interimText, 'world')
  assert.equal(collected.combined, 'hello world')

  // Custom provider seam (ready for future local DSH SenseVoice bridge)
  let customCalled = false
  registerVoiceEngine({
    id: 'local-sensevoice-mock',
    start(opts: any) {
      customCalled = true
      opts.callbacks.onComplete('来自本地识别')
      return { stop: () => {}, cancel: () => {}, amplitude: () => 0, hasMeter: () => false }
    },
  })
  let customOut = ''
  try {
    startVoiceSession({
      lang: 'zh',
      mobile: false,
      callbacks: { onPhase: () => {}, onInterim: () => {}, onComplete: (t: string) => { customOut = t }, onFailure: () => {} },
    })
  } finally {
    registerVoiceEngine(null)
  }
  assert.equal(customCalled, true)
  assert.equal(customOut, '来自本地识别')

  // Every VoiceFailureKind maps to an existing key in both zh/chat.ts and en/chat.ts
  const zhChat = readFileSync(resolve(webDir, 'src/i18n/zh/chat.ts'), 'utf8')
  const enChat = readFileSync(resolve(webDir, 'src/i18n/en/chat.ts'), 'utf8')
  const allKinds = [
    'disabled', 'insecure_context', 'unsupported', 'capacitor_unsupported', 'electron_unavailable',
    'model_unprepared', 'on_device_unavailable', 'too_large',
    'permission', 'device_missing', 'silent', 'interrupted', 'network', 'language_unsupported', 'failed',
  ] as const
  for (const k of allKinds) {
    const key = voiceFailureKey(k)
    assert.ok(zhChat.includes(`"${key}":`), `zh/chat.ts missing key ${key}`)
    assert.ok(enChat.includes(`"${key}":`), `en/chat.ts missing key ${key}`)
  }
})

test('audioCapture: canonical 16kHz mono PCM16 WAV encoding, base64, and linear resampling', async () => {
  const { encodePcm16Wav, bytesToBase64, resampleMonoLinear } = await loadTs('src/features/chat/audioCapture.ts')
  const samples = new Float32Array([0, 0.5, -0.5, 1.5, -1.5])
  const wav = encodePcm16Wav(samples, 16000)
  assert.equal(wav.byteLength, 44 + samples.length * 2)
  const buf = Buffer.from(wav)
  assert.equal(buf.toString('ascii', 0, 4), 'RIFF')
  assert.equal(buf.readUInt32LE(4), 36 + samples.length * 2)
  assert.equal(buf.toString('ascii', 8, 12), 'WAVE')
  assert.equal(buf.toString('ascii', 12, 16), 'fmt ')
  assert.equal(buf.readUInt32LE(16), 16)
  assert.equal(buf.readUInt16LE(20), 1)
  assert.equal(buf.readUInt16LE(22), 1)
  assert.equal(buf.readUInt32LE(24), 16000)
  assert.equal(buf.readUInt16LE(34), 16)
  assert.equal(buf.toString('ascii', 36, 40), 'data')
  assert.equal(buf.readUInt32LE(40), samples.length * 2)
  assert.equal(buf.readInt16LE(44), 0)
  assert.equal(buf.readInt16LE(50), 32767)
  assert.equal(buf.readInt16LE(52), -32768)

  const b64 = bytesToBase64(wav)
  assert.deepEqual(Buffer.from(b64, 'base64'), buf)

  const down = resampleMonoLinear(new Float32Array(4800).fill(0.25), 48000, 16000)
  assert.equal(down.length, 1600)
  assert.ok(Math.abs(down[100]! - 0.25) < 1e-5)
})

test('voiceInput: Electron aaSpeech local flow (unprepared -> prepare -> macOS permission -> WAV -> transcribe -> silent/cancel)', async () => {
  const { startVoiceSession, prepareVoiceModel } = await loadTs('src/features/chat/voiceInput.ts')
  const { encodePcm16Wav, bytesToBase64 } = await loadTs('src/features/chat/audioCapture.ts')
  const fakeWav = encodePcm16Wav(new Float32Array(1600).fill(0.1), 16000)
  const fakeB64 = bytesToBase64(fakeWav)

  const statusListeners = new Set<(s: any) => void>()
  let phase = 'unprepared'
  let micPermission = 'not-determined'
  let micGrantNext = true
  let nextTranscript = '本地桌面转写结果'
  let cancelTranscribeCalls = 0
  let requestMicCalls = 0
  let lastTranscribed: any = null

  const makeSnap = (extra?: Record<string, unknown>) => ({
    available: true,
    phase,
    modelSizeMb: 241,
    maxAudioBytes: 4 * 1024 * 1024,
    maxDurationSeconds: 120,
    micPermission,
    ...extra,
  })

  const electronSpeech = {
    async status() { return { ok: true as const, value: makeSnap() } },
    async requestMicPermission() {
      requestMicCalls += 1
      micPermission = micGrantNext ? 'granted' : 'denied'
      return { ok: true as const, value: { granted: micGrantNext, status: micPermission } }
    },
    async prepare() {
      phase = 'downloading'
      for (const cb of statusListeners) cb(makeSnap({ progress: { resource: 'model.int8.onnx', completedBytes: 120, totalBytes: 240, pct: 50 } }))
      phase = 'verifying'
      for (const cb of statusListeners) cb(makeSnap())
      phase = 'standby'
      const snap = makeSnap()
      for (const cb of statusListeners) cb(snap)
      return { ok: true as const, value: snap }
    },
    async cancelPrepare() { return { ok: true as const, value: makeSnap() } },
    async transcribe(input: { audioBase64: string; language?: string }) {
      lastTranscribed = input
      return { ok: true as const, value: { text: nextTranscript, audioSeconds: 1.2, inferenceSeconds: 0.15 } }
    },
    async cancelTranscribe() { cancelTranscribeCalls += 1; return { ok: true as const, value: { ok: true } } },
    onStatus(cb: (s: any) => void) { statusListeners.add(cb); return () => statusListeners.delete(cb) },
  }

  // 1. Unprepared model prompts one-click download instead of failing generically
  let fail1: any = null
  startVoiceSession({
    lang: 'zh',
    mobile: false,
    env: { runtimeKind: 'electron', electronSpeech },
    callbacks: { onPhase: () => {}, onInterim: () => {}, onComplete: () => {}, onFailure: (f: any) => { fail1 = f } },
  })
  await flush()
  assert.equal(fail1?.kind, 'model_unprepared')
  assert.equal(fail1?.prepareTarget, 'electron')
  assert.equal(fail1?.modelSizeMb, 241)

  // 2. prepareVoiceModel streams progress and signals ready
  const progEvents: any[] = []
  let prepReady = false
  prepareVoiceModel({
    target: 'electron',
    env: { electronSpeech },
    onProgress: (p: any) => progEvents.push(p),
    onReady: () => { prepReady = true },
    onFailure: (f: any) => assert.fail(`unexpected prepare failure: ${JSON.stringify(f)}`),
  })
  await flush()
  assert.equal(prepReady, true)
  assert.ok(progEvents.some((p) => p.phase === 'downloading' && p.pct === 50))
  assert.ok(progEvents.some((p) => p.phase === 'verifying'))

  // 3. macOS permission denied -> permission failure (retryable)
  micGrantNext = false
  let failPerm: any = null
  startVoiceSession({
    lang: 'zh',
    mobile: false,
    env: { runtimeKind: 'electron', electronSpeech },
    callbacks: { onPhase: () => {}, onInterim: () => {}, onComplete: () => {}, onFailure: (f: any) => { failPerm = f } },
  })
  await flush()
  assert.equal(requestMicCalls, 1)
  assert.equal(failPerm?.kind, 'permission')
  assert.equal(failPerm?.retryable, true)

  // 4. Happy path: macOS granted -> WAV capture -> live meter -> stop -> local transcribe -> text
  micPermission = 'not-determined'
  micGrantNext = true
  const phases: string[] = []
  let outText = ''
  let recorderStopped = false
  const ctrl = startVoiceSession({
    lang: 'zh',
    mobile: false,
    env: {
      runtimeKind: 'electron',
      electronSpeech,
      startWavRecording: async () => ({
        stop: async () => { recorderStopped = true; return { wav: fakeWav, base64: fakeB64, durationMs: 1200, peakRms: 0.1 } },
        cancel: () => {},
        amplitude: () => 0.6,
        hasMeter: () => true,
      }),
    },
    callbacks: {
      onPhase: (p: string) => phases.push(p),
      onInterim: () => {},
      onComplete: (t: string) => { outText = t },
      onFailure: (f: any) => assert.fail(`unexpected failure: ${JSON.stringify(f)}`),
    },
  })
  await flush()
  assert.equal(ctrl.hasMeter(), true)
  assert.equal(ctrl.amplitude(), 0.6)
  ctrl.stop()
  await flush()
  assert.equal(recorderStopped, true)
  assert.equal(lastTranscribed?.language, 'zh')
  assert.equal(lastTranscribed?.audioBase64, fakeB64)
  assert.equal(outText, '本地桌面转写结果')
  assert.deepEqual(phases, ['requesting', 'recording', 'transcribing'])

  // 5. Silent transcript -> silent failure
  nextTranscript = '   '
  let silentFail: any = null
  const ctrlSilent = startVoiceSession({
    lang: 'zh',
    mobile: false,
    env: {
      runtimeKind: 'electron',
      electronSpeech,
      startWavRecording: async () => ({
        stop: async () => ({ wav: fakeWav, base64: fakeB64, durationMs: 800, peakRms: 0.001 }),
        cancel: () => {},
        amplitude: () => 0,
        hasMeter: () => true,
      }),
    },
    callbacks: { onPhase: () => {}, onInterim: () => {}, onComplete: () => {}, onFailure: (f: any) => { silentFail = f } },
  })
  await flush()
  ctrlSilent.stop()
  await flush()
  assert.equal(silentFail?.kind, 'silent')

  // 6. Missing mic hardware -> device_missing; cancel during transcribe calls cancelTranscribe
  let noMicFail: any = null
  startVoiceSession({
    lang: 'zh',
    mobile: false,
    env: {
      runtimeKind: 'electron',
      electronSpeech,
      startWavRecording: async () => { throw Object.assign(new Error('no mic'), { name: 'NotFoundError' }) },
    },
    callbacks: { onPhase: () => {}, onInterim: () => {}, onComplete: () => {}, onFailure: (f: any) => { noMicFail = f } },
  })
  await flush()
  assert.equal(noMicFail?.kind, 'device_missing')

  const slowElectron = {
    ...electronSpeech,
    transcribe: () => new Promise<any>(() => {}),
  }
  const ctrlCancel = startVoiceSession({
    lang: 'zh',
    mobile: false,
    env: {
      runtimeKind: 'electron',
      electronSpeech: slowElectron,
      startWavRecording: async () => ({
        stop: async () => ({ wav: fakeWav, base64: fakeB64, durationMs: 500, peakRms: 0.1 }),
        cancel: () => {},
        amplitude: () => 0.1,
        hasMeter: () => true,
      }),
    },
    callbacks: { onPhase: () => {}, onInterim: () => {}, onComplete: () => {}, onFailure: () => {} },
  })
  await flush()
  ctrlCancel.stop()
  await flush()
  ctrlCancel.cancel()
  assert.equal(cancelTranscribeCalls, 1)
})

test('voiceInput: Capacitor mobile on-device plugin + own-Hub fallback + third-party cloud refusal', async () => {
  const { startVoiceSession, prepareVoiceModel } = await loadTs('src/features/chat/voiceInput.ts')
  const { encodePcm16Wav, bytesToBase64 } = await loadTs('src/features/chat/audioCapture.ts')
  const fakeWav = encodePcm16Wav(new Float32Array(1600).fill(0.2), 16000)
  const fakeB64 = bytesToBase64(fakeWav)

  function makeMockCapPlugin(opts?: { hasMicrophone?: boolean; onDeviceAvailable?: boolean; startErrorCode?: string; micGrant?: boolean }) {
    const listeners = new Map<string, Set<(d: any) => void>>()
    let removedCount = 0
    let stoppedCount = 0
    let cancelledCount = 0
    let micReqCount = 0
    const plugin = {
      async getCapabilities() {
        return {
          platform: 'ios',
          hasMicrophone: opts?.hasMicrophone ?? true,
          onDeviceAvailable: opts?.onDeviceAvailable ?? true,
          micPermission: 'prompt',
        }
      },
      async requestMicrophonePermission() {
        micReqCount += 1
        return { granted: opts?.micGrant ?? true, status: (opts?.micGrant ?? true) ? 'granted' : 'denied' }
      },
      async start() {
        if (opts?.startErrorCode) {
          throw Object.assign(new Error(opts.startErrorCode), { code: opts.startErrorCode })
        }
        return { onDevice: true }
      },
      async stop() { stoppedCount += 1 },
      async cancel() { cancelledCount += 1 },
      addListener(name: string, fn: (d: any) => void) {
        if (!listeners.has(name)) listeners.set(name, new Set())
        listeners.get(name)!.add(fn)
        return Promise.resolve({
          remove: () => {
            listeners.get(name)?.delete(fn)
            removedCount += 1
          },
        })
      },
    }
    const emit = (name: string, data: any) => {
      for (const fn of [...(listeners.get(name) ?? [])]) fn(data)
    }
    return { plugin, emit, stats: () => ({ removedCount, stoppedCount, cancelledCount, micReqCount }) }
  }

  // 1. On-device happy path (RMS meter + partial + final + listener cleanup)
  const cap1 = makeMockCapPlugin({ onDeviceAvailable: true })
  const phases1: string[] = []
  const interims1: string[] = []
  let done1 = ''
  const ctrl1 = startVoiceSession({
    lang: 'zh',
    mobile: true,
    env: { runtimeKind: 'capacitor', capacitorSpeech: cap1.plugin, hubSpeech: undefined },
    callbacks: {
      onPhase: (p: string) => phases1.push(p),
      onInterim: (t: string) => interims1.push(t),
      onComplete: (t: string) => { done1 = t },
      onFailure: (f: any) => assert.fail(`unexpected cap failure: ${JSON.stringify(f)}`),
    },
  })
  await flush()
  cap1.emit('speechLevel', { level: 0.72 })
  assert.equal(ctrl1.hasMeter(), true)
  assert.equal(ctrl1.amplitude(), 0.72)
  cap1.emit('speechPartial', { text: '手机离线' })
  assert.deepEqual(interims1, ['手机离线'])
  ctrl1.stop()
  cap1.emit('speechResult', { text: '手机离线识别结果' })
  await flush()
  assert.equal(done1, '手机离线识别结果')
  assert.deepEqual(phases1, ['requesting', 'recording', 'transcribing'])
  assert.equal(cap1.stats().stoppedCount, 1)
  assert.ok(cap1.stats().removedCount >= 5)

  // 2. Native mic permission denied -> permission
  const capPerm = makeMockCapPlugin({ onDeviceAvailable: true, startErrorCode: 'permission' })
  let permFail: any = null
  startVoiceSession({
    lang: 'zh',
    mobile: true,
    env: { runtimeKind: 'capacitor', capacitorSpeech: capPerm.plugin, hubSpeech: undefined },
    callbacks: { onPhase: () => {}, onInterim: () => {}, onComplete: () => {}, onFailure: (f: any) => { permFail = f } },
  })
  await flush()
  assert.equal(permFail?.kind, 'permission')
  assert.equal(permFail?.retryable, true)

  // 3. Missing microphone hardware -> device_missing
  const capNoMic = makeMockCapPlugin({ hasMicrophone: false, onDeviceAvailable: false })
  let noMicFail: any = null
  startVoiceSession({
    lang: 'zh',
    mobile: true,
    env: { runtimeKind: 'capacitor', capacitorSpeech: capNoMic.plugin, hubSpeech: undefined },
    callbacks: { onPhase: () => {}, onInterim: () => {}, onComplete: () => {}, onFailure: (f: any) => { noMicFail = f } },
  })
  await flush()
  assert.equal(noMicFail?.kind, 'device_missing')

  // 4. On-device unavailable + own Hub local SenseVoice ready -> falls back cleanly to own Hub!
  const capHub = makeMockCapPlugin({ onDeviceAvailable: false, micGrant: true })
  let hubText = ''
  const ctrlHub = startVoiceSession({
    lang: 'zh',
    mobile: true,
    env: {
      runtimeKind: 'capacitor',
      capacitorSpeech: capHub.plugin,
      hubSpeech: {
        status: async () => ({ available: true, phase: 'standby', modelSizeMb: 241, maxAudioBytes: 4 * 1024 * 1024, maxDurationSeconds: 120 }),
        prepare: async () => ({ available: true, phase: 'standby', modelSizeMb: 241, maxAudioBytes: 4 * 1024 * 1024, maxDurationSeconds: 120 }),
        cancelPrepare: async () => ({ available: true, phase: 'unprepared', modelSizeMb: 241, maxAudioBytes: 4 * 1024 * 1024, maxDurationSeconds: 120 }),
        transcribe: async () => ({ text: '来自自有中枢识别', audioSeconds: 1.0, inferenceSeconds: 0.2 }),
      },
      startWavRecording: async () => ({
        stop: async () => ({ wav: fakeWav, base64: fakeB64, durationMs: 1000, peakRms: 0.2 }),
        cancel: () => {},
        amplitude: () => 0.4,
        hasMeter: () => true,
      }),
    },
    callbacks: {
      onPhase: () => {},
      onInterim: () => {},
      onComplete: (t: string) => { hubText = t },
      onFailure: (f: any) => assert.fail(`unexpected hub fallback failure: ${JSON.stringify(f)}`),
    },
  })
  await flush()
  assert.equal(capHub.stats().micReqCount, 1)
  ctrlHub.stop()
  await flush()
  assert.equal(hubText, '来自自有中枢识别')

  // 5. On-device unavailable + Hub unavailable -> refuses third-party cloud with explicit on_device_unavailable
  const capNoCloud = makeMockCapPlugin({ onDeviceAvailable: false })
  let noCloudFail: any = null
  startVoiceSession({
    lang: 'zh',
    mobile: true,
    env: {
      runtimeKind: 'capacitor',
      capacitorSpeech: capNoCloud.plugin,
      hubSpeech: {
        status: async () => ({ available: false, phase: 'unavailable', modelSizeMb: 0, maxAudioBytes: 4 * 1024 * 1024, maxDurationSeconds: 120 }),
        prepare: async () => ({ available: false, phase: 'unavailable', modelSizeMb: 0, maxAudioBytes: 4 * 1024 * 1024, maxDurationSeconds: 120 }),
        cancelPrepare: async () => ({ available: false, phase: 'unavailable', modelSizeMb: 0, maxAudioBytes: 4 * 1024 * 1024, maxDurationSeconds: 120 }),
        transcribe: async () => { throw new Error('should not call transcribe') },
      },
    },
    callbacks: { onPhase: () => {}, onInterim: () => {}, onComplete: () => {}, onFailure: (f: any) => { noCloudFail = f } },
  })
  await flush()
  assert.equal(noCloudFail?.kind, 'on_device_unavailable')
  assert.equal(noCloudFail?.retryable, false)

  // 6. Hub model prepare polling reaches ready
  let hubPollStep = 0
  const hubProg: any[] = []
  let hubReady = false
  prepareVoiceModel({
    target: 'hub',
    env: {
      hubPollIntervalMs: 5,
      hubSpeech: {
        prepare: async () => ({
          available: true, phase: 'downloading', modelSizeMb: 241, maxAudioBytes: 4 * 1024 * 1024, maxDurationSeconds: 120,
          progress: { resource: 'model.int8.onnx', completedBytes: 100, totalBytes: 400, pct: 25 },
        }),
        status: async () => {
          hubPollStep += 1
          if (hubPollStep === 1) {
            return {
              available: true, phase: 'downloading', modelSizeMb: 241, maxAudioBytes: 4 * 1024 * 1024, maxDurationSeconds: 120,
              progress: { resource: 'model.int8.onnx', completedBytes: 300, totalBytes: 400, pct: 75 },
            }
          }
          return { available: true, phase: 'standby', modelSizeMb: 241, maxAudioBytes: 4 * 1024 * 1024, maxDurationSeconds: 120 }
        },
        cancelPrepare: async () => ({ available: true, phase: 'unprepared', modelSizeMb: 241, maxAudioBytes: 4 * 1024 * 1024, maxDurationSeconds: 120 }),
        transcribe: async () => ({ text: '', audioSeconds: 0, inferenceSeconds: 0 }),
      },
    },
    onProgress: (p: any) => hubProg.push(p),
    onReady: () => { hubReady = true },
    onFailure: (f: any) => assert.fail(`unexpected hub prepare failure: ${JSON.stringify(f)}`),
  })
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(hubReady, true)
  assert.ok(hubProg.some((p) => p.target === 'hub' && p.pct === 25))
  assert.ok(hubProg.some((p) => p.target === 'hub' && p.pct === 75))
})

test('Composer SSR: live mode (runtime set) exposes voice button on both desktop and phone and sets enterKeyHint', async () => {
  const snippet = `
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { StoreProvider } from './src/lib/store'
    import { Composer } from './src/features/chat/Composer'
    export function renderLive(text: string) {
      return renderToStaticMarkup(
        <StoreProvider>
          <Composer
            name="Claude"
            cli={true}
            draft={{ text, attachments: [] }}
            onDraft={() => {}}
            prefs={{ model: 'claude-sonnet', effort: 'medium', permission: 'write', plan: false }}
            onPrefs={() => {}}
            busy={false}
            disabled={false}
            notes={[]}
            onSend={() => {}}
            onStop={() => {}}
            onCommand={() => {}}
            runtime={{ model: 'claude-sonnet', permission: 'write', hint: '' }}
          />
        </StoreProvider>
      )
    }
  `

  const deskHtml = await runInlineTsx(snippet, (mod) => mod.renderLive(''), { phone: false })
  assert.ok(deskHtml.includes('data-voice-trigger="desktop"'), 'live desktop composer must render voice button')
  assert.ok(deskHtml.includes('data-voice-enabled="false"'), 'desktop composer voice input must default to disabled')
  assert.ok(deskHtml.includes('enterKeyHint="send"') || deskHtml.includes('enterkeyhint="send"'), 'desktop textarea should advertise enterKeyHint=send')

  const { phoneEmptyHtml, phoneFilledHtml } = await runInlineTsx(
    snippet,
    (mod) => ({ phoneEmptyHtml: mod.renderLive(''), phoneFilledHtml: mod.renderLive('已有文本') }),
    { phone: true },
  )
  assert.ok(phoneEmptyHtml.includes('data-voice-trigger="phone"'), 'live phone composer must render voice button when empty')
  assert.ok(phoneEmptyHtml.includes('data-voice-enabled="false"'), 'phone composer voice input must default to disabled')
  assert.ok(phoneFilledHtml.includes('data-voice-trigger="phone"'), 'live phone composer must keep voice button when text is present')
  assert.ok(phoneFilledHtml.includes('class="ph-send"'), 'phone composer must render explicit send button')
  assert.ok(phoneEmptyHtml.includes('enterKeyHint="enter"') || phoneEmptyHtml.includes('enterkeyhint="enter"'), 'phone textarea must advertise enterKeyHint=enter')
})

test('voiceInput: default-off opt-in guard, inputDeviceId/speechLanguage forwarding, and strictLocalOnly cloud refusal', async () => {
  const { startVoiceSession } = await loadTs('src/features/chat/voiceInput.ts')
  const { encodePcm16Wav, bytesToBase64 } = await loadTs('src/features/chat/audioCapture.ts')
  const fakeWav = encodePcm16Wav(new Float32Array(1600).fill(0.15), 16000)
  const fakeB64 = bytesToBase64(fakeWav)

  // 1. enabled: false refuses immediately without touching mic or backend
  let backendTouched = false
  let disabledFail: any = null
  startVoiceSession({
    lang: 'zh',
    mobile: false,
    enabled: false,
    env: {
      runtimeKind: 'electron',
      electronSpeech: {
        status: async () => { backendTouched = true; throw new Error('must not touch') },
        requestMicPermission: async () => { backendTouched = true; throw new Error('must not touch') },
        prepare: async () => { backendTouched = true; throw new Error('must not touch') },
        cancelPrepare: async () => { backendTouched = true; throw new Error('must not touch') },
        transcribe: async () => { backendTouched = true; throw new Error('must not touch') },
        cancelTranscribe: async () => { backendTouched = true; throw new Error('must not touch') },
        onStatus: () => () => {},
      },
    },
    callbacks: { onPhase: () => {}, onInterim: () => {}, onComplete: () => {}, onFailure: (f: any) => { disabledFail = f } },
  })
  assert.equal(disabledFail?.kind, 'disabled')
  assert.equal(backendTouched, false)

  // 2. Electron backend reporting enabled=false also settles to disabled
  let elecOffFail: any = null
  startVoiceSession({
    lang: 'zh',
    mobile: false,
    enabled: true,
    env: {
      runtimeKind: 'electron',
      electronSpeech: {
        status: async () => ({
          ok: true as const,
          value: { available: true, enabled: false, phase: 'standby', modelSizeMb: 241, maxAudioBytes: 4 * 1024 * 1024, maxDurationSeconds: 120, micPermission: 'granted' as const },
        }),
        requestMicPermission: async () => ({ ok: true as const, value: { granted: true, status: 'granted' } }),
        prepare: async () => ({ ok: false as const, error: { code: 'E_SPEECH_DISABLED' } }),
        cancelPrepare: async () => ({ ok: false as const, error: { code: 'E_SPEECH_DISABLED' } }),
        transcribe: async () => ({ ok: false as const, error: { code: 'E_SPEECH_DISABLED' } }),
        cancelTranscribe: async () => ({ ok: true as const, value: { ok: true } }),
        onStatus: () => () => {},
      },
    },
    callbacks: { onPhase: () => {}, onInterim: () => {}, onComplete: () => {}, onFailure: (f: any) => { elecOffFail = f } },
  })
  await flush()
  assert.equal(elecOffFail?.kind, 'disabled')

  // 3. Explicit inputDeviceId & speechLanguage are forwarded to WAV recorder and transcriber
  let capturedDeviceId: string | undefined
  let transcribedLang: string | undefined
  let doneText = ''
  const ctrl = startVoiceSession({
    lang: 'zh',
    mobile: false,
    enabled: true,
    inputDeviceId: 'usb-mic-99',
    speechLanguage: 'yue',
    env: {
      runtimeKind: 'electron',
      electronSpeech: {
        status: async () => ({
          ok: true as const,
          value: { available: true, enabled: true, phase: 'standby', modelSizeMb: 241, maxAudioBytes: 4 * 1024 * 1024, maxDurationSeconds: 120, micPermission: 'granted' as const },
        }),
        requestMicPermission: async () => ({ ok: true as const, value: { granted: true, status: 'granted' } }),
        prepare: async () => ({ ok: false as const, error: { code: 'E_SPEECH_FAILED' } }),
        cancelPrepare: async () => ({ ok: false as const, error: { code: 'E_SPEECH_FAILED' } }),
        transcribe: async (inp: any) => {
          transcribedLang = inp.language
          return { ok: true as const, value: { text: '粤语测试', audioSeconds: 0.5, inferenceSeconds: 0.1 } }
        },
        cancelTranscribe: async () => ({ ok: true as const, value: { ok: true } }),
        onStatus: () => () => {},
      },
      startWavRecording: async (opts: any) => {
        capturedDeviceId = opts.deviceId
        return {
          stop: async () => ({ wav: fakeWav, base64: fakeB64, durationMs: 500, peakRms: 0.2 }),
          cancel: () => {},
          amplitude: () => 0.3,
          hasMeter: () => true,
        }
      },
    },
    callbacks: {
      onPhase: () => {},
      onInterim: () => {},
      onComplete: (t: string) => { doneText = t },
      onFailure: (f: any) => assert.fail(`unexpected failure: ${JSON.stringify(f)}`),
    },
  })
  await flush()
  ctrl.stop()
  await flush()
  assert.equal(capturedDeviceId, 'usb-mic-99')
  assert.equal(transcribedLang, 'yue')
  assert.equal(doneText, '粤语测试')

  // 4. Web strictLocalOnly refuses cloud-only Web Speech when no Hub & no processLocally
  let cloudRefusal: any = null
  const cloudOnlyMock = makeMockRecognitionCtor({ availableStatus: 'unavailable' })
  startVoiceSession({
    lang: 'zh',
    mobile: false,
    enabled: true,
    strictLocalOnly: true,
    env: {
      isSecureContext: true,
      runtimeKind: 'web',
      hubSpeech: undefined,
      speechCtor: cloudOnlyMock.Ctor,
      mediaDevices: undefined,
    },
    callbacks: { onPhase: () => {}, onInterim: () => {}, onComplete: () => {}, onFailure: (f: any) => { cloudRefusal = f } },
  })
  await flush()
  assert.equal(cloudRefusal?.kind, 'on_device_unavailable')
  assert.equal(cloudOnlyMock.instances[0]?.started, false, 'must not start cloud-only browser SpeechRecognition')
})

