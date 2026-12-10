import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import {
  MAX_DOCS_TABS,
  openDocInWorkspace,
  closeDocTab,
  stepWorkspaceHistory,
  rewriteWorkspacePath,
  removeWorkspacePath,
  pruneMissingTabs,
  scoreQuickSwitchDoc,
  loadDocsWorkspaceState,
  saveDocsWorkspaceState,
  type DocsWorkspaceState,
  type QuickSwitchItem,
} from '../src/pages/docs/docsWorkspaceState.ts'
import {
  wrapMarkdownSelection,
  BLOCK_INSERT_PRESETS,
} from '../src/pages/docs/liveFormat.ts'
import zhDocs from '../src/i18n/zh/docs.ts'
import enDocs from '../src/i18n/en/docs.ts'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')
const readSrc = (rel: string) => readFileSync(resolve(webRoot, rel), 'utf8')

const emptyWs = (): DocsWorkspaceState => ({
  tabs: [],
  history: [],
  histIdx: -1,
  lastDocPath: null,
})

test('docsWorkspaceState: openDocInWorkspace deduplicates tabs, caps at MAX_DOCS_TABS, and tracks history', () => {
  let ws = emptyWs()
  ws = openDocInWorkspace(ws, 'notes/a')
  ws = openDocInWorkspace(ws, 'notes/b')
  ws = openDocInWorkspace(ws, 'notes/a')
  assert.deepEqual(ws.tabs, ['notes/a', 'notes/b'])
  assert.deepEqual(ws.history, ['notes/a', 'notes/b', 'notes/a'])
  assert.equal(ws.histIdx, 2)
  assert.equal(ws.lastDocPath, 'notes/a')

  // Consecutive duplicate open is a no-op
  const same = openDocInWorkspace(ws, 'notes/a')
  assert.equal(same, ws)

  // Cap at MAX_DOCS_TABS
  let capped = emptyWs()
  for (let i = 0; i < MAX_DOCS_TABS + 4; i++) {
    capped = openDocInWorkspace(capped, `notes/doc-${i}`)
  }
  assert.equal(capped.tabs.length, MAX_DOCS_TABS)
  assert.equal(capped.tabs[0], 'notes/doc-4')
  assert.equal(capped.tabs[capped.tabs.length - 1], `notes/doc-${MAX_DOCS_TABS + 3}`)
})

test('docsWorkspaceState: stepWorkspaceHistory navigates back/forward and branching truncates forward stack', () => {
  let ws = emptyWs()
  ws = openDocInWorkspace(ws, 'a')
  ws = openDocInWorkspace(ws, 'b')
  ws = openDocInWorkspace(ws, 'c')

  // Go back to b, then a
  const back1 = stepWorkspaceHistory(ws, -1)
  assert.equal(back1.targetPath, 'b')
  assert.equal(back1.nextState.histIdx, 1)
  assert.deepEqual(back1.nextState.history, ['a', 'b', 'c'])

  const back2 = stepWorkspaceHistory(back1.nextState, -1)
  assert.equal(back2.targetPath, 'a')
  assert.equal(back2.nextState.histIdx, 0)

  // Boundary check at start
  const backOob = stepWorkspaceHistory(back2.nextState, -1)
  assert.equal(backOob.targetPath, null)

  // Step forward back to b
  const fwd1 = stepWorkspaceHistory(back2.nextState, 1)
  assert.equal(fwd1.targetPath, 'b')
  assert.equal(fwd1.nextState.histIdx, 1)

  // Opening a new doc d from b truncates forward history 'c'
  const branched = openDocInWorkspace(fwd1.nextState, 'd')
  assert.deepEqual(branched.history, ['a', 'b', 'd'])
  assert.equal(branched.histIdx, 2)
})

