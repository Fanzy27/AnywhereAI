import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(here, '..')
const cacheRoot = join(webDir, 'node_modules', '.cache', 'bot-bubble-turn-test')

const loadInlineTsx = async <T = Record<string, unknown>>(code: string): Promise<T> => {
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
  if (!g.matchMedia) {
    g.matchMedia = () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} })
  }
  if (!g.navigator) {
    g.navigator = { language: 'zh-CN', languages: ['zh-CN'] }
  }
  if (!g.window) {
    g.window = {
      localStorage: g.localStorage,
      matchMedia: g.matchMedia,
      navigator: g.navigator,
      location: { hash: '', search: '', pathname: '/' },
      addEventListener: () => {},
      removeEventListener: () => {},
      setInterval: () => 0,
      clearInterval: () => {},
      setTimeout: () => 0,
      clearTimeout: () => {},
    }
  }
  if (!g.document) {
    g.document = { body: {}, activeElement: null, visibilityState: 'visible', addEventListener: () => {}, removeEventListener: () => {}, querySelector: () => null }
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
      external: ['react', 'react-dom', 'react-dom/*', 'lucide-react', 'zustand', 'zod', 'qrcode', '@tanstack/react-virtual', 'shiki', 'shiki/*', '@shikijs/langs', '@shikijs/langs/*'],
      logLevel: 'silent',
      jsx: 'automatic',
      define: { 'import.meta.env': '{}' },
      plugins: [
        {
          name: 'stub-web-assets',
          setup(b) {
            b.onResolve({ filter: /^@xterm\// }, (args) => ({ path: args.path, namespace: 'stub-xterm' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-xterm' }, () => ({
              contents: 'export class Terminal {}; export class FitAddon {}; export default {}',
              loader: 'js',
            }))
            b.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: 'empty-css' }))
            b.onLoad({ filter: /.*/, namespace: 'empty-css' }, () => ({ contents: '', loader: 'js' }))
            b.onResolve({ filter: /\.svg\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-svg' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-svg' }, () => ({
              contents: 'export default "<svg viewBox=\\"0 0 16 16\\"></svg>"',
              loader: 'js',
            }))
            b.onResolve({ filter: /\.md\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-md' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-md' }, () => ({
              contents: 'export default ""',
              loader: 'js',
            }))
            b.onLoad({ filter: /web[\\/]src[\\/]lib[\\/]i18n\.tsx$/ }, (args) => {
              let src = readFileSync(args.path, 'utf8')
              const namespaces = ['chat', 'common', 'live', 'projects', 'todoLaunch', 'workbench']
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
                "import {$1useSyncExternalStore as __bbtOrigUseSync$2} from 'react'\nconst useSyncExternalStore = (<T,>(sub: () => () => void, snap: () => T, srv?: () => T) => __bbtOrigUseSync(sub, snap, srv ?? snap))",
              )
              return patched === src ? undefined : { contents: patched, loader: args.path.endsWith('.tsx') ? 'tsx' : 'ts' }
            })
          },
        },
      ],
    })
    return (await import(pathToFileURL(outFile).href)) as T
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

