import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')
const cacheRoot = join(webRoot, 'node_modules', '.cache', 'workrun-diff-vis-test')

async function loadInlineTsx<T = Record<string, unknown>>(contents: string): Promise<T> {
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
  const tmpDir = mkdtempSync(join(cacheRoot, 'inline-'))
  const outFile = join(tmpDir, 'bundle.mjs')
  try {
    await build({
      stdin: { contents, resolveDir: webRoot, loader: 'tsx' },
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
            b.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: 'empty-css' }))
            b.onLoad({ filter: /.*/, namespace: 'empty-css' }, () => ({ contents: '', loader: 'js' }))
            b.onResolve({ filter: /\.svg\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-svg' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-svg' }, () => ({ contents: 'export default "<svg viewBox=\\"0 0 16 16\\"></svg>"', loader: 'js' }))
            b.onResolve({ filter: /\.md\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-md' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-md' }, () => ({ contents: 'export default ""', loader: 'js' }))
            b.onLoad({ filter: /web[\\/]src[\\/]lib[\\/]i18n\.tsx$/ }, (args) => {
              let src = readFileSync(args.path, 'utf8')
              const namespaces = ['chat', 'common', 'live', 'projects', 'workbench']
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
          },
        },
      ],
    })
    return await import(pathToFileURL(outFile).href) as T
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

test('ProcessGroup SSR & deriveSessionChanges: partial tool errors stay non-fatal and diff totals agree across header, rollup, and Changes tab', async () => {
  const mod = await loadInlineTsx<{
    renderMixed: () => string
    renderAllFailed: () => string
    changesForMixed: () => Array<{ path: string; added: number; removed: number; isNew: boolean }>
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { I18nProvider } from './src/lib/i18n'
    import { ProcessGroup } from './src/features/orca-chat/OrcaToolRun'
    import { deriveSessionChanges } from './src/features/inspector/model'
    import type { AgentEvent, ToolNode } from './src/lib/agentEvents'

    const base = Array.from({ length: 2000 }, (_, i) => 'const row_' + i + ' = ' + i)
    const v0 = base.join('\\n')
    const v1Arr = base.slice(); v1Arr[10] = 'const row_10 = -1'; v1Arr[1980] = 'const row_1980 = -2'
    const v1 = v1Arr.join('\\n')
    const v2Arr = v1Arr.slice(); v2Arr.splice(500, 2)
    const v2 = v2Arr.join('\\n')

    const mixedNodes: ToolNode[] = [
      { k: 'tool', id: 't1', name: 'edit_file', kind: 'edit', status: 'done', at: 1000, endAt: 2000, turn: 1, input: { path: 'src/big.ts' }, diff: [{ path: 'src/big.ts', oldText: v0, newText: v1 }] },
      { k: 'tool', id: 't2', name: 'edit_file', kind: 'edit', status: 'done', at: 2000, endAt: 3000, turn: 1, input: { path: 'src/big.ts' }, diff: [{ path: 'src/big.ts', oldText: v1, newText: v2 }] },
      { k: 'tool', id: 't3', name: 'Bash', kind: 'run', status: 'done', exitCode: 1, at: 3000, endAt: 4000, turn: 1, input: { command: 'rg missing_symbol' } },
      { k: 'tool', id: 't4', name: 'Write', kind: 'edit', status: 'failed', at: 4000, endAt: 5000, turn: 1, input: { path: 'src/failed.ts', content: base.join('\\n') } },
    ]

    const allFailedNodes: ToolNode[] = [
      { k: 'tool', id: 'f1', name: 'Bash', kind: 'run', status: 'failed', at: 1000, endAt: 2000, turn: 1, input: { command: 'false' } },
      { k: 'tool', id: 'f2', name: 'Bash', kind: 'run', status: 'done', exitCode: 2, at: 2000, endAt: 3000, turn: 1, input: { command: 'exit 2' } },
    ]

    export const renderMixed = () => renderToStaticMarkup(
      <I18nProvider lang="zh"><ProcessGroup nodes={mixedNodes} live={false} /></I18nProvider>
    )

    export const renderAllFailed = () => renderToStaticMarkup(
      <I18nProvider lang="zh"><ProcessGroup nodes={allFailedNodes} live={false} /></I18nProvider>
    )

    export const changesForMixed = () => {
      const events: AgentEvent[] = [
        { t: 'turn.start', turn: 1, at: 900 },
        { t: 'tool.start', callId: 't1', name: 'edit_file', kind: 'edit', input: { path: 'src/big.ts' }, at: 1000 },
        { t: 'tool.update', callId: 't1', status: 'done', diff: [{ path: 'src/big.ts', oldText: v0, newText: v1 }], at: 2000 },
        { t: 'tool.start', callId: 't2', name: 'edit_file', kind: 'edit', input: { path: 'src/big.ts' }, at: 2000 },
        { t: 'tool.update', callId: 't2', status: 'done', diff: [{ path: 'src/big.ts', oldText: v1, newText: v2 }], at: 3000 },
        { t: 'tool.start', callId: 't4', name: 'Write', kind: 'edit', input: { path: 'src/failed.ts', content: base.join('\\n') }, at: 4000 },
        { t: 'tool.update', callId: 't4', status: 'failed', at: 5000 },
        { t: 'turn.end', turn: 1, reason: 'done', at: 6000 },
      ]
      return deriveSessionChanges(events).map(({ path, added, removed, isNew }) => ({ path, added, removed, isNew }))
    }
  `)

  const mixedHtml = mod.renderMixed()
  // Partial errors MUST NOT turn the whole workrun into red error state or hide the semantic summary
  assert.ok(!mixedHtml.includes('执行出错'), `partial-error run should not display whole-run error headline: ${mixedHtml}`)
  assert.ok(!mixedHtml.includes('orca-workrun is-error'), 'partial-error run must not carry .is-error class')
  assert.ok(mixedHtml.includes('orca-partial-err-pill'), 'partial-error run should display subtle partial-error badge')
  assert.ok(mixedHtml.includes('2 步出错'), 'partial-error badge should show exact failed tool count (1 non-zero exit + 1 failed)')
  // Both ToolGroup aggDiff and TurnDiffRollup MUST agree on exact net diff (+2 added, -4 removed) for 1 file
  assert.ok(mixedHtml.includes('1 个文件改动'), 'failed Write must not appear as a changed file')
  assert.ok(mixedHtml.includes('>+2<'), 'ToolGroup and TurnDiffRollup must report +2 (not +2000 or +4000)')
  assert.ok(mixedHtml.includes('>−4<') && mixedHtml.includes('>-4<'), 'ToolGroup and TurnDiffRollup must both report -4')

  // All-failed run SHOULD display error state
  const failedHtml = mod.renderAllFailed()
  assert.ok(failedHtml.includes('全部 2 步执行失败'), 'all-failed workrun should display allFailed headline')
  assert.ok(failedHtml.includes('is-error'), 'all-failed workrun should carry .is-error class')

  // Inspector Changes tab MUST match TurnDiffRollup and ToolGroup identically
  assert.deepEqual(mod.changesForMixed(), [
    { path: 'src/big.ts', added: 2, removed: 4, isNew: false },
  ])
})
