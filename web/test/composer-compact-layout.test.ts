import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')
const cacheRoot = join(webRoot, 'node_modules', '.cache', 'composer-compact-layout-test')

async function runInlineTsx<T>(
  code: string,
  invoke: (mod: any) => T,
  opts: { phone?: boolean } = {},
): Promise<T> {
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
    const matches = opts.phone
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
    location: { hash: '#/chat', search: '', pathname: '/' },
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
      stdin: { contents: code, resolveDir: webRoot, loader: 'tsx' },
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
    const mod = await import(pathToFileURL(outFile).href)
    return invoke(mod)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
    g.window = prev.window
    g.document = prev.document
    g.localStorage = prev.localStorage
    g.matchMedia = prev.matchMedia
  }
}

test('Composer layout: desktop puts attach + model left and compact right cluster without wrapping; phone uses clean 2-row card', async () => {
  const snippet = `
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { StoreProvider } from './src/lib/store'
    import { Composer } from './src/features/chat/Composer'
    import { WorkspaceControl } from './src/features/chat/WorkspaceControl'

    const MODES = [
      { id: 'default', label: 'Ask before edits' },
      { id: 'plan', label: 'Plan Mode' },
      { id: 'turbo', label: 'Turbo' },
    ]
    const CATALOG = {
      model: 'gemini-4-neon',
      effort: 'xhigh',
      canSwitch: true,
      models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: [{ id: 'xhigh', name: '超高' }] }],
    }

    export function renderCase(opts: { hidePhoneOptions?: boolean; modeId?: string; busy?: boolean; text?: string } = {}) {
      return renderToStaticMarkup(
        <StoreProvider>
          <Composer
            name="Antigravity"
            cli={true}
            liveUpload={true}
            draft={{ text: opts.text ?? '', attachments: [] }}
            onDraft={() => {}}
            prefs={{ model: 'gemini-4-neon', effort: 'high', permission: 'full', plan: false }}
            onPrefs={() => {}}
            busy={Boolean(opts.busy)}
            disabled={false}
            notes={[]}
            onSend={() => {}}
            onStop={() => {}}
            onCommand={() => {}}
            usage={{ used: 42000, window: 200000 }}
            runtime={{ model: 'gemini-4-neon', permission: 'full', hint: '' }}
            catalog={CATALOG}
            modes={MODES}
            modeId={opts.modeId ?? 'turbo'}
            permissionTier="full"
            hidePhoneOptions={Boolean(opts.hidePhoneOptions)}
            footerControls={<WorkspaceControl deviceId="d1" cwd="/work/demo_project" disabled={true} lockedProject={{ name: 'demo_project', rootPath: '/work/demo_project' }} onChange={() => {}} />}
          />
        </StoreProvider>,
      )
    }
  `

  // 1) Desktop order: attach -> ModelPopover -> grow -> workspace -> mode -> mic -> submit
  const deskHtml = await runInlineTsx(snippet, (mod) => mod.renderCase({ busy: true }), { phone: false })
  const attachIdx = deskHtml.indexOf('cx-attach-btn')
  const modelIdx = deskHtml.indexOf('cx-mp-trigger')
  const growIdx = deskHtml.indexOf('class="grow"')
  const wsIdx = deskHtml.indexOf('aa-composer-context')
  const modeIdx = deskHtml.indexOf('cx-mode-trigger')
  const micIdx = deskHtml.indexOf('data-voice-trigger="desktop"')
  const stopIdx = deskHtml.indexOf('chat-submit is-stop')

  assert.ok(attachIdx > 0 && modelIdx > attachIdx, 'desktop: ModelPopover follows attach on the left')
  assert.ok(growIdx > modelIdx, 'desktop: spacer separates left attach/model from right controls')
  assert.ok(wsIdx > growIdx && modeIdx > wsIdx && micIdx > modeIdx && stopIdx > micIdx, 'desktop: right cluster keeps workspace -> mode -> mic -> stop/send order')

  // 2) Phone CLI: 2-row card with .ph-toolbar, model pill (.ph-model-btn.ph-opts-btn), mode shield (.ph-mode-btn.is-danger), mic, stop
  const phoneCliHtml = await runInlineTsx(snippet, (mod) => mod.renderCase({ busy: true, modeId: 'turbo' }), { phone: true })
  assert.match(phoneCliHtml, /class="[^"]*ph-toolbar[^"]*"/)
  assert.doesNotMatch(phoneCliHtml, /ph-input-row|ph-round|ph-field-row/, 'phone composer no longer uses detached + circle or single squeezed input row')
  assert.match(phoneCliHtml, /ph-model-btn ph-opts-btn/)
  assert.match(phoneCliHtml, /Gemini 4 Neon/)
  assert.match(phoneCliHtml, /ph-mode-btn is-danger/)
  assert.match(phoneCliHtml, /data-voice-trigger="phone"/)
  assert.match(phoneCliHtml, /ph-send is-stop/)

  // 3) Phone Plan mode updates mode shield tone cleanly without extra floating plan pill on CLI
  const phonePlanHtml = await runInlineTsx(snippet, (mod) => mod.renderCase({ modeId: 'plan' }), { phone: true })
  assert.match(phonePlanHtml, /ph-mode-btn is-plan/)
  assert.doesNotMatch(phonePlanHtml, /cx-plan-pill/)

  // 4) Phone Keeper calm chat omits model & mode triggers cleanly
  const phoneCalmHtml = await runInlineTsx(snippet, (mod) => mod.renderCase({ hidePhoneOptions: true }), { phone: true })
  assert.match(phoneCalmHtml, /ph-toolbar/)
  assert.match(phoneCalmHtml, /ph-attach-btn/)
  assert.doesNotMatch(phoneCalmHtml, /ph-opts-btn|ph-mode-btn/)
})

test('Composer CSS: non-wrapping desktop container queries and clean non-wrapping phone toolbar', () => {
  const chatExt = readFileSync(resolve(webRoot, 'src/features/chat/chat-ext.css'), 'utf8')
  const phoneChat = readFileSync(resolve(webRoot, 'src/pages/chat/phone-chat.css'), 'utf8')

  assert.match(chatExt, /\.cx-box-row\s*\{[^}]*flex-wrap:\s*nowrap/, 'chat-ext.css must not wrap .cx-box-row')
  assert.match(chatExt, /container-type:\s*inline-size;[\s\S]*container-name:\s*composer;/, 'chat-ext.css must size composer toolbar via container query')
  assert.match(chatExt, /@container composer \(max-width: 600px\)/, 'chat-ext.css must compact mode controls below 600px')
  assert.match(chatExt, /@container composer \(max-width: 460px\)/, 'chat-ext.css must compact workspace & effort below 460px')
  assert.match(chatExt, /\.cx-mp-submenu\.is-inline/, 'chat-ext.css must support inline submenu fallback on ultra-narrow viewports')

  assert.match(phoneChat, /\.ph-toolbar\s*\{[^}]*flex-wrap:\s*nowrap/, 'phone-chat.css must keep .ph-toolbar strictly single-row')
  assert.match(phoneChat, /\.app-phone \.ph-composer \.chat-input\s*\{[^}]*font-size:\s*16px\s*!important/, 'phone-chat.css must keep 16px input to prevent iOS auto-zoom')
  assert.match(phoneChat, /\.ph-opts\s*\{[^}]*overflow:\s*visible/, 'phone-chat.css must not clip WorkspaceControl picker inside .ph-opts')
})
