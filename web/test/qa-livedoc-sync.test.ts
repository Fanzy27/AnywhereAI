import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build, type Plugin } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(here, '..')
const CACHE_ROOT = join(webDir, 'node_modules', '.cache', 'qa-livedoc-sync-test')
const EXTERNAL_PKGS = ['react', 'react-dom', 'react-dom/*', 'lucide-react', 'zustand', 'zod', 'esbuild', 'qrcode']

function ensureDomShims(): void {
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
    g.navigator = { language: 'zh-CN', languages: ['zh-CN'], onLine: true }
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
    g.document = {
      body: {},
      documentElement: { dataset: {}, lang: 'zh-CN' },
      activeElement: null,
      visibilityState: 'visible',
      addEventListener: () => {},
      removeEventListener: () => {},
      querySelector: () => null,
    }
  }
}
ensureDomShims()

function makeTestPlugin(): Plugin {
  return {
    name: 'qa-livedoc-shims',
    setup(b) {
      b.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: 'empty-css' }))
      b.onLoad({ filter: /.*/, namespace: 'empty-css' }, () => ({ contents: '', loader: 'js' }))
      b.onResolve({ filter: /\.svg\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-svg' }))
      b.onLoad({ filter: /.*/, namespace: 'stub-svg' }, () => ({
        contents: 'export default "<svg viewBox=\\"0 0 16 16\\"></svg>"',
        loader: 'js',
      }))
      b.onLoad({ filter: /web[\\/]src[\\/]lib[\\/]i18n\.tsx$/ }, (args) => {
        let src = readFileSync(args.path, 'utf8')
        const namespaces = [
          'browser', 'calendar', 'chat', 'common', 'console', 'docs',
          'firstRun', 'inbox', 'live', 'mcp', 'onboarding', 'projects',
          'settings', 'sources', 'today', 'todoLaunch', 'workbench',
        ]
        const buildDictBlock = (lang: 'zh' | 'en', varName: string) =>
          namespaces.map((ns) => `import ${lang}_${ns} from '../i18n/${lang}/${ns}.ts'`).join('\n')
          + `\nconst ${varName}: Record<string, Record<string, string>> = {\n`
          + namespaces.map((ns) => `  '../i18n/${lang}/${ns}.ts': ${lang}_${ns},`).join('\n')
          + `\n}`
        src = buildDictBlock('zh', 'zhFiles') + '\n' + buildDictBlock('en', 'enFiles') + '\n' + src
        src = src.replace(/const zhFiles = import\.meta\.glob[^\n]+/, '// zhFiles inlined')
        src = src.replace(/const enFiles = import\.meta\.glob[^\n]+/, '// enFiles inlined')
        return { contents: src, loader: 'tsx' }
      })
      b.onLoad({ filter: /web[\\/]src[\\/]lib[\\/]pagePreload\.ts$/ }, () => ({
        contents: 'export function preloadPage(): void {} export function preloadPages(): void {}',
        loader: 'ts',
      }))
      b.onLoad({ filter: /web[\\/]src[\\/].*\.(ts|tsx)$/ }, (args) => {
        if (/i18n\.tsx$|pagePreload\.ts$/.test(args.path)) return undefined
        const src = readFileSync(args.path, 'utf8')
        if (!src.includes('useSyncExternalStore')) return undefined
        const patched = src.replace(
          /import\s*\{([^}]*)\buseSyncExternalStore\b([^}]*)\}\s*from\s*['"]react['"]/,
          "import {$1useSyncExternalStore as __qaOrigUseSync$2} from 'react'\nconst useSyncExternalStore = (<T,>(sub: () => () => void, snap: () => T, srv?: () => T) => __qaOrigUseSync(sub, snap, srv ?? snap))",
        )
        return { contents: patched, loader: args.path.endsWith('.tsx') ? 'tsx' : 'ts' }
      })
    },
  }
}

