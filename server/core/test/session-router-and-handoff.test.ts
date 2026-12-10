/**
 * Comprehensive unit + DB integration tests for v4 C1, C2, and D:
 *  - Deterministic observable-signal `routeExecutionSession` (same-ticket warm, same-project warm
 *    with file overlap + recency + health guards, `started_by='you'` exclusion, human-lease & human-stop guards,
 *    `handoff_new` vs `fresh_new`).
 *  - On-demand verbatim-quote `buildContextTransferPacket` (≤2,000 tokens, verbatim human quotes + source anchors,
 *    system-summary disclaimer `"由系统摘要生成，仅供参考"`, `filesEdited` + `filesReadHot`, artifacts, privacy safety).
 *  - Explicit execution-agent deliverable manifest parser `extractDeclaredDeliverables(replyText, cwd)`.
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, type Env } from './helpers.ts'
import { routeExecutionSession } from '../src/projects/session-router.ts'
import {
  buildContextTransferPacket,
  extractDeclaredDeliverables,
  estimateTokens,
  MAX_CONTEXT_TRANSFER_TOKENS,
  SYSTEM_SUMMARY_DISCLAIMER,
} from '../src/projects/context-handoff.ts'

let env: Env
let deviceId: string
let projectId: string
const NOW = 1_760_000_000_000

before(async () => {
  env = await makeEnv()
  const pair = await env.pairDevice('router-dev')
  deviceId = pair.deviceId
  const created = await env.core.projects.create({
    name: 'RouterDemo',
    slug: 'router-demo',
    deviceId,
    rootPath: '/work/router-demo',
    defaultPermission: 'full',
    autonomyMode: 'auto_low_risk',
    enableBot: false,
    collectExisting: false,
  }, { kind: 'admin' })
  projectId = created.project.id
})

after(async () => {
  if (env) await env.close()
})

async function seedTask(opts: {
  id: string
  title: string
  goal?: string
  doneWhen?: string[]
  sessionIds?: string[]
  originSessionId?: string | null
}): Promise<void> {
  await env.db.query(
    `INSERT INTO tasks (id, title, goal, state, done_when, session_ids, created_by, origin, started_at, updated_at, project_id, origin_session_id)
     VALUES ($1,$2,$3,'running',$4::jsonb,$5::jsonb,'chief','chief',$6,$6,$7,$8)`,
    [
      opts.id,
      opts.title,
      opts.goal ?? opts.title,
      JSON.stringify(opts.doneWhen ?? []),
      JSON.stringify(opts.sessionIds ?? []),
      NOW,
      projectId,
      opts.originSessionId ?? null,
    ],
  )
}

async function seedSession(opts: {
  id: string
  agentId?: string
  title?: string
  state?: 'idle' | 'running' | 'archived'
  startedBy?: 'you' | 'chief' | 'device'
  permissionMode?: 'read' | 'write' | 'full'
  writes?: boolean
  taskId?: string | null
  privacy?: 'normal' | 'private'
  turnCount?: number
  lastAt?: number
  reboundAt?: number | null
  humanLeaseUntil?: number | null
  humanPresenceMode?: 'observer' | 'active' | null
  lastHumanTurnAt?: number | null
  lastHumanStoppedAt?: number | null
  filesEdited?: string[]
  filesReadHot?: string[]
  compacted?: boolean
  replyText?: string
  replySummary?: string
  outcome?: 'done' | 'failed' | 'stopped'
  projectIdOverride?: string | null
}): Promise<void> {
  const lastAt = opts.lastAt ?? NOW - 5 * 60_000
  const pid = opts.projectIdOverride !== undefined ? opts.projectIdOverride : projectId
  await env.db.query(
    `INSERT INTO sessions (
       id, agent_id, device_id, title, cwd, state, started_by, writes, permission_mode,
       task_id, project_id, privacy, kind, worker, turn_count, turn_active, queued_count,
       created_at, last_at, rebound_at, human_lease_until, human_presence_mode, last_human_turn_at, last_human_stopped_at
     ) VALUES ($1,$2,$3,$4,'/work/router-demo',$5,$6,$7,$8,$9,$10,$11,'normal',false,$12,false,0,$13,$13,$14,$15,$16,$17,$18)`,
    [
      opts.id,
      opts.agentId ?? 'claude',
      deviceId,
      opts.title ?? opts.id,
      opts.state ?? 'idle',
      opts.startedBy ?? 'chief',
      opts.writes ?? (opts.permissionMode !== 'read'),
      opts.permissionMode ?? 'full',
      opts.taskId ?? null,
      pid,
      opts.privacy ?? 'normal',
      opts.turnCount ?? 2,
      lastAt,
      opts.reboundAt ?? null,
      opts.humanLeaseUntil ?? null,
      opts.humanPresenceMode ?? null,
      opts.lastHumanTurnAt ?? null,
      opts.lastHumanStoppedAt ?? null,
    ],
  )
  await env.db.query(
    `INSERT INTO session_digest_head (session_id, agent_id, device_id, cwd, title, started_by, task_id, project_id, privacy, state, turn_count, last_turn_at, rolling_summary)
     VALUES ($1,$2,$3,'/work/router-demo',$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [
      opts.id,
      opts.agentId ?? 'claude',
      deviceId,
      opts.title ?? opts.id,
      opts.startedBy ?? 'chief',
      opts.taskId ?? null,
      pid,
      opts.privacy ?? 'normal',
      opts.state ?? 'idle',
      opts.turnCount ?? 2,
      lastAt,
      opts.replySummary ?? 'prior work summary',
    ],
  )
  if (opts.compacted) {
    await env.db.query(
      `INSERT INTO session_digest_entry (session_id, turn, turn_ref, query_origin, reply_text, reply_summary, outcome, ended_at)
       VALUES ($1, 0, '{"compacted":true,"fromTurn":0,"toTurn":79,"turnsCompacted":80}'::jsonb, 'system', 'compacted prefix', 'compacted prefix', 'done', $2)`,
      [opts.id, lastAt - 60_000],
    )
  }
  const filesTouched = (opts.filesEdited?.length || opts.filesReadHot?.length)
    ? {
        paths: opts.filesEdited ?? [],
        total: (opts.filesEdited ?? []).length,
        ...(opts.filesReadHot?.length ? { readHot: opts.filesReadHot } : {}),
      }
    : null
  await env.db.query(
    `INSERT INTO session_digest_entry (session_id, turn, query_origin, query_summary, reply_text, reply_summary, outcome, files_touched, ended_at)
     VALUES ($1, 1, 'chief', $2, $3, $4, $5, $6::jsonb, $7)`,
    [
      opts.id,
      opts.title ?? 'task query',
      opts.replyText ?? opts.replySummary ?? 'completed analysis',
      opts.replySummary ?? 'completed analysis',
      opts.outcome ?? 'done',
      filesTouched ? JSON.stringify(filesTouched) : null,
      lastAt,
    ],
  )
}

test('extractDeclaredDeliverables parses explicit Chinese/English declarations, normalizes relative paths, and ignores prose/noise', () => {
  const cwd = '/work/router-demo'
  const replyWithManifest = [
    '已完成架构调研与基准测试，过程中看了 src/temp.ts 和 coverage/index.html。',
    '',
    '## 交付物',
    '- [系统架构方案](docs/architecture-v4.md) — 含 Mermaid 图与风险矩阵',
    '- **性能对比数据**：`reports/benchmark.csv` (P50/P99 对比)',
    '- `./reports/demo.html#L10-L20` — 离线可交互演示',
    '- `coverage/lcov-report/index.html` — 测试覆盖率（应被忽略）',
    '- `node_modules/foo/README.md` — 第三方包（应被忽略）',
    '- `tmp/scratch.tmp` — 临时文件（应被忽略）',
    '- [在线参考](https://example.com/spec.pdf) — 外链非本地文件（应被忽略）',
    '- `/abs/outside/final-report.pdf`',
    '',
    '## 下一步',
    '这里提到的 docs/not-a-deliverable.md 不应在交付物清单内。',
  ].join('\n')

  const parsed = extractDeclaredDeliverables(replyWithManifest, cwd)
  assert.deepEqual(
    parsed.map((d) => ({ path: d.path, relativePath: d.relativePath, title: d.title })),
    [
      { path: '/work/router-demo/docs/architecture-v4.md', relativePath: 'docs/architecture-v4.md', title: '系统架构方案' },
      { path: '/work/router-demo/reports/benchmark.csv', relativePath: 'reports/benchmark.csv', title: '性能对比数据' },
      { path: '/work/router-demo/reports/demo.html', relativePath: 'reports/demo.html', title: undefined },
      { path: '/abs/outside/final-report.pdf', relativePath: undefined, title: undefined },
    ],
  )

  // Single-line English declaration
  const singleLine = 'Done!\nDeliverables: `reports/eval.md` — evaluation summary\n'
  const parsedEn = extractDeclaredDeliverables(singleLine, cwd)
  assert.equal(parsedEn.length, 1)
  assert.equal(parsedEn[0]!.path, '/work/router-demo/reports/eval.md')
  assert.equal(parsedEn[0]!.relativePath, 'reports/eval.md')

  // Plain prose WITHOUT explicit deliverable heading must NEVER blindly scrape paths!
  const proseOnly = 'I inspected docs/foo.md and ran /work/router-demo/reports/bar.html locally, all tests pass.'
  assert.deepEqual(extractDeclaredDeliverables(proseOnly, cwd), [])
})

test('routeExecutionSession implements C1: same-ticket warm, human-started/lease/stop guards, project overlap+health, handoff_new vs fresh_new', async () => {
  // 1) Same-ticket Bot-started idle session -> attach_warm
  await seedTask({ id: 'tk_route_1', title: 'Fix billing retry', sessionIds: ['ses_tk1_bot', 'ses_tk1_human'] })
  await seedSession({ id: 'ses_tk1_human', startedBy: 'you', taskId: 'tk_route_1', lastAt: NOW - 1_000, filesEdited: ['src/billing.ts'] })
  await seedSession({ id: 'ses_tk1_bot', startedBy: 'chief', taskId: 'tk_route_1', lastAt: NOW - 60_000, filesEdited: ['src/billing.ts'] })

  const r1 = await routeExecutionSession(env.db, {
    projectId,
    taskId: 'tk_route_1',
    agentId: 'claude',
    permissionMode: 'full',
    now: NOW,
  })
  assert.equal(r1.action, 'attach_warm')
  assert.equal(r1.rule, 'same_ticket_warm')
  assert.equal(r1.sessionId, 'ses_tk1_bot', 'must pick Bot-started session and never started_by=you')

  // 2) Active human lease blocks autonomous Bot attach on same ticket, reports blockedByHumanLease, falls back to handoff_new
  await env.db.query(
    `UPDATE sessions SET human_lease_until = $2, human_presence_mode = 'active' WHERE id = $1`,
    ['ses_tk1_bot', NOW + 300_000],
  )
  const r2Blocked = await routeExecutionSession(env.db, {
    projectId,
    taskId: 'tk_route_1',
    agentId: 'claude',
    permissionMode: 'full',
    now: NOW,
  })
  assert.equal(r2Blocked.action, 'handoff_new')
  assert.equal(r2Blocked.blockedByHumanLease?.sessionId, 'ses_tk1_bot')
  assert.ok(r2Blocked.handoffSourceSessionIds.includes('ses_tk1_bot'))

  // Observer mode does NOT lock, and userInitiated bypasses soft lease
  const r2UserInit = await routeExecutionSession(env.db, {
    projectId,
    taskId: 'tk_route_1',
    agentId: 'claude',
    permissionMode: 'full',
    userInitiated: true,
    now: NOW,
  })
  assert.equal(r2UserInit.action, 'attach_warm')
  assert.equal(r2UserInit.sessionId, 'ses_tk1_bot')

  await env.db.query(`UPDATE sessions SET human_presence_mode = 'observer' WHERE id = $1`, ['ses_tk1_bot'])
  const r2Observer = await routeExecutionSession(env.db, {
    projectId,
    taskId: 'tk_route_1',
    agentId: 'claude',
    permissionMode: 'full',
    now: NOW,
  })
  assert.equal(r2Observer.action, 'attach_warm')
  assert.equal(r2Observer.sessionId, 'ses_tk1_bot')

  // Human-stopped session is skipped for autonomous Bot dispatch
  await env.db.query(`UPDATE sessions SET human_lease_until = NULL, last_human_stopped_at = $2 WHERE id = $1`, ['ses_tk1_bot', NOW - 10_000])
  const r2Stopped = await routeExecutionSession(env.db, {
    projectId,
    taskId: 'tk_route_1',
    agentId: 'claude',
    permissionMode: 'full',
    now: NOW,
  })
  assert.equal(r2Stopped.action, 'handoff_new')

  // 3) Same-project overlap + health scoring: picks healthy overlapping Bot session over compacted/high-turn/human sessions
  await seedSession({
    id: 'ses_proj_compacted',
    startedBy: 'chief',
    turnCount: 10,
    compacted: true,
    filesEdited: ['src/payments/stripe.ts', 'src/payments/webhook.ts'],
    lastAt: NOW - 10_000,
  })
  await seedSession({
    id: 'ses_proj_too_many_turns',
    startedBy: 'chief',
    turnCount: 45,
    filesEdited: ['src/payments/stripe.ts', 'src/payments/webhook.ts'],
    lastAt: NOW - 15_000,
  })
  await seedSession({
    id: 'ses_proj_human_overlap',
    startedBy: 'you',
    turnCount: 2,
    filesEdited: ['src/payments/stripe.ts', 'src/payments/webhook.ts'],
    lastAt: NOW - 5_000,
  })
  await seedSession({
    id: 'ses_proj_healthy_warm',
    startedBy: 'chief',
    turnCount: 5,
    filesReadHot: ['src/payments/stripe.ts', 'src/payments/webhook.ts'],
    lastAt: NOW - 30_000,
  })

  const r3 = await routeExecutionSession(env.db, {
    projectId,
    agentId: 'claude',
    permissionMode: 'full',
    query: 'Update Stripe webhook signature handling',
    targetFiles: ['src/payments/stripe.ts', 'src/payments/webhook.ts'],
    now: NOW,
  })
  assert.equal(r3.action, 'attach_warm')
  assert.equal(r3.rule, 'same_project_warm')
  assert.equal(r3.sessionId, 'ses_proj_healthy_warm')

  // 4) Switching executor agent (codex instead of claude) cannot attach claude session -> handoff_new with relevant sources!
  const r4 = await routeExecutionSession(env.db, {
    projectId,
    agentId: 'codex',
    permissionMode: 'full',
    query: 'Update Stripe webhook signature handling',
    targetFiles: ['src/payments/stripe.ts'],
    now: NOW,
  })
  assert.equal(r4.action, 'handoff_new')
  assert.equal(r4.rule, 'handoff_relevant')
  assert.ok(r4.handoffSourceSessionIds.length >= 1)

  // 5) Distinct tickets >= M blocks warm attach
  await seedTask({ id: 'tk_m1', title: 'M1' })
  await seedTask({ id: 'tk_m2', title: 'M2' })
  await seedTask({ id: 'tk_m3', title: 'M3' })
  await env.db.query(
    `UPDATE tasks SET session_ids = '["ses_proj_healthy_warm"]'::jsonb WHERE id IN ('tk_m1','tk_m2','tk_m3')`,
  )
  const r5 = await routeExecutionSession(env.db, {
    projectId,
    taskId: 'tk_m4',
    agentId: 'claude',
    permissionMode: 'full',
    targetFiles: ['src/payments/stripe.ts', 'src/payments/webhook.ts'],
    maxDistinctTickets: 3,
    now: NOW,
  })
  assert.equal(r5.action, 'handoff_new', 'session serving >= M distinct tickets must trigger handoff_new')

  // 6) Completely unrelated project/query -> fresh_new
  const r6 = await routeExecutionSession(env.db, {
    projectId: 'prj_empty_nonexistent',
    agentId: 'claude',
    query: 'brand new greenfield module',
    now: NOW,
  })
  assert.equal(r6.action, 'fresh_new')
  assert.equal(r6.rule, 'fresh_no_match')
  assert.deepEqual(r6.handoffSourceSessionIds, [])
})

test('buildContextTransferPacket builds verbatim human quotes with anchors, labeled system summaries, code anchors, artifacts, and enforces <=2000 tokens', async () => {
  const originSid = 'ses_origin_chat'
  const srcSid = 'ses_prior_exec'
  const privSid = 'ses_prior_private'

  await seedSession({ id: originSid, title: 'Chief Chat', lastAt: NOW - 120_000 })
  await seedSession({
    id: srcSid,
    title: 'Prior Exec Session',
    filesEdited: ['server/core/src/router.ts'],
    filesReadHot: ['server/core/src/handoff.ts', 'server/core/src/capture.ts'],
    replyText: 'Confirmed root cause in router.\n\n## 交付物\n- `docs/router-design.md` — 路由方案\n',
    replySummary: 'Verified deterministic scoring avoids LLM latency.',
    outcome: 'done',
    lastAt: NOW - 60_000,
  })
  // Add a failed turn in srcSid to populate ruledOutApproaches
  await env.db.query(
    `INSERT INTO session_digest_entry (session_id, turn, query_origin, query_summary, reply_text, reply_summary, outcome, ended_at)
     VALUES ($1, 2, 'chief', 'Try Redis lock', 'Redis not installed in embedded mode', 'Redis lock failed: Redis unavailable in embedded mode', 'failed', $2)`,
    [srcSid, NOW - 30_000],
  )
  // Private session must NEVER leak!
  await seedSession({
    id: privSid,
    privacy: 'private',
    filesEdited: ['/secret/private-file.ts'],
    replySummary: 'TOP SECRET PRIVATE SUMMARY',
    lastAt: NOW - 20_000,
  })

  await seedTask({
    id: 'tk_handoff_1',
    title: 'Implement Smart Session Router',
    goal: 'Route Bot dispatches deterministically using observable signals only',
    doneWhen: ['Never attach started_by=you sessions', 'Packet stays under 2000 tokens'],
    sessionIds: [srcSid, privSid],
    originSessionId: originSid,
  })

  // Verbatim chat turn in origin session
  const verbatimChatMsg = '不要引入任何 LLM 分类器，必须 100% 确定性且尊重人类租约。'
  await env.db.query(
    `INSERT INTO session_events (session_id, seq, agent_path, kind, payload, received_at)
     VALUES ($1, 42, '[]'::jsonb, 'user_message', $2::jsonb, $3)`,
    [originSid, JSON.stringify({ input: verbatimChatMsg, origin: { kind: 'user' } }), NOW - 100_000],
  )

  // Acceptance card with verbatim user reply + artifact
  const verbatimReply = '补充要求：路由理由要写进派单日志，方便我回头审计。'
  await env.db.query(
    `INSERT INTO acceptances (id, task_id, session_id, project_id, status, title, replies, files, created_at, updated_at)
     VALUES ('acc_h1', 'tk_handoff_1', $1, $2, 'pending', 'Router Review', $3::jsonb, $4::jsonb, $5, $5)`,
    [
      srcSid,
      projectId,
      JSON.stringify([
        { id: 'rep_u1', by: 'user', action: 'reply', text: verbatimReply, createdAt: NOW - 50_000 },
        { id: 'rep_a1', by: 'agent', action: 'update', text: 'Bot reply should not appear as human quote', createdAt: NOW - 40_000 },
      ]),
      JSON.stringify([{ deviceId, path: '/work/router-demo/reports/audit.html', title: 'Audit' }]),
      NOW - 55_000,
    ],
  )

  const pkt = await buildContextTransferPacket(env.db, {
    taskId: 'tk_handoff_1',
    sourceSessionIds: [srcSid, privSid],
    cwd: '/work/router-demo',
  })

  // 1) Goal & done-when
  assert.equal(pkt.ticket.taskId, 'tk_handoff_1')
  assert.equal(pkt.ticket.doneWhen.length, 2)

  // 2) Verbatim human quotes + exact source anchors (agent replies excluded!)
  assert.ok(pkt.humanQuotes.some((q) => q.quote === verbatimReply && q.anchor.kind === 'acceptance_reply' && q.anchor.replyId === 'rep_u1'))
  assert.ok(pkt.humanQuotes.some((q) => q.quote === verbatimChatMsg && q.anchor.kind === 'chat_turn' && q.anchor.seq === 42))
  assert.ok(!pkt.humanQuotes.some((q) => q.quote.includes('Bot reply should not appear')))
  assert.ok(pkt.rendered.includes(verbatimReply))
  assert.ok(pkt.rendered.includes(verbatimChatMsg))
  assert.ok(pkt.rendered.includes('rep_u1'))
  assert.ok(pkt.rendered.includes('#seq:42'))

  // 3) System summaries explicitly carry disclaimer
  assert.ok(pkt.verifiedFindings.length >= 1)
  assert.ok(pkt.ruledOutApproaches.length >= 1)
  assert.ok(pkt.verifiedFindings.every((f) => f.disclaimer === SYSTEM_SUMMARY_DISCLAIMER))
  assert.ok(pkt.ruledOutApproaches.every((r) => r.disclaimer === SYSTEM_SUMMARY_DISCLAIMER))
  assert.ok(pkt.rendered.includes(SYSTEM_SUMMARY_DISCLAIMER))

  // 4) Code anchors (`filesEdited` + `filesReadHot`)
  assert.ok(pkt.codeAnchors.filesEdited.includes('server/core/src/router.ts'))
  assert.ok(pkt.codeAnchors.filesReadHot.includes('server/core/src/handoff.ts'))

  // 5) Artifact paths (from card + declared deliverables in reply_text)
  assert.ok(pkt.artifactPaths.includes('/work/router-demo/reports/audit.html'))
  assert.ok(pkt.artifactPaths.includes('/work/router-demo/docs/router-design.md'))

  // Privacy invariant: private session never leaks
  assert.ok(!pkt.rendered.includes('TOP SECRET'))
  assert.ok(!pkt.rendered.includes('private-file.ts'))

  // Token ceiling invariant
  assert.ok(pkt.estimatedTokens <= MAX_CONTEXT_TRANSFER_TOKENS)

  // Tight token budget stress test: trims system summaries first while keeping verbatim human quotes & staying <= maxTokens
  const tight = await buildContextTransferPacket(env.db, {
    taskId: 'tk_handoff_1',
    sourceSessionIds: [srcSid],
    extraHumanQuotes: Array.from({ length: 8 }, (_, i) => ({
      quote: `用户第 ${String(i + 1)} 条重要原话要求：保持接口向后兼容并保留审计记录。`.repeat(5),
      ref: `extra#${String(i + 1)}`,
      createdAt: NOW - i * 1_000,
    })),
    maxTokens: 600,
  })
  assert.equal(tight.truncated, true)
  assert.ok(tight.estimatedTokens <= 600, `expected <= 600 tokens, got ${String(tight.estimatedTokens)}`)
  assert.equal(estimateTokens(tight.rendered), tight.estimatedTokens)
  assert.ok(tight.humanQuotes.length >= 1, 'verbatim human quotes must be prioritized over system summaries')
})

test('Wave 3 (B-R5, #13, #15): deliverables_json {declared,otherCandidates}, private acceptance filter, convergent CJK truncation, Project Bot explicit guard, Rule 1 health limits & excludedUserSessionIds', async () => {
  // 1) B-R5: structured deliverables_json promotes ONLY `declared` (never `otherCandidates`) and private acceptance never leaks
  const srcDeclSid = 'ses_w3_decl'
  const privAccSid = 'ses_w3_priv_acc'
  await seedSession({ id: srcDeclSid, title: 'Declared Session', lastAt: NOW - 15_000 })
  await seedSession({ id: privAccSid, privacy: 'private', title: 'Secret Session', lastAt: NOW - 10_000 })
  await seedTask({
    id: 'tk_w3_br5',
    title: 'Wave 3 Context Handoff Audit',
    goal: 'Verify declared deliverables and acceptance privacy isolation',
    sessionIds: [srcDeclSid, privAccSid],
  })
  await env.db.query(
    `INSERT INTO agent_dispatch_receipts (actor, request_id, session_id, input_id, reply_to, agent_id, device_id, task_id, intent_id, deliverables_json, created_at)
     VALUES ('chief', 'req_w3_obj', $1, 'inp_w3_obj', 'bot', 'claude', $2, 'tk_w3_br5', 9001, $3::jsonb, $4),
            ('chief', 'req_w3_arr', $1, 'inp_w3_arr', 'bot', 'claude', $2, 'tk_w3_br5', 9002, $5::jsonb, $6)`,
    [
      srcDeclSid,
      deviceId,
      JSON.stringify({
        declared: ['/work/router-demo/reports/final-report.md'],
        otherCandidates: ['/work/router-demo/coverage/lcov.info', '/work/router-demo/tmp/scratch.log'],
      }),
      NOW - 12_000,
      JSON.stringify(['/work/router-demo/reports/legacy-array.pdf']),
      NOW - 13_000,
    ],
  )
  // Private acceptance card linked to same task_id AND private session -> MUST NOT leak into CTP
  await env.db.query(
    `INSERT INTO acceptances (id, task_id, session_id, project_id, status, title, summary, reason, decision_note, decided_by, decided_at, replies, files, created_at, updated_at)
     VALUES ('acc_w3_priv', 'tk_w3_br5', $1, $2, 'rejected', 'Secret Private Card', 'PRIVATE SUMMARY LEAK', 'PRIVATE REASON', 'PRIVATE DECISION NOTE', 'user', $3, $4::jsonb, $5::jsonb, $3, $3)`,
    [
      privAccSid,
      projectId,
      NOW - 5_000,
      JSON.stringify([{ id: 'rep_priv_1', by: 'user', action: 'reply', text: 'PRIVATE USER QUOTE DO NOT LEAK', createdAt: NOW - 5_000 }]),
      JSON.stringify([{ deviceId, path: '/secret/private-card-artifact.pdf', title: 'Secret' }]),
    ],
  )

  const pktBr5 = await buildContextTransferPacket(env.db, {
    taskId: 'tk_w3_br5',
    cardId: 'acc_w3_priv',
    sourceSessionIds: [srcDeclSid, privAccSid],
  })
  assert.ok(pktBr5.artifactPaths.includes('/work/router-demo/reports/final-report.md'), 'declared deliverables must be included')
  assert.ok(pktBr5.artifactPaths.includes('/work/router-demo/reports/legacy-array.pdf'), 'legacy array deliverables remain supported')
  assert.ok(!pktBr5.artifactPaths.some((p) => p.includes('lcov.info') || p.includes('scratch.log')), 'otherCandidates must NEVER be promoted as confirmed artifacts')
  assert.ok(!pktBr5.rendered.includes('PRIVATE USER QUOTE'), 'private acceptance reply must not leak')
  assert.ok(!pktBr5.rendered.includes('PRIVATE DECISION NOTE'), 'private acceptance decision must not leak')
  assert.ok(!pktBr5.rendered.includes('PRIVATE SUMMARY LEAK'), 'private acceptance summary must not leak')
  assert.ok(!pktBr5.artifactPaths.includes('/secret/private-card-artifact.pdf'), 'private acceptance files must not leak')

  // 2) #13: Convergent hard trim guarantees estimateTokens(rendered) <= maxTokens even with CJK-heavy prefix + English tail
  const cjkPrefixEnglishTail = await buildContextTransferPacket(env.db, {
    title: '高密度中文核心需求目标说明必须严守令牌预算上限不得越界'.repeat(4),
    goal: '请确保在头部全为高密度汉字而尾部为长英文日志的极端情况下最终截断严格收敛'.repeat(6),
    extraHumanQuotes: [
      {
        quote: '中文决定原话一：严格控制输出长度，绝对不允许超出上限。'.repeat(10) + ' english_tail_padding_word'.repeat(120),
        ref: 'cjk-heavy#1',
        createdAt: NOW,
      },
    ],
    maxTokens: 240,
  })
  assert.equal(cjkPrefixEnglishTail.truncated, true)
  assert.ok(cjkPrefixEnglishTail.estimatedTokens <= 240, `expected <= 240 tokens, got ${String(cjkPrefixEnglishTail.estimatedTokens)}`)
  assert.equal(estimateTokens(cjkPrefixEnglishTail.rendered), cjkPrefixEnglishTail.estimatedTokens)

  // 3) #15: explicitSessionId can NEVER select a Project Bot's own chat session
  const pbotSid = 'ses_w3_pbot_chat'
  await seedSession({ id: pbotSid, agentId: 'claude', startedBy: 'chief', title: 'Project Bot Main Chat', lastAt: NOW - 1_000 })
  await env.db.query(`UPDATE projects SET bot_session_id = $1 WHERE id = $2`, [pbotSid, projectId])
  try {
    const expBotRoute = await routeExecutionSession(env.db, {
      projectId,
      explicitSessionId: pbotSid,
      agentId: 'claude',
      permissionMode: 'full',
      now: NOW,
    })
    assert.notEqual(expBotRoute.sessionId, pbotSid, 'explicitSessionId must NEVER bypass Project Bot session exclusion')
  } finally {
    await env.db.query(`UPDATE projects SET bot_session_id = NULL WHERE id = $1`, [projectId])
  }

  // 4) #15: Rule 1 (same_ticket_warm) enforces maxTurnCount & compactedOrSplit -> transitions to handoff_new
  await seedTask({ id: 'tk_w3_health', title: 'Same Ticket Health Cap' })
  await seedSession({
    id: 'ses_w3_bloated',
    taskId: 'tk_w3_health',
    startedBy: 'chief',
    turnCount: 45,
    filesEdited: ['src/health.ts'],
    lastAt: NOW - 5_000,
  })
  await seedSession({
    id: 'ses_w3_compacted',
    taskId: 'tk_w3_health',
    startedBy: 'chief',
    turnCount: 8,
    compacted: true,
    filesEdited: ['src/health.ts'],
    lastAt: NOW - 4_000,
  })
  const healthRoute = await routeExecutionSession(env.db, {
    projectId,
    taskId: 'tk_w3_health',
    agentId: 'claude',
    permissionMode: 'full',
    maxTurnCount: 40,
    now: NOW,
  })
  assert.equal(healthRoute.action, 'handoff_new', 'bloated/compacted same-ticket sessions must hand off to a fresh session')
  assert.ok(healthRoute.handoffSourceSessionIds.includes('ses_w3_bloated') || healthRoute.handoffSourceSessionIds.includes('ses_w3_compacted'))
  // And excludedUserSessionIds exposes human-started sessions present in the project
  assert.ok(
    Array.isArray(healthRoute.excludedUserSessionIds) && healthRoute.excludedUserSessionIds.includes('ses_proj_human_overlap'),
    'excludedUserSessionIds must expose candidate human-started sessions excluded by router',
  )
})
