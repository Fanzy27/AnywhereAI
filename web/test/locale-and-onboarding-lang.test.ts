import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { build, type Plugin } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')

const makeViteShimPlugin = (): Plugin => ({
  name: 'vite-shim-locale-onb',
  setup(b) {
    b.onResolve({ filter: /\.(css|png|jpg|jpeg|webp|woff2?)$/ }, (args) => ({ path: args.path, namespace: 'empty-asset' }))
    b.onLoad({ filter: /.*/, namespace: 'empty-asset' }, () => ({ contents: 'export default ""', loader: 'js' }))
    b.onResolve({ filter: /\?raw$/ }, (args) => ({
      path: resolve(args.resolveDir, args.path.replace(/\?raw$/, '')),
      namespace: 'raw-text',
    }))
    b.onLoad({ filter: /.*/, namespace: 'raw-text' }, (args) => ({
      contents: readFileSync(args.path, 'utf8'),
      loader: 'text',
    }))
    b.onLoad({ filter: /src\/lib\/i18n\.tsx$/ }, (args) => {
      const zhNames = readdirSync(resolve(webRoot, 'src/i18n/zh')).filter((f) => f.endsWith('.ts'))
      const enNames = readdirSync(resolve(webRoot, 'src/i18n/en')).filter((f) => f.endsWith('.ts'))
      const imports = [
        ...zhNames.map((f, i) => `import zh_${i} from '../i18n/zh/${f}'`),
        ...enNames.map((f, i) => `import en_${i} from '../i18n/en/${f}'`),
      ].join('\n')
      const zhObj = `{ ${zhNames.map((f, i) => `'${f}': zh_${i}`).join(', ')} }`
      const enObj = `{ ${enNames.map((f, i) => `'${f}': en_${i}`).join(', ')} }`
      const src = readFileSync(args.path, 'utf8')
        .replace(/import\.meta\.glob\(['"]\.\.\/i18n\/zh\/\*\.ts['"][^)]*\)/, zhObj)
        .replace(/import\.meta\.glob\(['"]\.\.\/i18n\/en\/\*\.ts['"][^)]*\)/, enObj)
      return { contents: `${imports}\n${src}`, loader: 'tsx' }
    })
    b.onLoad({ filter: /src\/lib\/pagePreload\.ts$/ }, (args) => ({
      contents: readFileSync(args.path, 'utf8').replace(/import\.meta\.glob\([^)]*\)/g, '{}'),
      loader: 'ts',
    }))
    b.onLoad({ filter: /src\/lib\/store\.tsx$/ }, () => ({
      contents: `
        let currentLang = 'zh'
        export const __setTestLang = (l) => { currentLang = l }
        export const useOptionalStoreBox = () => null
        export const useStore = () => ({
          lang: currentLang,
          setLang: (l) => { currentLang = l },
          theme: 'light',
          setTheme: () => {},
          accent: 'ink',
          setAccent: () => {},
          toast: () => {},
        })
      `,
      loader: 'js',
    }))
  },
})

const cjsBanner = `import { createRequire as __aaCreateRequire } from 'node:module'; const require = __aaCreateRequire(${JSON.stringify('file://' + resolve(webRoot, 'package.json'))});`

function setupDom(opts: { desktop?: boolean; languages?: string[]; language?: string; systemLocales?: string[]; search?: string; savedPrefs?: string | null; savedLegacyLang?: string | null }) {
  const g = globalThis as unknown as Record<string, unknown>
  const storage = new Map<string, string>()
  if (opts.savedLegacyLang) storage.set('aa.lang', opts.savedLegacyLang)
  if (opts.savedPrefs) storage.set('aa.settings.v1', opts.savedPrefs)
  const fakeWindow: Record<string, unknown> = {
    location: { protocol: 'https:', origin: 'https://app.example.test', href: 'https://app.example.test/', hash: '', search: opts.search ?? '' },
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }),
  }
  if (opts.desktop) {
    fakeWindow.aaSetup = {
      status: async () => ({ ok: true, value: { sshKeys: [], sshHosts: [] } }),
      startLocal: async () => ({ ok: true, value: { hub: { url: 'http://127.0.0.1:8787', token: 't' } } }),
      scanAgents: async () => ({ ok: true, value: [] }),
      listModels: async () => ({ ok: true, value: { configured: false, models: [] } }),
    }
  }
  if (opts.systemLocales) {
    fakeWindow.aaPreferences = {
      get: () => opts.savedPrefs ?? null,
      set: () => true,
      systemLocales: () => opts.systemLocales!,
    }
  }
  g.window = fakeWindow
  g.document = { documentElement: { dataset: {}, style: { setProperty: () => {} } } }
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      userAgent: 'Mozilla/5.0 (Macintosh)',
      language: opts.language ?? 'zh-CN',
      languages: opts.languages ?? [opts.language ?? 'zh-CN'],
      clipboard: undefined,
    },
    configurable: true,
  })
  g.localStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => { storage.set(k, String(v)) },
    removeItem: (k: string) => { storage.delete(k) },
    clear: () => { storage.clear() },
  }
}

