import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')
const cacheRoot = join(webRoot, 'node_modules', '.cache', 'transcript-layout-regressions-test')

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
      stdin: { contents, resolveDir: webRoot, loader: 'tsx', sourcefile: 'inline-transcript-layout.tsx' },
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
                "import {$1useSyncExternalStore as __tlrOrigUseSync$2} from 'react'\nconst useSyncExternalStore = (<T,>(sub: () => () => void, snap: () => T, srv?: () => T) => __tlrOrigUseSync(sub, snap, srv ?? snap))",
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

test('Work Agent streaming turn hands off PendingWorkHeader to foldable TurnHeader, renders inline caret (no orphan span), and omits whitespace-only assistant shells', async () => {
  const mod = await loadInlineTsx<{
    renderCases: () => {
      beforeFirstBlock: string
      streamingWithTools: string
      streamingLongVirtual: string
      completedWithWhitespaceShell: string
    }
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { foldEvents, type AgentEvent } from './src/lib/agentEvents.ts'
    import { OrcaTranscript } from './src/features/orca-chat/OrcaTranscript.tsx'
    import { StoreProvider } from './src/lib/store'
    import { I18nProvider } from './src/lib/i18n'

    const baseProps = {
      chiefSession: false,
      loading: false,
      empty: null,
      canResult: false,
      onResult: () => {},
      go: () => {},
    }

    const render = (tx: ReturnType<typeof foldEvents>, extra: Record<string, unknown> = {}) =>
      renderToStaticMarkup(
        <StoreProvider>
          <I18nProvider lang="zh">
            <OrcaTranscript {...baseProps} nodes={tx.nodes} turns={tx.turns} running={Boolean(extra.running)} {...extra} />
          </I18nProvider>
        </StoreProvider>,
      )

    export function renderCases() {
      const t0 = 1796600000000

      // 1. User sent, turn started, no visible blocks yet -> PendingWorkHeader must appear
      const beforeTx = foldEvents([
        { t: 'user', id: 'u1', text: '分析实验结果', at: t0, seq: 1 },
        { t: 'turn.start', turn: 1, at: t0 + 100, seq: 2 },
      ])

      // 2. Active Work Agent turn with tools + live streaming reply AND live pendingSend+pendingTurn
      const streamTx = foldEvents([
        { t: 'user', id: 'u1', text: '分析实验结果', at: t0, seq: 1 },
        { t: 'turn.start', turn: 1, at: t0 + 100, seq: 2 },
        { t: 'tool.start', callId: 'c1', name: 'bash', kind: 'run', title: 'python analyze.py', input: { command: 'python analyze.py' }, at: t0 + 500, seq: 3 },
        { t: 'tool.update', callId: 'c1', status: 'done', output: 'ok', at: t0 + 2000, seq: 4 },
        { t: 'text.delta', id: 'm1', text: '第一段结论。\\n\\n- 要点一\\n- 要点二\\n\\n下一步您是想直接选一个最优简洁配方', at: t0 + 3000, seq: 5 },
      ])

      // 3. Long >160-block virtualized session with an active tail turn and live pendingSend+pendingTurn
      const longEvents: AgentEvent[] = []
      let seq = 1
      for (let turn = 1; turn <= 45; turn++) {
        const at = t0 + turn * 20_000
        longEvents.push({ t: 'user', id: 'u_' + turn, text: 'Q' + turn, at, seq: seq++ })
        longEvents.push({ t: 'turn.start', turn, at: at + 10, seq: seq++ })
        longEvents.push({ t: 'tool.start', callId: 'tc_' + turn + '_1', name: 'read_file', kind: 'read', title: 'a.py', at: at + 20, seq: seq++ })
        longEvents.push({ t: 'tool.update', callId: 'tc_' + turn + '_1', status: 'done', at: at + 30, seq: seq++ })
        longEvents.push({ t: 'text.delta', id: 'cm_' + turn, text: '中间说明 ' + turn, at: at + 40, seq: seq++ })
        longEvents.push({ t: 'tool.start', callId: 'tc_' + turn + '_2', name: 'bash', kind: 'run', title: 'pytest', at: at + 50, seq: seq++ })
        longEvents.push({ t: 'tool.update', callId: 'tc_' + turn + '_2', status: 'done', at: at + 60, seq: seq++ })
        longEvents.push({ t: 'text.delta', id: 'ans_' + turn, text: '最终回复 ' + turn, at: at + 70, seq: seq++ })
        longEvents.push({ t: 'turn.end', turn, reason: 'done', at: at + 100, seq: seq++ })
      }
      const liveTurn = 46
      const liveAt = t0 + liveTurn * 20_000
      longEvents.push({ t: 'user', id: 'u_live', text: '跑 136 种基线差分验证', at: liveAt, seq: seq++ })
      longEvents.push({ t: 'turn.start', turn: liveTurn, at: liveAt + 10, seq: seq++ })
      for (let k = 1; k <= 12; k++) {
        longEvents.push({ t: 'tool.start', callId: 'ltc_' + k, name: 'bash', kind: 'run', title: 'step ' + k, at: liveAt + k * 1000, seq: seq++ })
        longEvents.push({ t: 'tool.update', callId: 'ltc_' + k, status: 'done', at: liveAt + k * 1000 + 200, seq: seq++ })
        longEvents.push({ t: 'text.delta', id: 'lcm_' + k, text: '阶段分析 ' + k, at: liveAt + k * 1000 + 400, seq: seq++ })
        longEvents.push({ t: 'text.end', id: 'lcm_' + k, at: liveAt + k * 1000 + 500, seq: seq++ })
      }
      longEvents.push({ t: 'text.delta', id: 'live_final', text: '好消息：全量验证完成。\\n\\n下一步请确认方案', at: liveAt + 50_000, seq: seq++ })
      const longTx = foldEvents(longEvents)

      // 4. Completed turn containing an extra settled whitespace-only assistant node between tools and final answer
      const wsTx = foldEvents([
        { t: 'user', id: 'u_ws', text: '检查', at: t0, seq: 1 },
        { t: 'turn.start', turn: 1, at: t0 + 10, seq: 2 },
        { t: 'tool.start', callId: 'w1', name: 'bash', kind: 'run', title: 'ls', at: t0 + 20, seq: 3 },
        { t: 'tool.update', callId: 'w1', status: 'done', at: t0 + 30, seq: 4 },
        { t: 'text.delta', id: 'ws_blank', text: '   \\n\\n  ', at: t0 + 40, seq: 5 },
        { t: 'text.end', id: 'ws_blank', at: t0 + 50, seq: 6 },
        { t: 'text.delta', id: 'ws_real', text: '真正正文', at: t0 + 60, seq: 7 },
        { t: 'turn.end', turn: 1, reason: 'done', at: t0 + 100, seq: 8 },
      ])

      return {
        beforeFirstBlock: render(beforeTx, {
          running: true,
          pendingSend: { text: '分析实验结果', at: t0, showHeader: true, showBubble: false },
          pendingTurn: 1,
        }),
        streamingWithTools: render(streamTx, {
          running: true,
          pendingSend: { text: '分析实验结果', at: t0, showHeader: true, showBubble: false },
          pendingTurn: 1,
        }),
        streamingLongVirtual: render(longTx, {
          running: true,
          pendingSend: { text: '跑 136 种基线差分验证', at: liveAt, showHeader: true, showBubble: false },
          pendingTurn: liveTurn,
        }),
        completedWithWhitespaceShell: render(wsTx, { running: false }),
      }
    }
  `)

  const out = mod.renderCases()

  // 1. Before first block: single PendingWorkHeader
  assert.equal((out.beforeFirstBlock.match(/data-pending-working=""/g) ?? []).length, 1, 'before first block renders exactly one PendingWorkHeader')

  // 2. Streaming with tools + live pendingSend: hands off to ONE foldable TurnHeader, zero PendingWorkHeader, zero orphan .chat-caret span
  assert.equal((out.streamingWithTools.match(/data-pending-working/g) ?? []).length, 0, 'active Work Agent turn must hand off from PendingWorkHeader once blocks arrive')
  assert.equal((out.streamingWithTools.match(/data-turn-running="true"/g) ?? []).length, 1, 'active Work Agent turn must render exactly one running TurnHeader')
  assert.ok(out.streamingWithTools.includes('aria-expanded="true"'), 'running Work Agent TurnHeader must retain its fold toggle button')
  assert.ok(!out.streamingWithTools.includes('class="chat-caret"'), 'streaming reply must not emit an orphan block-breaking .chat-caret span')
  assert.ok(out.streamingWithTools.includes('is-streaming') && out.streamingWithTools.includes('data-streaming=""'), 'streaming reply marks .cx-assistant-body.is-streaming for inline ::after caret')

  // 3. Long virtualized session (>160 blocks) while running: NEVER teleports PendingWorkHeader to bottom!
  assert.equal((out.streamingLongVirtual.match(/data-pending-working/g) ?? []).length, 0, 'long virtualized running session must never append PendingWorkHeader at transcript bottom')

  // 4. Settled whitespace-only assistant shell is omitted (only the real reply seat renders)
  assert.equal((out.completedWithWhitespaceShell.match(/class="cx-response-seat"/g) ?? []).length, 1, 'settled whitespace-only assistant node must not mount an extra empty .cx-response-seat')
  assert.ok(out.completedWithWhitespaceShell.includes('真正正文'))
})

test('CSS contracts prevent empty virtual rows from reserving padding and attach streaming caret inline', () => {
  const chatExt = readFileSync(join(webRoot, 'src/features/chat/chat-ext.css'), 'utf8')
  const orcaCss = readFileSync(join(webRoot, 'src/features/orca-chat/orca-chat.css'), 'utf8')
  const phoneCss = readFileSync(join(webRoot, 'src/pages/chat/phone-chat.css'), 'utf8')

  assert.ok(
    chatExt.includes('.cx-vrow:has(> .cx-response-seat:not(:empty))'),
    'chat-ext.css must guard 16px virtual response padding with :not(:empty)',
  )
  assert.ok(
    chatExt.includes('.cx-vrow:has(> .cx-process-seat:empty:only-child)')
      && chatExt.includes('.cx-vrow:has(> .cx-response-seat:empty:only-child)'),
    'chat-ext.css must zero out padding-bottom on empty virtual rows',
  )
  assert.ok(
    phoneCss.includes('.cx-vrow:has(> .cx-process-seat:empty:only-child)')
      && phoneCss.includes('.cx-vrow:has(> .cx-response-seat:empty:only-child)'),
    'phone-chat.css must zero out padding-bottom on empty virtual rows on mobile',
  )
  assert.ok(
    orcaCss.includes('.cx-assistant-body.is-streaming') && orcaCss.includes('::after'),
    'orca-chat.css must render the streaming caret inline via ::after on .cx-assistant-body.is-streaming',
  )
})