test('Bot Plan B two-tier bubble stays default-collapsed across working/streaming/done while leaving Work Agent transcript untouched', async () => {
  const ui = await loadInlineTsx<{
    renderAll: () => {
      botWorking: string
      botStreaming: string
      botDone: string
      botPending: string
      agentWorking: string
      agentDone: string
    }
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { foldEvents } from './src/lib/agentEvents.ts'
    import { OrcaTranscript } from './src/features/orca-chat/OrcaTranscript.tsx'
    import { StoreProvider } from './src/lib/store.tsx'
    import { I18nProvider } from './src/lib/i18n.tsx'

    const t0 = 1796400000000
    const workingTx = foldEvents([
      { t: 'user', id: 'u1', text: '帮我查一下机票', at: t0, seq: 1 },
      { t: 'turn.start', turn: 1, at: t0 + 100, seq: 2 },
      { t: 'tool.start', callId: 'c1', name: 'read_file', kind: 'read', title: 'memory/prefs.md', input: { path: 'memory/prefs.md' }, at: t0 + 200, seq: 3 },
      { t: 'tool.update', callId: 'c1', status: 'done', output: 'ok', at: t0 + 500, seq: 4 },
      { t: 'tool.start', callId: 'c2', name: 'bash', kind: 'run', title: 'fetch_flights.py', input: { command: 'python fetch_flights.py' }, at: t0 + 600, seq: 5 },
    ])

    const streamingTx = foldEvents([
      { t: 'user', id: 'u1', text: '帮我查一下机票', at: t0, seq: 1 },
      { t: 'turn.start', turn: 1, at: t0 + 100, seq: 2 },
      { t: 'tool.start', callId: 'c1', name: 'read_file', kind: 'read', title: 'memory/prefs.md', input: { path: 'memory/prefs.md' }, at: t0 + 200, seq: 3 },
      { t: 'tool.update', callId: 'c1', status: 'done', output: 'ok', at: t0 + 500, seq: 4 },
      { t: 'tool.start', callId: 'c2', name: 'bash', kind: 'run', title: 'fetch_flights.py', input: { command: 'python fetch_flights.py' }, at: t0 + 600, seq: 5 },
      { t: 'tool.update', callId: 'c2', status: 'done', output: '¥712', at: t0 + 900, seq: 6 },
      { t: 'text.delta', id: 'a1', text: '查到了真实票价：深圳到北京最低 ¥712。', at: t0 + 1000, seq: 7 },
    ])

    const doneTx = foldEvents([
      { t: 'user', id: 'u1', text: '帮我查一下机票', at: t0, seq: 1 },
      { t: 'turn.start', turn: 1, at: t0 + 100, seq: 2 },
      { t: 'tool.start', callId: 'c1', name: 'read_file', kind: 'read', title: 'memory/prefs.md', input: { path: 'memory/prefs.md' }, at: t0 + 200, seq: 3 },
      { t: 'tool.update', callId: 'c1', status: 'done', output: 'ok', at: t0 + 500, seq: 4 },
      { t: 'tool.start', callId: 'c2', name: 'bash', kind: 'run', title: 'fetch_flights.py', input: { command: 'python fetch_flights.py' }, at: t0 + 600, seq: 5 },
      { t: 'tool.update', callId: 'c2', status: 'done', output: '¥712', at: t0 + 900, seq: 6 },
      { t: 'text.delta', id: 'a1', text: '查到了真实票价：深圳到北京最低 ¥712。', at: t0 + 1000, seq: 7 },
      { t: 'text.end', id: 'a1', at: t0 + 1200, seq: 8 },
      { t: 'turn.end', turn: 1, reason: 'done', at: t0 + 162100, seq: 9 },
    ])

    const renderTx = (tx: ReturnType<typeof foldEvents>, opts: { chief: boolean; running: boolean; pending?: boolean }) =>
      renderToStaticMarkup(
        <StoreProvider>
          <I18nProvider lang="zh">
            <OrcaTranscript
              nodes={tx.nodes}
              turns={tx.turns}
              running={opts.running}
              pendingSend={opts.pending ? { text: '查机票', at: t0 } : undefined}
              chiefSession={opts.chief}
              loading={false}
              empty={null}
              canResult={false}
              onResult={() => {}}
              go={() => {}}
            />
          </I18nProvider>
        </StoreProvider>,
      )

    export const renderAll = () => ({
      botWorking: renderTx(workingTx, { chief: true, running: true }),
      botStreaming: renderTx(streamingTx, { chief: true, running: true }),
      botDone: renderTx(doneTx, { chief: true, running: false }),
      botPending: renderTx({ nodes: [], turns: {} } as never, { chief: true, running: false, pending: true }),
      agentWorking: renderTx(workingTx, { chief: false, running: true }),
      agentDone: renderTx(doneTx, { chief: false, running: false }),
    })
  `)

  const out = ui.renderAll()

  // 1) Bot working: Plan B drawer bubble, default collapsed (aria-expanded="false", no expanded drawer body)
  assert.ok(out.botWorking.includes('class="cx-bot-turn is-drawer-only is-running"'), 'working Bot turn renders drawer-only bubble')
  assert.ok(out.botWorking.includes('data-bot-drawer-head=""'), 'working Bot turn uses Plan B drawer header')
  assert.ok(out.botWorking.includes('aria-expanded="false"'), 'working Bot turn defaults to collapsed')
  assert.ok(!out.botWorking.includes('data-bot-drawer-body=""'), 'working Bot turn hides process steps while collapsed')
  assert.ok(out.botWorking.includes('已工作 '), 'working Bot turn displays 已工作 inside the bubble')
  assert.ok(out.botWorking.includes('fetch_flights.py'), 'working Bot drawer header previews active step headline')

  // 2) Bot streaming: Tier 1 stays collapsed while Tier 2 streams live reply immediately
  assert.ok(out.botStreaming.includes('class="cx-bot-drawer has-body"'), 'streaming Bot turn separates Tier 1 drawer from Tier 2 body')
  assert.ok(out.botStreaming.includes('aria-expanded="false"') && !out.botStreaming.includes('data-bot-drawer-body=""'), 'streaming Bot turn keeps drawer collapsed by default')
  assert.ok(out.botStreaming.includes('已整理结果，正在回复…'), 'streaming Bot drawer header switches to replying label')
  assert.ok(out.botStreaming.includes('class="cx-bot-body"') && out.botStreaming.includes('深圳到北京最低 ¥712'), 'streaming Bot reply renders live inside Tier 2 body')

  // 3) Bot done: completed 2 steps + 已工作 2 分 42 秒 inside bubble, default collapsed + crisp Tier 2 reply
  assert.ok(out.botDone.includes('完成了 2 个步骤'), 'completed Bot drawer header shows step count')
  assert.ok(out.botDone.includes('已工作 2 分 42 秒'), 'completed Bot drawer shows total worked duration inside bubble')
  assert.ok(out.botDone.includes('aria-expanded="false"') && !out.botDone.includes('data-bot-drawer-body=""'), 'completed Bot drawer stays collapsed by default')
  assert.ok(out.botDone.includes('class="cx-bot-body"') && out.botDone.includes('深圳到北京最低 ¥712'), 'completed Bot reply sits in Tier 2 white body')

  // 4) Bot pending: optimistic waiting pill uses Plan B bot drawer styling
  assert.ok(out.botPending.includes('is-bot-pending is-bot-drawer-head') && out.botPending.includes('已工作 '), 'PendingWorkHeader renders Bot bubble drawer style')

  // 5) Non-Bot Work Agent isolation: ZERO Bot bubble classes & process remains expanded by default
  assert.ok(!out.agentWorking.includes('cx-bot-turn') && !out.agentWorking.includes('cx-bot-drawer') && !out.agentWorking.includes('data-bot-drawer-head'), 'Work Agent working view never receives Bot bubble markup')
  assert.ok(out.agentWorking.includes('aria-expanded="true"'), 'Work Agent working process remains expanded by default')
  assert.ok(!out.agentDone.includes('cx-bot-turn') && !out.agentDone.includes('cx-bot-drawer') && !out.agentDone.includes('完成了 2 个步骤'), 'Work Agent completed view keeps original TurnHeader and flat layout')
  assert.ok(out.agentDone.includes('已完成，用时 2 分 42 秒'), 'Work Agent keeps original Completed TurnHeader text')
})