async function loadLocaleModule() {
  const out = await build({
    entryPoints: [resolve(webRoot, 'src/lib/locale.ts')],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<typeof import('../src/lib/locale.ts')>
}

test('system-language detection maps all Greater China Chinese locales to zh, prioritizes OS language, and makes zero network calls', async () => {
  setupDom({ languages: ['zh-CN'], language: 'zh-CN' })
  const locale = await loadLocaleModule()

  // All Greater China & Chinese variants map to zh
  for (const tag of ['zh', 'zh-CN', 'zh_CN', 'ZH-CN', 'zh-Hans', 'zh-Hans-CN', 'zh-HK', 'zh-Hant-HK', 'zh-MO', 'zh-Hant-MO', 'zh-TW', 'zh-Hant-TW', 'zh-SG', 'yue', 'yue-Hant-HK', 'cmn-Hans-CN']) {
    assert.equal(locale.classifyLocaleTag(tag), 'zh', `Expected ${tag} -> zh`)
    assert.equal(locale.detectSystemLang({ languages: [tag], language: tag, intlLocale: 'en-US' }), 'zh', `Expected system ${tag} -> zh`)
  }

  // System language priority: explicit English OS language wins even with Greater China region or secondary zh
  for (const tag of ['en', 'en-US', 'en-GB', 'en-CN', 'en-HK', 'en-TW']) {
    assert.equal(locale.classifyLocaleTag(tag), 'en', `Expected ${tag} -> en`)
    assert.equal(locale.detectSystemLang({ languages: [tag, 'zh-CN'], language: tag, intlLocale: 'zh-CN' }), 'en', `Expected system ${tag} -> en`)
  }

  // Multi-language preferred list negotiation
  assert.equal(locale.detectSystemLang({ languages: ['ja-JP', 'zh-Hant-HK'], language: 'ja-JP', intlLocale: 'ja-JP' }), 'zh')
  assert.equal(locale.detectSystemLang({ languages: ['ja-JP', 'en-US'], language: 'ja-JP', intlLocale: 'ja-JP' }), 'en')
  assert.equal(locale.detectSystemLang({ languages: ['fr-FR'], language: 'fr-FR', intlLocale: 'fr-FR' }), 'en')
  assert.equal(locale.detectSystemLang({ languages: ['bo-CN'], language: 'bo-CN', intlLocale: 'bo-CN' }), 'zh')

  // Precedence: URL ?lang > persisted prefs.lang > legacy aa.lang > Electron systemLocales > navigator
  assert.equal(
    locale.resolveInitialLang({ search: '?lang=en', prefLang: 'zh', savedLang: 'zh', languages: ['zh-CN'] }),
    'en',
  )
  assert.equal(
    locale.resolveInitialLang({ search: '', prefLang: 'en', savedLang: 'zh', languages: ['zh-CN'] }),
    'en',
  )
  assert.equal(
    locale.resolveInitialLang({ search: '', prefLang: undefined, savedLang: 'en', languages: ['zh-CN'] }),
    'en',
  )
  assert.equal(
    locale.resolveInitialLang({ search: '', prefLang: undefined, savedLang: null, systemLocales: ['zh-Hant-HK', 'en-HK'], languages: ['en-US'], language: 'en-US' }),
    'zh',
  )

  // Runtime global read via Electron aaPreferences.systemLocales() when Chromium navigator.language fell back to en-US, with zero fetch calls
  const origFetch = globalThis.fetch
  let fetchCalled = 0
  ;(globalThis as unknown as Record<string, unknown>).fetch = () => {
    fetchCalled += 1
    throw new Error('fetch must never be called for locale detection')
  }
  try {
    setupDom({ systemLocales: ['zh-Hant-HK', 'en-HK'], languages: ['en-US'], language: 'en-US' })
    assert.equal(locale.resolveInitialLang(), 'zh')
    assert.equal(fetchCalled, 0)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('Desktop, Web, and Mobile onboarding screens directly expose the 中文 / EN language switch in their top header', async () => {
  setupDom({ desktop: true, languages: ['zh-CN'], language: 'zh-CN' })
  const out = await build({
    stdin: {
      contents: `
        import React from 'react'
        import { renderToStaticMarkup } from 'react-dom/server'
        import { __setTestLang } from './src/lib/store'
        import { I18nProvider } from './src/lib/i18n'
        import Onboarding from './src/pages/settings/Onboarding'
        import { MobileOnboarding } from './src/pages/settings/MobileOnboarding'
        export function renderOnboarding(lang) {
          __setTestLang(lang)
          return renderToStaticMarkup(
            React.createElement(I18nProvider, { lang }, React.createElement(Onboarding, { go: () => {} }))
          )
        }
        export function renderMobileOnboarding(lang) {
          __setTestLang(lang)
          return renderToStaticMarkup(
            React.createElement(I18nProvider, { lang }, React.createElement(MobileOnboarding, { go: () => {} }))
          )
        }
      `,
      resolveDir: webRoot,
      loader: 'tsx',
    },
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    banner: { js: cjsBanner },
    plugins: [makeViteShimPlugin()],
    logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
  })
  const mod = await import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as {
    renderOnboarding: (lang: 'zh' | 'en') => string
    renderMobileOnboarding: (lang: 'zh' | 'en') => string
  }

  // 1. Desktop minimal onboarding (window.aaSetup present)
  setupDom({ desktop: true, languages: ['zh-CN'], language: 'zh-CN' })
  const desktopZh = mod.renderOnboarding('zh')
  assert.match(desktopZh, /data-testid="desktop-quick-setup"/)
  assert.match(desktopZh, /data-testid="onboarding-lang-switch"/)
  assert.match(desktopZh, /aria-pressed="true"[^>]*data-lang-opt="zh"[^>]*>中文</)
  assert.match(desktopZh, /aria-pressed="false"[^>]*data-lang-opt="en"[^>]*>EN</)

  const desktopEn = mod.renderOnboarding('en')
  assert.match(desktopEn, /data-testid="onboarding-lang-switch"/)
  assert.match(desktopEn, /aria-pressed="false"[^>]*data-lang-opt="zh"[^>]*>中文</)
  assert.match(desktopEn, /aria-pressed="true"[^>]*data-lang-opt="en"[^>]*>EN</)

  // 2. Web onboarding landing (window.aaSetup absent)
  setupDom({ desktop: false, languages: ['en-US'], language: 'en-US' })
  const webEn = mod.renderOnboarding('en')
  assert.match(webEn, /desktop-onb-top/)
  assert.match(webEn, /data-testid="onboarding-lang-switch"/)
  assert.match(webEn, /aria-pressed="true"[^>]*data-lang-opt="en"[^>]*>EN</)

  // 3. Mobile onboarding landing
  const mobileZh = mod.renderMobileOnboarding('zh')
  assert.match(mobileZh, /mobile-top-actions/)
  assert.match(mobileZh, /data-testid="onboarding-lang-switch"/)
  assert.match(mobileZh, /aria-pressed="true"[^>]*data-lang-opt="zh"[^>]*>中文</)
  assert.match(mobileZh, /aria-pressed="false"[^>]*data-lang-opt="en"[^>]*>EN</)

  const mobileEn = mod.renderMobileOnboarding('en')
  assert.match(mobileEn, /aria-pressed="true"[^>]*data-lang-opt="en"[^>]*>EN</)
})