test('docsWorkspaceState: closeDocTab chooses neighbor fallback and handles inactive or last tab', () => {
  let ws = emptyWs()
  ws = openDocInWorkspace(ws, 'a')
  ws = openDocInWorkspace(ws, 'b')
  ws = openDocInWorkspace(ws, 'c')

  // Closing inactive tab 'a' while on 'c' preserves 'c'
  const r1 = closeDocTab(ws, 'a', 'c')
  assert.deepEqual(r1.nextState.tabs, ['b', 'c'])
  assert.equal(r1.nextPath, 'c')

  // Closing active trailing tab 'c' falls back to 'b'
  const r2 = closeDocTab(r1.nextState, 'c', 'c')
  assert.deepEqual(r2.nextState.tabs, ['b'])
  assert.equal(r2.nextPath, 'b')
  assert.equal(r2.nextState.lastDocPath, 'b')

  // Closing final tab returns null (falls back to Start Page)
  const r3 = closeDocTab(r2.nextState, 'b', 'b')
  assert.deepEqual(r3.nextState.tabs, [])
  assert.equal(r3.nextPath, null)
  assert.equal(r3.nextState.lastDocPath, null)
})

test('docsWorkspaceState: rewriteWorkspacePath, removeWorkspacePath, and pruneMissingTabs stay consistent', () => {
  let ws = emptyWs()
  ws = openDocInWorkspace(ws, 'projects/alpha/spec')
  ws = openDocInWorkspace(ws, 'projects/alpha/plan')
  ws = openDocInWorkspace(ws, 'notes/daily')

  // Folder rename rewrites nested paths cleanly
  const moved = rewriteWorkspacePath(ws, 'projects/alpha', 'archive/alpha')
  assert.deepEqual(moved.tabs, ['archive/alpha/spec', 'archive/alpha/plan', 'notes/daily'])
  assert.deepEqual(moved.history, ['archive/alpha/spec', 'archive/alpha/plan', 'notes/daily'])

  // Removing folder removes all descendants and adjusts histIdx
  const removed = removeWorkspacePath(moved, 'archive/alpha')
  assert.deepEqual(removed.tabs, ['notes/daily'])
  assert.deepEqual(removed.history, ['notes/daily'])
  assert.equal(removed.histIdx, 0)
  assert.equal(removed.lastDocPath, 'notes/daily')

  // pruneMissingTabs ignores empty validPaths (pre-load guard) and prunes missing once loaded
  assert.equal(pruneMissingTabs(moved, new Set()), moved)
  const pruned = pruneMissingTabs(moved, new Set(['archive/alpha/spec']))
  assert.deepEqual(pruned.tabs, ['archive/alpha/spec'])
  assert.equal(pruned.lastDocPath, 'archive/alpha/spec')
})

test('docsWorkspaceState: scoreQuickSwitchDoc ranks pinned when empty and exact > prefix > substring > path > fuzzy', () => {
  const mk = (overrides: Partial<QuickSwitchItem>): QuickSwitchItem => ({
    path: 'notes/demo',
    title: 'Demo',
    crumb: 'notes',
    type: 'note',
    pinned: false,
    ago: 100,
    byAgent: false,
    ...overrides,
  })

  // Empty query ranks pinned above newer unpinned
  const pinnedOld = mk({ path: 'p', title: 'Pinned', pinned: true, ago: 9999 })
  const unpinnedNew = mk({ path: 'u', title: 'Recent', pinned: false, ago: 1 })
  assert.ok((scoreQuickSwitchDoc(pinnedOld, '') ?? -Infinity) > (scoreQuickSwitchDoc(unpinnedNew, '') ?? -Infinity))

  // Non-empty query ranking hierarchy
  const exact = mk({ title: 'spec', path: 'a/spec' })
  const prefix = mk({ title: 'spec-v2', path: 'a/spec-v2' })
  const sub = mk({ title: 'api-spec-doc', path: 'a/api' })
  const byPath = mk({ title: 'Overview', path: 'spec/overview' })
  const fuzzy = mk({ title: 's_p_e_c', path: 'a/other' })
  const miss = mk({ title: 'Unrelated', path: 'x/y', crumb: 'x' })

  const sExact = scoreQuickSwitchDoc(exact, 'spec')!
  const sPrefix = scoreQuickSwitchDoc(prefix, 'spec')!
  const sSub = scoreQuickSwitchDoc(sub, 'spec')!
  const sPath = scoreQuickSwitchDoc(byPath, 'spec')!
  const sFuzzy = scoreQuickSwitchDoc(fuzzy, 'spec')!
  const sMiss = scoreQuickSwitchDoc(miss, 'spec')

  assert.ok(sExact > sPrefix)
  assert.ok(sPrefix > sSub)
  assert.ok(sSub > sPath)
  assert.ok(sPath > sFuzzy)
  assert.equal(sMiss, null)
})

