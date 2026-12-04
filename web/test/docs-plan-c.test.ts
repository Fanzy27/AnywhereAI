import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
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
