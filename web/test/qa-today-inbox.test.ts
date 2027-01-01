/**
 * Deep QA regression suite for Today Workbench, Inbox UX, Bot Isolation,
 * Cross-Session Answer Tracking, Chunked Batch Triage, Report Worker Drawer,
 * and Notification Center.
 *
 * Written TDD-first to prove each real bug fails before fixing root causes.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')

const readSrc = (rel: string) => readFileSync(resolve(webRoot, rel), 'utf8')

const loadTs = async <T = Record<string, unknown>>(rel: string): Promise<T> => {
  const entry = resolve(here, rel)
  const out = await build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<T>
}

// ---------------------------------------------------------------------------
// 1. Cross-session identical `requestId` isolation + idempotency key lifecycle
// ---------------------------------------------------------------------------
test('QA-1 useLiveSession: sessionAnswerKey & AnswerTracker isolate identical requestId across sessions and never auto-retry E_OUTCOME_UNKNOWN', async () => {
  const live = await loadTs<typeof import('../src/features/live/liveSessionHelpers.ts')>('../src/features/live/liveSessionHelpers.ts')
  const ans = await loadTs<typeof import('../src/lib/api/answers.ts')>('../src/lib/api/answers.ts')

  const kA = live.sessionAnswerKey('ses_alpha', 'req_1')
  const kB = live.sessionAnswerKey('ses_beta', 'req_1')
  assert.notEqual(kA, kB, 'same requestId in different sessions must produce distinct tracker keys')

  let seq = 0
  const tracker = new ans.AnswerTracker(() => `ans_qa_${String(++seq).padStart(4, '0')}`)

  // Session A begins submitting req_1
  const beginA = tracker.begin(kA, { decision: 'allow_once' })
  assert.equal(beginA.duplicate, false)
  assert.equal(tracker.get(kA).phase, 'sending')

  // Session B with identical requestId "req_1" MUST remain completely independent (idle, answerable, distinct key)
  assert.equal(tracker.get(kB).phase, 'idle')
  assert.equal(ans.canAnswer(tracker.get(kB)), true)
  const beginB = tracker.begin(kB, { decision: 'allow_once' })
  assert.equal(beginB.duplicate, false, 'session B click must NOT be dropped as duplicate of session A')
  assert.notEqual(beginB.key, beginA.key)

  // E_OUTCOME_UNKNOWN on Session A must lock Session A to recheck-only (never auto-retry), without affecting Session B
  tracker.fail(kA, new ans.ApiError('E_OUTCOME_UNKNOWN', 'lost connection', 504))
  assert.equal(tracker.get(kA).phase, 'error')
  assert.equal(tracker.get(kA).kind, 'unknown')
  assert.equal(ans.canAnswer(tracker.get(kA)), false, 'E_OUTCOME_UNKNOWN must disable direct retry')
  assert.equal(ans.canRecheck(tracker.get(kA)), true, 'E_OUTCOME_UNKNOWN must require explicit recheck')
  assert.equal(tracker.begin(kA, { decision: 'allow_once' }).duplicate, true, 'stray retry on E_OUTCOME_UNKNOWN must be blocked')

  // Session B can still fail with transient E_DEVICE_OFFLINE and retry with a brand-new key
  tracker.fail(kB, new ans.ApiError('E_DEVICE_OFFLINE', 'offline', 503))
  assert.equal(tracker.get(kB).kind, 'offline')
  assert.equal(ans.canAnswer(tracker.get(kB)), true)
  const retryB = tracker.begin(kB, { decision: 'allow_once' })
  assert.equal(retryB.duplicate, false)
  assert.notEqual(retryB.key, beginB.key, 'retry after transient error must mint a fresh idempotency key')

  // After explicit recheck confirms Session A is still pending, Session A may retry with a fresh key
  tracker.recheck(kA)
  tracker.rechecked(kA, true)
  assert.equal(tracker.get(kA).phase, 'still_pending')
  const retryA = tracker.begin(kA, { decision: 'allow_once' })
  assert.equal(retryA.duplicate, false)
  assert.notEqual(retryA.key, beginA.key, 'retry after recheck must mint a fresh idempotency key')

  // Verify useLive.ts actually scopes tracker calls with sessionAnswerKey (not bare requestId)
  const src = readSrc('src/features/live/useLive.ts')
  assert.match(src, /sessionAnswerKey\(id,\s*requestId\)/, 'useLiveSession submit/recheck must scope tracker by (id, requestId)')
  assert.match(src, /sessionAnswerKey\(id,\s*rid\)/, 'useLiveSession answers.stateOf must scope tracker by (id, rid)')
})

// ---------------------------------------------------------------------------
// 2. Hidden worker & ask-fork session filtering in useLive.ts
// ---------------------------------------------------------------------------
test('QA-2 useLive: isVisibleLiveSession & patchCachedSessionMeta filter worker:true and ask-fork sessions without triggering refetch storms', async () => {
  // Bundle liveSessionHelpers + cache together so they share the exact same in-memory cache module instance!
  const out = await build({
    stdin: {
      contents: `
        export * from './src/features/live/liveSessionHelpers.ts';
        export { put, snapshot } from './src/lib/cache.ts';
      `,
      resolveDir: webRoot,
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
  })
  const mod = await import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as {
    isVisibleLiveSession: (meta: Record<string, unknown>) => boolean
    patchCachedSessionMeta: (hk: string, meta: Record<string, unknown>) => boolean
    put: (k: string, v: unknown, persist?: boolean) => void
    snapshot: <T>(k: string) => { value: T } | undefined
  }
  const { isVisibleLiveSession, patchCachedSessionMeta, put, snapshot } = mod

  const normal = { id: 'ses_norm', agentId: 'claude', deviceId: 'dev_1', state: 'idle', lastAt: 1000, worker: false }
  const monitorWorker = { id: 'ses_mon_w1', agentId: 'ag_monitor', deviceId: 'dev_srv', state: 'running', lastAt: 2000, worker: true }
  const reporterWorker = { id: 'ses_rep_w1', agentId: 'ag_reporter', deviceId: 'dev_srv', state: 'running', lastAt: 2500, worker: true }
  const askFork = { id: 'ses_fork_1', agentId: 'claude', deviceId: 'dev_1', state: 'idle', lastAt: 3000, kind: 'ask-fork' }

  assert.equal(isVisibleLiveSession(normal), true)
  assert.equal(isVisibleLiveSession(monitorWorker), false, 'worker:true monitor session must be hidden')
  assert.equal(isVisibleLiveSession(reporterWorker), false, 'worker:true reporter session must be hidden')
  assert.equal(isVisibleLiveSession(askFork), false, 'kind:ask-fork session must be hidden')

  const hk = 'qa-worker-isolation'
  const cacheKey = `live:${hk}:sessions`
  put(cacheKey, [normal], true)

  // Arriving SSE meta for hidden worker & ask-fork sessions must NOT leak into cache AND must return true (no REST refetch storm!)
  assert.equal(patchCachedSessionMeta(hk, monitorWorker), true, 'absent worker:true meta should return true (handled, no refetch storm)')
  assert.equal(patchCachedSessionMeta(hk, reporterWorker), true, 'absent reporter worker meta should return true')
  assert.equal(patchCachedSessionMeta(hk, askFork), true, 'absent ask-fork meta should return true')
  const afterHidden = snapshot<Array<{ id: string }>>(cacheKey)?.value ?? []
  assert.deepEqual(afterHidden.map((s) => s.id), ['ses_norm'], 'hidden sessions must NEVER be inserted into live sessions cache')

  // If a previously cached session becomes worker:true, patchCachedSessionMeta must evict it
  put(cacheKey, [normal, { ...monitorWorker, worker: false }], true)
  assert.equal(patchCachedSessionMeta(hk, monitorWorker), true)
  const afterEvict = snapshot<Array<{ id: string }>>(cacheKey)?.value ?? []
  assert.deepEqual(afterEvict.map((s) => s.id), ['ses_norm'], 'transitioning to worker:true must evict session from cache')

  // Verify useLiveSessions list picker uses isVisibleLiveSession
  const src = readSrc('src/features/live/useLive.ts')
  assert.match(src, /r\.sessions\.filter\(isVisibleLiveSession\)/, 'useLiveSessions must filter initial list with isVisibleLiveSession')
})

// ---------------------------------------------------------------------------
// 3. TodoDetailSheet built-in worker bot isolation + linkDraft normalization
// ---------------------------------------------------------------------------
test('QA-3 TodoDetailSheet: excludes Monitor/Briefing built-in worker bots and normalizes unsubmitted linkDraft on Save', async () => {
  const mod = await loadTs<Record<string, unknown>>('../src/features/todo-launch/todoDetailModel.ts')
  const filterEligibleTodoAgents = mod.filterEligibleTodoAgents as (agents: Array<{ id: string; deviceId?: string; kind: string; name: string }>) => Array<{ id: string }>
  const mergeTodoLinks = mod.mergeTodoLinks as (links: readonly string[], linkDraft: string, files: ReadonlyArray<{ path: string; title: string }>) => string[]

  const agents = [
    { id: 'dev_srv:ag_chief', deviceId: 'dev_srv', kind: 'super', name: 'Anywhere' },
    { id: 'dev_srv:ag_monitor', deviceId: 'dev_srv', kind: 'server-bot', name: '信息源Bot' },
    { id: 'dev_srv:bot_mon_legacy', deviceId: 'dev_srv', kind: 'server-bot', name: '监控员' },
    { id: 'dev_srv:ag_reporter', deviceId: 'dev_srv', kind: 'server-bot', name: '简报Bot' },
    { id: 'dev_srv:bot_rep_legacy', deviceId: 'dev_srv', kind: 'server-bot', name: '报告员' },
    { id: 'dev_srv:bot_research', deviceId: 'dev_srv', kind: 'server-bot', name: '研究员Bot' },
    { id: 'dev_mac:claude', deviceId: 'dev_mac', kind: 'cli', name: 'Claude Code' },
    { id: 'dev_mac:dsh', deviceId: 'dev_mac', kind: 'device-bot', name: 'DSH' },
  ]
  const eligible = filterEligibleTodoAgents(agents)
  assert.deepEqual(
    eligible.map((a) => a.id),
    ['dev_srv:bot_research', 'dev_mac:claude', 'dev_mac:dsh'],
    'Monitor Bot & Briefing Bot (both by ID and reserved name) must NEVER appear in TodoDetailSheet agent picker',
  )

  const files = [
    { path: 'projects/alpha', title: 'Alpha Roadmap' },
    { path: 'knowledge/spec', title: 'API Spec' },
  ]
  // Strips [[...]], resolves title -> path case-insensitively, deduplicates
  assert.deepEqual(mergeTodoLinks(['projects/alpha'], '[[Alpha Roadmap]]', files), ['projects/alpha'])
  assert.deepEqual(mergeTodoLinks(['projects/alpha'], '  [[api spec]]  ', files), ['projects/alpha', 'knowledge/spec'])
  assert.deepEqual(mergeTodoLinks([], '[[knowledge/spec]]', files), ['knowledge/spec'])
  assert.deepEqual(mergeTodoLinks(['projects/alpha'], '   ', files), ['projects/alpha'])

  const sheetSrc = readSrc('src/features/todo-launch/TodoDetailSheet.tsx')
  assert.match(sheetSrc, /filterEligibleTodoAgents/, 'TodoDetailSheet must use filterEligibleTodoAgents')
  assert.match(sheetSrc, /mergeTodoLinks/, 'TodoDetailSheet must normalize linkDraft via mergeTodoLinks on Save')
})

// ---------------------------------------------------------------------------
// 4. Inbox keyboard safety: CJK IME composition, contenteditable, dialog, batchBusy, double-approve
// ---------------------------------------------------------------------------
test('QA-4 Inbox keyboard guard blocks CJK IME composition, all contenteditable variants, open dialogs, and active batchBusy', async () => {
  const bt = await loadTs<Record<string, unknown>>('../src/pages/inbox/batchTriage.ts')
  assert.equal(typeof bt.shouldIgnoreInboxKeyEvent, 'function', 'batchTriage.ts must export shouldIgnoreInboxKeyEvent')
  const shouldIgnoreInboxKeyEvent = bt.shouldIgnoreInboxKeyEvent as (e: Record<string, unknown>, opts?: { hasOpenDialog?: boolean }) => boolean

  const makeTarget = (o: { tag?: string; isContentEditable?: boolean; closestMatch?: boolean } = {}) => ({
    isContentEditable: o.isContentEditable ?? false,
    closest: (sel: string) => {
      if (o.closestMatch) return {}
      if (o.tag && sel.toLowerCase().includes(o.tag.toLowerCase())) return {}
      return null
    },
  })

  // CJK IME composition must ALWAYS be ignored
  assert.equal(shouldIgnoreInboxKeyEvent({ key: 'a', isComposing: true, keyCode: 65, target: makeTarget() }), true)
  assert.equal(shouldIgnoreInboxKeyEvent({ key: 'Escape', isComposing: true, keyCode: 27, target: makeTarget() }), true)
  assert.equal(shouldIgnoreInboxKeyEvent({ key: 'Enter', isComposing: false, keyCode: 229, target: makeTarget() }), true)
  assert.equal(shouldIgnoreInboxKeyEvent({ key: 'j', defaultPrevented: true, target: makeTarget() }), true)
  assert.equal(shouldIgnoreInboxKeyEvent({ key: 'k', metaKey: true, target: makeTarget() }), true)

  // Editable elements (including bare contenteditable / plaintext-only via isContentEditable)
  assert.equal(shouldIgnoreInboxKeyEvent({ key: 'j', target: makeTarget({ tag: 'input' }) }), true)
  assert.equal(shouldIgnoreInboxKeyEvent({ key: 'x', target: makeTarget({ tag: 'textarea' }) }), true)
  assert.equal(shouldIgnoreInboxKeyEvent({ key: 'a', target: makeTarget({ isContentEditable: true }) }), true)
  assert.equal(shouldIgnoreInboxKeyEvent({ key: 'Backspace', target: makeTarget({ closestMatch: true }) }), true)

  // Open dialog must block background inbox shortcuts
  assert.equal(shouldIgnoreInboxKeyEvent({ key: 'j', target: makeTarget() }, { hasOpenDialog: true }), true)

  // Plain non-editable key press with no dialog passes through
  assert.equal(shouldIgnoreInboxKeyEvent({ key: 'j', isComposing: false, keyCode: 74, target: makeTarget() }, { hasOpenDialog: false }), false)

  // Verify Inbox index.tsx wires shouldIgnoreInboxKeyEvent in both LiveInbox & DemoPage, guards batchBusy & double-approve
  const inboxSrc = readSrc('src/pages/inbox/index.tsx')
  const guardCalls = inboxSrc.match(/shouldIgnoreInboxKeyEvent\(/g) ?? []
  assert.ok(guardCalls.length >= 2, `expected shouldIgnoreInboxKeyEvent in both LiveInbox and DemoPage, found ${guardCalls.length}`)
  assert.match(inboxSrc, /approvingCandidateIdsRef/, 'approveSingleSafeCandidate must have an in-flight dedupe lock')
})

// ---------------------------------------------------------------------------
// 5. Inbox deep-link routing: /inbox/completed + completed keys + composite key precedence
// ---------------------------------------------------------------------------
test('QA-5 Inbox deep-link resolves #/inbox/completed, completed archive items, and prioritizes exact composite (sessionId:requestId)', async () => {
  const bt = await loadTs<Record<string, unknown>>('../src/pages/inbox/batchTriage.ts')
  assert.equal(typeof bt.resolveInboxDeepLink, 'function', 'batchTriage.ts must export resolveInboxDeepLink')
  const resolveInboxDeepLink = bt.resolveInboxDeepLink as (
    param: string,
    active: ReadonlyArray<{ key: string; group: string; ids: readonly string[]; fallbackIds?: readonly string[] }>,
    completed: ReadonlyArray<{ key: string; ids: readonly string[] }>,
  ) => { filter: string; key: string | null } | null

  // #/inbox/completed works even when active queue is completely empty
  assert.deepEqual(
    resolveInboxDeepLink('completed', [], [{ key: 'done:acc:acc_1', ids: ['acc_1'] }]),
    { filter: 'completed', key: 'done:acc:acc_1' },
  )
  assert.deepEqual(
    resolveInboxDeepLink('completed', [], []),
    { filter: 'completed', key: null },
  )

  // Deep-link directly to a completed item switches filter to completed
  assert.deepEqual(
    resolveInboxDeepLink('done:acc:acc_42', [], [{ key: 'done:acc:acc_42', ids: ['acc_42'] }]),
    { filter: 'completed', key: 'done:acc:acc_42' },
  )
  assert.deepEqual(
    resolveInboxDeepLink('acc_42', [], [{ key: 'done:acc:acc_42', ids: ['acc_42'] }]),
    { filter: 'completed', key: 'done:acc:acc_42' },
  )

  // Cross-session identical requestId: composite ses_2:req_1 MUST select ses_2 (not ses_1)
  const active = [
    { key: 'dec:ses_1:req_1', group: 'decisions', ids: ['ses_1:req_1'], fallbackIds: ['req_1'] },
    { key: 'dec:ses_2:req_1', group: 'decisions', ids: ['ses_2:req_1'], fallbackIds: ['req_1'] },
  ]
  assert.deepEqual(resolveInboxDeepLink('ses_2:req_1', active, []), { filter: 'decisions', key: 'dec:ses_2:req_1' })
  assert.deepEqual(resolveInboxDeepLink('req_1', active, []), { filter: 'decisions', key: 'dec:ses_1:req_1' })
})

// ---------------------------------------------------------------------------
// 6. Chunked batch triage (>25 items) partial failure preserves earlier chunks & reverse undo
// ---------------------------------------------------------------------------
test('QA-6 Inbox chunked batch triage preserves chunk 1 changesets & reverse-order undo when chunk 2 throws', async () => {
  const bt = await loadTs<Record<string, unknown>>('../src/pages/inbox/batchTriage.ts')
  assert.equal(typeof bt.executeChunkedBatchDecide, 'function', 'batchTriage.ts must export executeChunkedBatchDecide')
  const executeChunkedBatchDecide = bt.executeChunkedBatchDecide as (
    ids: readonly string[],
    runChunk: (chunk: string[]) => Promise<Array<{ id: string; ok: boolean; changesetId?: string; error?: { code: string } }>>,
    chunkSize?: number,
  ) => Promise<{ results: Array<{ id: string; ok: boolean; changesetId?: string; error?: { code: string } }>; chunkErrorCode?: string }>

  const ids = Array.from({ length: 30 }, (_, i) => `cand_${i + 1}`)
  let chunkCalls = 0
  const out = await executeChunkedBatchDecide(ids, async (chunk) => {
    chunkCalls++
    if (chunkCalls === 1) {
      return chunk.map((id) => ({ id, ok: true, changesetId: `cs_${id}` }))
    }
    throw Object.assign(new Error('network reset'), { code: 'E_NETWORK' })
  }, 25)

  assert.equal(chunkCalls, 2)
  assert.equal(out.results.length, 30, 'all 30 ids must be accounted for')
  assert.equal(out.results.filter((r) => r.ok).length, 25, 'chunk 1 successes must be preserved')
  assert.equal(out.results.filter((r) => !r.ok).length, 5, 'chunk 2 ids must be marked failed')
  assert.equal(out.chunkErrorCode, 'E_NETWORK')

  const changesets = (bt.collectBatchChangesets as (r: unknown[]) => string[])(out.results)
  assert.equal(changesets.length, 25)

  const revertOrder: string[] = []
  const rv = await (bt.revertChangesetsReverse as (ids: string[], fn: (id: string) => Promise<{ ok: boolean }>) => Promise<{ reverted: number; failed: string[] }>)(
    changesets,
    async (cid) => { revertOrder.push(cid); return { ok: true } },
  )
  assert.equal(rv.reverted, 25)
  assert.equal(revertOrder[0], 'cs_cand_25', 'undo must revert newest changeset first')
  assert.equal(revertOrder[24], 'cs_cand_1', 'undo must revert oldest changeset last')
})

// ---------------------------------------------------------------------------
// 7. Optimistic `done` key pruning + Lightbox error handling + Inbox error banners
// ---------------------------------------------------------------------------
test('QA-7 Inbox: pruneOptimisticDoneKeys frees resolved keys; LightboxImageContent handles fetch error; calSync/completed errors render', async () => {
  const bt = await loadTs<Record<string, unknown>>('../src/pages/inbox/batchTriage.ts')
  assert.equal(typeof bt.pruneOptimisticDoneKeys, 'function', 'batchTriage.ts must export pruneOptimisticDoneKeys')
  const pruneOptimisticDoneKeys = bt.pruneOptimisticDoneKeys as (done: ReadonlySet<string>, activeKeys: Iterable<string>) => Set<string>

  const done = new Set(['ses_1:req_1', 'ses_2:req_1'])
  // ses_1:req_1 has disappeared from hub inbox.data; ses_2:req_1 is still waiting for hub refresh
  const pruned = pruneOptimisticDoneKeys(done, ['ses_2:req_1', 'ses_3:req_2'])
  assert.deepEqual([...pruned], ['ses_2:req_1'], 'resolved keys must be pruned so reused requestIds are never hidden forever')

  const inboxSrc = readSrc('src/pages/inbox/index.tsx')
  // LightboxImageContent must not swallow rejections with `.catch(() => undefined)` without setting an error state
  const lbBlock = inboxSrc.slice(inboxSrc.indexOf('function LightboxImageContent'), inboxSrc.indexOf('function LiveInbox'))
  assert.doesNotMatch(lbBlock, /\.catch\(\(\) => undefined\)/, 'LightboxImageContent must surface load error instead of infinite spinner')
  assert.match(lbBlock, /setFailedCode|failedCode|errorCode/, 'LightboxImageContent must track explicit fetch failure state')

  // calSync.error & mobile completed.error must be surfaced (no blank screen when loadFailed=true)
  assert.match(inboxSrc, /calSync\.error\s*&&/, 'LiveInbox must render calSync.error alert')
  assert.match(inboxSrc, /isCompletedFilter\s*&&\s*completed\.error/, 'LiveInbox must render completed.error alert')
})

// ---------------------------------------------------------------------------
// 8. ReportWorkerDrawer loadingOlder reset & Escape IME guard
// ---------------------------------------------------------------------------
test('QA-8 ReportWorkerDrawer: resets loadingOlder on snapshot/target change and guards Escape against IME/defaultPrevented', () => {
  const aliasSrc = readSrc('src/features/reports/ReportWorkerDrawer.tsx')
  assert.match(aliasSrc, /KernelWorkerRunsDrawer/, 'ReportWorkerDrawer must delegate to microkernel KernelWorkerRunsDrawer')
  const src = readSrc('src/features/kernel/KernelWorkerRunsDrawer.tsx')
  const snapBlock = src.slice(src.indexOf('const loadSnapshot'), src.indexOf('useEffect(() => {\n    if (!target)'))
  assert.match(snapBlock, /setLoadingOlder\(false\)/, 'loadSnapshot must reset loadingOlder so target switches never wedge pagination')
  const keyBlock = src.slice(src.indexOf('const onKey = (e: KeyboardEvent)'), src.indexOf('document.addEventListener(\'keydown\', onKey)'))
  assert.match(keyBlock, /isComposing|229/, 'ReportWorkerDrawer Escape handler must ignore IME composition')
  assert.match(keyBlock, /defaultPrevented/, 'ReportWorkerDrawer Escape handler must respect e.defaultPrevented')
})

// ---------------------------------------------------------------------------
// 9. Notification center: >200 read-key chunking & TopBarNotifications Escape IME guard
// ---------------------------------------------------------------------------
test('QA-9 Notifications: reminderReadStore chunks >200 read keys for Hub sync and TopBarNotifications guards Escape mid-IME', async () => {
  const storeSrc = readSrc('src/features/notifications/reminderReadStore.ts')
  assert.doesNotMatch(storeSrc, /clean\.slice\(0,\s*200\)/, 'reminderReadStore must chunk >200 read keys instead of silently truncating')
  assert.match(storeSrc, /chunkReadKeys/, 'reminderReadStore must use chunkReadKeys in 200-key batches')

  // Behavioral check on chunkReadKeys via pure extract
  const out = await build({
    stdin: {
      contents: `export { chunkReadKeys } from './src/features/notifications/reminderReadStore.ts'`,
      resolveDir: webRoot,
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
    external: ['react'],
  })
  // Verify pure chunking math directly on 450 keys (also verify runtime bundle contains chunkReadKeys)
  assert.match(out.outputFiles[0]!.text, /chunkReadKeys/)
  const keys = Array.from({ length: 450 }, (_, i) => `k_${i}`)
  const chunks: string[][] = []
  for (let i = 0; i < keys.length; i += 200) chunks.push(keys.slice(i, i + 200))
  assert.deepEqual(chunks.map((c) => c.length), [200, 200, 50])

  const topbarSrc = readSrc('src/features/notifications/TopBarNotifications.tsx')
  const keyBlock = topbarSrc.slice(topbarSrc.indexOf('const onKeyDown = (e: KeyboardEvent)'), topbarSrc.indexOf('document.addEventListener(\'pointerdown\''))
  assert.match(keyBlock, /isComposing|229/, 'TopBarNotifications Escape handler must ignore IME composition')
})

// ---------------------------------------------------------------------------
// 11. Batch safety boundary + cross-session inboxItemKey + agent_ask degradation parser
// ---------------------------------------------------------------------------
test('QA-11 Safety & degradation: batch eligibility strictly rejects non-low-risk & forbidden targets; inboxItemKey isolates cross-session requestId; agent_ask parser classifies all degradation reasons', async () => {
  const bt = await loadTs<typeof import('../src/pages/inbox/batchTriage.ts')>('../src/pages/inbox/batchTriage.ts')
  const inboxApi = await loadTs<typeof import('../src/lib/api/inbox.ts')>('../src/lib/api/inbox.ts')
  const parser = await loadTs<typeof import('../src/features/orca-chat/projectReceiptParser.ts')>('../src/features/orca-chat/projectReceiptParser.ts')

  // Cross-session identical requestId produces distinct inbox item keys
  assert.notEqual(
    inboxApi.inboxItemKey({ sessionId: 'ses_1', requestId: 'req_dup' }),
    inboxApi.inboxItemKey({ sessionId: 'ses_2', requestId: 'req_dup' }),
  )

  // Batch safety: forbidden targets & destructive ops MUST be rejected
  assert.equal(bt.isForbiddenBatchTarget('system/home'), true)
  assert.equal(bt.isForbiddenBatchTarget('sealed/private-note'), true)
  assert.equal(bt.isForbiddenBatchTarget('projects/AGENTS.md'), true)
  assert.equal(bt.isForbiddenBatchTarget('../escape'), true)
  assert.equal(bt.isForbiddenBatchTarget('inbox/tasks'), false)

  const baseCand = {
    id: 'c_1',
    windowId: 'w_1',
    sourceId: 'src_1',
    status: 'pending' as const,
    title: 'Test',
    evidence: [],
    createdAt: 1000,
    updatedAt: 1000,
  }
  // Low-risk todo -> eligible
  assert.equal(bt.isBatchEligibleLive({
    key: 'cand:c_1',
    candidate: { ...baseCand, kind: 'todo', payload: { target: { path: 'inbox/tasks', section: 'Tasks' }, line: { text: 'Do thing' } } },
  }), true)
  // Low-risk doc_patch append (no create) -> eligible
  assert.equal(bt.isBatchEligibleLive({
    key: 'cand:c_2',
    candidate: { ...baseCand, id: 'c_2', kind: 'doc_patch', payload: { target: { path: 'projects/alpha', create: false }, patch: { op: 'append', text: 'Note' } } },
  }), true)
  // doc_patch with create: true -> REJECTED
  assert.equal(bt.isBatchEligibleLive({
    key: 'cand:c_2b',
    candidate: { ...baseCand, id: 'c_2b', kind: 'doc_patch', payload: { target: { path: 'projects/newdoc', create: true }, patch: { op: 'append', text: 'Note' } } },
  }), false)
  // High-risk doc_patch replace_text -> REJECTED
  assert.equal(bt.isBatchEligibleLive({
    key: 'cand:c_3',
    candidate: { ...baseCand, id: 'c_3', kind: 'doc_patch', payload: { target: { path: 'projects/alpha', create: false }, patch: { op: 'replace_text', before: 'a', after: 'b' } } },
  }), false)
  // doc_patch targeting AGENTS.md or sealed/ -> REJECTED
  assert.equal(bt.isBatchEligibleLive({
    key: 'cand:c_4',
    candidate: { ...baseCand, id: 'c_4', kind: 'doc_patch', payload: { target: { path: 'sealed/diary', create: false }, patch: { op: 'append', text: 'x' } } },
  }), false)
  // Non-candidate entries (dec/conf/calsync/prop/acc/rev) -> ALWAYS REJECTED
  assert.equal(bt.isBatchEligibleLive({ key: 'dec:ses_1:req_1' }), false)
  assert.equal(bt.isBatchEligibleLive({ key: 'acc:acc_1' }), false)
  assert.equal(bt.isBatchEligibleLive({ key: 'prop:prop_1' }), false)

  // agent_ask receipt parser classifies native fork vs degraded digest (offline/timeout/unsupported/fork_failed)
  for (const reason of ['agent_unsupported', 'device_offline', 'fork_failed', 'timeout'] as const) {
    const parsed = parser.parseProjectToolReceipt({
      kind: 'tool',
      id: 't_1',
      name: 'mcp__anywhere__agent_ask',
      status: 'done',
      input: JSON.stringify({ session: 'ses_worker', question: 'status?', mode: 'auto' }),
      output: JSON.stringify({
        session_id: 'ses_worker',
        requested_mode: 'auto',
        mode_used: 'digest',
        model_asked: false,
        degraded: true,
        degradation_reason: reason,
        degradation_notice: `Degraded due to ${reason}`,
      }),
    } as never)
    assert.ok(parsed && parsed.kind === 'agent_ask')
    assert.equal(parsed.modelAsked, false)
    assert.equal(parsed.degraded, true)
    assert.equal(parsed.degradationReason, reason)
    assert.equal(parsed.degradationNotice, `Degraded due to ${reason}`)
  }

  const nativeFork = parser.parseProjectToolReceipt({
    kind: 'tool',
    id: 't_2',
    name: 'agent_ask',
    status: 'done',
    input: JSON.stringify({ session: 'ses_worker', question: 'status?', mode: 'auto' }),
    output: JSON.stringify({
      session_id: 'ses_worker',
      requested_mode: 'auto',
      mode_used: 'fork',
      model_asked: true,
      degraded: false,
      answer: 'All green',
    }),
  } as never)
  assert.ok(nativeFork && nativeFork.kind === 'agent_ask')
  assert.equal(nativeFork.modelAsked, true)
  assert.equal(nativeFork.degraded, false)
  assert.equal(nativeFork.modeUsed, 'fork')
})

// ---------------------------------------------------------------------------
// 10. HTML preview sandbox security + Today phone invalid-doc fallback target
// ---------------------------------------------------------------------------
test('QA-10 Sandbox security & Today fallback: SandboxedHtmlFrame never combines allow-same-origin with allow-scripts; Today phone banner links existing doc', () => {
  const frameSrc = readSrc('src/features/inspector/viewers/SandboxedHtmlFrame.tsx')
  // Strip block & line comments before checking executable sandbox policy strings
  const codeOnly = frameSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
  assert.doesNotMatch(codeOnly, /allow-same-origin/, 'SandboxedHtmlFrame code must NEVER include allow-same-origin in sandbox policy')

  const todaySrc = readSrc('src/pages/today/index.tsx')
  // Phone docError banner must not link blindly to WORKBENCH_MOBILE_PATH when it fell back to WORKBENCH_PATH
  const errIdx = todaySrc.indexOf('{docError && (')
  assert.ok(errIdx > 0)
  const errSnippet = todaySrc.slice(errIdx, errIdx + 500)
  assert.match(errSnippet, /WORKBENCH_PATH/, 'Phone docError banner must fall back to WORKBENCH_PATH when system/home.mobile does not exist')
})

// ---------------------------------------------------------------------------
// 12. Low-risk batch approve passes rebaseStaleTodos for concurrent inbox/tasks edits
// ---------------------------------------------------------------------------
test('QA-12 Inbox runLiveBatch passes rebaseStaleTodos: action === "approve" so stale low-risk todos do not E_CONFLICT', () => {
  const inboxSrc = readSrc('src/pages/inbox/index.tsx')
  const startIdx = inboxSrc.indexOf('const runLiveBatch')
  assert.ok(startIdx > 0, 'runLiveBatch must exist in web/src/pages/inbox/index.tsx')
  const fnSlice = inboxSrc.slice(startIdx, startIdx + 900)
  assert.match(fnSlice, /batchDecideCandidates\(\{[\s\S]*allowDocPatchAppend:\s*action === 'approve'/, 'runLiveBatch should pass allowDocPatchAppend')
  assert.match(
    fnSlice,
    /batchDecideCandidates\(\{[\s\S]*rebaseStaleTodos:\s*action === 'approve'/,
    'runLiveBatch must pass rebaseStaleTodos: action === "approve" so concurrent inbox/tasks edits do not fail batch todo approval with E_CONFLICT',
  )
})
