/**
 * UX Batch 2 regression & unit tests:
 * - E1 (DOC-01, DOC-02, DOC-03, DOC-05): LiveDoc Undo/Redo stack, Tab/Shift+Tab indent, Backspace prefix strip,
 *   `/` slash & `[[` wikilink triggers, Strikethrough & External Link formatting, in-doc Find & Replace,
 *   DocDiffView unified diff model, HTML heading ID injection & static sandbox security invariants.
 * - E2 (DOC-07): Router `?line=N&q=...` query support, Cmd+K scopes & `types`, all 16 settings subpages,
 *   Bot entities with rebound session resolution, recency sorting & recent searches, line targeting,
 *   QuickSwitcher unified `ui/ime.ts` guard.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { resolve, dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const __dirname = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(__dirname, '..')
const cacheRoot = join(webDir, 'node_modules', '.cache', 'ux-batch2-test')
const readSrc = (rel: string) => readFileSync(resolve(webDir, rel), 'utf8')

async function bundle(code: string) {
  mkdirSync(cacheRoot, { recursive: true })
  const tmpDir = mkdtempSync(join(cacheRoot, 'mod-'))
  const outFile = join(tmpDir, 'bundle.mjs')
  try {
    await build({
      stdin: { contents: code, resolveDir: webDir, loader: 'ts' },
      outfile: outFile,
      bundle: true,
      format: 'esm',
      platform: 'node',
      logLevel: 'silent',
      external: ['react', 'react-dom'],
    })
    return await import(pathToFileURL(outFile).href)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

const bundlePromise = bundle(`
  export * as history from './src/pages/docs/liveHistory.ts'
  export * as liveEdit from './src/pages/docs/liveEdit.ts'
  export * as liveFormat from './src/pages/docs/liveFormat.ts'
  export * as docDiff from './src/pages/docs/docDiffModel.ts'
  export * as docMedia from './src/pages/docs/docMedia.ts'
  export * as cmd from './src/features/command/commandModel.ts'
  export * as router from './src/lib/router.tsx'
  export { default as zhCommon } from './src/i18n/zh/common.ts'
  export { default as enCommon } from './src/i18n/en/common.ts'
  export { default as zhSettings } from './src/i18n/zh/settings.ts'
  export { default as enSettings } from './src/i18n/en/settings.ts'
  export { default as zhDocs } from './src/i18n/zh/docs.ts'
  export { default as enDocs } from './src/i18n/en/docs.ts'
  export { default as zhLive } from './src/i18n/zh/live.ts'
  export { default as enLive } from './src/i18n/en/live.ts'
  export { default as zhMcp } from './src/i18n/zh/mcp.ts'
  export { default as zhProjects } from './src/i18n/zh/projects.ts'
`)

test('DOC-01 LiveDoc Undo/Redo stack: cross-block undo/redo, typing coalescing, 50-step cap, and redo clear on new edit', async () => {
  const { history } = await bundlePromise
  let now = 1000
  const stack = history.createDocUndoStack('# Title\n\nParagraph 1\n\nParagraph 2', () => now)
  assert.equal(stack.canUndo(), false)
  assert.equal(stack.canRedo(), false)

  // Typing burst in block 2 within 600ms coalesces into one undo step
  stack.record({ body: '# Title\n\nParagraph 1a\n\nParagraph 2', activeFrom: 2, kind: 'p', caret: 12 }, { coalesceKey: 'block:2' })
  now += 100
  stack.record({ body: '# Title\n\nParagraph 1ab\n\nParagraph 2', activeFrom: 2, kind: 'p', caret: 13 }, { coalesceKey: 'block:2' })
  assert.equal(stack.pastCount(), 1, 'contiguous typing within 600ms should coalesce into 1 step')

  // Switching to block 4 creates a distinct step
  now += 50
  stack.record({ body: '# Title\n\nParagraph 1ab\n\nParagraph 2!', activeFrom: 4, kind: 'p', caret: 12 }, { coalesceKey: 'block:4' })
  assert.equal(stack.pastCount(), 2)

  // Cross-block undo steps back through block 4 -> block 2 -> original
  const u1 = stack.undo()
  assert.equal(u1?.body, '# Title\n\nParagraph 1ab\n\nParagraph 2')
  assert.equal(u1?.activeFrom, 2)
  assert.equal(stack.canRedo(), true)

  const u2 = stack.undo()
  assert.equal(u2?.body, '# Title\n\nParagraph 1\n\nParagraph 2')
  assert.equal(stack.canUndo(), false)

  // Redo restores block 2 edit
  const r1 = stack.redo()
  assert.equal(r1?.body, '# Title\n\nParagraph 1ab\n\nParagraph 2')

  // Recording a new edit clears future redo stack
  stack.record({ body: '# Title\n\nParagraph 1ab\n\nFresh branch', activeFrom: 4, kind: 'p', caret: 12 }, { forceNew: true })
  assert.equal(stack.canRedo(), false)

  // Cap at MAX_UNDO_STEPS (50)
  for (let i = 0; i < 65; i++) {
    now += 1000
    stack.record({ body: `rev-${i}`, activeFrom: 0, caret: 4 }, { forceNew: true })
  }
  assert.equal(stack.pastCount(), history.MAX_UNDO_STEPS)
})

test('DOC-05 LiveDoc pure editing helpers: Tab/Shift+Tab indent, Backspace prefix strip, slash & wikilink triggers, Find/Replace', async () => {
  const { liveEdit, liveFormat } = await bundlePromise

  // Tab / Shift+Tab on list items (clamped 0..6 spaces)
  const ind1 = liveEdit.indentBlockLines('- [ ] task', 6, 6, false, 'li')
  assert.equal(ind1?.nextValue, '  - [ ] task')
  assert.equal(ind1?.nextStart, 8)
  const indMax = liveEdit.indentBlockLines('      - [ ] deep', 12, 12, false, 'li')
  assert.equal(indMax?.nextValue, '      - [ ] deep', 'list indent caps at 6 spaces (depth 3)')
  const out1 = liveEdit.indentBlockLines('  - [ ] task', 8, 8, true, 'li')
  assert.equal(out1?.nextValue, '- [ ] task')
  assert.equal(out1?.nextStart, 6)

  // Tab / Shift+Tab on code blocks
  const codeTab = liveEdit.indentBlockLines('const a = 1', 0, 0, false, 'code')
  assert.equal(codeTab?.nextValue, '  const a = 1')
  assert.equal(codeTab?.nextStart, 2)
  const codeOut = liveEdit.indentBlockLines('  line1\n  line2', 2, 12, true, 'code')
  assert.equal(codeOut?.nextValue, 'line1\nline2')

  // Backspace prefix stripping
  assert.deepEqual(liveEdit.stripBlockPrefix('## Heading'), { stripped: 'Heading', removed: 3 })
  assert.deepEqual(liveEdit.stripBlockPrefix('- [ ] Task'), { stripped: 'Task', removed: 6 })
  assert.deepEqual(liveEdit.stripBlockPrefix('> Quote'), { stripped: 'Quote', removed: 2 })
  assert.equal(liveEdit.stripBlockPrefix('Plain text'), null)

  // Slash trigger detection
  assert.deepEqual(liveEdit.detectSlashTrigger('/to', 3), { start: 0, end: 3, query: 'to' })
  assert.deepEqual(liveEdit.detectSlashTrigger('hello /code', 11), { start: 6, end: 11, query: 'code' })
  assert.equal(liveEdit.detectSlashTrigger('https://example.com/path', 24), null)
  assert.equal(liveEdit.detectSlashTrigger('/with space', 11), null)

  // Wikilink trigger detection
  assert.deepEqual(liveEdit.detectWikilinkTrigger('see [[pap', 9), { start: 4, end: 9, query: 'pap' })
  assert.equal(liveEdit.detectWikilinkTrigger('see [[done]] tail', 17), null)

  // Strikethrough & External link formatting
  const st = liveFormat.wrapMarkdownSelection('hello world', 6, 11, 'strike')
  assert.equal(st.nextValue, 'hello ~~world~~')
  const unst = liveFormat.wrapMarkdownSelection(st.nextValue, st.nextStart, st.nextEnd, 'strike')
  assert.equal(unst.nextValue, 'hello world')

  const lnk = liveFormat.wrapMarkdownSelection('read docs', 5, 9, 'link')
  assert.equal(lnk.nextValue, 'read [docs](https://)')
  assert.equal(lnk.nextValue.slice(lnk.nextStart, lnk.nextEnd), 'https://')

  const urlLnk = liveFormat.wrapMarkdownSelection('https://example.com', 0, 19, 'link')
  assert.equal(urlLnk.nextValue, '[](https://example.com)')
  assert.equal(urlLnk.nextStart, 1)

  // Slash preset bilingual filtering
  const zhHits = liveFormat.filterSlashPresets('表格', () => '')
  assert.ok(zhHits.some((p: { id: string }) => p.id === 'table'))
  const enHits = liveFormat.filterSlashPresets('todo', () => '')
  assert.ok(enHits.some((p: { id: string }) => p.id === 'todo'))

  // In-document Find & Replace (skips frontmatter & hidden machine comments)
  const doc = '---\ntype: note\ntitle: alpha\n---\n# Alpha Doc\nAlpha line <!-- todo:alpha1 -->\nSecond alpha line'
  const matches = liveEdit.findDocumentMatches(doc, 'alpha', { caseSensitive: false })
  assert.equal(matches.length, 3, 'frontmatter and hidden <!-- todo:alpha1 --> comment must be excluded')
  assert.equal(matches[0]!.line, 4)
  assert.equal(matches[1]!.line, 5)
  assert.equal(matches[2]!.line, 6)

  const caseMatches = liveEdit.findDocumentMatches(doc, 'Alpha', { caseSensitive: true })
  assert.equal(caseMatches.length, 2)

  const rep = liveEdit.replaceAllDocumentMatches(doc, 'alpha', 'beta', { caseSensitive: false })
  assert.equal(rep.count, 3)
  assert.ok(rep.nextBody.includes('title: alpha'), 'frontmatter must stay untouched')
  assert.ok(rep.nextBody.includes('<!-- todo:alpha1 -->'), 'hidden machine comments must stay untouched')
  assert.ok(rep.nextBody.includes('# beta Doc'))
  assert.ok(rep.nextBody.includes('Second beta line'))
})

test('DOC-02 DocDiffModel: computes line stats, collapses unchanged stretches, and handles identical/CRLF inputs', async () => {
  const { docDiff } = await bundlePromise

  const same = docDiff.computeUnifiedDiff('a\r\nb\r\n', 'a\nb\n')
  assert.equal(same.hasDiff, false)
  assert.equal(same.added, 0)
  assert.equal(same.removed, 0)

  const left = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n')
  const rightLines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`)
  rightLines[1] = 'line 2 edited'
  rightLines[18] = 'line 19 edited'
  const right = rightLines.join('\n')

  const diff = docDiff.computeUnifiedDiff(left, right, 2)
  assert.equal(diff.hasDiff, true)
  assert.equal(diff.added, 2)
  assert.equal(diff.removed, 2)
  assert.equal(diff.hasCollapsed, true)
  assert.ok(diff.rows.some((r: { kind: string; omitted?: number }) => r.kind === 'gap' && (r.omitted ?? 0) > 0))
  assert.equal(diff.allRows.some((r: { kind: string }) => r.kind === 'gap'), false)
})

test('DOC-03 HTML heading IDs & sandbox hardening: injects deterministic IDs outside comments/scripts without weakening CSP', async () => {
  const { docMedia } = await bundlePromise
  const raw = [
    '<!doctype html><html><head><title>Report</title></head><body>',
    '<!-- <h2>Commented</h2> -->',
    '<script>const s = "<h3>In script</h3>"</script>',
    '<h2>Overview</h2>',
    '<h3 id="custom-sec">Metrics</h3>',
    '<h4>Details</h4>',
    '</body></html>',
  ].join('\n')
  const hardened = docMedia.hardenHtmlForSandbox(raw)
  assert.ok(hardened.includes('<h2 id="aa-heading-0">Overview</h2>'))
  assert.ok(hardened.includes('<h3 id="custom-sec">Metrics</h3>'), 'existing id must be preserved')
  assert.ok(hardened.includes('<h4 id="aa-heading-2">Details</h4>'))
  assert.ok(hardened.includes('<!-- <h2>Commented</h2> -->'), 'commented heading must not be rewritten')
  assert.ok(hardened.includes('Content-Security-Policy'), 'sandbox CSP meta must remain injected')
})

test('DOC-07 Router query support: preserves ?line=N&q=... cleanly without breaking SHELL-02 malformed percent safety', async () => {
  const { router } = await bundlePromise

  assert.deepEqual(router.parseHashRoute('#/docs/inbox/tasks?line=42&q=review'), {
    page: 'docs',
    param: 'inbox/tasks',
    query: 'line=42&q=review',
  })
  assert.deepEqual(router.parseHashRoute('#/docs/%ZZ'), { page: 'docs', param: '%ZZ' })

  const sp = router.parseRouteQuery('line=42&q=hello')
  assert.equal(sp.get('line'), '42')
  assert.equal(sp.get('q'), 'hello')

  const h = router.routeHref('docs', 'projects/paper-a', { line: 17, q: 'ablation' })
  assert.equal(h, '#/docs/projects/paper-a?line=17&q=ablation')

  const r1 = router.parseHashRoute('#/docs/inbox/tasks?line=10')
  const r2 = router.parseHashRoute('#/docs/inbox/tasks?line=42')
  assert.equal(router.sameRoute(r1, r2), false, 'different ?line= targets must be distinct routes')
})

test('DOC-07 CommandPalette model: scopes, all 16 settings subpages, Bots (rebound session), recency, recent searches, and ?line=N targeting', async () => {
  const { cmd, zhCommon, zhSettings, zhMcp, zhProjects } = await bundlePromise
  const dict: Record<string, string> = { ...zhCommon, ...zhSettings, ...zhMcp, ...zhProjects }
  const t = (key: string, params?: Record<string, string | number>) => {
    let s = dict[key] ?? key
    if (params) for (const [k, v] of Object.entries(params)) s = s.replaceAll(`{${k}}`, String(v))
    return s
  }

  // All 17 settings subpages registered (including Phase 5 Plugin Marketplace)
  assert.equal(cmd.SETTINGS_SUBPAGE_DEFS.length, 17)
  const settingsOnly = cmd.buildCommandItems({
    query: '',
    scope: 'settings',
    lang: 'zh',
    t,
    live: true,
    docs: [],
    documentBodies: {},
    sessions: [],
    agents: [],
    todos: [],
    events: [],
    sources: [],
    resolvedTheme: 'light',
  })
  assert.equal(settingsOnly.items.length, 17)
  for (const id of ['devices', 'agents', 'server', 'notifications', 'appearance', 'mcp', 'plugins', 'console', 'tokens', 'autonomy', 'daily', 'sources', 'home', 'widgets', 'voice', 'data', 'about']) {
    assert.ok(settingsOnly.items.some((i: { id: string }) => i.id === `nav:settings:${id}`), `missing settings subpage ${id}`)
  }

  // Scope -> backend types mapping
  assert.deepEqual(cmd.remoteTypesForScope('all'), [])
  assert.deepEqual(cmd.remoteTypesForScope('doc'), ['doc'])
  assert.deepEqual(cmd.remoteTypesForScope('session'), ['session'])
  assert.deepEqual(cmd.remoteTypesForScope('todo'), ['todo'])
  assert.equal(cmd.remoteTypesForScope('bot'), null)
  assert.equal(cmd.remoteTypesForScope('settings'), null)
  assert.equal(cmd.remoteTypesForScope('command'), null)

  // Bots entity resolution (including rebound local-CLI bot via primarySessionId / botId) & worker exclusion
  const botsBuilt = cmd.buildCommandItems({
    query: '',
    scope: 'bot',
    lang: 'zh',
    t,
    live: true,
    docs: [],
    documentBodies: {},
    sessions: [
      { id: 'ses_rebound_1', agentId: 'dev_mac:claude', botId: 'bot_research', title: 'Research', state: 'idle', lastAt: '2026-12-07T10:00:00Z' },
    ],
    agents: [
      { id: 'srv:chief', name: '总管', role: 'Personal chief', kind: 'super', deviceId: 'srv', state: 'idle', model: 'm' },
      { id: 'srv:bot_research', botId: 'bot_research', name: '研究助理', role: 'Papers', kind: 'server-bot', deviceId: 'srv', state: 'idle', model: 'm', primarySessionId: 'ses_rebound_1' },
      { id: 'srv:ag_monitor', name: '信息源Bot', role: 'Monitor', kind: 'server-bot', deviceId: 'srv', state: 'idle', model: 'm' },
      { id: 'srv:bot_del', name: 'Deleted Bot', role: 'Old', kind: 'server-bot', botStatus: 'deleted', deviceId: 'srv', state: 'offline', model: 'm' },
    ],
    todos: [],
    events: [],
    sources: [],
    resolvedTheme: 'light',
  })
  assert.equal(botsBuilt.items.length, 2, 'worker bot and deleted bot must be excluded')
  const researchItem = botsBuilt.items.find((i: { id: string }) => i.id === 'bot:srv:bot_research')
  assert.equal(researchItem?.exec.kind, 'bot')
  assert.equal(researchItem?.exec.sessionId, 'ses_rebound_1', 'rebound bot must resolve to its primarySessionId')

  // Recency sorting on empty query: visited doc ranks first, non-system ranks ahead of system/
  const emptyDocs = cmd.buildCommandItems({
    query: '',
    scope: 'doc',
    lang: 'zh',
    t,
    live: false,
    docs: [
      { id: '1', path: 'system/home', title: '首页工作台', type: 'workbench', zone: 'system', updatedAt: '2026-12-07T12:00:00' },
      { id: '2', path: 'notes/old', title: 'Old Note', type: 'note', zone: 'open', updatedAt: '2026-11-01T08:00:00' },
      { id: '3', path: 'notes/recent', title: 'Recent Note', type: 'note', zone: 'open', updatedAt: '2026-12-06T08:00:00' },
      { id: '4', path: 'notes/visited', title: 'Visited Note', type: 'note', zone: 'open', updatedAt: '2026-10-01T08:00:00' },
    ],
    documentBodies: {},
    recentDocVisits: { 'notes/visited': 9_999_999_999 },
    sessions: [],
    agents: [],
    todos: [],
    events: [],
    sources: [],
    resolvedTheme: 'light',
  })
  assert.deepEqual(
    emptyDocs.items.map((i: { id: string }) => i.id),
    ['doc:notes/visited', 'doc:notes/recent', 'doc:notes/old', 'doc:system/home'],
  )

  // Local + remote doc & todo hits carry `?line=N` query params; sealed docs never leak line or snippet
  const lineHits = cmd.buildCommandItems({
    query: 'ablation',
    scope: 'all',
    lang: 'zh',
    t,
    live: true,
    docs: [
      { id: 'd1', path: 'projects/paper-a', title: 'Paper A', type: 'project', zone: 'open' },
    ],
    documentBodies: {
      'projects/paper-a': '---\ntype: project\n---\n# Paper A\n\nRun ablation table\n',
    },
    sessions: [],
    agents: [],
    todos: [
      { id: 'td1', text: 'Finish ablation table', done: false, doc: { path: 'projects/paper-a', line: 6 } },
    ],
    events: [],
    sources: [],
    resolvedTheme: 'light',
    remote: cmd.parseGlobalSearchResponse({
      query: 'ablation',
      docsMode: 'fts',
      docs: [
        { path: 'sealed/secret', title: 'Secret', type: 'note', zone: 'sealed', revision: 1, lang: 'en', snippet: 'ablation secret', line: 9, score: 1, updatedAt: 1, sealed: true },
        { path: 'notes/remote-hit', title: 'Remote Hit', type: 'note', zone: 'open', revision: 1, lang: 'en', snippet: 'run <b>ablation</b>', line: 14, score: 0.9, updatedAt: 2 },
      ],
      sessions: [],
      tasks: [],
      todos: [],
      events: [],
      sources: [],
      projects: [],
    }),
  })
  const localDoc = lineHits.items.find((i: { id: string }) => i.id === 'doc:projects/paper-a')
  assert.equal(localDoc?.line, 6)
  assert.equal(localDoc?.exec.query?.line, 6)
  const remoteDoc = lineHits.items.find((i: { id: string }) => i.id === 'doc:notes/remote-hit')
  assert.equal(remoteDoc?.line, 14)
  assert.equal(remoteDoc?.exec.query?.line, 14)
  const sealedDoc = lineHits.items.find((i: { id: string }) => i.id === 'doc:sealed/secret')
  assert.equal(sealedDoc?.line, undefined, 'sealed doc must never expose line number')
  assert.equal(sealedDoc?.snippet, undefined, 'sealed doc must never expose snippet')
  const todoHit = lineHits.items.find((i: { id: string }) => i.id === 'todo:td1')
  assert.equal(todoHit?.line, 6)
  assert.equal(todoHit?.exec.page, 'today')
  assert.equal(todoHit?.exec.param, 'board')
  assert.equal(todoHit?.exec.query?.todo, 'td1')
  assert.equal(todoHit?.exec.query?.line, 6)

  // Recent searches persistence
  const mem = new Map<string, string>()
  const storage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v) } }
  cmd.recordRecentSearch('alpha', storage)
  cmd.recordRecentSearch('beta', storage)
  cmd.recordRecentSearch('ALPHA', storage)
  assert.deepEqual(cmd.loadRecentSearches(storage), ['ALPHA', 'beta'])
  cmd.clearRecentSearches(storage)
  assert.deepEqual(cmd.loadRecentSearches(storage), [])
})

test('Batch 2 static invariants: QuickSwitcher IME guard, SandboxedHtmlFrame security, Conflict status clickable, LiveDoc drag-select & Find', () => {
  const qsSrc = readSrc('src/pages/docs/QuickSwitcher.tsx')
  assert.ok(qsSrc.includes('createImeGuard'), 'QuickSwitcher must use unified ui/ime.ts createImeGuard')
  assert.ok(qsSrc.includes('onCompositionStart') && qsSrc.includes('onCompositionEnd'), 'QuickSwitcher must track composition events')
  assert.ok(qsSrc.includes('hashchange'), 'QuickSwitcher must auto-close on hashchange')

  const frameSrc = readSrc('src/features/inspector/viewers/SandboxedHtmlFrame.tsx')
  const frameNoComments = frameSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
  assert.doesNotMatch(frameNoComments, /allow-same-origin/, 'SandboxedHtmlFrame must NEVER use allow-same-origin')
  assert.ok(frameSrc.includes('aa-html-sandbox:scroll-heading'), 'SandboxedHtmlFrame must bridge TOC scroll via controlled postMessage')

  const liveDocSrc = readSrc('src/pages/docs/LiveDoc.tsx')
  assert.ok(liveDocSrc.includes('DRAG_SELECT_THRESHOLD_PX'), 'LiveDoc must preserve reading drag-select above 4px threshold')
  assert.ok(liveDocSrc.includes('canOpenConflictAction') && liveDocSrc.includes("shown === 'conflict'"), 'conflict status pill must open conflict dialog')
  assert.ok(liveDocSrc.includes('docs-find-bar'), 'LiveDoc must render in-doc Find/Replace bar')
  assert.ok(liveDocSrc.includes('docs-slash-menu') && liveDocSrc.includes('docs-wikilink-menu'), 'LiveDoc must render slash and wikilink menus')

  const dialogsSrc = readSrc('src/features/live/LiveDocDialogs.tsx')
  assert.ok(dialogsSrc.includes('<DocDiffView'), 'ConflictDialog must embed line-level Local vs Hub DocDiffView')
})
