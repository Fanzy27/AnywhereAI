/**
 * Iteration 6 Stress-Reducers:
 * - Global Cross-Entity Search (`GET /api/v1/search/global`)
 * - Inbox Batch Triage (`POST /api/v1/candidates/batch-decide`) + `forbiddenTarget()` / `agent_access` hardening
 * - Weekly Digest & Silent Source Alert (`GET /api/v1/digest/weekly`, `POST /api/v1/digest/weekly/export`)
 * - Ops Release Tarball Permission Fix (`ops/build-release.mjs` & `ops/build-runtime-update.mjs`)
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { makeEnv, deviceInfo, stopShared, type Env } from './helpers.ts'
import { commit } from '../src/docs/commit.ts'
import { getDoc } from '../src/docs/query.ts'
import { forbiddenTarget } from '../src/extract/policy.ts'
import { SourcesService } from '../src/sources/service.ts'

const execFileAsync = promisify(execFile)

let env: Env
let temp: string
let svc: SourcesService
let clientReadToken: string
let clientWriteToken: string
let deviceToken: string
let deviceId: string
let agentScopeToken: string

const NOW = Date.now()
const DAY = new Date(NOW).toISOString().slice(0, 10)
const MONITORING = {
  mode: 'selected' as const,
  targets: [{ id: 'wechat:group:g1', kind: 'group' as const, label: '项目群', enabled: true }],
}

async function issuePairedToken(opts: { role: 'device' | 'client'; scope?: 'read' | 'write' | 'full'; agent?: boolean }): Promise<{ deviceId: string; token: string }> {
  const code = await env.auth.createPairingCode({ kind: 'admin' }, opts)
  const paired = await env.auth.pair(
    {
      protocolVersions: ['1.0'],
      pairingCode: code.pairingCode,
      device: deviceInfo(`iter6-${opts.role}-${opts.scope ?? 'def'}-${opts.agent ? 'ag' : 'hum'}`),
      client: { kind: 'web', version: '1.0' },
    },
    '127.0.0.1',
  )
  return { deviceId: paired.deviceId, token: paired.deviceToken }
}

before(async () => {
  temp = await mkdtemp(join(tmpdir(), 'aa-iter6-'))
  env = await makeEnv({ AA_DATA_DIR: join(temp, 'data'), AA_EXTRACT_SCREEN: 'false' })
  svc = new SourcesService(env.db)
  clientReadToken = (await issuePairedToken({ role: 'client', scope: 'read' })).token
  clientWriteToken = (await issuePairedToken({ role: 'client', scope: 'write' })).token
  const devPair = await issuePairedToken({ role: 'device', scope: 'write' })
  deviceToken = devPair.token
  deviceId = devPair.deviceId
  agentScopeToken = (await issuePairedToken({ role: 'client', scope: 'read', agent: true })).token

  // Seed baseline docs
  const seed = await commit(
    {
      session: 'ui',
      lang: 'zh',
      source: 'human',
      description: 'iter6 seed docs',
      writes: [
        {
          path: 'inbox/tasks',
          base_revision: 0,
          body: `---\ntype: tasks\ncreated: ${DAY}\n---\n# 待办\n\n## 待办\n- [ ] Alpha baseline todo @prio(high)\n`,
        },
        {
          path: 'knowledge/alpha-notes',
          base_revision: 0,
          body: `---\ntype: note\ncreated: ${DAY}\nsummary: Alpha architecture notes\n---\n# Alpha Notes\n\n## 核心结论\nAlpha search anchor for global search.\n\n## 展开\nDetails here.\n`,
        },
        {
          path: 'calendar/2026-11',
          base_revision: 0,
          body: `---\ntype: calendar\ncreated: ${DAY}\n---\n# 2026-11 日程\n\n- 2026-11-29 14:00-15:00 Alpha sync meeting @loc(Room-A)\n`,
        },
        {
          path: 'sealed/secret-diary',
          base_revision: 0,
          body: `---\ntype: note\ncreated: ${DAY}\nzone: sealed\n---\n# Sealed Alpha Diary\n\n## 核心结论\nSuper secret sealed_alpha_body_phrase.\n\n- [ ] Sealed secret todo Alpha\n- 2026-11-29 16:00-17:00 Sealed event Alpha <!-- event:ev_sealed_1 status=confirmed by=human -->\n`,
        },
        {
          path: 'knowledge/none-access-doc',
          base_revision: 0,
          body: `---\ntype: note\ncreated: ${DAY}\n---\n# Hidden None Access Alpha\n\n## 核心结论\nHidden none_access_alpha_phrase.\n\n- [ ] Hidden none access todo Alpha\n`,
        },
        {
          path: 'knowledge/read-only-doc',
          base_revision: 0,
          body: `---\ntype: note\ncreated: ${DAY}\n---\n# Read Only Doc\n\n## 核心结论\nInitial body.\n`,
        },
        {
          path: 'projects/_module',
          base_revision: 0,
          body: `---\ntype: note\ncreated: ${DAY}\n---\n# Note\n`,
        },
      ],
    },
    { db: env.db, log: env.hub.log },
  )
  assert.equal(seed.ok, true, JSON.stringify(seed))

  await env.db.query(`UPDATE documents SET agent_access='none' WHERE path='knowledge/none-access-doc'`)
  await env.db.query(`UPDATE documents SET agent_access='read' WHERE path='knowledge/read-only-doc'`)
})

after(async () => {
  await env.close()
  await stopShared()
  if (temp) await rm(temp, { recursive: true, force: true })
})

test('Global Search: backward compat /api/v1/search, auth 403, sealed & privacy isolation, archived & tasks', async () => {
  // 1. Backward compatibility on /api/v1/search
  const legacyOk = await env.http('GET', '/api/v1/search', { query: { q: 'Alpha' }, token: clientReadToken })
  assert.equal(legacyOk.status, 200)
  assert.ok(Array.isArray(legacyOk.body.hits))
  assert.ok(legacyOk.body.hits.some((h: { path: string }) => h.path === 'knowledge/alpha-notes'))

  const legacyMissing = await env.http('GET', '/api/v1/search', { token: clientReadToken })
  assert.equal(legacyMissing.status, 400)

  // 2. Auth guards on /api/v1/search/global
  const devRes = await env.http('GET', '/api/v1/search/global', { query: { q: 'Alpha' }, token: deviceToken })
  assert.equal(devRes.status, 403)
  assert.equal(devRes.body.error?.code, 'E_FORBIDDEN')

  const agRes = await env.http('GET', '/api/v1/search/global', { query: { q: 'Alpha' }, token: agentScopeToken })
  assert.equal(agRes.status, 403)
  assert.equal(agRes.body.error?.code, 'E_FORBIDDEN')

  // Seed sessions: normal archived, normal active with secret token, private, sensitive, worker, monitor
  const sessBase = NOW - 3600_000
  await env.db.query(
    `INSERT INTO sessions(id, agent_id, device_id, title, cwd, state, started_by, writes, privacy, kind, worker, created_at, last_at, last_preview)
     VALUES
       ('ses_norm_arch', 'claude-code', $3, 'Alpha Archived Session', '/tmp/alpha-work', 'archived', 'you', false, 'normal', 'normal', false, $1, $2, 'Resolved Alpha bug with sk-secret1234567890abcdef'),
       ('ses_priv_hidden', 'claude-code', $3, 'Personal Journal', '/tmp/private-alpha-cwd', 'idle', 'you', false, 'private', 'normal', false, $1, $2, 'private_alpha_preview_secret'),
       ('ses_priv_title', 'claude-code', $3, 'Alpha Private Title', '/tmp/secret-cwd', 'idle', 'you', false, 'sensitive', 'normal', false, $1, $2, 'sensitive_should_never_leak'),
       ('ses_worker_skip', 'ag_monitor', $3, 'Alpha Worker Window', '/tmp/w', 'idle', 'chief', false, 'normal', 'normal', true, $1, $2, 'Alpha worker preview')`,
    [sessBase, sessBase + 1000, deviceId],
  )
  await env.db.query(
    `INSERT INTO session_digest_head(session_id, agent_id, privacy, turn_count, last_turn_at, digest_state)
     VALUES ('ses_priv_hidden', 'claude-code', 'private', 1, $1, 'fresh'),
            ('ses_norm_arch', 'claude-code', 'normal', 1, $1, 'fresh')`,
    [sessBase + 1000],
  )
  await env.db.query(
    `INSERT INTO session_digest_entry(session_id, turn, query_summary, reply_summary, reply_text, outcome, started_at, ended_at, redacted)
     VALUES ('ses_priv_hidden', 1, 'Alpha private digest query', 'Alpha private digest reply', 'Alpha private digest full', 'done', $1, $2, true)`,
    [sessBase, sessBase + 500],
  )

  // Seed platform task & information source
  await env.db.query(
    `INSERT INTO tasks(id, title, goal, state, agent_id, device_id, result, created_by, started_at, updated_at)
     VALUES ('tsk_alpha_1', 'Alpha Task Title', 'Run Alpha check with token=supersecret1234', 'done', 'claude-code', $3, 'Alpha done ok', 'chief', $1, $2)`,
    [sessBase, sessBase + 1000, deviceId],
  )
  await svc.create({ kind: 'wechat', name: 'Alpha WeChat Source', cloudAnalysis: false, monitoring: MONITORING })

  // 3. Default global search (includeSealed=false, includeArchived=true)
  const g1 = await env.http('GET', '/api/v1/search/global', { query: { q: 'Alpha' }, token: clientReadToken })
  assert.equal(g1.status, 200)
  assert.equal(g1.body.query, 'Alpha')

  // Docs: excludes sealed/ and agent_access='none'
  const docPaths = g1.body.docs.map((d: { path: string }) => d.path)
  assert.ok(docPaths.includes('knowledge/alpha-notes'))
  assert.equal(docPaths.includes('sealed/secret-diary'), false)
  assert.equal(docPaths.includes('knowledge/none-access-doc'), false)

  // Sessions: archived normal included, worker/monitor excluded, private hidden (only preview/digest matched), private title matched WITHOUT preview/snippet
  const sessIds = g1.body.sessions.map((s: { id: string }) => s.id)
  assert.ok(sessIds.includes('ses_norm_arch'))
  assert.equal(sessIds.includes('ses_priv_hidden'), false, 'private session must NOT match preview/cwd/digest')
  assert.equal(sessIds.includes('ses_worker_skip'), false, 'worker/monitor session must be excluded')
  const privTitleHit = g1.body.sessions.find((s: { id: string }) => s.id === 'ses_priv_title')
  assert.ok(privTitleHit, 'private/sensitive session searchable by title')
  assert.equal(privTitleHit.lastPreview, undefined)
  assert.equal(privTitleHit.snippet, undefined)

  // Normal archived session scrubs secrets
  const normHit = g1.body.sessions.find((s: { id: string }) => s.id === 'ses_norm_arch')
  assert.ok(normHit.lastPreview && !normHit.lastPreview.includes('sk-secret1234567890abcdef'))

  // Tasks, todos, events, sources
  assert.ok(g1.body.tasks.some((t: { id: string }) => t.id === 'tsk_alpha_1'))
  assert.ok(g1.body.todos.some((t: { docPath: string; text: string }) => t.docPath === 'inbox/tasks' && t.text.includes('Alpha')))
  assert.equal(g1.body.todos.some((t: { docPath: string }) => t.docPath === 'sealed/secret-diary' || t.docPath === 'knowledge/none-access-doc'), false)
  assert.ok(g1.body.events.some((e: { docPath: string; title: string }) => e.docPath === 'calendar/2026-11' && e.title.includes('Alpha')))
  assert.equal(g1.body.events.some((e: { docPath: string }) => e.docPath === 'sealed/secret-diary'), false)
  assert.ok(g1.body.sources.some((s: { name: string }) => s.name === 'Alpha WeChat Source'))

  // 4. includeSealed=true: sealed/ & none-access docs appear ONLY as metadata with snippet === '' and sealed === true; todos/events STILL exclude them!
  const gSealed = await env.http('GET', '/api/v1/search/global', {
    query: { q: 'Alpha', includeSealed: 'true', includeArchived: 'false' },
    token: clientReadToken,
  })
  assert.equal(gSealed.status, 200)
  const sealedDoc = gSealed.body.docs.find((d: { path: string }) => d.path === 'sealed/secret-diary')
  assert.ok(sealedDoc)
  assert.equal(sealedDoc.snippet, '')
  assert.equal(sealedDoc.sealed, true)
  const noneDoc = gSealed.body.docs.find((d: { path: string }) => d.path === 'knowledge/none-access-doc')
  assert.ok(noneDoc)
  assert.equal(noneDoc.snippet, '')
  assert.equal(noneDoc.sealed, true)
  assert.equal(gSealed.body.todos.some((t: { docPath: string }) => t.docPath === 'sealed/secret-diary' || t.docPath === 'knowledge/none-access-doc'), false)
  assert.equal(gSealed.body.events.some((e: { docPath: string }) => e.docPath === 'sealed/secret-diary'), false)
  assert.equal(gSealed.body.sessions.some((s: { id: string }) => s.id === 'ses_norm_arch'), false, 'includeArchived=false excludes archived')
})

test('forbiddenTarget hardens sealed/, _module(.md), AGENTS(.md), and system/', () => {
  assert.ok(forbiddenTarget('AGENTS.md'))
  assert.ok(forbiddenTarget('projects/AGENTS.md'))
  assert.ok(forbiddenTarget('AGENTS'))
  assert.ok(forbiddenTarget('projects/agents'))
  assert.ok(forbiddenTarget('_module.md'))
  assert.ok(forbiddenTarget('projects/_module.md'))
  assert.ok(forbiddenTarget('_module'))
  assert.ok(forbiddenTarget('projects/_module'))
  assert.ok(forbiddenTarget('./projects/_Module/'))
  assert.ok(forbiddenTarget('sealed'))
  assert.ok(forbiddenTarget('sealed/secret-diary'))
  assert.ok(forbiddenTarget('/Sealed/secret'))
  assert.ok(forbiddenTarget('system'))
  assert.ok(forbiddenTarget('system/home'))
  assert.ok(forbiddenTarget('./System/home'))
  assert.equal(forbiddenTarget('inbox/tasks'), undefined)
  assert.equal(forbiddenTarget('knowledge/alpha-notes'), undefined)
})

test('Batch Triage: validation, auth, mixed-risk batch, intra-batch chaining + revert, allowDocPatchAppend, rebaseStaleTodos', async () => {
  const src = await svc.create({ kind: 'wechat', name: 'Batch Source', cloudAnalysis: false, monitoring: MONITORING })
  const tasksDoc = await getDoc(env.db, 'inbox/tasks')
  const notesDoc = await getDoc(env.db, 'knowledge/alpha-notes')
  const roDoc = await getDoc(env.db, 'knowledge/read-only-doc')
  const sealedDoc = await getDoc(env.db, 'sealed/secret-diary')
  assert.ok(tasksDoc && notesDoc && roDoc && sealedDoc)

  const insertCand = async (id: string, kind: 'todo' | 'doc_patch' | 'task', title: string, payload: unknown, status = 'pending') => {
    await env.db.query(
      `INSERT INTO candidates(id, source_id, kind, title, payload, confidence, evidence, status, created_at)
       VALUES ($1,$2,$3,$4,$5::jsonb,0.9,'[{"sourceId":"src","externalId":"e1","quote":"q"}]'::jsonb,$6,$7)`,
      [id, src.source.id, kind, title, JSON.stringify(payload), status, NOW],
    )
  }

  const todoPayload = (text: string, path = 'inbox/tasks', baseRev = tasksDoc.revision) => ({
    kind: 'todo',
    title: text,
    confidence: 0.9,
    evidence: [{ sourceId: src.source.id, externalId: 'e1', quote: 'q' }],
    target: { path, section: '## 待办', base_revision: baseRev },
    line: { text },
    why: '',
  })

  // 3 valid todos all pinned to initial tasksDoc.revision
  await insertCand('cand_t1', 'todo', 'Todo 1', todoPayload('Batch Todo 1'))
  await insertCand('cand_t2', 'todo', 'Todo 2', todoPayload('Batch Todo 2'))
  await insertCand('cand_t3', 'todo', 'Todo 3', todoPayload('Batch Todo 3'))
  // 1 task candidate (forbidden)
  await insertCand('cand_task', 'task', 'Task Cand', {
    kind: 'task', title: 'Task Cand', confidence: 0.9,
    evidence: [{ sourceId: src.source.id, externalId: 'e1', quote: 'q' }],
    goal: 'Do work', doneWhen: ['Done'], sideEffectsHint: [], why: '',
  })
  // 1 doc_patch replace_text (forbidden in batch)
  await insertCand('cand_dp_rep', 'doc_patch', 'Replace Patch', {
    kind: 'doc_patch', title: 'Replace Patch', confidence: 0.9,
    evidence: [{ sourceId: src.source.id, externalId: 'e1', quote: 'q' }],
    target: { path: 'knowledge/alpha-notes', section: '## 展开', base_revision: notesDoc.revision, create: false },
    patch: { op: 'replace_text', find: 'Details here.', text: 'Replaced.' },
    why: '',
  })
  // 1 todo targeting sealed/
  await insertCand('cand_sealed', 'todo', 'Sealed Todo', todoPayload('Sealed hack', 'sealed/secret-diary', sealedDoc.revision))
  // 1 doc_patch targeting agent_access='read'
  await insertCand('cand_ro', 'doc_patch', 'RO Append', {
    kind: 'doc_patch', title: 'RO Append', confidence: 0.9,
    evidence: [{ sourceId: src.source.id, externalId: 'e1', quote: 'q' }],
    target: { path: 'knowledge/read-only-doc', section: '## 核心结论', base_revision: roDoc.revision, create: false },
    patch: { op: 'append', text: '- Bypass attempt' },
    why: '',
  })
  // 1 doc_patch targeting _module.md
  await insertCand('cand_mod', 'doc_patch', 'Module Append', {
    kind: 'doc_patch', title: 'Module Append', confidence: 0.9,
    evidence: [{ sourceId: src.source.id, externalId: 'e1', quote: 'q' }],
    target: { path: 'projects/_module.md', section: '## Note', base_revision: 1, create: false },
    patch: { op: 'append', text: '- Module edit' },
    why: '',
  })
  // 1 doc_patch targeting extensionless _module
  await insertCand('cand_mod_noext', 'doc_patch', 'Module Append NoExt', {
    kind: 'doc_patch', title: 'Module Append NoExt', confidence: 0.9,
    evidence: [{ sourceId: src.source.id, externalId: 'e1', quote: 'q' }],
    target: { path: 'projects/_module', section: '## Note', base_revision: 1, create: false },
    patch: { op: 'append', text: '- Module edit noext' },
    why: '',
  })
  // 1 already applied candidate
  await insertCand('cand_done', 'todo', 'Already Applied', todoPayload('Old Todo'), 'applied')

  // Auth & Validation checks
  const readAuthRes = await env.http('POST', '/api/v1/candidates/batch-decide', {
    body: { ids: ['cand_t1'], action: 'approve' },
    token: clientReadToken,
  })
  assert.equal(readAuthRes.status, 403)

  const tooManyRes = await env.http('POST', '/api/v1/candidates/batch-decide', {
    body: { ids: Array.from({ length: 26 }, (_, i) => `cand_${i}`), action: 'approve' },
    token: clientWriteToken,
  })
  assert.equal(tooManyRes.status, 400)
  assert.equal(tooManyRes.body.error?.code, 'E_VALIDATION')

  // Mixed batch execution (with duplicate cand_t1 to verify order-preserving dedupe)
  const batchRes = await env.http('POST', '/api/v1/candidates/batch-decide', {
    body: {
      ids: ['cand_t1', 'cand_t1', 'cand_t2', 'cand_t3', 'cand_task', 'cand_dp_rep', 'cand_sealed', 'cand_ro', 'cand_mod', 'cand_mod_noext', 'cand_done', 'cand_missing'],
      action: 'approve',
      allowDocPatchAppend: true,
    },
    token: clientWriteToken,
  })
  assert.equal(batchRes.status, 200)
  assert.equal(batchRes.body.ok, false)
  assert.equal(batchRes.body.total, 11) // deduped cand_t1
  assert.equal(batchRes.body.succeededCount, 3)
  assert.equal(batchRes.body.failedCount, 8)

  const byId = new Map<string, any>(batchRes.body.results.map((r: any) => [r.id, r]))
  assert.equal(byId.get('cand_t1').ok, true)
  assert.equal(byId.get('cand_t2').ok, true)
  assert.equal(byId.get('cand_t3').ok, true)
  const csIds = [byId.get('cand_t1').changesetId, byId.get('cand_t2').changesetId, byId.get('cand_t3').changesetId]
  assert.equal(new Set(csIds).size, 3, '3 distinct revertible changesets')

  assert.equal(byId.get('cand_task').error.code, 'E_CANDIDATE_TARGET')
  assert.equal(byId.get('cand_dp_rep').error.code, 'E_CANDIDATE_TARGET')
  assert.equal(byId.get('cand_sealed').error.code, 'E_CANDIDATE_TARGET')
  assert.equal(byId.get('cand_ro').error.code, 'E_CANDIDATE_TARGET')
  assert.equal(byId.get('cand_mod').error.code, 'E_CANDIDATE_TARGET')
  assert.equal(byId.get('cand_mod_noext').error.code, 'E_CANDIDATE_TARGET')
  assert.equal(byId.get('cand_done').status, 'skipped')
  assert.equal(byId.get('cand_done').error.code, 'E_CANDIDATE_DECIDED')
  assert.equal(byId.get('cand_missing').error.code, 'E_NOT_FOUND')

  // Verify all 3 todos landed in inbox/tasks and can be reverted in reverse order
  const updatedTasks = await getDoc(env.db, 'inbox/tasks')
  assert.ok(updatedTasks?.body.includes('Batch Todo 1'))
  assert.ok(updatedTasks?.body.includes('Batch Todo 2'))
  assert.ok(updatedTasks?.body.includes('Batch Todo 3'))

  for (const csId of [...csIds].reverse()) {
    const rev = await env.http('POST', `/api/v1/docs/revert/${csId}`, { body: { session: 'ui' }, token: clientWriteToken })
    assert.equal(rev.status, 200, JSON.stringify(rev.body))
    assert.equal(rev.body.ok, true)
  }

  // allowDocPatchAppend=false rejects append doc_patch; true allows it
  await insertCand('cand_dp_app', 'doc_patch', 'Append Patch', {
    kind: 'doc_patch', title: 'Append Patch', confidence: 0.9,
    evidence: [{ sourceId: src.source.id, externalId: 'e1', quote: 'q' }],
    target: { path: 'knowledge/alpha-notes', section: '## 展开', base_revision: notesDoc.revision, create: false },
    patch: { op: 'append', text: '- Appended note line' },
    why: '',
  })
  const denyApp = await env.http('POST', '/api/v1/candidates/batch-decide', {
    body: { ids: ['cand_dp_app'], action: 'approve', allowDocPatchAppend: false },
    token: clientWriteToken,
  })
  assert.equal(denyApp.body.results[0].error.code, 'E_CANDIDATE_TARGET')

  const allowApp = await env.http('POST', '/api/v1/candidates/batch-decide', {
    body: { ids: ['cand_dp_app'], action: 'approve', allowDocPatchAppend: true },
    token: clientWriteToken,
  })
  assert.equal(allowApp.body.ok, true)
  assert.equal(allowApp.body.results[0].status, 'applied')

  // Batch reject works on needs_review
  await insertCand('cand_nr', 'todo', 'Needs Review', todoPayload('Review me'), 'needs_review')
  const rejRes = await env.http('POST', '/api/v1/candidates/batch-decide', {
    body: { ids: ['cand_nr'], action: 'reject', reason: 'not needed' },
    token: clientWriteToken,
  })
  assert.equal(rejRes.status, 200)
  assert.equal(rejRes.body.ok, true)
  assert.equal(rejRes.body.results[0].status, 'rejected')

  // External stale todo: rebaseStaleTodos=false -> E_CONFLICT; rebaseStaleTodos=true -> succeeds
  const curTasks = await getDoc(env.db, 'inbox/tasks')
  assert.ok(curTasks)
  await insertCand('cand_stale', 'todo', 'Stale Todo', todoPayload('Rebased Todo', 'inbox/tasks', curTasks.revision))
  const extEdit = await commit(
    {
      session: 'ui',
      lang: 'zh',
      source: 'human',
      writes: [{ path: 'inbox/tasks', base_revision: curTasks.revision, body: `${curTasks.body.trimEnd()}\n- [ ] External edit\n` }],
    },
    { db: env.db, log: env.hub.log },
  )
  assert.equal(extEdit.ok, true)

  const staleFail = await env.http('POST', '/api/v1/candidates/batch-decide', {
    body: { ids: ['cand_stale'], action: 'approve', rebaseStaleTodos: false },
    token: clientWriteToken,
  })
  assert.equal(staleFail.body.ok, false)
  assert.equal(staleFail.body.results[0].error.code, 'E_CONFLICT')

  const stalePass = await env.http('POST', '/api/v1/candidates/batch-decide', {
    body: { ids: ['cand_stale'], action: 'approve', rebaseStaleTodos: true },
    token: clientWriteToken,
  })
  assert.equal(stalePass.body.ok, true)
  assert.equal(stalePass.body.results[0].status, 'applied')
})

test('Weekly Digest & Silent Sources: empty DB -> zeros, populated DB -> exact counts, export -> valid review-week preserving human edits', async () => {
  // Fresh isolated env for clean empty-state verification
  const subTemp = await mkdtemp(join(tmpdir(), 'aa-iter6-empty-'))
  const emptyEnv = await makeEnv({ AA_DATA_DIR: join(subTemp, 'data') })
  try {
    // Empty DB check
    const emptyRes = await emptyEnv.http('GET', '/api/v1/digest/weekly', { query: { days: 7, silentHours: 72 } })
    assert.equal(emptyRes.status, 200)
    assert.deepEqual(emptyRes.body.summary, {
      changesetsTotal: 0,
      changesetsAi: 0,
      changesetsUndone: 0,
      docsTouched: 0,
      candidatesApplied: 0,
      candidatesAutoApplied: 0,
      candidatesRejected: 0,
      candidatesPending: 0,
      proposalsCompleted: 0,
      acceptancesAccepted: 0,
      tasksDone: 0,
      tasksActive: 0,
      sessionsActive: 0,
      turnsCompleted: 0,
      calendarSyncedAccounts: 0,
      calendarPendingConflicts: 0,
    })
    assert.deepEqual(emptyRes.body.recentHighlights, [])
    assert.deepEqual(emptyRes.body.silentSources, [])
    assert.equal(emptyRes.body.weeklyReviewDoc.exists, false)
    assert.equal(emptyRes.body.latestReport, null)

    // Populate real records
    const now = Date.now()
    const subSvc = new SourcesService(emptyEnv.db)
    const c1 = await commit(
      {
        session: 'extract',
        lang: 'zh',
        source: 'human',
        description: 'Open doc write',
        writes: [{ path: 'knowledge/w1', base_revision: 0, body: `---\ntype: note\ncreated: ${DAY}\n---\n# W1\n\n## 核心结论\nHello.\n` }],
      },
      { db: emptyEnv.db, log: emptyEnv.hub.log },
    )
    assert.equal(c1.ok, true)

    const c2 = await commit(
      {
        session: 'ui',
        lang: 'zh',
        source: 'human',
        description: 'To be undone',
        writes: [{ path: 'knowledge/w2', base_revision: 0, body: `---\ntype: note\ncreated: ${DAY}\n---\n# W2\n\n## 核心结论\nTemp.\n` }],
      },
      { db: emptyEnv.db, log: emptyEnv.hub.log },
    )
    assert.equal(c2.ok, true)
    if (c2.ok && c2.changeset_id) {
      await emptyEnv.http('POST', `/api/v1/docs/revert/${c2.changeset_id}`, { body: { session: 'ui' } })
    }

    // Sealed doc changeset must NOT appear in recentHighlights or docsTouched
    await commit(
      {
        session: 'chief',
        lang: 'zh',
        source: 'human',
        description: 'Secret sealed edit',
        writes: [{ path: 'sealed/private-note', base_revision: 0, body: `---\ntype: note\ncreated: ${DAY}\nzone: sealed\n---\n# Secret\n\n## 核心结论\nPrivate.\n` }],
      },
      { db: emptyEnv.db, log: emptyEnv.hub.log },
    )

    // Sessions: 1 normal active, 1 worker (excluded)
    const emptyDev = await emptyEnv.pairDevice('empty-dev', 'device')
    await emptyEnv.db.query(
      `INSERT INTO sessions(id, agent_id, device_id, title, state, started_by, writes, privacy, kind, worker, created_at, last_at)
       VALUES ('s_norm', 'claude-code', $2, 'Active', 'idle', 'you', false, 'normal', 'normal', false, $1, $1),
              ('s_work', 'ag_monitor', $2, 'Worker', 'idle', 'chief', false, 'normal', 'normal', true, $1, $1)`,
      [now, emptyDev.deviceId],
    )
    await emptyEnv.db.query(
      `INSERT INTO session_digest_head(session_id, agent_id, privacy, turn_count, last_turn_at, digest_state)
       VALUES ('s_norm', 'claude-code', 'normal', 1, $1, 'fresh'),
              ('s_work', 'ag_monitor', 'normal', 1, $1, 'fresh')`,
      [now],
    )
    await emptyEnv.db.query(
      `INSERT INTO session_digest_entry(session_id, turn, outcome, started_at, ended_at, redacted)
       VALUES ('s_norm', 1, 'done', $1, $1, false), ('s_work', 1, 'done', $1, $1, false)`,
      [now],
    )

    // Stale source (>72h), paused source (excluded), and errored calendar sync account
    const staleSrc = await subSvc.create({ kind: 'wechat', name: 'Stale WeChat', cloudAnalysis: false, monitoring: MONITORING })
    await emptyEnv.db.query(`UPDATE information_sources SET last_received_at=$2 WHERE id=$1`, [staleSrc.source.id, now - 100 * 3_600_000])
    const pausedSrc = await subSvc.create({ kind: 'feishu', name: 'Paused Feishu', cloudAnalysis: false, monitoring: MONITORING })
    await emptyEnv.db.query(`UPDATE information_sources SET paused=true, error_code='E_CONNECTOR_UNAVAILABLE' WHERE id=$1`, [pausedSrc.source.id])
    await emptyEnv.db.query(
      `INSERT INTO calendar_sync_accounts(id, provider, name, paused, status, last_error_code, last_error, created_at, updated_at)
       VALUES ('cal_err', 'caldav', 'Broken CalDAV', false, 'error', 'E_CAL_AUTH', 'bad password', $1, $1)`,
      [now],
    )
    await emptyEnv.db.query(
      `INSERT INTO report_worker_sessions(scope_key, scope_kind, period_label, timezone, session_id, state, target_doc_path, created_at, updated_at)
       VALUES ('weekly:2026-W48', 'weekly', '2026-W48', 'Asia/Shanghai', 's_work', 'archived', 'journal/2026/2026-W48', $1, $1)`,
      [now],
    )
    await emptyEnv.db.query(
      `INSERT INTO periodic_report_runs(id, scope_key, report_kind, period_key, dedupe_key, worker_session_id, state, headline, started_at, delivered_at, updated_at)
       VALUES ('rep_w48', 'weekly:2026-W48', 'weekly_review', '2026-W48', 'weekly_review:2026-W48', 's_work', 'delivered', 'Weekly review settled', $1, $1, $1)`,
      [now],
    )

    // Populated check
    const popRes = await emptyEnv.http('GET', '/api/v1/digest/weekly', { query: { days: 7, silentHours: 72, timezone: 'Asia/Shanghai' } })
    assert.equal(popRes.status, 200)
    assert.equal(popRes.body.summary.changesetsTotal, 3) // c1, c2, sealed (reverts_id IS NULL)
    assert.equal(popRes.body.summary.changesetsAi, 2) // extract + chief
    assert.equal(popRes.body.summary.changesetsUndone, 1) // c2
    assert.equal(popRes.body.summary.docsTouched, 2) // w1, w2 (sealed excluded)
    assert.equal(popRes.body.summary.sessionsActive, 1) // worker excluded
    assert.equal(popRes.body.summary.turnsCompleted, 1) // worker excluded

    // recentHighlights excludes reverted c2 and sealed edit
    assert.equal(popRes.body.recentHighlights.length, 1)
    assert.equal(popRes.body.recentHighlights[0].paths[0], 'knowledge/w1')

    // silentSources includes Stale WeChat & Broken CalDAV, excludes Paused RSS
    const silentIds = popRes.body.silentSources.map((s: { id: string }) => s.id)
    assert.ok(silentIds.includes(staleSrc.source.id))
    assert.ok(silentIds.includes('cal_err'))
    assert.equal(silentIds.includes(pausedSrc.source.id), false)
    const staleEntry = popRes.body.silentSources.find((s: { id: string }) => s.id === staleSrc.source.id)
    assert.equal(staleEntry.reason, 'stale')
    assert.equal(staleEntry.daysSilent, 4)
    assert.equal(popRes.body.latestReport?.id, 'rep_w48')
    assert.equal(popRes.body.latestReport?.headline, 'Weekly review settled')

    // Export weekly review doc & preserve human edits on re-export
    const roExp = await env.http('POST', '/api/v1/digest/weekly/export', { body: { lang: 'zh' }, token: clientReadToken })
    assert.equal(roExp.status, 403)
    const exp1 = await emptyEnv.http('POST', '/api/v1/digest/weekly/export', { body: { lang: 'zh', timezone: 'Asia/Shanghai' } })
    assert.equal(exp1.status, 200, JSON.stringify(exp1.body))
    assert.equal(exp1.body.ok, true)
    assert.match(exp1.body.path, /^journal\/\d{4}\/\d{4}-W\d{2}$/)

    const review1 = await getDoc(emptyEnv.db, exp1.body.path)
    assert.ok(review1 && review1.body.includes('type: review-week') && review1.body.includes('## AI 本周沉淀'))

    // Simulate human edit in ## 本周推进
    const editedBody = review1.body.replace('## 本周推进\n', '## 本周推进\n- Human milestone X\n')
    assert.ok(editedBody.includes('Human milestone X'), 'test fixture must insert human milestone')
    const humanCommit = await commit(
      { session: 'ui', lang: 'zh', source: 'human', writes: [{ path: exp1.body.path, body: editedBody, base_revision: review1.revision }] },
      { db: emptyEnv.db, log: emptyEnv.hub.log },
    )
    assert.equal(humanCommit.ok, true)

    const exp2 = await emptyEnv.http('POST', '/api/v1/digest/weekly/export', { body: { lang: 'zh', timezone: 'Asia/Shanghai' } })
    assert.equal(exp2.status, 200)
    const review2 = await getDoc(emptyEnv.db, exp1.body.path)
    assert.ok(review2?.body.includes('Human milestone X'), 'human-written section must be preserved on re-export')
    assert.ok(review2?.body.includes('## AI 本周沉淀'))
  } finally {
    await emptyEnv.close()
    await rm(subTemp, { recursive: true, force: true })
  }
})

test('Weekly Digest: empty DB booted with AA_VAULT excludes system memoryAtlas bootstrap changeset', async () => {
  const subTemp = await mkdtemp(join(tmpdir(), 'aa-iter6-vault-empty-'))
  const vaultDir = join(subTemp, 'vault')
  await mkdir(vaultDir, { recursive: true })
  const vaultEnv = await makeEnv({ AA_DATA_DIR: join(subTemp, 'data'), AA_VAULT: vaultDir })
  try {
    const sysRows = await vaultEnv.db.query<{ c: number }>(`SELECT count(*)::int AS c FROM changesets WHERE session = 'system'`)
    assert.ok((sysRows.rows[0]?.c ?? 0) >= 1, 'bootCore with AA_VAULT initializes memoryAtlas under session=system')
    const res = await vaultEnv.http('GET', '/api/v1/digest/weekly', { query: { days: 7, silentHours: 72 } })
    assert.equal(res.status, 200)
    assert.equal(res.body.summary.changesetsTotal, 0)
    assert.equal(res.body.summary.changesetsAi, 0)
    assert.equal(res.body.summary.changesetsUndone, 0)
    assert.equal(res.body.summary.docsTouched, 0)
    assert.deepEqual(res.body.recentHighlights, [])
  } finally {
    await vaultEnv.close()
    await rm(subTemp, { recursive: true, force: true })
  }
})

test('ops/build-release.mjs sets 0o755 permissions on release root directory', async () => {
  const repoRoot = resolve(import.meta.dirname, '../../..')
  const isoTmp = await mkdtemp(join(tmpdir(), 'aa-ops-test-'))
  let builtDir: string | undefined
  try {
    const { stdout } = await execFileAsync(process.execPath, [join(repoRoot, 'ops/build-release.mjs')], {
      env: { ...process.env, TMPDIR: isoTmp },
    })
    builtDir = stdout.trim()
    assert.ok(builtDir.startsWith(isoTmp), `expected output inside ${isoTmp}, got ${builtDir}`)
    const st = await stat(builtDir)
    assert.equal(st.mode & 0o777, 0o755)
  } finally {
    if (builtDir) await rm(builtDir, { recursive: true, force: true }).catch(() => undefined)
    await rm(isoTmp, { recursive: true, force: true }).catch(() => undefined)
  }
})
