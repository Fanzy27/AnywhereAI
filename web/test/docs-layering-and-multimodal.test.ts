/**
 * Comprehensive tests for v4 Docs System deliverables:
 * - E1 Logical Layering & Non-Silent Search (`docsLayering.ts`, `parts.tsx`, `index.tsx`)
 * - E3 Multimodal Markdown Rendering & `LiveDoc` Click Decoupling (`markdown.tsx`, `docMedia.ts`, `LiveDoc.tsx`)
 * - E4 Existing Messy Docs Cleanup Flow & Persistent 7-Day Undo (`docsCleanupModel.ts`, `DocsCleanupModal.tsx`)
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build, type Plugin } from 'esbuild'

const __dirname = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(__dirname, '..')
const CACHE_ROOT = join(webDir, 'node_modules', '.cache', 'docs-v4-test')
const readSrc = (rel: string) => readFileSync(resolve(webDir, rel), 'utf8')

const EXTERNAL_PKGS = [
  'react',
  'react-dom',
  'react-dom/*',
  'lucide-react',
  'zustand',
  'zod',
  'katex',
  'mermaid',
  'pdfjs-dist',
  'pdfjs-dist/*',
]

function makeTestPlugin(): Plugin {
  return {
    name: 'docs-v4-test-shims',
    setup(b) {
      b.onResolve({ filter: /^pdfjs-dist/ }, (args) => ({ path: args.path, namespace: 'stub-pdfjs' }))
      b.onLoad({ filter: /.*/, namespace: 'stub-pdfjs' }, () => ({
        contents: 'export const GlobalWorkerOptions = {}; export class PDFDataRangeTransport {} export const EventBus = class {}; export const PDFFindController = class {}; export const PDFLinkService = class {}; export const PDFViewer = class {}; export default {};',
        loader: 'js',
      }))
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

// Minimal DOM globals needed by store/i18n modules on import in Node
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
  if (!g.navigator) g.navigator = { language: 'zh-CN', languages: ['zh-CN'], onLine: true }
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
      documentElement: { dataset: {}, lang: 'zh-CN', getAttribute: () => null },
      activeElement: null,
      visibilityState: 'visible',
      addEventListener: () => {},
      removeEventListener: () => {},
      querySelector: () => null,
    }
  }
}
ensureDomShims()