async function loadTs<T = Record<string, any>>(rel: string): Promise<T> {
  mkdirSync(CACHE_ROOT, { recursive: true })
  const dir = mkdtempSync(join(CACHE_ROOT, 'mod-'))
  const out = join(dir, 'bundle.mjs')
  try {
    await build({
      entryPoints: [resolve(webDir, rel)],
      outfile: out,
      bundle: true,
      format: 'esm',
      platform: 'node',
      jsx: 'automatic',
      external: EXTERNAL_PKGS,
      logLevel: 'silent',
      plugins: [makeTestPlugin()],
      define: { 'import.meta.env': '{}' },
    })
    return (await import(pathToFileURL(out).href)) as T
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function loadInlineTsx<T = Record<string, any>>(contents: string): Promise<T> {
  mkdirSync(CACHE_ROOT, { recursive: true })
  const dir = mkdtempSync(join(CACHE_ROOT, 'inline-'))
  const out = join(dir, 'bundle.mjs')
  try {
    await build({
      stdin: { contents, resolveDir: webDir, loader: 'tsx', sourcefile: 'qa-livedoc-sync-inline.tsx' },
      outfile: out,
      bundle: true,
      format: 'esm',
      platform: 'node',
      jsx: 'automatic',
      external: EXTERNAL_PKGS,
      logLevel: 'silent',
      plugins: [makeTestPlugin()],
      define: { 'import.meta.env': '{}' },
    })
    return (await import(pathToFileURL(out).href)) as T
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/* ============================================================================
 * 1. liveEdit.ts: merge3 CRLF / trailing-newline & remapTails metadata fidelity
 * ========================================================================== */

test('liveEdit [REGRESSION M2]: merge3 normalizes CRLF vs LF and prevents EOF duplicate appends', async () => {
  const L = await loadTs<typeof import('../src/pages/docs/liveEdit.ts')>('src/pages/docs/liveEdit.ts')

  const base = '---\r\ntype: note\r\n---\r\n# Title\r\n\r\nPara 1\r\nPara 2\r\n'
  const mineLf = '---\ntype: note\n---\n# Title\n\nPara 1 edited\nPara 2\n'
  const theirsCrlf = '---\r\ntype: note\r\n---\r\n# Title\r\n\r\nPara 1\r\nPara 2 agent\r\n'
  const merged = L.merge3(base, mineLf, theirsCrlf)
  assert.equal(merged, '---\r\ntype: note\r\n---\r\n# Title\r\n\r\nPara 1 edited\r\nPara 2 agent\r\n')

  // Convergent append where browser textarea omitted trailing newline must not duplicate the line
  const baseNl = '# Doc\n\n- [ ] old\n'
  const mineNoNl = '# Doc\n\n- [ ] old\n- [ ] same'
  const theirsNl = '# Doc\n\n- [ ] old\n- [ ] same\n'
  const conv = L.merge3(baseNl, mineNoNl, theirsNl)
  assert.ok(conv !== null)
  assert.equal((conv.match(/- \[ \] same/g) ?? []).length, 1, `duplicated line:\n${conv}`)

  // Differing EOF appends with asymmetric trailing newline must conflict in strict LiveDoc mode
  assert.equal(L.merge3(baseNl, '# Doc\n\n- [ ] old\n- [ ] human', '# Doc\n\n- [ ] old\n- [ ] agent\n'), null)
})

test('liveEdit [REGRESSION H1]: remapTails never shifts or steals hidden metadata comments across lines', async () => {
  const L = await loadTs<typeof import('../src/pages/docs/liveEdit.ts')>('src/pages/docs/liveEdit.ts')

  // Case 1: editing both row 1 and row 2 in a table/quote where ONLY row 2 has a tail
  const prev1 = ['| A | 1 |', '| B | 2 |', '| C | 3 |']
  const tails1 = ['', ' <!-- agent:整理@5m -->', '']
  const next1 = ['| A | 10 |', '| B | 20 |', '| C | 3 |']
  assert.deepEqual(L.remapTails(prev1, tails1, next1), ['', ' <!-- agent:整理@5m -->', ''])

  // Case 2: editing line 1 and deleting line 2 (which carried a todo comment) must drop line 2's tail, NOT attach it to line 1
  const prev2 = ['第一行', '第二行']
  const tails2 = ['', ' <!-- todo:t2 state=running -->']
  const next2 = ['第一行（已修改）']
  assert.deepEqual(L.remapTails(prev2, tails2, next2), [''])

  // Case 3: editing line 1 and line 3 while middle line 2 (no tail) is unchanged
  const prev3 = ['L1', 'L2 unchanged', 'L3']
  const tails3 = [' <!-- todo:t1 -->', '', ' <!-- todo:t3 -->']
  const next3 = ['L1 edited', 'L2 unchanged', 'L3 edited']
  assert.deepEqual(L.remapTails(prev3, tails3, next3), [' <!-- todo:t1 -->', '', ' <!-- todo:t3 -->'])

  // Case 4: multi-comment line survives split -> edit -> join byte-for-byte
  const multi = '- [ ] 核对数据 @due(2026-12-10) <!-- todo:t9 state=ready --> <!-- from:project-bot:pb_1 --> <!-- agent:总管@5m -->'
  const sp = L.splitHidden(multi)
  assert.equal(sp.text, '- [ ] 核对数据 @due(2026-12-10)')
  assert.equal(L.joinHidden(sp.text + '（补）', sp.tail), '- [ ] 核对数据 @due(2026-12-10)（补） <!-- todo:t9 state=ready --> <!-- from:project-bot:pb_1 --> <!-- agent:总管@5m -->')
})

test('liveEdit: toggleTaskLine preserves indentation, trailing spaces, and multi-comment metadata', async () => {
  const L = await loadTs<typeof import('../src/pages/docs/liveEdit.ts')>('src/pages/docs/liveEdit.ts')
  const indented = '    - [ ] 子任务   <!-- todo:sub1 state=ready --> <!-- agent:bot@2m -->'
  assert.equal(L.toggleTaskLine(indented), '    - [x] 子任务   <!-- todo:sub1 state=ready --> <!-- agent:bot@2m -->')
  assert.equal(L.toggleTaskLine('  - [X] 大写勾选   '), '  - [ ] 大写勾选   ')
  assert.equal(L.toggleTaskLine('1. [ ] 有序列表不切换'), '1. [ ] 有序列表不切换')
})

/* ============================================================================
 * 2. markdown.tsx: block parsing (tilde/nested fences, GFM tables, lists, inline code comments)
 * ========================================================================== */

test('markdown [REGRESSION H2]: machine comments inside inline code spans stay visible and do not trigger AgentWrap; header/callout markers are stripped', async () => {
  const md = await loadInlineTsx<{
    parseBlocks: (body: string) => any[]
    renderDoc: (body: string) => string
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { Markdown, parseBlocks } from './src/pages/docs/markdown.tsx'
    import { StoreProvider } from './src/lib/store.tsx'
    import { I18nProvider } from './src/lib/i18n.tsx'

    export { parseBlocks }
    export function renderDoc(body: string) {
      return renderToStaticMarkup(
        <StoreProvider>
          <I18nProvider lang="zh">
            <Markdown body={body} ctx={{ resolve: () => null, open: () => {}, docPath: 'AGENTS.md' }} />
          </I18nProvider>
        </StoreProvider>
      )
    }
  `)

  // Real prose from AGENTS.md documenting the agent & todo marker syntax inside inline code spans
  const doc = [
    '---',
    'type: guide',
    'created: 2026-12-01',
    '---',
    '# AGENTS.md',
    '',
    '1. 写入要可追溯：行末加上 `<!-- agent:你的名字@0m -->` 来源标记。',
    '2. 不要手改 `<!-- todo:t1 state=ready -->` 或 `<!-- event:e1 status=confirmed -->` 注释。',
    '',
    '| 错误码 | 怎么改 |',
    '| --- | --- |',
    '| `E_MARK_FORMAT` | 标记写成 `<!-- agent:名字@35m -->` |',
  ].join('\n')

  const blocks = md.parseBlocks(doc)
  const listBlock = blocks.find((b: any) => b.k === 'list')
  assert.ok(listBlock)
  assert.equal(listBlock.items[0].mark, undefined, 'inline code agent marker must NOT trigger agent mark')
  assert.ok(listBlock.items[0].text.includes('`<!-- agent:你的名字@0m -->`'), 'inline code agent marker must survive verbatim')
  assert.ok(listBlock.items[1].text.includes('`<!-- todo:t1 state=ready -->`'), 'inline code todo marker must survive verbatim')
  assert.ok(listBlock.items[1].text.includes('`<!-- event:e1 status=confirmed -->`'), 'inline code event marker must survive verbatim')

  const tableBlock = blocks.find((b: any) => b.k === 'table')
  assert.ok(tableBlock)
  assert.equal(tableBlock.mark, undefined, 'inline code agent marker in table cell must NOT mark whole table')
  assert.ok(tableBlock.rows[0][1].includes('`<!-- agent:名字@35m -->`'))

  const html = md.renderDoc(doc)
  assert.equal(html.includes('docs-ab'), false, 'docs documenting marker syntax in inline code must not render purple agent bars')
  assert.ok(html.includes('&lt;!-- agent:你的名字@0m --&gt;'), 'escaped marker must appear inside rendered <code>')
  assert.ok(html.includes('&lt;!-- todo:t1 state=ready --&gt;'), 'escaped todo marker must appear inside rendered <code>')

  // Real trailing markers on table header & callout title MUST be stripped and activate .docs-ab
  const markedDoc = [
    '| 项 | 值 | <!-- agent:整理@5m -->',
    '| --- | --- |',
    '| a | 1 |',
    '',
    '> [!info] 自动摘要 <!-- agent:总管@10m -->',
    '> 正文内容',
  ].join('\n')
  const markedBlocks = md.parseBlocks(markedDoc)
  const mTable = markedBlocks.find((b: any) => b.k === 'table')
  assert.deepEqual(mTable.head, ['项', '值'])
  assert.equal(mTable.mark?.name, '整理')

  const mQuote = markedBlocks.find((b: any) => b.k === 'quote')
  assert.equal(mQuote.title, '自动摘要')
  assert.equal(mQuote.mark?.name, '总管')
})

test('markdown [REGRESSION P1]: tilde fences, nested fences, empty code blocks, and HR boundaries parse with exact line ranges', async () => {
  const md = await loadInlineTsx<{ parseBlocks: (body: string) => any[] }>(`
    export { parseBlocks } from './src/pages/docs/markdown.tsx'
  `)

  const doc = [
    '---',
    'type: note',
    'created: 2026-12-01',
    '---',
    '# Fences',
    '',
    '~~~python',
    '# comment inside tilde fence',
    '- [ ] not a todo',
    '~~~',
    '',
    '~~~~md',
    '```js',
    'const x = 1',
    '```',
    '~~~~',
    '',
    '```',
    '```',
    '',
    'Paragraph before tilde fence',
    '~~~sh',
    'echo hi',
    '~~~',
    '',
    'Paragraph before rule',
    '___',
  ].join('\n')

  const blocks = md.parseBlocks(doc)
  const codes = blocks.filter((b: any) => b.k === 'code')
  assert.equal(codes.length, 4, `expected 4 code blocks, got ${codes.length}: ${JSON.stringify(blocks)}`)
  assert.equal(codes[0].lang, 'python')
  assert.equal(codes[0].text, '# comment inside tilde fence\n- [ ] not a todo')
  assert.deepEqual([codes[0].from, codes[0].to], [6, 9])

  assert.equal(codes[1].lang, 'md')
  assert.equal(codes[1].text, '```js\nconst x = 1\n```')
  assert.deepEqual([codes[1].from, codes[1].to], [11, 15])

  assert.equal(codes[2].lang, '')
  assert.equal(codes[2].text, '')
  assert.deepEqual([codes[2].from, codes[2].to], [17, 18])

  assert.equal(codes[3].lang, 'sh')
  assert.equal(codes[3].text, 'echo hi')
  assert.deepEqual([codes[3].from, codes[3].to], [21, 23])

  const hrs = blocks.filter((b: any) => b.k === 'hr')
  assert.equal(hrs.length, 1, '___ must parse as horizontal rule and terminate preceding paragraph')
  assert.deepEqual([hrs[0].from, hrs[0].to], [26, 26])
})

test('markdown [REGRESSION P2]: GFM tables handle pipes inside inline code, escaped pipes, 1-2 dash alignment rows, empty cells, and Chinese', async () => {
  const md = await loadInlineTsx<{ parseBlocks: (body: string) => any[] }>(`
    export { parseBlocks } from './src/pages/docs/markdown.tsx'
  `)

  const doc = [
    '| 语法 | 示例 | 说明 |',
    '| :- | :-: | -: |',
    '| 管道 | `a | b` | 行内代码含竖线 |',
    '| 转义 | foo \\| bar | |',
  ].join('\n')

  const blocks = md.parseBlocks(doc)
  assert.equal(blocks.length, 1, `expected single table block, got: ${JSON.stringify(blocks)}`)
  assert.equal(blocks[0].k, 'table')
  assert.deepEqual(blocks[0].head, ['语法', '示例', '说明'])
  assert.deepEqual(blocks[0].rows[0], ['管道', '`a | b`', '行内代码含竖线'])
  assert.deepEqual(blocks[0].rows[1], ['转义', 'foo | bar', ''])
  assert.deepEqual([blocks[0].from, blocks[0].to], [0, 3])
})

test('markdown [REGRESSION P3]: ordered [ ] items do not become broken task checkboxes and tab indentation sets nested depth', async () => {
  const md = await loadInlineTsx<{ parseBlocks: (body: string) => any[] }>(`
    export { parseBlocks } from './src/pages/docs/markdown.tsx'
  `)

  const doc = [
    '1. [ ] 有序列表项',
    '2. 第二项',
    '',
    '- 顶级',
    '\t- 一级制表符缩进',
    '\t\t- 二级制表符缩进',
  ].join('\n')

  const blocks = md.parseBlocks(doc)
  const ol = blocks[0]
  assert.equal(ol.k, 'list')
  assert.equal(ol.ordered, true)
  assert.equal(ol.items[0].task, undefined, 'ordered list item must not render non-toggleable task checkbox')

  const ul = blocks[1]
  assert.equal(ul.k, 'list')
  assert.equal(ul.items[0].depth, 0)
  assert.equal(ul.items[1].depth, 1)
  assert.equal(ul.items[2].depth, 2)
})

/* ============================================================================
 * 3. parts.tsx & userDocs.ts: tilde fences excluded from outline & wikilink rewrite
 * ========================================================================== */

test('parts.extractHeadings & userDocs.rewriteWikilinks [REGRESSION P1]: respect tilde fences', async () => {
  const parts = await loadTs<typeof import('../src/pages/docs/parts.tsx')>('src/pages/docs/parts.tsx')
  const userDocs = await loadTs<typeof import('../src/pages/docs/userDocs.ts')>('src/pages/docs/userDocs.ts')

  const body = [
    '---',
    'type: note',
    'created: 2026-12-01',
    '---',
    '# Title',
    '',
    '## 真实章节',
    '~~~md',
    '## 围栏内假标题',
    '[[notes/old]]',
    '~~~',
    '正文引用 [[notes/old]]',
  ].join('\n')

  const headings = parts.extractHeadings(body)
  assert.deepEqual(headings.map((h) => h.text), ['真实章节'])

  const rewritten = userDocs.rewriteWikilinks(body, new Map([['notes/old', 'notes/new']]))
  assert.ok(rewritten.includes('~~~\n正文引用 [[notes/new]]') || rewritten.endsWith('正文引用 [[notes/new]]'))
  assert.ok(rewritten.includes('~~~md\n## 围栏内假标题\n[[notes/old]]\n~~~'), 'wikilink inside tilde fence must not be rewritten')
})

/* ============================================================================
 * 4. LiveDoc.tsx & index.tsx lifecycle helpers and structural guardrails
 * ========================================================================== */

test('liveEdit helpers [REGRESSION L1/L2/L4/P4]: active line shift, empty created strip, Safari IME Enter guard, H1-only match', async () => {
  const L = await loadTs<Record<string, any>>('src/pages/docs/liveEdit.ts')

  // L1: adjustLineForActive shifts post-block checkbox lines when active block grew/shrank
  assert.equal(typeof L.adjustLineForActive, 'function', 'adjustLineForActive helper must be exported')
  assert.equal(L.adjustLineForActive(3, { from: 6, origLen: 1, len: 3 }), 3, 'line in pre stays unchanged')
  assert.equal(L.adjustLineForActive(8, { from: 6, origLen: 1, len: 3 }), 10, 'line in post shifts by len - origLen')
  assert.equal(L.adjustLineForActive(9, { from: 6, origLen: 3, len: 1 }), 7, 'first line of post shifts negative when block shrinks')
  assert.equal(L.adjustLineForActive(10, { from: 6, origLen: 3, len: 1 }), 8, 'line in post shifts negative when block shrinks')
  assert.equal(L.adjustLineForActive(8, null), 8)

  // L2: stripEmptyCreated strips temporary empty created placeholder lines during flush
  assert.equal(typeof L.stripEmptyCreated, 'function', 'stripEmptyCreated helper must be exported')
  const withEmptyTodo = '---\ntype: note\ncreated: 2026-12-01\n---\n# T\n\n- [ ] 任务一\n- [ ] \n'
  const stripped = L.stripEmptyCreated(withEmptyTodo, {
    from: 7,
    len: 1,
    lines: ['- [ ] '],
    kind: 'li',
    created: { at: 7, n: 1 },
  })
  assert.equal(stripped, '---\ntype: note\ncreated: 2026-12-01\n---\n# T\n\n- [ ] 任务一\n')
  // Non-empty created item is NOT stripped
  const withTypedTodo = '---\ntype: note\ncreated: 2026-12-01\n---\n# T\n\n- [ ] 任务一\n- [ ] 任务二\n'
  assert.equal(
    L.stripEmptyCreated(withTypedTodo, {
      from: 7,
      len: 1,
      lines: ['- [ ] 任务二'],
      kind: 'li',
      created: { at: 7, n: 1 },
    }),
    withTypedTodo,
  )

  // L4: Safari/WebKit compositionend -> Enter guard
  assert.equal(typeof L.isImeEnterGuard, 'function', 'isImeEnterGuard helper must be exported')
  assert.equal(L.isImeEnterGuard({ key: 'Enter', isComposing: true, keyCode: 13 }, 0, 1000), true)
  assert.equal(L.isImeEnterGuard({ key: 'Enter', isComposing: false, keyCode: 229 }, 0, 1000), true)
  assert.equal(L.isImeEnterGuard({ key: 'Enter', isComposing: false, keyCode: 13 }, 980, 1000), true, 'Enter right after compositionend must be guarded')
  assert.equal(L.isImeEnterGuard({ key: 'Enter', isComposing: false, keyCode: 13 }, 800, 1000), false, 'normal Enter well after compositionend proceeds')

  // P4: isH1Line only matches H1, never H2..H6
  assert.equal(typeof L.isH1Line, 'function', 'isH1Line helper must be exported')
  assert.equal(L.isH1Line('# Title'), true)
  assert.equal(L.isH1Line('#'), true)
  assert.equal(L.isH1Line('## Section'), false, '## must NOT match H1')
  assert.equal(L.isH1Line('### Sub'), false)
})

test('LiveDoc.tsx & index.tsx [REGRESSION H3/H4/L1-L7/P4]: source invariants for list hiding, conflict hold, keep-alive flush, IME, and zombie-doc guard', () => {
  const liveDoc = readFileSync(resolve(webDir, 'src/pages/docs/LiveDoc.tsx'), 'utf8')
  const docsIndex = readFileSync(resolve(webDir, 'src/pages/docs/index.tsx'), 'utf8')

  // H3: HIDES must include 'list' so clicking list wrapper never exposes raw <!-- todo:... --> comments
  assert.match(liveDoc, /HIDES\s*=\s*new Set\(\[[^\]]*'list'/, "HIDES must include 'list'")

  // H4: exiting list on Enter ('end' in r) must clear hidden tails
  assert.match(liveDoc, /if \('end' in r\)[\s\S]{0,200}tails:\s*\[''\]/, "exiting list item on Enter must clear hidden tails")

  // L1: toggleTask must adjust line index and refresh active edges
  assert.match(liveDoc, /const toggleTask = useCallback\([\s\S]{0,450}captureActiveEdges/, 'toggleTask must refresh activeEdgesRef when a block is open')

  // L4: compositionstart/compositionend handlers present on LiveDoc
  assert.match(liveDoc, /onCompositionStart/, 'LiveDoc must track onCompositionStart')
  assert.match(liveDoc, /onCompositionEnd/, 'LiveDoc must track onCompositionEnd')

  // L5: LiveDoc accepts pageActive and flushes when Docs keep-alive tab deactivates
  assert.match(liveDoc, /pageActive/, 'LiveDoc must accept pageActive prop to flush on keep-alive tab switch')
  assert.match(docsIndex, /pageActive=\{onActive\}/, 'Docs page must pass onActive to LiveDoc')

  // L6: LiveDoc prevents auto-overwrite after dismissing conflict dialog ("Handle later")
  assert.match(liveDoc, /heldConflictRef/, 'LiveDoc must guard against silent overwrite after conflict dialog dismissal')

  // P4: replaceH1 and bodyEmptyBelowH1 must not match ## as H1
  assert.doesNotMatch(liveDoc, /\/\^#\\s\*\/\.test/, 'LiveDoc bodyEmptyBelowH1 must not use /^#\\s*/ which matches ##')
  assert.doesNotMatch(docsIndex, /\/\^#\\s\*\/\.test/, 'index.tsx replaceH1 must not use /^#\\s*/ which matches ##')

  // L3: index.tsx guards saveLive against resurrecting moved or deleted paths, awaits in-flight commits before moveDoc, and preserves editor instance across H1 auto-rename
  assert.match(docsIndex, /movedPathsRef/, 'index.tsx must redirect/suppress unmount flush for moved docs')
  assert.match(docsIndex, /deletedPathsRef/, 'index.tsx must suppress unmount flush for deleted docs')
  assert.match(docsIndex, /waitForDocIdle/, 'index.tsx must await in-flight commits before moveDoc to avoid 404/zombie races')
  assert.match(docsIndex, /editorKeyRef/, 'index.tsx must keep stable LiveDoc key across H1 auto-rename so body typing never loses focus')
})