test('docsWorkspaceState: saveDocsWorkspaceState and loadDocsWorkspaceState round-trip through localStorage', () => {
  const store = new Map<string, string>()
  const prev = (globalThis as { localStorage?: Storage }).localStorage
  ;(globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  }
  try {
    saveDocsWorkspaceState({ tabs: ['notes/a', 'notes/b'], lastDocPath: 'notes/b' })
    const loaded = loadDocsWorkspaceState()
    assert.deepEqual(loaded.tabs, ['notes/a', 'notes/b'])
    assert.equal(loaded.lastDocPath, 'notes/b')
    assert.deepEqual(loaded.history, ['notes/b'])
    assert.equal(loaded.histIdx, 0)
  } finally {
    if (prev === undefined) delete (globalThis as { localStorage?: Storage }).localStorage
    else (globalThis as { localStorage?: Storage }).localStorage = prev
  }
})

test('liveFormat: wrapMarkdownSelection wraps, unwraps, handles italic-inside-bold, and empty selections', () => {
  // Wrap bold
  const rBold = wrapMarkdownSelection('hello world', 6, 11, 'bold')
  assert.equal(rBold.nextValue, 'hello **world**')
  assert.equal(rBold.nextValue.slice(rBold.nextStart, rBold.nextEnd), 'world')

  // Toggle bold off when markers sit outside selection
  const rUnboldOutside = wrapMarkdownSelection(rBold.nextValue, rBold.nextStart, rBold.nextEnd, 'bold')
  assert.equal(rUnboldOutside.nextValue, 'hello world')
  assert.equal(rUnboldOutside.nextStart, 6)
  assert.equal(rUnboldOutside.nextEnd, 11)

  // Toggle bold off when markers are included inside selection
  const rUnboldInside = wrapMarkdownSelection('hello **world**', 6, 15, 'bold')
  assert.equal(rUnboldInside.nextValue, 'hello world')
  assert.equal(rUnboldInside.nextStart, 6)
  assert.equal(rUnboldInside.nextEnd, 11)

  // Applying italic to word already surrounded by **bold** yields ***word*** instead of corrupting bold
  const rBoldItalic = wrapMarkdownSelection('hello **world**', 8, 13, 'italic')
  assert.equal(rBoldItalic.nextValue, 'hello ***world***')
  assert.equal(rBoldItalic.nextValue.slice(rBoldItalic.nextStart, rBoldItalic.nextEnd), 'world')

  // Inline code & wikilink wrap + unwrap
  const rCode = wrapMarkdownSelection('use liveFormat here', 4, 14, 'code')
  assert.equal(rCode.nextValue, 'use `liveFormat` here')
  const rWiki = wrapMarkdownSelection('see Architecture Spec', 4, 21, 'wikilink')
  assert.equal(rWiki.nextValue, 'see [[Architecture Spec]]')
  const rUnwiki = wrapMarkdownSelection(rWiki.nextValue, rWiki.nextStart, rWiki.nextEnd, 'wikilink')
  assert.equal(rUnwiki.nextValue, 'see Architecture Spec')

  // Collapsed caret inserts empty pair with caret centered
  const rEmpty = wrapMarkdownSelection('foo ', 4, 4, 'wikilink')
  assert.equal(rEmpty.nextValue, 'foo [[]]')
  assert.equal(rEmpty.nextStart, 6)
  assert.equal(rEmpty.nextEnd, 6)
})

test('liveFormat: BLOCK_INSERT_PRESETS produce standard Markdown and have symmetric zh/en i18n labels', () => {
  assert.equal(BLOCK_INSERT_PRESETS.length, 8)
  const zhMap = zhDocs as Record<string, string>
  const enMap = enDocs as Record<string, string>
  for (const preset of BLOCK_INSERT_PRESETS) {
    assert.ok(preset.caret >= 0 && preset.caret <= preset.text.length, `${preset.id} caret out of bounds`)
    assert.ok(zhMap[preset.labelKey], `missing zh label for ${preset.labelKey}`)
    assert.ok(enMap[preset.labelKey], `missing en label for ${preset.labelKey}`)
    // Never emit HTML or proprietary block tags
    assert.ok(!/<[a-z]+[\s>]/i.test(preset.text), `${preset.id} must emit pure Markdown`)
  }
})