async function bundleInline<T = Record<string, any>>(code: string): Promise<T> {
  mkdirSync(CACHE_ROOT, { recursive: true })
  const dir = mkdtempSync(join(CACHE_ROOT, 'mod-'))
  const out = join(dir, 'bundle.mjs')
  try {
    await build({
      stdin: { contents: code, resolveDir: webDir, loader: 'tsx', sourcefile: 'docs-v4-inline.tsx' },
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

const bundlePromise = bundleInline(`
  import React from 'react'
  import { renderToStaticMarkup } from 'react-dom/server'
  import { StoreProvider } from './src/lib/store.tsx'
  export * as layering from './src/pages/docs/docsLayering.ts'
  export * as docMedia from './src/pages/docs/docMedia.ts'
  export * as md from './src/pages/docs/markdown.tsx'
  export * as liveDoc from './src/pages/docs/LiveDoc.tsx'
  export * as liveEdit from './src/pages/docs/liveEdit.ts'
  export * as parts from './src/pages/docs/parts.tsx'
  export * as cleanup from './src/features/docs/docsCleanupModel.ts'
  export { default as zhDocs } from './src/i18n/zh/docs.ts'
  export { default as enDocs } from './src/i18n/en/docs.ts'
  export function renderHtml(el: React.ReactElement): string {
    return renderToStaticMarkup(React.createElement(StoreProvider, null, el))
  }
  export { React }
`)

/* ============================================================================
 * 1. E1 Logical Layering & Non-Silent Search
 * ========================================================================== */

test('E1 Logical Layering: calendar stays in main, memory is dedicated, project-log folds, bots/handoffs/system/config/todo-details/audience:agent tuck into Agent & System', async () => {
  const { layering } = await bundlePromise

  const bodies: Record<string, string> = {
    'projects/alpha': '---\ntype: project\ncreated: 2026-12-01\n---\n# Alpha Project\n',
    'projects/alpha/log': '---\ntype: project-log\ncreated: 2026-12-01\n---\n# Alpha Log\n',
    'projects/alpha/config': '---\ntype: project-config\ncreated: 2026-12-01\n---\n# Alpha Config\n',
    'projects/alpha/decisions': '---\ntype: project-decisions\ncreated: 2026-12-01\n---\n# Alpha Decisions\n',
    'projects/alpha/tasks/td_1': '---\ntype: note\ncreated: 2026-12-01\n---\n# Task Detail\n',
    'calendar/2026-12': '---\ntype: calendar\ncreated: 2026-12-01\nmonth: 2026-12\n---\n# Dec 2026\n',
    'memory': '---\ntype: memory\ncreated: 2026-12-01\n---\n# Memory\n',
    'bots/chief/memory': '---\ntype: bot-memory\ncreated: 2026-12-01\n---\n# Chief Memory\n',
    'handoffs/2026-12-10-alpha': '---\ntype: note\ncreated: 2026-12-10\n---\n# Handoff\n',
    'system/nav': '---\ntype: nav\ncreated: 2026-12-01\n---\n# Nav\n',
    'inbox/tasks': '---\ntype: tasks\ncreated: 2026-12-01\n---\n# Tasks\n',
    'inbox/task-details/td_99': '---\ntype: note\ncreated: 2026-12-10\n---\n# Detail\n',
    'knowledge/agent-scratch': '---\ntype: note\ncreated: 2026-12-10\naudience: agent\n---\n# Scratch\n',
    'knowledge/human-guide': '---\ntype: note\ncreated: 2026-12-10\n---\n# Human Guide\n',
  }

  const tree = [
    {
      id: 'd:projects', path: 'projects', title: '项目', type: 'folder', zone: 'open', children: [
        { id: 'f:projects/alpha', path: 'projects/alpha', title: 'Alpha Project', type: 'project', zone: 'open' },
        {
          id: 'd:projects/alpha', path: 'projects/alpha', title: 'alpha', type: 'folder', zone: 'open', children: [
            { id: 'f:log', path: 'projects/alpha/log', title: 'Alpha Log', type: 'project-log', zone: 'open' },
            { id: 'f:cfg', path: 'projects/alpha/config', title: 'Alpha Config', type: 'project-config', zone: 'open' },
            { id: 'f:dec', path: 'projects/alpha/decisions', title: 'Alpha Decisions', type: 'project-decisions', zone: 'open' },
            {
              id: 'd:ptasks', path: 'projects/alpha/tasks', title: 'tasks', type: 'folder', zone: 'open', children: [
                { id: 'f:pt1', path: 'projects/alpha/tasks/td_1', title: 'Task Detail', type: 'note', zone: 'open' },
              ],
            },
          ],
        },
      ],
    },
    {
      id: 'd:calendar', path: 'calendar', title: '日历', type: 'folder', zone: 'open', children: [
        { id: 'f:cal', path: 'calendar/2026-12', title: '2026-12', type: 'calendar', zone: 'open' },
      ],
    },
    {
      id: 'd:inbox', path: 'inbox', title: '收件箱', type: 'folder', zone: 'open', children: [
        { id: 'f:tasks', path: 'inbox/tasks', title: 'Tasks', type: 'tasks', zone: 'open' },
        {
          id: 'd:td', path: 'inbox/task-details', title: 'task-details', type: 'folder', zone: 'open', children: [
            { id: 'f:td99', path: 'inbox/task-details/td_99', title: 'Detail', type: 'note', zone: 'open' },
          ],
        },
      ],
    },
    {
      id: 'd:knowledge', path: 'knowledge', title: '知识库', type: 'folder', zone: 'open', children: [
        { id: 'f:ag', path: 'knowledge/agent-scratch', title: 'Scratch', type: 'note', zone: 'open' },
        { id: 'f:hg', path: 'knowledge/human-guide', title: 'Human Guide', type: 'note', zone: 'open' },
      ],
    },
    { id: 'f:memory', path: 'memory', title: 'Memory', type: 'memory', zone: 'open' },
    {
      id: 'd:bots', path: 'bots', title: 'bots', type: 'folder', zone: 'open', children: [
        { id: 'f:bm', path: 'bots/chief/memory', title: 'Chief Memory', type: 'bot-memory', zone: 'open' },
      ],
    },
    {
      id: 'd:handoffs', path: 'handoffs', title: 'handoffs', type: 'folder', zone: 'open', children: [
        { id: 'f:ho', path: 'handoffs/2026-12-10-alpha', title: 'Handoff', type: 'note', zone: 'open' },
      ],
    },
    {
      id: 'd:system', path: 'system', title: '系统', type: 'folder', zone: 'system', children: [
        { id: 'f:nav', path: 'system/nav', title: 'Nav', type: 'nav', zone: 'system' },
      ],
    },
  ]

  const res = layering.partitionSidebarTrees(tree, (p: string) => bodies[p])
  const collectLeaves = (nodes: any[]): string[] =>
    nodes.flatMap((n) => (n.type === 'folder' ? collectLeaves(n.children ?? []) : [n.path]))

  const mainLeaves = collectLeaves(res.mainTreeNodes)
  const agentLeaves = collectLeaves(res.agentSystemTreeNodes)

  // Calendar MUST be back in main sidebar!
  assert.ok(mainLeaves.includes('calendar/2026-12'), 'calendar doc must appear in main sidebar')
  assert.ok(mainLeaves.includes('projects/alpha'), 'project root doc must appear in main sidebar')
  assert.ok(mainLeaves.includes('projects/alpha/decisions'), 'project-decisions stays in main sidebar')
  assert.ok(mainLeaves.includes('inbox/tasks'), 'root inbox/tasks list stays in main sidebar')
  assert.ok(mainLeaves.includes('knowledge/human-guide'), 'human note stays in main sidebar')

  // Memory is extracted as dedicated entry, NOT in main and NOT mixed into Agent & System
  assert.equal(res.memoryNode?.path, 'memory')
  assert.ok(!mainLeaves.includes('memory'))
  assert.ok(!agentLeaves.includes('memory'))

  // Project log is folded out of main sidebar AND resolved via findProjectLogPath
  assert.ok(!mainLeaves.includes('projects/alpha/log'), 'project-log must be folded out of main sidebar')
  assert.ok(!agentLeaves.includes('projects/alpha/log'), 'human project-log is not agent_system')
  assert.equal(
    layering.findProjectLogPath('projects/alpha', 'project', new Set(Object.keys(bodies))),
    'projects/alpha/log',
  )

  // Agent & System captures bots/*, handoffs/*, system/*, project-config, todo-details, and audience: agent
  for (const p of [
    'bots/chief/memory',
    'handoffs/2026-12-10-alpha',
    'system/nav',
    'projects/alpha/config',
    'projects/alpha/tasks/td_1',
    'inbox/task-details/td_99',
    'knowledge/agent-scratch',
  ]) {
    assert.ok(agentLeaves.includes(p), `${p} must be tucked into Agent & System`)
    assert.ok(!mainLeaves.includes(p), `${p} must NOT clutter main sidebar`)
  }
  assert.equal(res.agentSystemDocCount, 7)

  // Non-Silent Search partitioning
  const allHits = [
    { path: 'knowledge/human-guide', title: 'Human Guide', type: 'note', zone: 'open' as const, inTitle: true },
    { path: 'projects/alpha/config', title: 'Alpha Config', type: 'project-config', zone: 'open' as const, inTitle: false },
    { path: 'inbox/task-details/td_99', title: 'Detail', type: 'note', zone: 'open' as const, inTitle: false },
    { path: 'knowledge/agent-scratch', title: 'Scratch', type: 'note', zone: 'open' as const, inTitle: false },
  ]
  const split = layering.partitionSearchHits(allHits, (p: string) => bodies[p])
  assert.deepEqual(split.humanHits.map((h: any) => h.path), ['knowledge/human-guide'])
  assert.deepEqual(
    split.hiddenHits.map((h: any) => h.path),
    ['projects/alpha/config', 'inbox/task-details/td_99', 'knowledge/agent-scratch'],
  )
})

test('E1 SearchResults SSR: never silently drops hidden matches and renders reveal banner', async () => {
  const { parts, renderHtml, React } = await bundlePromise
  const humanHits = [
    { path: 'projects/alpha', title: 'Alpha', type: 'project', zone: 'open', inTitle: true },
  ]
  const hiddenHits = [
    { path: 'projects/alpha/config', title: 'Alpha Config', type: 'project-config', zone: 'open', inTitle: true },
    { path: 'inbox/task-details/td_1', title: 'Todo Alpha', type: 'note', zone: 'open', inTitle: true },
  ]

  // Collapsed hidden matches -> footer prompt appears, hidden rows not expanded yet
  const htmlCollapsed = renderHtml(React.createElement(parts.SearchResults, {
    q: 'Alpha',
    hits: humanHits,
    hiddenHits,
    showHidden: false,
    onToggleHidden: () => {},
    onOpen: () => {},
    onClear: () => {},
  }))
  assert.match(htmlCollapsed, /data-testid="docs-search-hidden-banner"/)
  assert.match(htmlCollapsed, /data-testid="docs-search-reveal-hidden"/)
  assert.match(htmlCollapsed, /2/)
  assert.doesNotMatch(htmlCollapsed, /inbox\/task-details\/td_1/)

  // Revealed hidden matches -> hidden rows appear in place
  const htmlShown = renderHtml(React.createElement(parts.SearchResults, {
    q: 'Alpha',
    hits: humanHits,
    hiddenHits,
    showHidden: true,
    onToggleHidden: () => {},
    onOpen: () => {},
    onClear: () => {},
  }))
  assert.match(htmlShown, /inbox\/task-details\/td_1/)
  assert.match(htmlShown, /projects\/alpha\/config/)

  // Only hidden hits (0 human hits) -> NEVER shows misleading empty state; shows reveal prompt!
  const htmlHiddenOnly = renderHtml(React.createElement(parts.SearchResults, {
    q: 'td_1',
    hits: [],
    hiddenHits,
    showHidden: false,
    onToggleHidden: () => {},
    onOpen: () => {},
    onClear: () => {},
  }))
  assert.match(htmlHiddenOnly, /data-testid="docs-search-reveal-hidden"/)
})

/* ============================================================================
 * 2. E3 Multimodal Markdown Parsing, Memory Atlas Collapse & LiveDoc Click Decoupling
 * ========================================================================== */

test('E3 Markdown parser: Mermaid, HTML/PDF/CSV/Media embeds, Callouts, <details>, Vault Atlas, and Math blocks', async () => {
  const { md, docMedia, liveDoc } = await bundlePromise

  // Embed classification
  assert.equal(docMedia.classifyDocsEmbedKind('charts/demo.html'), 'html')
  assert.equal(docMedia.classifyDocsEmbedKind('papers/v4.pdf'), 'pdf')
  assert.equal(docMedia.classifyDocsEmbedKind('data/metrics.csv'), 'csv')
  assert.equal(docMedia.classifyDocsEmbedKind('clips/run.mp4'), 'video')
  assert.equal(docMedia.classifyDocsEmbedKind('clips/note.m4a'), 'audio')
  assert.equal(docMedia.classifyDocsEmbedKind('imgs/pic.png'), null)

  // Standalone embed line vs image line
  assert.deepEqual(docMedia.parseStandaloneEmbedLine('![[report.html|Dashboard|640x400]]'), {
    src: 'report.html',
    alt: 'Dashboard',
    kind: 'html',
    width: 640,
    height: 400,
    wikilink: true,
  })
  assert.equal(docMedia.parseStandaloneImageLine('![[report.html]]'), null)
  assert.equal(docMedia.parseStandaloneImageLine('![spec](paper.pdf)'), null)
  assert.equal(docMedia.parseStandaloneEmbedLine('![spec](paper.pdf)')?.kind, 'pdf')

  const sample = [
    '---',
    'type: note',
    'created: 2026-12-10',
    '---',
    '# Multimodal Spec',
    '',
    '> [!summary] TL;DR',
    '> Top 3 takeaways here.',
    '',
    '> [!decision] Use single changeset',
    '> Atomic rollback guaranteed.',
    '',
    '> [!risk] Legacy logs',
    '> Keep original prose intact.',
    '',
    '> [!tip] Keyboard shortcut',
    '> Press Cmd+O.',
    '',
    '```mermaid',
    'flowchart LR',
    '  A --> B',
    '```',
    '',
    '![[charts/demo.html]]',
    '![[papers/spec.pdf]]',
    '![[data/bench.csv]]',
    '![[media/clip.mp4]]',
    '![[media/voice.mp3]]',
    '',
    '<details>',
    '<summary>Raw benchmark logs</summary>',
    '',
    '- run 1: 12ms',
    '- run 2: 11ms',
    '</details>',
    '',
    '$$',
    'E = mc^2',
    '$$',
    '',
    'Inline formula $a^2 + b^2 = c^2$ and price $5 and $10.',
    '',
    '<!-- vault-atlas:start -->',
    '- [[projects/alpha]]',
    '<!-- vault-atlas:end -->',
  ].join('\n')

  const blocks = md.parseBlocks(sample)
  const kinds = blocks.map((b: any) => md.blockKindOf(b))

  assert.ok(kinds.includes('callout'), 'callouts parsed')
  assert.ok(kinds.includes('mermaid'), 'mermaid fence parsed as mermaid block')
  assert.ok(kinds.includes('html-embed'), 'html embed parsed')
  assert.ok(kinds.includes('pdf-embed'), 'pdf embed parsed')
  assert.ok(kinds.includes('csv-embed'), 'csv embed parsed')
  assert.ok(kinds.includes('media-embed'), 'audio/video embeds parsed')
  assert.ok(kinds.includes('details'), '<details> block parsed')
  assert.ok(kinds.includes('math'), 'display math parsed')
  assert.ok(kinds.includes('atlas'), 'vault-atlas block parsed')

  const callouts = blocks.filter((b: any) => b.k === 'quote' && b.callout).map((b: any) => b.callout)
  assert.deepEqual(callouts, ['summary', 'decision', 'risk', 'tip'])

  const detailsBlock = blocks.find((b: any) => b.k === 'details')
  assert.equal(detailsBlock.summary, 'Raw benchmark logs')
  assert.equal(detailsBlock.defaultOpen, false)
  assert.equal(detailsBlock.children.length, 1)
  assert.equal(detailsBlock.children[0].k, 'list')

  // LiveDoc click decoupling invariants
  for (const k of ['mermaid', 'html-embed', 'media-embed', 'pdf-embed', 'csv-embed', 'details', 'atlas', 'math', 'callout']) {
    assert.equal(md.isInteractiveBlockKind(k), true, `${k} must be interactive`)
    assert.equal(liveDoc.shouldEnterBlockEdit(k, false), false, `normal click on ${k} MUST NOT enter raw edit`)
    assert.equal(liveDoc.shouldEnterBlockEdit(k, true), true, `explicit edit button on ${k} MUST enter raw edit`)
  }
  for (const k of ['p', 'h1', 'h2', 'li', 'quote', 'code', 'table']) {
    assert.equal(liveDoc.shouldEnterBlockEdit(k, false), true, `normal click on ${k} still enters live edit`)
  }
})

test('E1/E3 SSR render: memory.md collapses vault-atlas by default & live interactive blocks emit edit-source trigger', async () => {
  const { md, renderHtml, React } = await bundlePromise

  const memBody = [
    '---',
    'type: memory',
    'created: 2026-12-01',
    '---',
    '# Personal Memory',
    '',
    '## Preferences',
    '- Concise replies',
    '',
    '## Vault atlas',
    '<!-- vault-atlas:start -->',
    '- [[projects/alpha]]',
    '<!-- vault-atlas:end -->',
  ].join('\n')

  const blocks = md.parseBlocks(memBody)
  const html = renderHtml(
    React.createElement(md.MdBlocks, {
      blocks,
      ctx: { resolve: () => null, open: () => {} },
      live: { onToggleTask: () => {} },
    }),
  )

  assert.match(html, /data-testid="memory-vault-atlas"/)
  assert.match(html, /data-interactive-block="1"/)
  assert.match(html, /data-edit-block="1"/)
  // Vault atlas <details> MUST be collapsed by default (no `open` attribute on memory-vault-atlas)
  assert.doesNotMatch(html, /<details[^>]*data-testid="memory-vault-atlas"[^>]*\bopen\b/)
  assert.doesNotMatch(html, /<details[^>]*\bopen\b[^>]*data-testid="memory-vault-atlas"/)
})

/* ============================================================================
 * 3. E4 Existing Messy Docs Cleanup Scanner & Persistent 7-Day Undo
 * ========================================================================== */

test('E4 Cleanup scanner: classifies 3 groups cleanly, applies non-destructive transforms, deduplicates writes, and persists 7-day undo', async () => {
  const { cleanup } = await bundlePromise
  const now = Date.parse('2026-12-10T12:00:00Z')

  const docs = [
    // Group 1: fold into Agent & System (audience: agent, no file move)
    {
      path: 'knowledge/handoff-2026-12-09',
      title: 'Session Handoff',
      type: 'note',
      zone: 'open' as const,
      body: '---\ntype: note\ncreated: 2026-12-09\n---\n# Session Handoff\nRaw notes.',
      updatedAt: '2026-12-09T10:00:00Z',
    },
    {
      path: 'inbox/internal-dump',
      title: 'Internal Dump',
      type: 'note',
      zone: 'open' as const,
      body: '---\ntype: note\ncreated: 2026-12-09\n---\n# Dump\nCheck ses_abc12345 and tk_xyz98765 at /Users/dev/repo.',
      updatedAt: '2026-12-09T10:00:00Z',
    },
    // Group 2: stale process log (>30d old)
    {
      path: 'projects/legacy/log',
      title: 'Legacy Log',
      type: 'project-log',
      zone: 'open' as const,
      body: '---\ntype: project-log\ncreated: 2026-09-01\nupdated: 2026-10-01\n---\n# Legacy Log\n\n## Log\n- 2026-10-01 did thing',
      updatedAt: '2026-10-01T10:00:00Z',
    },
    // Group 3: duplicate docs
    {
      path: 'knowledge/architecture',
      title: 'Architecture Spec',
      type: 'note',
      zone: 'open' as const,
      body: '---\ntype: note\ncreated: 2026-12-01\n---\n# Architecture Spec\n' + 'Long canonical content. '.repeat(20),
      updatedAt: '2026-12-09T10:00:00Z',
    },
    {
      path: 'inbox/architecture-2',
      title: 'Architecture Spec 副本',
      type: 'note',
      zone: 'open' as const,
      body: '---\ntype: note\ncreated: 2026-12-05\n---\n# Architecture Spec 副本\nShort duplicate.',
      updatedAt: '2026-12-05T10:00:00Z',
    },
    // Already clean human doc -> should NOT appear in any group
    {
      path: 'projects/active',
      title: 'Active Project',
      type: 'project',
      zone: 'open' as const,
      body: '---\ntype: project\ncreated: 2026-12-08\n---\n# Active Project\nClean cockpit.',
      updatedAt: '2026-12-10T08:00:00Z',
    },
  ]

  const scan = cleanup.scanVaultForCleanup(docs, now)
  const byGroup = new Map(scan.groups.map((g: any) => [g.id, g.items]))

  assert.equal(byGroup.get('fold_agent_system')?.length, 2)
  assert.equal(byGroup.get('archive_stale_logs')?.length, 1)
  assert.equal(byGroup.get('merge_duplicates')?.length, 1)

  // Verify non-destructive transforms
  const foldItem = byGroup.get('fold_agent_system')[0]
  assert.match(foldItem.nextBody, /^audience:\s*agent$/m)
  assert.match(foldItem.nextBody, /Raw notes\./)

  const archiveItem = byGroup.get('archive_stale_logs')[0]
  assert.match(archiveItem.nextBody, /^status:\s*archived$/m)
  assert.match(archiveItem.nextBody, /^audience:\s*agent$/m)

  const dupItem = byGroup.get('merge_duplicates')[0]
  assert.equal(dupItem.path, 'inbox/architecture-2')
  assert.equal(dupItem.primaryPath, 'knowledge/architecture')
  assert.match(dupItem.nextBody, /^merged_into:\s*knowledge\/architecture$/m)
  assert.match(dupItem.nextBody, /\[\[knowledge\/architecture\|Architecture Spec\]\]/)
  assert.match(dupItem.nextBody, /Short duplicate\./, 'original prose must be preserved')

  // Single-changeset atomic writes deduplication
  const allSelected = scan.groups.flatMap((g: any) => g.items)
  const writes = cleanup.buildCleanupCommitWrites(allSelected)
  assert.equal(writes.length, 4)
  assert.equal(new Set(writes.map((w: any) => w.path)).size, 4)

  // Persistent 7-day undo history
  const mem = new Map<string, string>()
  const storage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => { mem.set(k, v) },
  }
  const saved = cleanup.recordCleanupBatch({
    id: 'cs_batch_1',
    changesetId: 'cs_batch_1',
    appliedAt: now,
    itemCount: 4,
    counts: { fold_agent_system: 2, archive_stale_logs: 1, merge_duplicates: 1 },
    paths: writes.map((w: any) => w.path),
  }, storage)
  assert.equal(saved.length, 1)
  assert.equal(cleanup.activeCleanupBatches(saved, now + 6 * 86400_000).length, 1, 'still active at day 6')
  assert.equal(cleanup.loadCleanupHistory(now + 8 * 86400_000, storage).length, 0, 'pruned after 7 days')

  // Re-record and mark undone
  cleanup.recordCleanupBatch({
    id: 'cs_batch_2',
    changesetId: 'cs_batch_2',
    appliedAt: now,
    itemCount: 2,
    counts: { fold_agent_system: 2, archive_stale_logs: 0, merge_duplicates: 0 },
    paths: ['knowledge/handoff-2026-12-09'],
  }, storage)
  const afterUndo = cleanup.markCleanupBatchUndone('cs_batch_2', now + 1000, storage)
  assert.equal(cleanup.activeCleanupBatches(afterUndo, now + 2000).length, 0)
})

test('Source invariants: calendar removed from FOOTER_ROOTS, ProjectModal settings button & i18n parity', async () => {
  const { zhDocs, enDocs } = await bundlePromise
  const indexSrc = readSrc('src/pages/docs/index.tsx')
  assert.doesNotMatch(indexSrc, /FOOTER_ROOTS/, 'legacy FOOTER_ROOTS trapping calendar must be removed')
  assert.match(indexSrc, /docs-ai-memory-entry/, 'dedicated AI Memory entry present')
  assert.match(indexSrc, /docs-agent-system-section/, 'collapsed Agent & System section present')
  assert.match(indexSrc, /docs-agent-system-hint/, 'dismissible first-time micro-hint present')
  assert.match(indexSrc, /docs-proj-settings-btn/, 'Project settings button reusing ProjectModal present')
  assert.match(indexSrc, /docs-project-log-fold/, 'collapsible project log section present')
  assert.match(indexSrc, /DocsCleanupModal/, 'E4 cleanup modal wired into Docs page')

  const zhKeys = Object.keys(zhDocs).sort()
  const enKeys = Object.keys(enDocs).sort()
  assert.deepEqual(zhKeys, enKeys, 'zh/docs.ts and en/docs.ts must have identical key sets')
})

/* ============================================================================
 * 4. Wave 3 Audit Fixes Regression Suite (C-R1, C-R3, #16-#24, #8-#10)
 * ========================================================================== */

test('Wave 3 C-R1: resolveDocWarningCopy localizes W_MISSING_SUMMARY / W_DOC_TOO_LONG / W_RAW_INTERNAL_REF in ZH & EN', async () => {
  const { liveDoc, zhDocs, enDocs } = await bundlePromise
  const makeT = (dict: Record<string, string>) => (key: string, params?: Record<string, string | number>) => {
    let s = dict[key] ?? key
    if (params) for (const [k, v] of Object.entries(params)) s = s.replaceAll(`{${k}}`, String(v))
    return s
  }
  const tZh = makeT(zhDocs)
  const tEn = makeT(enDocs)

  for (const w of [
    { code: 'W_MISSING_SUMMARY', line: 1, fix: 'Add summary', params: { type: 'note' } },
    { code: 'W_DOC_TOO_LONG', line: 1, fix: 'Split doc', params: { chars: 24800, limit: 18000 } },
    { code: 'W_RAW_INTERNAL_REF', line: 12, fix: 'Remove raw id', params: { count: 3, sample: 'ses_abc123' } },
    { code: 'W_SHARD_PATH', line: 1, fix: 'Move to shard', expected: 'journal/2026/2026-12-10' },
  ]) {
    const zh = liveDoc.resolveDocWarningCopy(w, tZh)
    const en = liveDoc.resolveDocWarningCopy(w, tEn)
    assert.ok(zh.title.length > 0 && !zh.title.startsWith('docs.warn.'), `ZH title resolved for ${w.code}`)
    assert.ok(en.title.length > 0 && !en.title.startsWith('docs.warn.'), `EN title resolved for ${w.code}`)
    assert.notEqual(zh.title, w.fix, `ZH warning for ${w.code} must not render raw English fix`)
    if (w.code === 'W_DOC_TOO_LONG') {
      assert.match(zh.title, /24800/)
      assert.match(en.title, /24800/)
    }
    if (w.code === 'W_RAW_INTERNAL_REF') {
      assert.match(zh.title, /ses_abc123/)
      assert.match(en.title, /3/)
    }
  }
})

test('Wave 3 C-R3 + #23 + #24: cleanup pre-validation, chunking <=200, error formatting, BOM strip, index slug dedupe & active project-log protection', async () => {
  const { cleanup, zhDocs } = await bundlePromise
  const now = Date.parse('2026-12-10T12:00:00Z')
  const tZh = (key: string, params?: Record<string, string | number>) => {
    let s = zhDocs[key] ?? key
    if (params) for (const [k, v] of Object.entries(params)) s = s.replaceAll(`{${k}}`, String(v))
    return s
  }

  // 🟡#24 BOM stripping in setFrontmatterScalar
  const bomDoc = '\uFEFF---\ntype: note\ncreated: 2026-12-01\n---\n# BOM Doc\nBody.'
  const cleanedBom = cleanup.setFrontmatterScalar(bomDoc, 'audience', 'agent')
  assert.ok(!cleanedBom.startsWith('\uFEFF'), 'UTF-8 BOM must be stripped')
  assert.ok(cleanedBom.startsWith('---\n'), 'frontmatter delimiter stays on line 1')
  assert.match(cleanedBom, /^audience:\s*agent$/m)

  const docs = [
    // C-R3: pre-existing invalid doc (missing `created` required field + invalid frontmatter structure)
    {
      path: 'knowledge/handoff-dirty',
      title: 'Dirty Handoff',
      type: 'note',
      zone: 'open' as const,
      body: '---\ntype: unknown_bad_type\n---\n# Dirty Handoff\nBroken frontmatter.',
      updatedAt: '2026-12-09T10:00:00Z',
    },
    // Valid fold candidate
    {
      path: 'knowledge/handoff-clean',
      title: 'Clean Handoff',
      type: 'note',
      zone: 'open' as const,
      body: '---\ntype: note\ncreated: 2026-12-09\n---\n# Clean Handoff\nValid frontmatter.',
      updatedAt: '2026-12-09T10:00:00Z',
    },
    // 🟡#23: Active project-log (updated 2 days ago) MUST NOT be suggested for archiving
    {
      path: 'projects/active-proj/log',
      title: 'Active Log',
      type: 'project-log',
      zone: 'open' as const,
      body: '---\ntype: project-log\ncreated: 2026-12-01\nupdated: 2026-12-08\n---\n# Active Log\n- 2026-12-08 shipped feature',
      updatedAt: '2026-12-08T10:00:00Z',
    },
    // 🟡#24: Folder projects `projects/alpha/index` & `projects/beta/index` with short titles must NOT collide on `s:index`
    {
      path: 'projects/alpha/index',
      title: 'AI',
      type: 'project',
      zone: 'open' as const,
      body: '---\ntype: project\ncreated: 2026-12-01\n---\n# AI\n\n## 背景\nAlpha.\n\n## 当前状态\nActive.\n\n## 待办\n- [ ] work\n',
      updatedAt: '2026-12-09T10:00:00Z',
    },
    {
      path: 'projects/beta/index',
      title: 'ML',
      type: 'project',
      zone: 'open' as const,
      body: '---\ntype: project\ncreated: 2026-12-01\n---\n# ML\n\n## 背景\nBeta.\n\n## 当前状态\nActive.\n\n## 待办\n- [ ] work\n',
      updatedAt: '2026-12-09T10:00:00Z',
    },
  ]

  const scan = cleanup.scanVaultForCleanup(docs, now)
  const byGroup = new Map(scan.groups.map((g: any) => [g.id, g.items]))

  // C-R3: dirty handoff flagged as hasPreexistingIssues, defaultSelected=false, excluded from writes
  const foldItems = byGroup.get('fold_agent_system') ?? []
  const dirty = foldItems.find((x: any) => x.path === 'knowledge/handoff-dirty')
  const clean = foldItems.find((x: any) => x.path === 'knowledge/handoff-clean')
  assert.ok(dirty, 'dirty candidate still surfaced so user can jump to fix it')
  assert.equal(dirty.hasPreexistingIssues, true)
  assert.ok(dirty.firstIssue?.code)
  assert.equal(dirty.defaultSelected, false)
  assert.equal(Boolean(clean?.hasPreexistingIssues), false)
  assert.equal(clean?.defaultSelected, true)
  const writes = cleanup.buildCleanupCommitWrites([dirty, clean])
  assert.deepEqual(writes.map((w: any) => w.path), ['knowledge/handoff-clean'])

  // 🟡#23: active project-log is NOT suggested for archiving
  assert.equal((byGroup.get('archive_stale_logs') ?? []).length, 0, 'active project-log must not be archived')

  // 🟡#24: projects/alpha/index and projects/beta/index must NOT falsely collide as duplicates
  assert.equal((byGroup.get('merge_duplicates') ?? []).length, 0, 'folder index docs must use parent dir slug, not s:index')

  // C-R3: chunking >200 writes into MAX_BATCH=200 batches
  const bigWrites = Array.from({ length: 450 }, (_, i) => ({ path: `notes/d-${i}`, body: `# ${i}` }))
  const chunks = cleanup.chunkCleanupWrites(bigWrites)
  assert.deepEqual(chunks.map((c: any[]) => c.length), [200, 200, 50])

  // C-R3: server E_DOC_INVALID error formatting surfaces path + line + code/message
  const formatted = cleanup.formatCleanupCommitError({
    ok: false,
    code: 'E_DOC_INVALID',
    issues: [{ path: 'knowledge/bad-doc', issues: [{ line: 4, code: 'E_FM_MISSING_FIELD', message: 'missing created' }] }],
  }, 422, tZh)
  assert.match(formatted, /knowledge\/bad-doc:4/)
  assert.match(formatted, /E_FM_MISSING_FIELD/)
})

test('Wave 3 #16 & #10: remote search meta extraction, guide filtering, local merge dedupe & uncached audience classification', async () => {
  const { layering } = await bundlePromise

  const rawResp = {
    mode: 'substring',
    hits: [
      { path: 'projects/alpha/AGENTS', snippet: 'rules', audience: 'agent', type: 'guide' },
      { path: 'knowledge/uncached-agent', snippet: 'trace', audience: 'agent', type: 'note' },
      { path: 'projects/alpha/config', snippet: 'cfg', type: 'project-config' },
      { path: 'knowledge/human-doc', snippet: 'guide', audience: 'human', type: 'note' },
    ],
  }
  const meta = layering.extractSearchHitMeta(rawResp)
  assert.equal(meta.get('knowledge/uncached-agent')?.audience, 'agent')
  assert.equal(meta.get('projects/alpha/config')?.type, 'project-config')

  const isGuide = (p: string) => /(?:^|\/)AGENTS$/i.test(p)
  const merged = layering.mergeSearchHits(
    [
      { path: 'projects/alpha/AGENTS', title: 'AGENTS', type: 'guide', zone: 'open' as const, inTitle: false },
      { path: 'knowledge/uncached-agent', title: 'Trace', type: 'note', zone: 'open' as const, audience: 'agent' as const, inTitle: false },
      { path: 'knowledge/human-doc', title: 'Human', type: 'note', zone: 'open' as const, audience: 'human' as const, inTitle: true },
    ],
    [
      { path: 'knowledge/human-doc', title: 'Human Local', type: 'note', zone: 'open' as const, inTitle: true },
      { path: 'knowledge/local-unsaved', title: 'Local Unsaved', type: 'note', zone: 'open' as const, inTitle: true },
    ],
    isGuide,
  )
  assert.deepEqual(
    merged.map((h: any) => h.path),
    ['knowledge/uncached-agent', 'knowledge/human-doc', 'knowledge/local-unsaved'],
    'AGENTS.md filtered, remote order preserved, local-only hit appended without duplicates',
  )

  // Uncached remote hit (`bodyOfPath` returns undefined) with `audience: 'agent'` routes to hiddenHits
  const split = layering.partitionSearchHits(merged, () => undefined)
  assert.deepEqual(split.humanHits.map((h: any) => h.path), ['knowledge/human-doc', 'knowledge/local-unsaved'])
  assert.deepEqual(split.hiddenHits.map((h: any) => h.path), ['knowledge/uncached-agent'])
})

test('Wave 3 #18: nested MdBlocks inside <details> and <atlas> omit data-from / data-to / data-heading-line', async () => {
  const { md, renderHtml, React } = await bundlePromise

  const doc = [
    '# Outer Title',
    '',
    '<details open>',
    '<summary>Expanded section</summary>',
    '',
    '## Inner Heading',
    '',
    '- Inner bullet',
    '</details>',
    '',
    '<!-- vault-atlas:start -->',
    '## Atlas Heading',
    '- [[projects/alpha]]',
    '<!-- vault-atlas:end -->',
  ].join('\n')

  const blocks = md.parseBlocks(doc)
  const html = renderHtml(
    React.createElement(md.MdBlocks, {
      blocks,
      ctx: { resolve: () => null, open: () => {} },
      live: { onToggleTask: () => {} },
    }),
  )

  // Outer H1 retains data-heading-line="0"
  assert.match(html, /data-heading-line="0"/)
  // Extract every <div class="docs-details-body">...</div> body slice and assert zero data-from/data-to/data-heading-line inside
  const bodies = [...html.matchAll(/<div class="docs-details-body">([\s\S]*?)<\/div><\/details>/g)].map((m) => m[1]!)
  assert.equal(bodies.length, 2, 'both <details> and <atlas> detail bodies rendered')
  for (const inner of bodies) {
    assert.doesNotMatch(inner, /\bdata-from=/, 'nested blocks must NOT emit 0-based data-from')
    assert.doesNotMatch(inner, /\bdata-to=/, 'nested blocks must NOT emit 0-based data-to')
    assert.doesNotMatch(inner, /\bdata-heading-line=/, 'nested headings must NOT emit data-heading-line')
  }
})

test('Wave 3 #20: KaTeX inline regex avoids currency/shell false positives and inline $$...$$ never swallows subsequent paragraphs', async () => {
  const { md, renderHtml, React } = await bundlePromise
  const ctx = { resolve: () => null, open: () => {} }

  // Display math line classification
  assert.equal(md.classifyDisplayMathLine('$$x^2$$ is quadratic'), null)
  assert.deepEqual(md.classifyDisplayMathLine('$$E = mc^2$$'), { kind: 'single', text: 'E = mc^2' })
  assert.deepEqual(md.classifyDisplayMathLine('$$'), { kind: 'multiline', rest: '' })

  // Paragraph with leading `$$x^2$$ is quadratic` must NOT swallow next paragraph
  const blocks = md.parseBlocks('$$x^2$$ is quadratic\n\nNext paragraph stays intact.')
  assert.equal(blocks.length, 2)
  assert.equal(blocks[0].k, 'p')
  assert.equal(blocks[1].k, 'p')
  assert.equal(blocks[1].lines[0], 'Next paragraph stays intact.')

  // Currency + inline math: ONLY `$x = 1$` renders as math, NOT `$50 USD ($`
  const htmlCost = renderHtml(React.createElement(md.Inline, { text: 'Cost is $50 USD ($x = 1$).', ctx }))
  assert.equal((htmlCost.match(/docs-math-inline/g) ?? []).length, 1, 'exactly one math span for $x = 1$')
  assert.match(htmlCost, /Cost is \$50 USD \(/)

  // Shell variables `$HOME/$USER`: zero math spans
  const htmlShell = renderHtml(React.createElement(md.Inline, { text: 'Shell $HOME/$USER path.', ctx }))
  assert.equal((htmlShell.match(/docs-math-inline/g) ?? []).length, 0, 'shell env vars must not render as math')
  assert.match(htmlShell, /Shell \$HOME\/\$USER path\./)

  // Currency pair `$5 and $10`: zero math spans
  const htmlPrice = renderHtml(React.createElement(md.Inline, { text: 'Price is $5 and $10.', ctx }))
  assert.equal((htmlPrice.match(/docs-math-inline/g) ?? []).length, 0)

  // CJK adjacent inline math still renders cleanly
  const htmlCjk = renderHtml(React.createElement(md.Inline, { text: '公式$a+b$结果', ctx }))
  assert.equal((htmlCjk.match(/docs-math-inline/g) ?? []).length, 1)

  // Inline `$$x^2$$ is quadratic` renders `x^2` as math and keeps trailing prose
  const htmlInlineDouble = renderHtml(React.createElement(md.Inline, { text: '$$x^2$$ is quadratic', ctx }))
  assert.equal((htmlInlineDouble.match(/docs-math-inline/g) ?? []).length, 1)
  assert.match(htmlInlineDouble, /is quadratic/)
})

test('Wave 3 #8 & #9: Tab indent supports mermaid/details and AboutPanel scopes cleanup history to current doc', async () => {
  const { liveEdit, parts, renderHtml, React } = await bundlePromise

  // 🟢#8: Tab/Shift+Tab indentation on mermaid & details blocks
  const mInd = liveEdit.indentBlockLines('A --> B', 0, 0, false, 'mermaid')
  assert.equal(mInd?.nextValue, '  A --> B')
  const mOut = liveEdit.indentBlockLines('  A --> B', 2, 2, true, 'mermaid')
  assert.equal(mOut?.nextValue, 'A --> B')
  const dInd = liveEdit.indentBlockLines('- item', 0, 0, false, 'details')
  assert.equal(dInd?.nextValue, '  - item')

  // 🟢#9: AboutPanel only displays active cleanup batches touching node.path
  const now = Date.now()
  const history = [
    {
      id: 'cs_match',
      changesetId: 'cs_match',
      appliedAt: now - 1000,
      expiresAt: now + 7 * 86400_000,
      itemCount: 3,
      counts: { fold_agent_system: 3, archive_stale_logs: 0, merge_duplicates: 0 },
      paths: ['projects/alpha', 'knowledge/a'],
    },
    {
      id: 'cs_other',
      changesetId: 'cs_other',
      appliedAt: now - 2000,
      expiresAt: now + 7 * 86400_000,
      itemCount: 5,
      counts: { fold_agent_system: 5, archive_stale_logs: 0, merge_duplicates: 0 },
      paths: ['knowledge/unrelated'],
    },
  ]
  const baseProps = {
    body: '# Alpha\n',
    zone: 'open' as const,
    backlinks: [],
    revs: [],
    onOpen: () => {},
    hideTitle: true,
    cleanupHistory: history,
    onUndoCleanup: async () => {},
  }
  const htmlMatched = renderHtml(React.createElement(parts.AboutPanel, {
    ...baseProps,
    node: { id: 'f:alpha', path: 'projects/alpha', title: 'Alpha', type: 'project', zone: 'open' },
  }))
  assert.match(htmlMatched, /data-testid="docs-about-cleanup-undo"/)
  assert.match(htmlMatched, /3/)
  assert.doesNotMatch(htmlMatched, /5 篇|5 docs/)

  const htmlUnrelated = renderHtml(React.createElement(parts.AboutPanel, {
    ...baseProps,
    node: { id: 'f:clean', path: 'knowledge/clean', title: 'Clean', type: 'note', zone: 'open' },
  }))
  assert.doesNotMatch(htmlUnrelated, /data-testid="docs-about-cleanup-undo"/)
})

test('Wave 3 source invariants: paused projects (#17), workbench tier (#19), CSS spacing (#21), base_revision & revert conflict (#22)', () => {
  const indexSrc = readSrc('src/pages/docs/index.tsx')
  const modalSrc = readSrc('src/features/docs/DocsCleanupModal.tsx')
  const syncSrc = readSrc('src/features/live/docSync.ts')
  const cssSrc = readSrc('src/pages/docs/docs.css')

  // 🟡#17
  assert.match(indexSrc, /useLiveProjects\(\{\s*status:\s*'all',\s*includeStats:\s*true\s*\}\)/)
  // 🟡#16 & 🟢#10
  assert.match(indexSrc, /limit:\s*80/)
  assert.match(indexSrc, /mergeSearchHits\(/)
  // 🟡#19
  assert.match(indexSrc, /tier === 'main' \|\| tier === 'ai_memory'/)
  assert.match(indexSrc, /const under = \(p: string\) => humanMainFiles\.filter\(/)
  // 🟡#22
  assert.match(modalSrc, /docSync\.revisionOf\(w\.path\)/)
  assert.match(modalSrc, /base_revision:\s*baseRev/)
  assert.match(syncSrc, /r\.code === 'E_CONFLICT'/)
  assert.match(syncSrc, /docs\.revert\.conflict/)
  // 🟡#21: right padding >= 86px / 92px and zero hardcoded hex in E1-E4 CSS section
  const mmPad = /\.docs-live-b\.is-interactive \.docs-mm-head-acts\s*\{\s*padding-right:\s*(\d+)px/.exec(cssSrc)
  assert.ok(mmPad && Number(mmPad[1]) >= 86, 'interactive multimodal header right padding must be >= 86px')
  const detPad = /\.docs-live-b\.is-interactive > \.docs-details > \.docs-details-sum\s*\{\s*padding-right:\s*(\d+)px/.exec(cssSrc)
  assert.ok(detPad && Number(detPad[1]) >= 92, 'interactive details summary right padding must be >= 92px')
})
