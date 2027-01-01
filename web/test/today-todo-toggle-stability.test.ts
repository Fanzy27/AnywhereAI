/**
 * Regression tests for Today todo-toggle layout stability (td_48L6pnhJYvcEFks3):
 *   1. Live-mode `docSync.push()` must NOT pollute `unsyncedConflicts` (eliminates transient UnsyncedBanner root overflow & scrollbar shake).
 *   2. `UnsyncedBanner` is fixed-positioned so even genuine conflicts never overflow `#root` past `100dvh`.
 *   3. `resolveStableTodayTodos` keeps recently checked-off todos stationary in place across single click, uncheck, and rapid multi-click.
 *   4. `filterAndSortBoardTodos` supports `heldIds` so filtered List views stay stationary on check/uncheck.
 *   5. CSS layout-stability contracts hold across `todo-row.css`, `today.css`, and `shell.css`.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { resolveStableTodayTodos } from '../src/pages/today/todayModel.ts'
import type { TodoItem } from '../src/data/types.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(__dirname, '..')
const srcDir = resolve(webDir, 'src')
const cacheRoot = join(webDir, 'node_modules', '.cache', 'today-todo-toggle-stability-test')
const readSrc = (rel: string) => readFileSync(resolve(srcDir, rel), 'utf8')

function makeTodos(): TodoItem[] {
  return [
    { id: 't1', text: 'Task 1', done: false, by: 'human', due: '2027-01-01', priority: 'high' },
    { id: 't2', text: 'Task 2', done: false, by: 'human', due: '2027-01-01', priority: 'low' },
    { id: 't3', text: 'Task 3', done: false, by: 'human', due: '2027-01-02', priority: 'medium' },
    { id: 't4', text: 'Task 4', done: false, by: 'human', due: '2027-01-03' },
    { id: 't5', text: 'Task 5', done: false, by: 'human', due: '2027-01-05' },
    { id: 't6', text: 'Task 6', done: false, by: 'human', due: '2027-01-12' },
    { id: 't7', text: 'Task 7', done: false, by: 'human' },
    { id: 't8', text: 'Task 8', done: false, by: 'human' },
    { id: 't_old_done', text: 'Old Done', done: true, by: 'human', due: '2026-12-20' },
  ]
}

test('resolveStableTodayTodos keeps checked items stationary across check, rapid multi-check, uncheck, and reset', () => {
  const initial = makeTodos()
  const base = resolveStableTodayTodos({
    todos: initial,
    showWeekFilter: true,
    filter: 'all',
    weekEnd: '2027-01-08',
    limit: 6,
    heldDoneIds: new Set(),
  })
  assert.equal(base.openCount, 8)
  assert.deepEqual(base.visible.map((x) => x.id), ['t1', 't2', 't3', 't4', 't5', 't6'])
  assert.equal(base.remaining, 2)

  // Check t1 -> stays in slot 0, openCount drops to 7, remaining stays 2 (no list collapse or footer jump)
  const afterT1 = initial.map((x) => (x.id === 't1' ? { ...x, done: true, state: 'done' as const } : x))
  const r1 = resolveStableTodayTodos({
    todos: afterT1,
    showWeekFilter: true,
    filter: 'all',
    weekEnd: '2027-01-08',
    limit: 6,
    heldDoneIds: new Set(['t1']),
  })
  assert.equal(r1.openCount, 7)
  assert.deepEqual(r1.visible.map((x) => x.id), ['t1', 't2', 't3', 't4', 't5', 't6'])
  assert.equal(r1.visible[0]?.done, true)
  assert.equal(r1.remaining, 2)

  // Rapid multi-check t2 & t4 -> all 6 slots remain stationary in identical order
  const afterT124 = afterT1.map((x) =>
    x.id === 't2' || x.id === 't4' ? { ...x, done: true, state: 'done' as const } : x,
  )
  const r124 = resolveStableTodayTodos({
    todos: afterT124,
    showWeekFilter: true,
    filter: 'all',
    weekEnd: '2027-01-08',
    limit: 6,
    heldDoneIds: new Set(['t1', 't2', 't4']),
  })
  assert.equal(r124.openCount, 5)
  assert.deepEqual(r124.visible.map((x) => x.id), ['t1', 't2', 't3', 't4', 't5', 't6'])
  assert.equal(r124.remaining, 2)

  // Uncheck t2 -> stays at index 1 as open again
  const afterUncheckT2 = afterT124.map((x) => (x.id === 't2' ? { ...x, done: false, state: 'open' as const } : x))
  const rUncheck = resolveStableTodayTodos({
    todos: afterUncheckT2,
    showWeekFilter: true,
    filter: 'all',
    weekEnd: '2027-01-08',
    limit: 6,
    heldDoneIds: new Set(['t1', 't4']),
  })
  assert.equal(rUncheck.openCount, 6)
  assert.deepEqual(rUncheck.visible.map((x) => x.id), ['t1', 't2', 't3', 't4', 't5', 't6'])
  assert.equal(rUncheck.visible[1]?.done, false)
  assert.equal(rUncheck.remaining, 2)

  // Deleting a held todo removes it cleanly; unheld historical done items never appear
  const afterDeleteT1 = afterUncheckT2.filter((x) => x.id !== 't1')
  const rDel = resolveStableTodayTodos({
    todos: afterDeleteT1,
    showWeekFilter: true,
    filter: 'all',
    weekEnd: '2027-01-08',
    limit: 6,
    heldDoneIds: new Set(['t1', 't4']),
  })
  assert.equal(rDel.visible.some((x) => x.id === 't1' || x.id === 't_old_done'), false)

  // Clearing heldDoneIds (e.g. leaving Today or switching filter) archives completed items and refills from queue
  const rReset = resolveStableTodayTodos({
    todos: afterT124,
    showWeekFilter: true,
    filter: 'all',
    weekEnd: '2027-01-08',
    limit: 6,
    heldDoneIds: new Set(),
  })
  assert.deepEqual(rReset.visible.map((x) => x.id), ['t3', 't5', 't6', 't7', 't8'])
  assert.equal(rReset.remaining, 0)

  // Week filter keeps week-due held items stationary too
  const rWeek = resolveStableTodayTodos({
    todos: afterT1,
    showWeekFilter: true,
    filter: 'week',
    weekEnd: '2027-01-08',
    limit: 6,
    heldDoneIds: new Set(['t1']),
  })
  assert.deepEqual(rWeek.visible.map((x) => x.id), ['t1', 't2', 't3', 't4', 't5'])

  // External title/due modification reflects live updates on held items (never freezes stale snapshot)
  const afterExternalEdit = afterT1.map((x) => (x.id === 't1' ? { ...x, text: 'Task 1 (edited)', due: '2027-01-15' } : x))
  const rEditedAll = resolveStableTodayTodos({
    todos: afterExternalEdit,
    showWeekFilter: true,
    filter: 'all',
    weekEnd: '2027-01-08',
    limit: 6,
    heldDoneIds: new Set(['t1']),
  })
  const editedItem = rEditedAll.visible.find((x) => x.id === 't1')
  assert.equal(editedItem?.text, 'Task 1 (edited)')
  assert.equal(editedItem?.due, '2027-01-15')
  // Under week filter, moving held item's due past weekEnd excludes it cleanly
  const rEditedWeek = resolveStableTodayTodos({
    todos: afterExternalEdit,
    showWeekFilter: true,
    filter: 'week',
    weekEnd: '2027-01-08',
    limit: 6,
    heldDoneIds: new Set(['t1']),
  })
  assert.equal(rEditedWeek.visible.some((x) => x.id === 't1'), false)

  // External push adding a new urgent todo integrates cleanly with no duplicates or lost items
  const withUrgent: TodoItem[] = [
    ...afterT1,
    { id: 't0', text: 'Urgent External', done: false, by: 'agent', due: '2026-12-30', priority: 'high' },
  ]
  const rExternalAdd = resolveStableTodayTodos({
    todos: withUrgent,
    showWeekFilter: true,
    filter: 'all',
    weekEnd: '2027-01-08',
    limit: 6,
    heldDoneIds: new Set(['t1']),
  })
  assert.equal(rExternalAdd.openCount, 8)
  assert.deepEqual(rExternalAdd.visible.map((x) => x.id), ['t0', 't1', 't2', 't3', 't4', 't5'])
  assert.equal(new Set(rExternalAdd.visible.map((x) => x.id)).size, 6)
  assert.equal(rExternalAdd.remaining, 3)
})

test('filterAndSortBoardTodos holds toggled items stationary in filtered status/overdue list views', async () => {
  mkdirSync(cacheRoot, { recursive: true })
  const tmpDir = mkdtempSync(join(cacheRoot, 'board-'))
  const outFile = join(tmpDir, 'bundle.mjs')
  try {
    await build({
      stdin: {
        contents: `export { DEFAULT_TODO_BOARD_FILTER, filterAndSortBoardTodos, pruneBoardHeldIds } from './src/pages/today/todoBoardModel.ts'`,
        resolveDir: webDir,
        loader: 'ts',
      },
      outfile: outFile,
      bundle: true,
      format: 'esm',
      platform: 'node',
      logLevel: 'silent',
    })
    const { DEFAULT_TODO_BOARD_FILTER, filterAndSortBoardTodos, pruneBoardHeldIds } = await import(pathToFileURL(outFile).href) as typeof import('../src/pages/today/todoBoardModel.ts')
    const todos: TodoItem[] = [
      { id: 'a', text: 'Overdue A', done: true, state: 'done', by: 'human', due: '2026-12-28', priority: 'high', project: 'Alpha' },
      { id: 'b', text: 'Overdue B', done: false, state: 'open', by: 'human', due: '2026-12-29', priority: 'high', project: 'Alpha' },
      { id: 'c', text: 'Other Project', done: true, state: 'done', by: 'human', due: '2026-12-28', priority: 'high', project: 'Beta' },
    ]
    const openFilter = { ...DEFAULT_TODO_BOARD_FILTER, status: 'open' as const }
    assert.deepEqual(
      filterAndSortBoardTodos(todos, [], openFilter, '2027-01-01').map((x) => x.id),
      ['b'],
    )
    assert.deepEqual(
      filterAndSortBoardTodos(todos, [], openFilter, '2027-01-01', new Set(['a'])).map((x) => x.id),
      ['a', 'b'],
    )

    const overdueProjFilter = { ...DEFAULT_TODO_BOARD_FILTER, due: 'overdue' as const, project: 'Alpha' }
    // Held item `a` stays visible in overdue filter, while held item `c` still obeys project filter
    assert.deepEqual(
      filterAndSortBoardTodos(todos, [], overdueProjFilter, '2027-01-01', new Set(['a', 'c'])).map((x) => x.id),
      ['a', 'b'],
    )

    // pruneBoardHeldIds: retains checked item under status=open, releases it once unchecked, and drops deleted ids
    const held1 = new Set(['a', 'deleted_id'])
    const pruned1 = pruneBoardHeldIds(held1, todos, [], openFilter)
    assert.deepEqual([...pruned1], ['a'], 'deleted id pruned; done item stays held under status=open')
    assert.equal(pruneBoardHeldIds(pruned1, todos, [], openFilter), pruned1, 'returns identical Set ref when unchanged')

    const reopenedA = todos.map((x) => (x.id === 'a' ? { ...x, done: false, state: 'open' as const } : x))
    const pruned2 = pruneBoardHeldIds(pruned1, reopenedA, [], openFilter)
    assert.deepEqual([...pruned2], [], 'unchecked item matching status=open naturally is released from heldIds')

    const prunedOverdue = pruneBoardHeldIds(new Set(['a']), reopenedA, [], overdueProjFilter)
    assert.deepEqual([...prunedOverdue], [], 'unchecked overdue item naturally matches due=overdue and is released')

    // Under status=done, unchecked item stays held until re-checked
    const doneFilter = { ...DEFAULT_TODO_BOARD_FILTER, status: 'done' as const }
    const heldUncheckedInDone = new Set(['b'])
    assert.deepEqual([...pruneBoardHeldIds(heldUncheckedInDone, todos, [], doneFilter)], ['b'])
    const recheckedB = todos.map((x) => (x.id === 'b' ? { ...x, done: true, state: 'done' as const } : x))
    assert.deepEqual([...pruneBoardHeldIds(heldUncheckedInDone, recheckedB, [], doneFilter)], [])

    // Under status=review, checking a review item and unchecking it (which lands in open) keeps it held against surprise vanish
    const reviewFilter = { ...DEFAULT_TODO_BOARD_FILTER, status: 'review' as const }
    assert.deepEqual([...pruneBoardHeldIds(new Set(['b']), todos, [], reviewFilter)], ['b'])
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('docSync.push() keeps unsyncedConflicts empty during normal in-flight commits while preserving real conflict & failure tracking', async () => {
  const g = globalThis as Record<string, unknown>
  const lsMap = new Map<string, string>()
  const prevLs = g.localStorage
  const prevWin = g.window
  const prevFetch = globalThis.fetch
  const ls = {
    getItem: (k: string) => lsMap.get(k) ?? null,
    setItem: (k: string, v: string) => { lsMap.set(k, String(v)) },
    removeItem: (k: string) => { lsMap.delete(k) },
    clear: () => { lsMap.clear() },
    get length() { return lsMap.size },
    key: (i: number) => [...lsMap.keys()][i] ?? null,
  }
  g.localStorage = ls
  g.window = {
    localStorage: ls,
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    setTimeout,
    clearTimeout,
  }

  mkdirSync(cacheRoot, { recursive: true })
  const tmpDir = mkdtempSync(join(cacheRoot, 'docSync-'))
  const outFile = join(tmpDir, 'bundle.mjs')
  try {
    await build({
      stdin: {
        contents: `
          export { docSync } from './src/features/live/docSync.ts'
          export { setHub, clearHub } from './src/lib/api/hub.ts'
        `,
        resolveDir: webDir,
        loader: 'ts',
      },
      outfile: outFile,
      bundle: true,
      format: 'esm',
      platform: 'node',
      logLevel: 'silent',
    })
    const mod = await import(pathToFileURL(outFile).href) as {
      docSync: typeof import('../src/features/live/docSync.ts').docSync
      setHub: (cfg: { url: string; token: string }) => void
      clearHub: () => void
    }

    let releaseCommit: (() => void) | null = null
    let commitMode: 'ok' | 'network' | 'validation' | 'stale_404' | 'approval' = 'ok'
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.endsWith('/api/v1/docs/commit')) {
        if (commitMode === 'network') {
          throw new Error('network down')
        }
        if (commitMode === 'validation') {
          return new Response(JSON.stringify({
            ok: false,
            code: 'E_VALIDATION',
            issues: [{ path: 'inbox/tasks', issues: [{ code: 'E_TODO_META', line: 1, expected: 'valid', fix: 'fix', params: {} }] }],
          }), { status: 422, headers: { 'content-type': 'application/json' } })
        }
        if (commitMode === 'stale_404') {
          return new Response(JSON.stringify({
            ok: false,
            code: 'E_CONFLICT',
            issues: [{ path: 'inbox/tasks', issues: [{ code: 'E_STALE_BASE', line: 1, expected: 'rev', fix: 'reload', params: {} }] }],
          }), { status: 409, headers: { 'content-type': 'application/json' } })
        }
        if (commitMode === 'approval') {
          return new Response(JSON.stringify({
            ok: false,
            code: 'E_APPROVAL_REQUIRED',
            issues: [],
          }), { status: 409, headers: { 'content-type': 'application/json' } })
        }
        await new Promise<void>((r) => { releaseCommit = r })
        return new Response(JSON.stringify({ ok: true, changesetId: 'cs_1', revisions: [{ path: 'inbox/tasks', revision: 2 }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/api/v1/docs/doc')) {
        return new Response(JSON.stringify({ error: { code: 'E_NOT_FOUND', message: 'gone' } }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch

    mod.setHub({ url: 'http://127.0.0.1:49999', token: 'tok_test' })
    const bodies = new Map<string, string>([['inbox/tasks', '- [x] Done <!-- todo:t1 -->']])
    mod.docSync.attach({
      putLocal: (p, b) => { if (b === undefined) bodies.delete(p); else bodies.set(p, b) },
      bodyOf: (p) => bodies.get(p),
      lang: () => 'zh',
      toast: () => {},
      t: (k) => k,
    })

    // 1. Normal optimistic push: tracked in `unsynced`, MUST NOT pollute `unsyncedConflicts`
    mod.docSync.push('inbox/tasks', '- [x] Done <!-- todo:t1 -->')
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(mod.docSync.state.unsynced.includes('inbox/tasks'), true)
    assert.deepEqual(mod.docSync.state.unsyncedConflicts, [], 'normal in-flight commit must never flash UnsyncedBanner')
    releaseCommit?.()
    await new Promise((r) => setTimeout(r, 20))
    assert.deepEqual(mod.docSync.state.unsynced, [])
    assert.deepEqual(mod.docSync.state.unsyncedConflicts, [])

    // 2. Network failure on commit DOES surface in `unsyncedConflicts`
    commitMode = 'network'
    mod.docSync.push('inbox/tasks', '- [ ] Reopened <!-- todo:t1 -->')
    await new Promise((r) => setTimeout(r, 25))
    assert.equal(mod.docSync.state.unsyncedConflicts.includes('inbox/tasks'), true)

    // 3. Validation rejection (`issues`) DOES surface in `unsyncedConflicts` so dismissing the dialog leaves UnsyncedBanner visible
    mod.docSync.reset()
    mod.docSync.attach({
      putLocal: (p, b) => { if (b === undefined) bodies.delete(p); else bodies.set(p, b) },
      bodyOf: (p) => bodies.get(p),
      lang: () => 'zh',
      toast: () => {},
      t: (k) => k,
    })
    commitMode = 'validation'
    mod.docSync.push('inbox/tasks', '- [x] Invalid')
    await new Promise((r) => setTimeout(r, 25))
    assert.equal(mod.docSync.state.issues?.path, 'inbox/tasks')
    assert.equal(mod.docSync.state.unsyncedConflicts.includes('inbox/tasks'), true, 'validation rejection must surface in unsyncedConflicts')
    mod.docSync.dismiss()
    assert.equal(mod.docSync.state.issues, null)
    assert.equal(mod.docSync.state.unsyncedConflicts.includes('inbox/tasks'), true, 'dismissing validation modal keeps UnsyncedBanner visible')

    // 4. E_STALE_BASE fallback (remote doc 404 / fetch failure -> `stale` modal) DOES surface in `unsyncedConflicts`
    mod.docSync.reset()
    mod.docSync.attach({
      putLocal: (p, b) => { if (b === undefined) bodies.delete(p); else bodies.set(p, b) },
      bodyOf: (p) => bodies.get(p),
      lang: () => 'zh',
      toast: () => {},
      t: (k) => k,
    })
    commitMode = 'stale_404'
    mod.docSync.push('inbox/tasks', '- [x] Stale')
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(mod.docSync.state.stale?.path, 'inbox/tasks')
    assert.equal(mod.docSync.state.unsyncedConflicts.includes('inbox/tasks'), true, 'stale fallback must surface in unsyncedConflicts')

    // 5. E_APPROVAL_REQUIRED keeps `unsyncedConflicts` clean while the approval modal is open
    mod.docSync.reset()
    mod.docSync.attach({
      putLocal: (p, b) => { if (b === undefined) bodies.delete(p); else bodies.set(p, b) },
      bodyOf: (p) => bodies.get(p),
      lang: () => 'zh',
      toast: () => {},
      t: (k) => k,
    })
    commitMode = 'approval'
    mod.docSync.push('system/home', '# Home')
    await new Promise((r) => setTimeout(r, 25))
    assert.equal(mod.docSync.state.approval?.path, 'system/home')
    assert.deepEqual(mod.docSync.state.unsyncedConflicts, [])

    // 6. Genuine conflict via `holdConflict` DOES surface in `unsyncedConflicts`
    mod.docSync.holdConflict('notes/c', 'mine', 'hub')
    assert.equal(mod.docSync.state.unsyncedConflicts.includes('notes/c'), true)

    // 7. Offline reload with leftover persisted draft in localStorage surfaces in `unsyncedConflicts` and reconciles on reconnect
    mod.docSync.reset()
    const hubUrl = 'http://127.0.0.1:49999'
    const hubToken = 'tok_test'
    const hashBuf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(hubUrl + '\0' + hubToken))
    const draftKey = 'aa.docSync.drafts.' + Array.from(new Uint8Array(hashBuf), (b) => b.toString(16).padStart(2, '0')).join('')
    ls.setItem(draftKey, JSON.stringify({ 'inbox/tasks': '- [x] Offline edit <!-- todo:t1 -->' }))
    bodies.clear()
    mod.docSync.attach({
      putLocal: (p, b) => { if (b === undefined) bodies.delete(p); else bodies.set(p, b) },
      bodyOf: (p) => bodies.get(p),
      paths: () => [...bodies.keys()],
      lang: () => 'zh',
      toast: () => {},
      t: (k) => k,
    })
    let syncOnline = false
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (!syncOnline) throw new Error('offline')
      if (url.includes('/api/v1/docs/sync')) {
        return new Response(JSON.stringify({
          asOfSeq: 5,
          docs: [{ path: 'inbox/tasks', body: '- [ ] Hub version <!-- todo:t1 -->', revision: 4, updatedAt: Date.now() }],
          folders: ['inbox'],
          redirects: {},
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('/api/v1/docs/stream') || url.includes('/ticket')) {
        return new Response(JSON.stringify({ ticket: 'tkt_test' }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch

    const waitFor = async (pred: () => boolean, timeoutMs = 2500) => {
      const start = Date.now()
      while (!pred() && Date.now() - start < timeoutMs) {
        await new Promise((r) => setTimeout(r, 25))
      }
    }
    const stopLib = mod.docSync.startLibrary()
    try {
      await waitFor(() => mod.docSync.state.unsyncedConflicts.includes('inbox/tasks'))
      assert.equal(mod.docSync.state.unsynced.includes('inbox/tasks'), true, 'persisted draft restored into unsynced')
      assert.equal(mod.docSync.state.unsyncedConflicts.includes('inbox/tasks'), true, 'offline reload surfaces leftover draft in unsyncedConflicts')
      // Now reconnect -> hydrate classifies divergence into conflicts
      syncOnline = true
      mod.docSync.reconnect()
      await waitFor(() => Boolean(mod.docSync.state.conflicts?.some((c) => c.path === 'inbox/tasks')))
      assert.equal(mod.docSync.state.conflicts?.some((c) => c.path === 'inbox/tasks'), true, 'reconnect reconciles leftover draft into ConflictDialog')
      assert.equal(mod.docSync.state.unsyncedConflicts.includes('inbox/tasks'), true)
    } finally {
      stopLib()
    }

    mod.docSync.reset()
    mod.clearHub()
  } finally {
    globalThis.fetch = prevFetch
    if (prevLs === undefined) delete g.localStorage; else g.localStorage = prevLs
    if (prevWin === undefined) delete g.window; else g.window = prevWin
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('Today todo toggle CSS & component stability invariants hold', () => {
  const dialogsSrc = readSrc('features/live/LiveDocDialogs.tsx')
  assert.match(dialogsSrc, /data-testid="doc-unsynced-banner"[\s\S]*?className="doc-unsynced-banner"/, 'UnsyncedBanner uses dedicated responsive fixed-position CSS class')

  const todoRowCss = readSrc('features/todo-launch/todo-row.css')
  assert.doesNotMatch(todoRowCss, /\.tr-meta-due\.is-(?:today|soon|overdue)\s*\{[^}]*font-weight:/, 'toggling overdue todo must not shift due label font-weight')

  const todayCss = readSrc('pages/today/today.css')
  assert.match(todayCss, /\.wb-focus-scroll\s*\{[^}]*overflow-anchor:\s*none/, 'Today focus scroll disables scroll-anchoring jumps')

  const shellCss = readSrc('styles/shell.css')
  assert.match(shellCss, /\.page-slot\[data-page="today"\]:has\(>\s*\.wb-desk-shell\)\s*\{[^}]*overflow:\s*hidden/, 'Desktop Today page-slot locks outer overflow around full-height workbench shell')
  assert.match(shellCss, /\.app-phone\s+\.page-slot\[data-page="today"\]\s*\{[^}]*overflow-anchor:\s*none/, 'Phone Today page-slot disables scroll-anchoring jumps')
  assert.match(shellCss, /\.doc-unsynced-banner\s*\{[^}]*position:\s*fixed[^}]*top:\s*calc\(var\(--strip-h/, 'Desktop UnsyncedBanner is fixed top-center clear of Chat composer and #root flow')
  assert.match(shellCss, /@media\s*\(max-width:\s*719px\)\s*\{[\s\S]*?\.doc-unsynced-banner\s*\{[^}]*bottom:\s*calc\(var\(--ph-bottom/, 'Phone UnsyncedBanner clears floating bottom .tabbar')

  const docSyncSrc = readSrc('features/live/docSync.ts')
  assert.match(docSyncSrc, /hasLeftoverDrafts\s*=\s*state\.unsynced\.some/, 'startLibrary reconciles leftover persisted drafts via hydrate instead of silently skipping on catchUp')

  const boardSrc = readSrc('pages/today/TodoBoard.tsx')
  assert.ok(boardSrc.includes('pruneBoardHeldIds'), 'TodoBoard prunes deleted and reverted heldListIds')

  const widgetsSrc = readSrc('widgets/index.tsx')
  assert.ok(widgetsSrc.includes('resolveStableTodayTodos'), 'WidgetTodos uses resolveStableTodayTodos for zero-jump completion hold')
  assert.ok(widgetsSrc.includes('useActivePage'), 'WidgetTodos clears held completed items when leaving Today')
})
