import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { build } from 'esbuild'
import enCommon from '../src/i18n/en/common.ts'
import zhCommon from '../src/i18n/zh/common.ts'
import enInbox from '../src/i18n/en/inbox.ts'
import zhInbox from '../src/i18n/zh/inbox.ts'
import enToday from '../src/i18n/en/today.ts'
import zhToday from '../src/i18n/zh/today.ts'

const here = dirname(fileURLToPath(import.meta.url))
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

const makeT = (dict: Record<string, string>) => (k: string, p?: Record<string, string | number>) => {
  let s = dict[k] ?? k
  if (p) for (const [pk, pv] of Object.entries(p)) s = s.split(`{${pk}}`).join(String(pv))
  return s
}

test('iter6 i18n: common, inbox, and today keys are symmetric across en and zh', () => {
  assert.deepEqual(Object.keys(enCommon).sort(), Object.keys(zhCommon).sort())
  assert.deepEqual(Object.keys(enInbox).sort(), Object.keys(zhInbox).sort())
  assert.deepEqual(Object.keys(enToday).sort(), Object.keys(zhToday).sort())
})

test('iter6 Cmd+K: IME composition guard blocks premature Enter / Cmd+K', async () => {
  const cmd = await loadTs<typeof import('../src/features/command/commandModel.ts')>('../src/features/command/commandModel.ts')
  assert.equal(cmd.isImeComposing({ isComposing: true, keyCode: 13 }), true)
  assert.equal(cmd.isImeComposing({ nativeEvent: { isComposing: true }, keyCode: 13 }), true)
  assert.equal(cmd.isImeComposing({ isComposing: false, keyCode: 229 }), true)
  assert.equal(cmd.isImeComposing({ isComposing: false, nativeEvent: { isComposing: false }, keyCode: 13 }), false)
})