test('Docs Plan C invariants: default-collapsed Properties, default-closed right drawer, floating format bar and block plus menu', () => {
  const indexSrc = readSrc('src/pages/docs/index.tsx')
  const liveDocSrc = readSrc('src/pages/docs/LiveDoc.tsx')
  const mdSrc = readSrc('src/pages/docs/markdown.tsx')

  assert.ok(indexSrc.includes('const [propsOpen, setPropsOpen] = useState(false)'), 'Properties drawer must default to collapsed')
  assert.ok(indexSrc.includes('setPropsOpen(false)'), 'Properties drawer must reset collapsed when switching docs')
  assert.ok(indexSrc.includes('const [aboutOpen, setAboutOpen] = useState(false)'), 'Right inspector drawer must default to closed')
  assert.ok(indexSrc.includes('<FloatingToc'), 'Floating TOC rail must render when right drawer is closed')
  assert.ok(indexSrc.includes('propertiesDrawer(f)'), 'Properties drawer must be composed into afterH1Content')
  assert.ok(indexSrc.includes('afterH1={!sourceMode ? afterH1Content : undefined}'), 'Properties drawer must render immediately under H1')
  assert.ok(indexSrc.includes('<QuickSwitcher'), 'Quick Switcher modal must be wired into Docs page')

  assert.ok(liveDocSrc.includes('docs-format-bar'), 'LiveDoc must render floating selection format toolbar')
  assert.ok(liveDocSrc.includes('docs-block-menu'), 'LiveDoc must render block insert menu')
  assert.ok(mdSrc.includes('docs-block-plus'), 'MdBlocks must render block-hover + button')
})

