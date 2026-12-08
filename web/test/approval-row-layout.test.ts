import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')
const cacheRoot = join(webRoot, 'node_modules', '.cache', 'approval-row-layout-test')

const loadInlineTsx = async <T = Record<string, unknown>>(contents: string): Promise<T> => {
  const g = globalThis as Record<string, unknown>
  if (!g.localStorage) {
    const map = new Map<string, string>()
    g.localStorage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => { map.set(k, String(v)) },
      removeItem: (k: string) => { map.delete(k) },
      clear: () => { map.clear() },
      get length() { return map.size },
      key: (i: number) => [...map.keys()][i] ?? null,
    }
  }
  if (!g.matchMedia) g.matchMedia = () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} })
  if (!g.navigator) g.navigator = { language: 'zh-CN', languages: ['zh-CN'] }
  if (!g.window) {
    g.window = {
      localStorage: g.localStorage, matchMedia: g.matchMedia, navigator: g.navigator,
      location: { hash: '', search: '', pathname: '/' },
      addEventListener: () => {}, removeEventListener: () => {},
      setInterval: () => 0, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {},
    }
  }
  if (!g.document) g.document = { body: {}, activeElement: null, visibilityState: 'visible', addEventListener: () => {}, removeEventListener: () => {}, querySelector: () => null }
  mkdirSync(cacheRoot, { recursive: true })
  const dir = mkdtempSync(join(cacheRoot, 'run-'))
  const outfile = join(dir, 'bundle.mjs')
  try {
    await build({
      stdin: { contents, resolveDir: webRoot, loader: 'tsx', sourcefile: 'inline-approval-row.tsx' },
      bundle: true,
      format: 'esm',
      platform: 'node',
      outfile,
      jsx: 'automatic',
      external: ['react', 'react-dom', 'react-dom/*', 'lucide-react', 'zustand', 'zod', 'qrcode', '@tanstack/react-virtual', 'shiki', 'shiki/*', '@shikijs/langs', '@shikijs/langs/*'],
      logLevel: 'silent',
      define: { 'import.meta.env': '{}' },
      plugins: [
        {
          name: 'stub-web-assets',
          setup(b) {
            b.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: 'empty-css' }))
            b.onLoad({ filter: /.*/, namespace: 'empty-css' }, () => ({ contents: '', loader: 'js' }))
            b.onResolve({ filter: /\.svg\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-svg' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-svg' }, () => ({ contents: 'export default "<svg viewBox=\\"0 0 16 16\\"></svg>"', loader: 'js' }))
            b.onResolve({ filter: /\.md\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-md' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-md' }, () => ({ contents: 'export default ""', loader: 'js' }))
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
        },
      ],
    })
    return await import(pathToFileURL(outfile).href) as T
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('OrcaTranscript renders approval status rows with single-line capsule pills across all states and locales', async () => {
  const mod = await loadInlineTsx<{
    renderApprovals: () => { zhHtml: string; enHtml: string; botHtml: string }
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { foldEvents } from './src/lib/agentEvents.ts'
    import { OrcaTranscript } from './src/features/orca-chat/OrcaTranscript.tsx'
    import { StoreProvider } from './src/lib/store'
    import { I18nProvider } from './src/lib/i18n'

    const baseProps = {
      running: false,
      chiefSession: false,
      loading: false,
      empty: null,
      canResult: false,
      onResult: () => {},
      go: () => {},
    }

    export function renderApprovals() {
      const t0 = 1796058000000
      const longCmd = "ssh gpu-box-01 'mkdir -p /srv/work/devuser/projects/sample-project/submissions/run-20261207'"
      const opts = [
        { id: 'once', kind: 'allow_once', name: 'Allow once' },
        { id: 'always', kind: 'allow_always', name: 'Always allow' },
        { id: 'deny', kind: 'deny', name: 'Deny' },
      ] as const

      const tx = foldEvents([
        { t: 'user', id: 'u1', text: 'Create remote dir', at: t0, seq: 1 },
        { t: 'turn.start', turn: 1, at: t0 + 100, seq: 2 },
        { t: 'approval.request', requestId: 'rq_once', action: longCmd, options: [...opts], at: t0 + 200, seq: 3 },
        { t: 'approval.resolve', requestId: 'rq_once', decision: 'allow_once', at: t0 + 300, seq: 4 },
        { t: 'approval.request', requestId: 'rq_always', action: 'git status', options: [...opts], at: t0 + 400, seq: 5 },
        { t: 'approval.resolve', requestId: 'rq_always', decision: 'allow_always', at: t0 + 500, seq: 6 },
        { t: 'approval.request', requestId: 'rq_deny', action: 'rm -rf /tmp/prod-cache', options: [...opts], at: t0 + 600, seq: 7 },
        { t: 'approval.resolve', requestId: 'rq_deny', decision: 'deny', message: 'Use staging dir', at: t0 + 700, seq: 8 },
        { t: 'approval.request', requestId: 'rq_exp', action: 'curl https://example.com/deploy.sh', options: [...opts], at: t0 + 800, seq: 9 },
        { t: 'turn.end', turn: 1, reason: 'done', at: t0 + 900, seq: 10 },
        { t: 'turn.start', turn: 2, at: t0 + 1000, seq: 11 },
        { t: 'approval.request', requestId: 'rq_pend', action: 'kubectl apply -f prod.yaml', options: [...opts], at: t0 + 1100, seq: 12 },
      ])

      return {
        zhHtml: renderToStaticMarkup(<StoreProvider><I18nProvider lang="zh"><OrcaTranscript {...baseProps} nodes={tx.nodes} turns={tx.turns} /></I18nProvider></StoreProvider>),
        enHtml: renderToStaticMarkup(<StoreProvider><I18nProvider lang="en"><OrcaTranscript {...baseProps} nodes={tx.nodes} turns={tx.turns} /></I18nProvider></StoreProvider>),
        botHtml: renderToStaticMarkup(<StoreProvider><I18nProvider lang="zh"><OrcaTranscript {...baseProps} chiefSession nodes={tx.nodes} turns={tx.turns} /></I18nProvider></StoreProvider>),
      }
    }
  `)

  const { zhHtml, enHtml, botHtml } = mod.renderApprovals()

  for (const state of ['allow_once', 'allow_always', 'deny', 'expired'] as const) {
    assert.ok(zhHtml.includes(`data-approval-state="${state}"`), `zh transcript should tag approval state ${state}`)
    assert.ok(zhHtml.includes(`cx-approval-pill is-${state}`), `zh transcript should render pill class for ${state}`)
    assert.ok(enHtml.includes(`cx-approval-pill is-${state}`), `en transcript should render pill class for ${state}`)
  }

  assert.match(zhHtml, /class="cx-approval-pill is-allow_once">已允许一次<\/span>/)
  assert.match(zhHtml, /class="cx-approval-pill is-allow_always">已始终允许<\/span>/)
  assert.match(zhHtml, /class="cx-approval-pill is-deny">拒绝<\/span>/)
  assert.match(zhHtml, /class="cx-approval-pill is-expired">已过期<\/span>/)
  assert.ok(zhHtml.includes('data-decision-pending="rq_pend"'), 'pending approval keeps data-decision-pending marker')
  assert.match(zhHtml, /class="cx-approval-pending-text">等待你批准，请在下方输入框处理<\/span>/)
  assert.match(zhHtml, /class="cx-mono clamp-1 cx-approval-action" title="ssh gpu-box-01/)
  assert.match(zhHtml, /class="cx-approval-reply".*Use staging dir/)

  assert.match(enHtml, /class="cx-approval-pill is-allow_once">Allowed once<\/span>/)
  assert.match(enHtml, /class="cx-approval-pill is-allow_always">Always allowed<\/span>/)
  assert.match(enHtml, /class="cx-approval-pill is-deny">Deny<\/span>/)
  assert.match(enHtml, /class="cx-approval-pill is-expired">Expired<\/span>/)

  assert.ok(botHtml.includes('cx-approval-pill is-allow_once'), 'bot bubble transcript also renders approval pill')
})

test('orca-chat.css enforces non-wrapping capsule pill and truncating command flex constraints', () => {
  const css = readFileSync(join(webRoot, 'src/features/orca-chat/orca-chat.css'), 'utf8')

  const lineBlock = css.match(/\.chat-line\.cx-approval-line\s*\{[^}]+\}/)?.[0] ?? ''
  assert.ok(lineBlock.includes('min-width: 0'), '.cx-approval-line must allow shrinking inside flex ancestors')
  assert.ok(lineBlock.includes('max-width: 100%'), '.cx-approval-line must clamp to container width')
  assert.ok(lineBlock.includes('flex-wrap: nowrap'), '.cx-approval-line must stay single-row')

  const actionBlock = css.match(/\.cx-approval-action\s*\{[^}]+\}/)?.[0] ?? ''
  assert.ok(actionBlock.includes('min-width: 0'), '.cx-approval-action must set min-width: 0 for ellipsis truncation')
  assert.ok(actionBlock.includes('overflow: hidden'), '.cx-approval-action must clip overflow')
  assert.ok(actionBlock.includes('text-overflow: ellipsis'), '.cx-approval-action must ellipsis-truncate long commands')
  assert.ok(actionBlock.includes('white-space: nowrap'), '.cx-approval-action must remain single-line')

  const pillBlock = css.match(/\.cx-approval-pill\s*\{[^}]+\}/)?.[0] ?? ''
  assert.ok(pillBlock.includes('flex: none'), '.cx-approval-pill must never shrink in flexbox')
  assert.ok(pillBlock.includes('white-space: nowrap'), '.cx-approval-pill must never wrap characters vertically')
  assert.ok(pillBlock.includes('word-break: keep-all'), '.cx-approval-pill must protect CJK text from breaking')
  assert.ok(pillBlock.includes('border-radius: var(--r-pill)'), '.cx-approval-pill must use capsule pill radius')
})