test('iter6 Cmd+K: privacy !== normal masks lastPreview & cwd in local + remote results and ranks 日历 first', async () => {
  const cmd = await loadTs<typeof import('../src/features/command/commandModel.ts')>('../src/features/command/commandModel.ts')
  const t = makeT({ ...zhCommon, ...zhInbox })

  const sessions = [
    {
      id: 'se_priv',
      agentId: 'ag_1',
      title: 'Private Thread',
      cwd: '/secret/salary-folder',
      state: 'idle' as const,
      startedBy: 'you' as const,
      writes: false,
      lastAt: '2026-11-28T10:00:00Z',
      privacy: 'private' as const,
      lastPreview: 'TOP_SECRET_PAYROLL_TOKEN',
    },
    {
      id: 'se_pub',
      agentId: 'ag_1',
      title: 'Public Thread',
      cwd: '/work/docs',
      state: 'idle' as const,
      startedBy: 'you' as const,
      writes: false,
      lastAt: '2026-11-28T11:00:00Z',
      privacy: 'normal' as const,
      lastPreview: 'Discussed quarterly OKRs',
    },
  ]

  // Querying the private preview string must NOT match or leak the private session
  const secretSearch = cmd.buildCommandItems({
    query: 'TOP_SECRET_PAYROLL_TOKEN',
    lang: 'zh',
    t,
    live: false,
    docs: [],
    documentBodies: {},
    sessions,
    agents: [{ id: 'ag_1', name: 'Claude', role: 'cli', kind: 'cli', deviceId: 'dev_1', state: 'idle', model: 'sonnet', tokensToday: 0, docScope: { read: '*', write: '*' } }],
    todos: [],
    events: [],
    sources: [],
    resolvedTheme: 'light',
  })
  assert.equal(secretSearch.items.some((x) => x.id === 'session:se_priv'), false)

  // Querying by title returns the private session, with preview masked
  const titleSearch = cmd.buildCommandItems({
    query: 'Private Thread',
    lang: 'zh',
    t,
    live: false,
    docs: [],
    documentBodies: {},
    sessions,
    agents: [{ id: 'ag_1', name: 'Claude', role: 'cli', kind: 'cli', deviceId: 'dev_1', state: 'idle', model: 'sonnet', tokensToday: 0, docScope: { read: '*', write: '*' } }],
    todos: [],
    events: [],
    sources: [],
    resolvedTheme: 'light',
  })
  const privItem = titleSearch.items.find((x) => x.id === 'session:se_priv')
  assert.ok(privItem)
  assert.ok(!privItem.subtitle?.includes('TOP_SECRET_PAYROLL_TOKEN'))
  assert.ok(!privItem.subtitle?.includes('/secret/salary-folder'))
  assert.ok(privItem.subtitle?.includes('隐私会话'))

  // parseGlobalSearchResponse also strips leaked preview/snippet if privacy !== normal and links sources to 'sources'
  const parsed = cmd.parseGlobalSearchResponse({
    query: 'q',
    docsMode: 'hybrid',
    docs: [{ path: 'sealed/keys', title: 'Keys', type: 'note', zone: 'sealed', revision: 1, lang: 'en', snippet: 'SHOULD_NOT_APPEAR', score: 1, updatedAt: 1 }],
    sessions: [
      { id: 'se_s', agentId: 'ag_1', deviceId: null, title: 'Sens', state: 'archived', privacy: 'sensitive', lastAt: 1, lastPreview: 'LEAK', snippet: 'LEAK_SNIP', matchField: 'preview' },
    ],
    tasks: [],
    todos: [],
    events: [],
    sources: [{ id: 'src_1', name: 'Feishu', kind: 'feishu', provider: 'feishu_oauth', state: 'error' }],
  })
  assert.equal(parsed.docs[0]!.snippet, '')
  assert.equal(parsed.docs[0]!.sealed, true)
  assert.equal(parsed.sessions[0]!.lastPreview, undefined)
  assert.equal(parsed.sessions[0]!.snippet, undefined)

  // '日历' ranks nav:calendar #1 in CommandPalette so Enter navigates to #/calendar
  const calSearch = cmd.buildCommandItems({
    query: '日历',
    lang: 'zh',
    t,
    live: true,
    docs: [],
    documentBodies: {},
    sessions: [],
    agents: [],
    todos: [],
    events: [],
    sources: [{ id: 'src_cal', name: '日历信源', kind: 'feishu', state: 'ok', last: '', perDay: 0, screening: false }],
    resolvedTheme: 'light',
    remote: parsed,
  })
  assert.equal(calSearch.items[0]?.id, 'nav:calendar')
  const srcHit = calSearch.items.find((x) => x.group === 'source')
  assert.equal(srcHit?.exec.kind, 'nav')
  if (srcHit?.exec.kind === 'nav') assert.equal(srcHit.exec.page, 'sources')
})

