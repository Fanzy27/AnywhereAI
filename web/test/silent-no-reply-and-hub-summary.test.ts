import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')
const cacheRoot = join(webRoot, 'node_modules', '.cache', 'silent-no-reply-test')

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
      stdin: { contents, resolveDir: webRoot, loader: 'tsx', sourcefile: 'inline-silent-no-reply.tsx' },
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

test('P1-6 & HubRow UX: [NO_REPLY] silent absorption in foldEvents + OrcaTranscript SSR and concise HubRow summaries', async () => {
  const mod = await loadInlineTsx<{
    runChecks: () => {
      silentChecks: boolean[]
      summaries: Record<string, string | undefined>
      silentTurnNumbers: number[]
      finalAnswerIds: string[]
      silentChiefHtml: string
      normalChiefHtml: string
    }
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { foldEvents, finalAnswerIds, isSilentNoReplyText, silentTurnNumbers } from './src/lib/agentEvents.ts'
    import { OrcaTranscript } from './src/features/orca-chat/OrcaTranscript.tsx'
    import { summarizeRawAutomationText } from './src/features/orca-chat/OrcaMessageRow.tsx'
    import { StoreProvider } from './src/lib/store'
    import { I18nProvider } from './src/lib/i18n'

    export function runChecks() {
      const silentChecks = [
        isSilentNoReplyText('[NO_REPLY]'),
        isSilentNoReplyText('  \`[PASS]\`  '),
        isSilentNoReplyText('[pass]'),
        isSilentNoReplyText('[NO_REPLY] 但我还要补充一句'),
        isSilentNoReplyText('已处理完毕'),
      ]

      const summaries = {
        batch: summarizeRawAutomationText('[后台协作汇总（共 3 条）]\\n1. 项目管家上抛'),
        escalation: summarizeRawAutomationText('[项目管家上抛 · AnywhereAI (prj_1) · blocker]\\n主题：请撤销 4 条重复任务\\n说明：...'),
        reply: summarizeRawAutomationText('[Reply from 文献助理]\\n**已整理完 5 篇论文**'),
        dispatch: summarizeRawAutomationText('[Anywhere 转发任务 · AnywhereAI (prj_1)]\\n任务内容：核实配额状态'),
        other: summarizeRawAutomationText('plain unstructured hub text'),
      }

      const t0 = 1796360000000
      const silentTx = foldEvents([
        {
          t: 'user',
          id: 'u_hub_1',
          text: '[项目管家上抛 · AnywhereAI (prj_1) · blocker]\\n主题：请撤销 4 条重复任务\\n说明：详情',
          origin: { kind: 'automation', source: 'wake:project_escalation' },
          at: t0,
          seq: 1,
        },
        { t: 'turn.start', turn: 1, at: t0 + 100, seq: 2 },
        { t: 'tool.start', callId: 'tc_cancel', name: 'mcp__anywhere__task_cancel', kind: 'other', title: 'task_cancel', at: t0 + 200, seq: 3 },
        { t: 'tool.update', callId: 'tc_cancel', status: 'done', output: '{"ok":true}', at: t0 + 400, seq: 4 },
        { t: 'text.delta', id: 'asst_silent', text: '[NO_REPLY]', at: t0 + 500, seq: 5 },
        { t: 'text.end', id: 'asst_silent', at: t0 + 550, seq: 6 },
        { t: 'turn.end', turn: 1, reason: 'done', at: t0 + 600, seq: 7 },
      ])

      const normalTx = foldEvents([
        { t: 'user', id: 'u_human_1', text: '现在进度如何？', at: t0 + 1000, seq: 8 },
        { t: 'turn.start', turn: 2, at: t0 + 1100, seq: 9 },
        { t: 'text.delta', id: 'asst_real', text: '已撤销 4 条重复任务，保留在跑的 1 条。', at: t0 + 1300, seq: 10 },
        { t: 'text.end', id: 'asst_real', at: t0 + 1350, seq: 11 },
        { t: 'turn.end', turn: 2, reason: 'done', at: t0 + 1400, seq: 12 },
      ])

      const renderTx = (tx: ReturnType<typeof foldEvents>) =>
        renderToStaticMarkup(
          <StoreProvider>
            <I18nProvider lang="zh">
              <OrcaTranscript
                nodes={tx.nodes}
                turns={tx.turns}
                running={false}
                chiefSession={true}
                loading={false}
                empty={null}
                canResult={false}
                onResult={() => {}}
                go={() => {}}
              />
            </I18nProvider>
          </StoreProvider>,
        )

      return {
        silentChecks,
        summaries,
        silentTurnNumbers: [...silentTurnNumbers(silentTx.nodes, silentTx.turns)],
        finalAnswerIds: [...finalAnswerIds(silentTx.nodes, silentTx.turns).values()],
        silentChiefHtml: renderTx(silentTx),
        normalChiefHtml: renderTx(normalTx),
      }
    }
  `)

  const out = mod.runChecks()
  assert.deepEqual(out.silentChecks, [true, true, true, false, false])
  assert.equal(out.summaries.batch, '后台协作汇总（共 3 条）')
  assert.equal(out.summaries.escalation, '项目管家上抛 · AnywhereAI：请撤销 4 条重复任务')
  assert.equal(out.summaries.reply, '来自 文献助理：已整理完 5 篇论文')
  assert.equal(out.summaries.dispatch, '转发至 AnywhereAI：核实配额状态')
  assert.equal(out.summaries.other, undefined)

  assert.deepEqual(out.silentTurnNumbers, [1])
  assert.deepEqual(out.finalAnswerIds, [], '[NO_REPLY] must never be marked as a visible final answer')

  // Silent Chief turn must NOT render literal `[NO_REPLY]`, must NOT render TurnClosureFooter,
  // and MUST display the scannable 1-line HubRow summary!
  assert.ok(!out.silentChiefHtml.includes('[NO_REPLY]'), 'literal [NO_REPLY] must never leak into chat UI')
  assert.ok(!out.silentChiefHtml.includes('cx-closure-footer'), 'silent absorbed turn must not show empty-reply closure warning')
  assert.ok(out.silentChiefHtml.includes('项目管家上抛 · AnywhereAI：请撤销 4 条重复任务'), 'collapsed HubRow should surface concise escalation summary')

  // Normal Chief turn renders visible reply cleanly
  assert.ok(out.normalChiefHtml.includes('已撤销 4 条重复任务，保留在跑的 1 条。'))
})