async function loadRealFsTree() {
  const out = await build({
    entryPoints: [resolve(webRoot, 'src/pages/docs/realFsTree.ts')],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<
    typeof import('../src/pages/docs/realFsTree.ts')
  >
}

test('realFsTree: documents are strictly leaves and never swallow same-named directories', async () => {
  const { buildRealFilesystemTree } = await loadRealFsTree()

  // Simulate legacy store tree where a document node already had children attached to it
  const legacyBase = [
    {
      id: 'd_projects',
      title: '项目',
      path: 'projects',
      type: 'folder',
      zone: 'open' as const,
      children: [
        {
          id: 'd_anywhere',
          title: 'AnywhereAI',
          path: 'projects/AnywhereAI',
          type: 'project',
          zone: 'open' as const,
          children: [
            {
              id: 'd_sub_dir',
              title: 'anywhereai-workspace',
              path: 'projects/AnywhereAI/anywhereai-workspace',
              type: 'folder',
              zone: 'open' as const,
              children: [
                {
                  id: 'd_nested_note',
                  title: 'Design Notes',
                  path: 'projects/AnywhereAI/anywhereai-workspace/design',
                  type: 'note',
                  zone: 'open' as const,
                },
              ],
            },
          ],
        },
      ],
    },
  ]

  const bodies: Record<string, string> = {
    'projects/AnywhereAI': '---\ntype: project\n---\n# AnywhereAI\n',
    'projects/AnywhereAI/anywhereai-workspace/design': '---\ntype: note\n---\n# Design Notes\n',
    'projects/zeta': '---\ntype: note\norder: 1\n---\n# Zeta\n',
    'projects/alpha': '---\ntype: note\norder: 2\n---\n# Alpha\n',
  }

  const tree = buildRealFilesystemTree(
    legacyBase,
    Object.keys(bodies),
    ['projects/AnywhereAI/empty-sub'],
    (p) => bodies[p],
    'zh',
    {
      orderOf: (p) => (p === 'projects/zeta' ? 1 : p === 'projects/alpha' ? 2 : undefined),
    },
  )

  const projects = tree.find((n) => n.path === 'projects')
  assert.ok(projects && projects.type === 'folder')
  const kids = projects.children ?? []

  // Folder `projects/AnywhereAI/` and document `projects/AnywhereAI.md` MUST coexist as separate siblings, folders first!
  const dirNode = kids.find((n) => n.path === 'projects/AnywhereAI' && n.type === 'folder')
  const docNode = kids.find((n) => n.path === 'projects/AnywhereAI' && n.type !== 'folder')
  assert.ok(dirNode, 'real directory projects/AnywhereAI/ must exist as a folder node')
  assert.ok(docNode, 'document projects/AnywhereAI.md must exist as a leaf doc node')
  assert.equal(docNode.children, undefined, 'document node must NEVER carry children')
  assert.equal(kids[0], dirNode, 'folders must sort before files like a real filesystem')

  // Verify the directory holds the nested subfolder + empty subfolder
  const dirChildPaths = (dirNode.children ?? []).map((c) => c.path)
  assert.deepEqual(dirChildPaths, [
    'projects/AnywhereAI/anywhereai-workspace',
    'projects/AnywhereAI/empty-sub',
  ])

  // Verify order frontmatter still sorts documents among documents after folders
  const docKids = kids.filter((n) => n.type !== 'folder').map((n) => n.path)
  assert.deepEqual(docKids, ['projects/zeta', 'projects/alpha', 'projects/AnywhereAI'])

  // Global invariant: NO non-folder node anywhere in the tree has children
  const checkLeaves = (nodes: typeof tree) => {
    for (const n of nodes) {
      if (n.type !== 'folder') assert.equal(n.children, undefined, `doc ${n.path} must not have children`)
      if (n.children) checkLeaves(n.children)
    }
  }
  checkLeaves(tree)
})

test('Docs real-filesystem & Plan C visual alignment invariants', () => {
  const partsSrc = readSrc('src/pages/docs/parts.tsx')
  const indexSrc = readSrc('src/pages/docs/index.tsx')
  const cssSrc = readSrc('src/pages/docs/docs.css')

  // Real filesystem enforcement in Tree & Docs page
  assert.ok(partsSrc.includes("if (n.type !== 'folder') return false"), 'Tree canQuickAdd must only allow folders')
  assert.ok(partsSrc.includes("if (target.type !== 'folder') return false"), 'Tree canDropInto must only allow folders')
  assert.ok(indexSrc.includes('buildRealFilesystemTree('), 'Docs page must use buildRealFilesystemTree')
  assert.ok(!indexSrc.includes('subProjectsBar'), 'Docs page must not render document-as-folder subProjectsBar')
  assert.ok(!indexSrc.includes('docs-side-bar'), 'Extra legacy sidebar strip must be removed')

  // Plan C demo visual alignment: wikilink pills, callout cards, circular checkboxes, toolbar sync pill, 30px H1 parity
  assert.ok(cssSrc.includes('.docs-wl { display: inline; padding: 1.5px 6.5px; border-radius: 5.5px; background: var(--info-soft);'), 'Wikilinks must render as soft blue pills')
  assert.ok(cssSrc.includes('.docs-callout { padding: 12px 15px; border-radius: 11px;'), 'Callouts must render as rounded cards')
  assert.ok(cssSrc.includes('border-radius: 50%; border: 1.5px solid var(--line-strong);'), 'Task checkboxes must be circular')
  assert.ok(cssSrc.includes('.docs-h1 { font-size: 30px;') && cssSrc.includes('.docs-live-ta.k-h1 { font-size: 30px;'), 'H1 preview and live editor must match at 30px')
  assert.ok(indexSrc.includes('docs-tb-sync'), 'Desktop toolbar must render sleek live sync status pill')
  assert.ok(partsSrc.includes('docs-rtabs'), 'Right inspector must use floating Plan C tabs')

  // Clean workspace sidebar (v4 E1): logical layering keeps calendar in main, gives memory its own entry, and folds Agent & System
  assert.ok(indexSrc.includes('partitionSidebarTrees('), 'Docs page must partition sidebar via v4 E1 logical layering')
  assert.ok(indexSrc.includes('docs-ai-memory-entry') && indexSrc.includes('docs-agent-system-section'), 'Sidebar must expose dedicated AI Memory entry and collapsed Agent & System section')
  assert.ok(indexSrc.includes('projectDirOf(np)'), 'Docs page project matching must support folder-based projects (projects/<slug>/index)')
})