test('iter6 Batch Triage: strict safety gate allows only low-risk pending todo/doc_patch(append) and excludes high-risk entries', async () => {
  const bt = await loadTs<typeof import('../src/pages/inbox/batchTriage.ts')>('../src/pages/inbox/batchTriage.ts')

  const safeTodo = {
    id: 'c_todo',
    sourceId: 'src_1',
    kind: 'todo' as const,
    title: 'Add todo',
    confidence: 0.9,
    evidence: [],
    payload: { target: { path: 'inbox/tasks', section: '待办', base_revision: 1 }, line: { text: 'Do thing' }, why: 'w' },
    status: 'pending' as const,
    createdAt: 1,
  }
  const safeAppend = {
    id: 'c_app',
    sourceId: 'src_1',
    kind: 'doc_patch' as const,
    title: 'Append note',
    confidence: 0.9,
    evidence: [],
    payload: { target: { path: 'projects/a', section: 'Notes', base_revision: 1, create: false }, patch: { op: 'append', text: '- note' }, why: 'w' },
    status: 'pending' as const,
    createdAt: 1,
  }
  const unsafeReplace = {
    ...safeAppend,
    id: 'c_rep',
    payload: { target: { path: 'projects/a', section: 'Notes', base_revision: 1, create: false }, patch: { op: 'replace_text', find: 'a', text: 'b' }, why: 'w' },
  }
  const unsafeCreate = {
    ...safeAppend,
    id: 'c_cre',
    payload: { target: { path: 'projects/new', section: 'Notes', base_revision: 0, create: true }, patch: { op: 'append', text: 'x' }, why: 'w' },
  }
  const unsafeNeedsReview = { ...safeTodo, id: 'c_nr', status: 'needs_review' as const }
  const unsafeTask = { ...safeTodo, id: 'c_tsk', kind: 'task' as const }
  const unsafeSystem = {
    ...safeAppend,
    id: 'c_sys',
    payload: { target: { path: 'system/home', section: 'main', base_revision: 1, create: false }, patch: { op: 'append', text: 'x' }, why: 'w' },
  }
  const unsafeAgentsMd = {
    ...safeAppend,
    id: 'c_ag',
    payload: { target: { path: 'projects/AGENTS.md', section: 'Rules', base_revision: 1, create: false }, patch: { op: 'append', text: 'x' }, why: 'w' },
  }
  const unsafeModuleNoExt = {
    ...safeAppend,
    id: 'c_mod_noext',
    payload: { target: { path: 'projects/_module', section: 'Note', base_revision: 1, create: false }, patch: { op: 'append', text: 'x' }, why: 'w' },
  }
  const unsafeAgentsNoExt = {
    ...safeAppend,
    id: 'c_ag_noext',
    payload: { target: { path: './projects/AGENTS', section: 'Rules', base_revision: 1, create: false }, patch: { op: 'append', text: 'x' }, why: 'w' },
  }
  const unsafeSealed = {
    ...safeAppend,
    id: 'c_seal',
    payload: { target: { path: 'sealed/secrets', section: 'Keys', base_revision: 1, create: false }, patch: { op: 'append', text: 'x' }, why: 'w' },
  }

  assert.equal(bt.isBatchEligibleLive({ key: 'cand:c_todo', candidate: safeTodo }), true)
  assert.equal(bt.isBatchEligibleLive({ key: 'cand:c_app', candidate: safeAppend }), true)
  assert.equal(bt.isBatchEligibleLive({ key: 'cand:c_rep', candidate: unsafeReplace }), false)
  assert.equal(bt.isBatchEligibleLive({ key: 'cand:c_cre', candidate: unsafeCreate }), false)
  assert.equal(bt.isBatchEligibleLive({ key: 'cand:c_nr', candidate: unsafeNeedsReview }), false)
  assert.equal(bt.isBatchEligibleLive({ key: 'cand:c_tsk', candidate: unsafeTask }), false)
  assert.equal(bt.isBatchEligibleLive({ key: 'cand:c_sys', candidate: unsafeSystem }), false)
  assert.equal(bt.isBatchEligibleLive({ key: 'cand:c_ag', candidate: unsafeAgentsMd }), false)
  assert.equal(bt.isBatchEligibleLive({ key: 'cand:c_mod_noext', candidate: unsafeModuleNoExt }), false)
  assert.equal(bt.isBatchEligibleLive({ key: 'cand:c_ag_noext', candidate: unsafeAgentsNoExt }), false)
  assert.equal(bt.isBatchEligibleLive({ key: 'cand:c_seal', candidate: unsafeSealed }), false)
  assert.equal(bt.isForbiddenBatchTarget('projects/_module'), true)
  assert.equal(bt.isForbiddenBatchTarget('_module'), true)
  assert.equal(bt.isForbiddenBatchTarget('./projects/_Module/'), true)
  assert.equal(bt.isForbiddenBatchTarget('agents'), true)
  assert.equal(bt.isForbiddenBatchTarget('/Sealed/secret'), true)
  assert.equal(bt.isForbiddenBatchTarget('./System/home'), true)

  // Non-candidate entry keys must NEVER be batch-eligible or safe-keyboard-approved
  assert.equal(bt.isBatchEligibleLive({ key: 'dec:se_1:rq_1' }), false)
  assert.equal(bt.isBatchEligibleLive({ key: 'conf:sc_1' }), false)
  assert.equal(bt.isBatchEligibleLive({ key: 'calsync:cc_1' }), false)
  assert.equal(bt.isBatchEligibleLive({ key: 'prop:pr_1' }), false)
  assert.equal(bt.isSafeKeyboardApproveLive({ key: 'conf:sc_1' }), false)
  assert.equal(bt.isSafeKeyboardApproveLive({ key: 'cand:c_todo', candidate: safeTodo }), true)

  // Demo mode checks
  const baseDemo = { id: 'in_1', kind: 'suggestion' as const, urgency: 'pending' as const, title: 'T', why: 'W', impact: [], external: false, reversible: true, confidence: 'sure' as const, source: { source: 's', at: '', quote: '' }, createdAt: '', agentId: 'a' }
  assert.equal(bt.isBatchEligibleDemo(baseDemo), true)
  assert.equal(bt.isBatchEligibleDemo({ ...baseDemo, external: true }), false)
  assert.equal(bt.isBatchEligibleDemo({ ...baseDemo, reversible: false }), false)
  assert.equal(bt.isBatchEligibleDemo({ ...baseDemo, kind: 'question' }), false)
  assert.equal(bt.isBatchEligibleDemo({ ...baseDemo, kind: 'conflict' }), false)

  // Reverse undo order
  const order: string[] = []
  const rv = await bt.revertChangesetsReverse(['cs_1', 'cs_2', 'cs_3'], async (id) => {
    order.push(id)
    return id === 'cs_2' ? { ok: false, code: 'E_CONFLICT' } : { ok: true }
  })
  assert.deepEqual(order, ['cs_3', 'cs_2', 'cs_1'])
  assert.equal(rv.reverted, 2)
  assert.deepEqual(rv.failed, ['cs_2'])
})

