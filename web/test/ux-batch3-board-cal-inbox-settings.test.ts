/**
 * UX Batch 3 regression & unit tests:
 * - E3 (TODO-01, TODO-02, CAL-01, CAL-02, TODAY-01):
 *   Live TodoStrip session resolution + Project Keeper back-link, TodoBoard Kanban model & filter persistence,
 *   Today local Monday-to-Sunday week bounds & retired-widget filtering, Calendar conflictWith + attendees + 15m resize snap.
 * - C1 (INB-01, INB-02, INB-05, INB-06):
 *   True timed Snooze (1h / tonight / tomorrow) & auto-wake pruning, DemoPage React Hooks-order regression guard,
 *   buildLiveEntryMenu payload helper guard, Sources `?tab=model` deep-link wiring, Delayed Commit Undo flush.
 * - I2 (SET-01, SET-02, SET-03, SET-04, SET-05):
 *   Settings bilingual search & 3-group desktop layout (hiding mobile-only widgets), Appearance platform filtering,
 *   Remote Hub Model API config + unified SecretInput rollout, Safety ConfirmDialog + Undo + Saved feedback,
 *   SSH Relay deduplication (`partitionRelaysForDevices`).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const __dirname = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(__dirname, '..')
const cacheRoot = join(webDir, 'node_modules', '.cache', 'ux-batch3-test')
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
      external: ['react', 'react-dom', 'lucide-react'],
    })
    return await import(pathToFileURL(outFile).href)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

const bundlePromise = bundle(`
  export * as todoCore from './src/lib/todoLaunchCore.ts'
  export * as board from './src/pages/today/todoBoardModel.ts'
  export * as today from './src/pages/today/todayModel.ts'
  export * as cal from './src/pages/calendar/cal-utils.ts'
  export * as snooze from './src/pages/inbox/inboxSnooze.ts'
  export { default as zhSettings } from './src/i18n/zh/settings.ts'
  export { default as enSettings } from './src/i18n/en/settings.ts'
`)

function makeMemoryStorage() {
  const map = new Map<string, string>()
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, v) },
    removeItem: (k: string) => { map.delete(k) },
  }
}

test('TODO-01 resolveTodosForSession links both activeSessionId and Project Keeper sessionIds in Live and Demo mode', async () => {
  const { todoCore } = await bundlePromise
  const todos = [
    { id: 'td_1', text: 'Direct run', done: false, by: 'human', activeSessionId: 'ses_live_1', state: 'running' },
    { id: 'td_2', text: 'Keeper dispatch', done: false, by: 'human', sessionIds: ['ses_keeper_9'], state: 'ready' },
    { id: 'td_3', text: 'Demo bound', done: false, by: 'human', sessionIds: ['ses_demo'] },
    { id: 'td_4', text: 'Unbound task', done: false, by: 'human', activeSessionId: 'ses_other' },
  ]
  const liveSessions = [{ id: 'ses_live_1', title: 'Live' }, { id: 'ses_keeper_9', title: 'Keeper' }]

  const directHit = todoCore.resolveTodosForSession(todos, liveSessions, 'ses_live_1', true)
  assert.deepEqual(directHit.map((x: { id: string }) => x.id), ['td_1'])

  const keeperHit = todoCore.resolveTodosForSession(todos, liveSessions, 'ses_keeper_9', true)
  assert.deepEqual(keeperHit.map((x: { id: string }) => x.id), ['td_2'])

  // Demo mode respects session.todoIds + sessionIds binding
  const demoSessions = [{ id: 'ses_demo', todoIds: ['td_3'] }]
  const demoHit = todoCore.resolveTodosForSession(todos, demoSessions, 'ses_demo', false)
  assert.deepEqual(demoHit.map((x: { id: string }) => x.id), ['td_3'])

  // Keeper prompt includes stable todo reference tag when includeRef is enabled
  const tStub = (k: string, v?: Record<string, string | number>) => `${k}:${JSON.stringify(v ?? {})}`
  const prompt = todoCore.buildFirstPrompt(
    { id: 'td_2', text: 'Audit metrics', done: false, by: 'human', doc: { path: 'projects/alpha.md', line: 10, title: 'Alpha' } },
    tStub,
    { includeRef: true },
  )
  assert.ok(prompt.includes('todo_id=td_2'), 'Keeper prompt should carry todo_id marker')
  assert.ok(prompt.includes('doc=projects/alpha.md'), 'Keeper prompt should carry doc path')
})

test('TODO-02 todoBoardModel column mapping, filtering, sorting, and sessionStorage persistence', async () => {
  const { board } = await bundlePromise
  const todos = [
    { id: 't1', text: 'Fix login bug', done: false, by: 'human', priority: 'high', due: '2026-12-06', project: 'Core' },
    { id: 't2', text: 'Run benchmark', done: false, by: 'human', state: 'running', priority: 'medium', due: '2026-12-08', project: 'Core' },
    { id: 't3', text: 'Verify PR diff', done: false, by: 'human', state: 'review', priority: 'low', due: '2026-12-10', project: 'Web' },
    { id: 't4', text: 'Ship release', done: true, by: 'human', state: 'done', project: 'Web' },
  ]

  assert.equal(board.todoColumnOf(todos[0], []), 'open')
  assert.equal(board.todoColumnOf(todos[1], []), 'in_progress')
  assert.equal(board.todoColumnOf(todos[2], []), 'review')
  assert.equal(board.todoColumnOf(todos[3], []), 'done')

  assert.equal(board.columnTargetState('open'), 'open')
  assert.equal(board.columnTargetState('in_progress'), 'running')
  assert.equal(board.columnTargetState('review'), 'review')
  assert.equal(board.columnTargetState('done'), 'done')

  const overdue = board.filterAndSortBoardTodos(
    todos,
    [],
    { ...board.DEFAULT_TODO_BOARD_FILTER, due: 'overdue' },
    '2026-12-08',
  )
  assert.deepEqual(overdue.map((x: { id: string }) => x.id), ['t1'])

  const highCore = board.filterAndSortBoardTodos(
    todos,
    [],
    { ...board.DEFAULT_TODO_BOARD_FILTER, priority: 'high', query: 'login' },
    '2026-12-08',
  )
  assert.deepEqual(highCore.map((x: { id: string }) => x.id), ['t1'])

  const storage = makeMemoryStorage()
  const savedFilter = { query: 'bench', project: 'all', priority: 'medium', due: 'today', status: 'in_progress', mode: 'list' }
  board.saveTodoBoardFilter(savedFilter, storage)
  const restored = board.loadTodoBoardFilter(storage)
  assert.deepEqual(restored, savedFilter)

  // Dead duplicate Board.tsx removed while boardModel.ts stays intact for existing tests
  assert.equal(existsSync(resolve(webDir, 'src/pages/docs/Board.tsx')), false, 'Dead docs/Board.tsx should be deleted')
  assert.equal(existsSync(resolve(webDir, 'src/pages/docs/boardModel.ts')), true, 'boardModel.ts must remain intact')
})

test('TODAY-01 computeLocalWeekBounds uses local Monday-to-Sunday bounds with zero UTC drift', async () => {
  const { today } = await bundlePromise
  // 2026-12-07 is a Monday (progress = 1/7)
  const mon = today.computeLocalWeekBounds(new Date(2026, 11, 7, 0, 30, 0))
  assert.equal(mon.weekStart, '2026-12-07')
  assert.equal(mon.weekEnd, '2026-12-13')
  assert.equal(mon.progress, 1 / 7)

  // 2026-12-13 is a Sunday of the same week (progress = 1)
  const sun = today.computeLocalWeekBounds(new Date(2026, 11, 13, 23, 59, 0))
  assert.equal(sun.weekStart, '2026-12-07')
  assert.equal(sun.weekEnd, '2026-12-13')
  assert.equal(sun.progress, 1)

  // 3-way Today desktop switcher supports 'board'
  assert.equal(today.resolveInitialDesktopTodayView('board', 'focus'), 'board')
  assert.equal(today.resolveInitialDesktopTodayView(undefined, 'board'), 'board')

  // Retired widgets excluded from visual editor
  const editorSrc = readSrc('src/pages/today/HomeLayoutEditor.tsx')
  for (const retired of ['agents', 'weekly_digest', 'calendar', 'inbox']) {
    assert.ok(!editorSrc.includes(`'${retired}',\n`), `CUSTOMIZABLE_HOME_WIDGETS must not list retired widget ${retired}`)
  }
})

test('CAL-01 / CAL-02 toItem preserves conflictWith, parsePeopleInput handles bilingual delimiters, computeResizedDuration snaps to 15m', async () => {
  const { cal } = await bundlePromise

  const item = cal.toItem({
    id: 'ev_1',
    title: 'Design Sync',
    start: '2026-12-08T10:00:00',
    end: '2026-12-08T11:00:00',
    conflictWith: 'ev_2',
    location: 'Room 4B',
    people: ['Alice', 'Bob'],
  })
  assert.equal(item.conflictWith, 'ev_2')
  assert.equal(item.location, 'Room 4B')
  assert.deepEqual(item.people, ['Alice', 'Bob'])

  assert.deepEqual(
    cal.parsePeopleInput('Alice, Bob，Charlie；Alice\nDana'),
    ['Alice', 'Bob', 'Charlie', 'Dana'],
  )

  // With gridHeightPx = 1440 (1px = 1min): 10:00-11:00 (60m), dragged +22px -> snaps to 75m
  assert.equal(cal.computeResizedDuration(600, 60, 22, 1440), 75)
  // Dragged -100px -> clamps at minimum 15m
  assert.equal(cal.computeResizedDuration(600, 60, -100, 1440), 15)
  // Near midnight (23:30 = 1410m), dragged +120px -> caps at 24:00 (1440 - 1410 = 30m)
  assert.equal(cal.computeResizedDuration(1410, 30, 120, 1440), 30)
})

test('INB-01 / INB-02 / INB-05 / INB-06 timed snooze, DemoPage hook-order safety, payload helper & ?tab=model wiring', async () => {
  const { snooze } = await bundlePromise
  const morningMs = new Date(2026, 11, 8, 10, 0, 0).getTime()
  assert.equal(snooze.computeSnoozeWakeAt('1h', morningMs), morningMs + 3600_000)

  const tonight = new Date(snooze.computeSnoozeWakeAt('tonight', morningMs))
  assert.equal(tonight.getDate(), 8)
  assert.equal(tonight.getHours(), 20)
  assert.equal(tonight.getMinutes(), 0)

  // Past 19:30 rolls tonight to +2h instead of waking immediately
  const lateMs = new Date(2026, 11, 8, 21, 15, 0).getTime()
  assert.equal(snooze.computeSnoozeWakeAt('tonight', lateMs), lateMs + 2 * 3600_000)

  const tomorrow = new Date(snooze.computeSnoozeWakeAt('tomorrow', morningMs))
  assert.equal(tomorrow.getDate(), 9)
  assert.equal(tomorrow.getHours(), 9)

  // Auto-wake pruning splits expired and active entries cleanly
  const { active, wokeKeys } = snooze.pruneExpiredSnoozes(
    {
      expired_1: { key: 'expired_1', title: 'Old', kindLabel: 'Todo', wakeAt: 1000, snoozedAt: 500, preset: '1h' },
      active_1: { key: 'active_1', title: 'Active', kindLabel: 'Todo', wakeAt: 9000, snoozedAt: 500, preset: '1h' },
    },
    5000,
  )
  assert.deepEqual(Object.keys(active), ['active_1'])
  assert.deepEqual(wokeKeys, ['expired_1'])

  // Storage round-trip
  const storage = makeMemoryStorage()
  snooze.saveSnoozedMap('hub_test', active, storage)
  assert.deepEqual(Object.keys(snooze.loadSnoozedMap('hub_test', storage)), ['active_1'])

  // Bilingual wake label
  const zhLabel = snooze.formatSnoozeWakeLabel(tomorrow.getTime(), 'zh', morningMs)
  const enLabel = snooze.formatSnoozeWakeLabel(tomorrow.getTime(), 'en', morningMs)
  assert.ok(zhLabel.includes('09:00'))
  assert.ok(enLabel.includes('09:00'))

  // CRITICAL regression guard: DemoPage must declare all hooks before `if (inbox.length === 0) return <Done`
  const inboxSrc = readSrc('src/pages/inbox/index.tsx')
  const demoFnStart = inboxSrc.indexOf('function DemoPage(')
  assert.ok(demoFnStart > 0)
  const demoSlice = inboxSrc.slice(demoFnStart)
  const hooksIdx = demoSlice.indexOf('const demoMobileEligibleIds = useMemo(')
  const earlyReturnIdx = demoSlice.indexOf('return <Done ')
  assert.ok(hooksIdx > 0 && earlyReturnIdx > 0, 'DemoPage should have both demoMobileEligibleIds hook and empty return')
  assert.ok(hooksIdx < earlyReturnIdx, 'DemoPage hooks MUST run before conditional early return (React Rules of Hooks)')

  // buildLiveEntryMenu must read target path via docPatchPayloadOf/todoPayloadOf, never raw `.payload.path`
  assert.ok(!inboxSrc.includes('entry.candidate.payload.path'), 'buildLiveEntryMenu must use typed payload helpers')
  assert.ok(inboxSrc.includes("window.addEventListener('pagehide'"), 'LiveInbox delayed-commit dismiss must flush on pagehide')

  // Sources MonitorCard & ExtractionAnalysis deep-link to ?tab=model and Agents reads parseRouteQuery
  assert.ok(readSrc('src/features/extraction/MonitorCard.tsx').includes("tab: 'model'") || readSrc('src/features/extraction/MonitorCard.tsx').includes('tab=model'))
  assert.ok(readSrc('src/features/extraction/ExtractionAnalysis.tsx').includes("tab: 'model'") || readSrc('src/features/extraction/ExtractionAnalysis.tsx').includes('tab=model'))
  assert.ok(readSrc('src/pages/settings/Agents.tsx').includes('parseRouteQuery(query)'))
})

test('SET-01..SET-05 Settings search, platform filtering, Remote Hub model key, SecretInput, safety & SSH relay dedup', async () => {
  const settingsIdx = readSrc('src/pages/settings/index.tsx')
  const appearanceSrc = readSrc('src/pages/settings/Appearance.tsx')
  const modelSrc = readSrc('src/pages/settings/ModelConfiguration.tsx')
  const notifSrc = readSrc('src/pages/settings/Notifications.tsx')
  const autonomySrc = readSrc('src/pages/settings/Autonomy.tsx')
  const widgetsSrc = readSrc('src/pages/settings/Widgets.tsx')
  const devicesSrc = readSrc('src/pages/settings/DevicesLive.tsx')

  // SET-01: Web/Mobile Remote Hub endpoints wired
  assert.ok(modelSrc.includes('/api/v1/server/chief-model/models'))
  assert.ok(modelSrc.includes('/api/v1/server/chief-model/test'))
  assert.ok(modelSrc.includes('SecretInput'))
  assert.ok(!modelSrc.includes('type="password"'), 'ModelConfiguration must use SecretInput instead of raw password inputs')

  // SET-04: SecretInput rolled out across settings & MCP & BotExecutor
  for (const rel of [
    'src/pages/settings/DigestMemoryCard.tsx',
    'src/pages/settings/QuickApiModal.tsx',
    'src/pages/settings/Server.tsx',
    'src/components/mcp/McpServerForm.tsx',
    'src/components/mcp/McpSecretRows.tsx',
    'src/features/bots/BotExecutorModal.tsx',
  ]) {
    const src = readSrc(rel)
    assert.ok(src.includes('SecretInput'), `${rel} must use unified SecretInput`)
    assert.ok(!src.includes('type="password"'), `${rel} should not keep raw type="password" inputs`)
  }

  // SET-02: Safety confirmations + Undo + Saved feedback + Permission Hierarchy
  assert.ok(notifSrc.includes('settings.notif.rules.restored'), 'Notifications rule delete must support Undo restore')
  assert.ok(notifSrc.includes('<Saved id="notif-quiet"'), 'Notifications auto-saves must show <Saved /> feedback')
  assert.ok(notifSrc.includes('pendingSubTab'), 'Notifications must guard unsaved rule edits on tab switch')
  assert.ok(autonomySrc.includes('data-testid="autonomy-hierarchy-card"'), 'Autonomy must render Permission Hierarchy card')
  assert.ok(widgetsSrc.includes('settings.widgets.restored'), 'Widgets reset must support Undo restore')

  // SET-03: Platform filtering & search & default route
  assert.ok(settingsIdx.includes("section ?? (hubOn ? 'devices' : 'server')"), 'Default desktop settings route should land on devices when live')
  assert.ok(appearanceSrc.includes('{!isPhone && ('), 'Appearance hides desktop sidebarStyle on phone')
  assert.ok(appearanceSrc.includes('{isPhone && ('), 'Appearance hides mobile layout styles on desktop')

  // SET-05: Device inline rename, offline diag, SSH relay dedup, PairLive scope + auto-complete
  assert.ok(devicesSrc.includes('/api/v1/devices/${encodeURIComponent(d.id)}'))
  assert.ok(devicesSrc.includes('partitionRelaysForDevices'))
  assert.ok(devicesSrc.includes('data-testid="pair-live-success"'))
  assert.ok(devicesSrc.includes('device-offline-diag-'))
})