test('iter6 Weekly Digest: parses response and computes silent sources honestly in live and demo modes', async () => {
  const wd = await loadTs<typeof import('../src/lib/api/weeklyDigest.ts')>('../src/lib/api/weeklyDigest.ts')

  const parsed = wd.parseWeeklyDigest({
    windowDays: 7,
    silentThresholdHours: 72,
    timezone: 'Asia/Shanghai',
    periodKey: '2026-W48',
    fromAt: 1000,
    toAt: 2000,
    summary: { docsTouched: 3, candidatesApplied: 5, tasksDone: 2, calendarSyncedAccounts: 1 },
    recentHighlights: [
      { changesetId: 'cs_10', session: 'extract', source: 'extract', description: 'Added todo', paths: ['inbox/tasks'], createdAt: 1500, undoable: true },
    ],
    silentSources: [
      { entityKind: 'information_source', id: 'src_rss', name: 'arXiv', provider: 'rss', kind: 'protocol', reason: 'error', state: 'error', lastActivityAt: 1000, daysSilent: 4, errorCode: 'E_TIMEOUT', errorMessage: 'timeout' },
      { entityKind: 'calendar_sync', id: 'cal_1', name: 'Feishu Cal', provider: 'feishu', kind: 'feishu', reason: 'auth_required', state: 'auth_required', lastActivityAt: null, daysSilent: null, errorCode: 'E_AUTH', errorMessage: 'reauth' },
    ],
    weeklyReviewDoc: { path: 'journal/2026/2026-W48', exists: true, revision: 2, updatedAt: 1800 },
    latestReport: null,
  })
  assert.equal(parsed.summary.docsTouched, 3)
  assert.equal(parsed.recentHighlights[0]?.changesetId, 'cs_10')
  assert.equal(wd.computeSilentSources({ live: true, digest: parsed }).length, 2)

  // Healthy live digest -> 0 silent sources
  const healthy = wd.parseWeeklyDigest({ windowDays: 7, summary: {}, recentHighlights: [], silentSources: [] })
  assert.deepEqual(wd.computeSilentSources({ live: true, digest: healthy }), [])

  // Demo mode silent sources
  const demoSilent = wd.computeSilentSources({
    live: false,
    nowMs: Date.parse('2026-11-18T09:20:00Z'),
    demoSources: [
      { id: 'so_1', name: 'OK Source', kind: 'bridge', state: 'ok', last: '2026-11-18T09:00:00Z', perDay: 10, screening: true },
      { id: 'so_2', name: 'Quiet Source', kind: 'manual', state: 'quiet', last: '2026-11-15T09:00:00Z', perDay: 0, note: 'quiet', screening: true },
      { id: 'so_3', name: 'Error Source', kind: 'protocol', state: 'error', last: '2026-11-18T04:00:00Z', perDay: 0, note: 'timeout', screening: true },
    ],
  })
  assert.deepEqual(demoSilent.map((x) => [x.id, x.reason]), [['so_2', 'stale'], ['so_3', 'error']])
})
