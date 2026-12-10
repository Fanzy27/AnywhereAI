import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeEnv, stopShared, TestDevice, ev, waitFor } from './helpers.ts'
import { promoteTimedOutDraftAcceptances } from '../src/proposals/service.ts'

after(async () => { await stopShared() })

function tmpDataDir(): string {
  return mkdtempSync(join(tmpdir(), 'aa-analytics-test-'))
}

test('analytics captures in-session approvals, remarks (native + follow-up), segment traces, questions and privacy redaction', async () => {
  const dataDir = tmpDataDir()
  const env = await makeEnv({ AA_DATA_DIR: dataDir, AA_ANALYTICS_BACKFILL_DELAY_MS: '60000' })
  try {
    const devPair = await env.pairDevice('dev-an')
    const dev = new TestDevice(env, devPair.token, 'dev-an')
    await dev.connect()

    const sentFollowUps: string[] = []
    dev.handlers.set('node.session.send', (p: { sessionId: string; inputId: string; text: string }) => {
      sentFollowUps.push(p.text)
      return { sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }
    })
    const appendPromises: Promise<unknown>[] = []
    dev.handlers.set('node.session.answer', (p: { sessionId: string; requestId: string; decision?: string; answers?: Record<string, string>; message?: string }) => {
      const native = p.decision === 'deny' && Boolean(p.message)
      const job = new Promise<void>((resolve) => {
        setTimeout(() => {
          void dev.append(p.sessionId, [ev(p.sessionId, 'app_resolved', 900 + Math.floor(Math.random() * 9000), {
            requestId: p.requestId,
            by: 'user',
            ...(p.decision ? { decision: p.decision } : {}),
            ...(p.answers ? { answers: p.answers } : {}),
            ...(native ? { message: p.message } : {}),
          })]).catch(() => undefined).finally(resolve)
        }, 5)
      })
      appendPromises.push(job)
      return { accepted: true, ...(native ? { messageDelivered: true } : {}) }
    })

    // 1) Normal session with 3 approvals + 1 question
    await dev.upsertSession('ses_norm_1', { title: '部署脚本调整', model: 'claude-sonnet-4', effort: 'high' })
    await dev.append('ses_norm_1', [
      ev('ses_norm_1', 'user_message', 1, { input: '帮我更新部署脚本并运行测试', evidence: 'acknowledged', origin: { kind: 'user' } }),
      ev('ses_norm_1', 'turn_started', 2, {}),
      ev('ses_norm_1', 'text_delta', 3, { text: '我准备执行部署脚本校验。' }),
      ev('ses_norm_1', 'tool_call_started', 4, { callId: 'call_bash_1', tool: 'bash', toolKind: 'run', title: 'Run deploy check', input: '{"cmd":"./scripts/check.sh"}' }),
      ev('ses_norm_1', 'app_request', 5, {
        requestId: 'rq_allow',
        type: 'approval',
        requestKind: 'approval',
        action: 'bash',
        detail: './scripts/check.sh',
        callId: 'call_bash_1',
        options: [
          { id: 'opt_allow', kind: 'allow_once', name: '允许一次' },
          { id: 'opt_deny', kind: 'deny', name: '拒绝' },
        ],
        optionsSource: 'native',
      }),
    ])

    // Approve with remark (non-native -> delivered as follow-up user message!)
    const rAllow = await env.http('POST', '/api/v1/sessions/ses_norm_1/answers', {
      body: { requestId: 'rq_allow', by: 'user', decision: 'allow_once', message: '可以跑，但先只跑 dry-run' },
    })
    assert.equal(rAllow.status, 202)
    assert.equal(rAllow.body.reply, 'message')
    assert.equal(sentFollowUps.length, 1)

    // Second approval: deny with remark containing a secret (native delivery)
    await dev.append('ses_norm_1', [
      ev('ses_norm_1', 'tool_call_started', 6, { callId: 'call_rm_2', tool: 'bash', toolKind: 'run', title: 'Clean prod', input: '{"cmd":"rm -rf /srv/app"}' }),
      ev('ses_norm_1', 'app_request', 7, {
        requestId: 'rq_deny',
        type: 'approval',
        requestKind: 'approval',
        action: 'bash',
        detail: 'rm -rf /srv/app',
        callId: 'call_rm_2',
      }),
    ])
    const rDeny = await env.http('POST', '/api/v1/sessions/ses_norm_1/answers', {
      body: { requestId: 'rq_deny', by: 'user', decision: 'deny', message: '不要动生产目录，用测试凭证 api_key=sk-supersecret1234567890' },
    })
    assert.equal(rDeny.status, 202)
    assert.equal(rDeny.body.reply, 'native')

    // Third approval: cancelled by runtime
    await dev.append('ses_norm_1', [
      ev('ses_norm_1', 'app_request', 8, { requestId: 'rq_cancel', type: 'approval', requestKind: 'approval', action: 'edit', detail: 'README.md' }),
      ev('ses_norm_1', 'app_request_cancelled', 9, { requestId: 'rq_cancel' }),
    ])

    // Fourth request: agent question answered by user
    await dev.append('ses_norm_1', [
      ev('ses_norm_1', 'app_request', 10, {
        requestId: 'rq_q1',
        type: 'ask_user',
        requestKind: 'question',
        questions: [{ id: 'q1', text: '选择哪个环境？', options: [{ id: 'staging', label: 'Staging' }, { id: 'prod', label: 'Prod' }] }],
      }),
    ])
    const rQ = await env.http('POST', '/api/v1/sessions/ses_norm_1/answers', {
      body: { requestId: 'rq_q1', by: 'user', answers: { q1: 'Staging' } },
    })
    assert.equal(rQ.status, 202)

    await waitFor(async () => {
      const s = await env.store.getRow('ses_norm_1')
      return s !== undefined && s.pending_requests.length === 0
    })

    // End turn with token usage
    await dev.append('ses_norm_1', [
      ev('ses_norm_1', 'usage', 11, { usage: { tokens: { input: 1200, output: 350, reasoning: 100, cacheRead: 400 } } }),
      ev('ses_norm_1', 'turn_ended', 12, { outcome: { kind: 'completed' } }),
    ])

    // 2) Private session: text/remarks must NEVER leak
    await dev.upsertSession('ses_priv_1', { title: '高度机密对话', privacy: 'private' })
    await dev.append('ses_priv_1', [
      ev('ses_priv_1', 'user_message', 1, { input: '机密内容绝不能入库', evidence: 'acknowledged', origin: { kind: 'user' } }),
      ev('ses_priv_1', 'app_request', 2, { requestId: 'rq_priv', type: 'approval', requestKind: 'approval', action: 'bash', detail: 'cat /etc/secret' }),
    ])
    await env.http('POST', '/api/v1/sessions/ses_priv_1/answers', {
      body: { requestId: 'rq_priv', by: 'user', decision: 'allow_once', message: '私密备注不能出现在汇总里' },
    })
    await waitFor(async () => (await env.store.getRow('ses_priv_1'))?.pending_requests.length === 0)

    const summary = await env.core.analytics.buildSummary()

    // Check session_approval metrics: 4 total (2 approved: rq_allow + rq_priv, 1 rejected: rq_deny, 1 cancelled: rq_cancel)
    const sa = summary.approvals.byCategory['session_approval']
    assert.ok(sa, 'session_approval category should exist')
    assert.equal(sa.total, 4)
    assert.equal(sa.approved, 2)
    assert.equal(sa.rejected, 1)
    assert.equal(sa.cancelled, 1)
    assert.equal(sa.approvalRate, 0.6667)
    assert.equal(sa.userApprovalRate, 0.6667)

    // Check session_question metrics
    const sq = summary.approvals.byCategory['session_question']
    assert.ok(sq, 'session_question category should exist')
    assert.equal(sq.total, 1)
    assert.equal(sq.approved, 1)

    // Verify exact segment traceability and follow-up remark capture on rq_allow
    const allowRec = summary.approvals.records.find((r) => r.trace.requestId === 'rq_allow')
    assert.ok(allowRec)
    assert.equal(allowRec.status, 'approved')
    assert.equal(allowRec.rawDecision, 'allow_once')
    assert.equal(allowRec.note, '可以跑，但先只跑 dry-run')
    assert.equal(allowRec.replyDelivery, 'message')
    assert.equal(allowRec.trace.sessionId, 'ses_norm_1')
    assert.equal(allowRec.trace.turnNumber, 1)
    assert.equal(allowRec.trace.requestSeq, 5)
    assert.equal(allowRec.trace.segmentFromSeq, 1)
    assert.ok((allowRec.trace.segmentToSeq ?? 0) >= 12, 'segment_to_seq extended to turn_ended')
    assert.equal(allowRec.trace.segmentSnapshot['userQuery'], '帮我更新部署脚本并运行测试')
    assert.match(String(allowRec.trace.segmentSnapshot['agentBefore'] ?? ''), /执行部署脚本校验/)
    assert.equal((allowRec.trace.segmentSnapshot['toolCall'] as Record<string, unknown>)['callId'], 'call_bash_1')

    // Verify secret scrubbing in deny remark
    const denyRec = summary.approvals.records.find((r) => r.trace.requestId === 'rq_deny')
    assert.ok(denyRec)
    assert.equal(denyRec.status, 'rejected')
    assert.equal(denyRec.replyDelivery, 'native')
    assert.ok(denyRec.note && !denyRec.note.includes('sk-supersecret1234567890'), 'secret must be scrubbed from note')
    assert.match(denyRec.note!, /不要动生产目录/)

    // Verify remarks buckets
    assert.ok(summary.approvals.remarks.onApprove.some((x) => x.note === '可以跑，但先只跑 dry-run'))
    assert.ok(summary.approvals.remarks.onReject.some((x) => x.note?.includes('不要动生产目录')))

    // Verify private session redaction
    const privRec = summary.approvals.records.find((r) => r.trace.requestId === 'rq_priv')
    assert.ok(privRec)
    assert.equal(privRec.status, 'approved')
    assert.equal(privRec.note, null, 'private session note must not be persisted')
    assert.equal(privRec.detail, null, 'private session detail must not be persisted')
    assert.equal(privRec.trace.segmentSnapshot['redacted'], true)
    assert.equal(privRec.trace.segmentSnapshot['userQuery'], undefined)

    // Verify token usage aggregation
    assert.equal(summary.overview.turns.tokens.input, 1200)
    assert.equal(summary.overview.turns.tokens.output, 350)
    assert.equal(summary.overview.turns.tokens.reasoning, 100)
    assert.equal(summary.overview.turns.tokens.cacheRead, 400)

    await Promise.all(appendPromises)
    dev.close()
  } finally {
    await env.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('analytics tracks full monitor task funnel, proposals (defer->approve->gate2), candidate edits/reverts, task reviews, doc approvals, snapshots & anonymization', async () => {
  const dataDir = tmpDataDir()
  const env = await makeEnv({ AA_DATA_DIR: dataDir, AA_ANALYTICS_BACKFILL_DELAY_MS: '60000' })
  try {
    // Pair device with a CLI agent + a super agent so Chief session & proposal dispatch both work
    const devPair = await env.pairDevice('mac-dev')
    const dev = new TestDevice(env, devPair.token, 'mac-dev')
    dev.agents = [
      { id: 'chief', name: 'Anywhere', kind: 'super', engine: { runtime: 'dsh' }, state: 'ready', capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false } },
      { id: 'claude', name: 'Claude', kind: 'cli', engine: { runtime: 'claude' }, state: 'ready', capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false } },
    ]
    await dev.connect()
    dev.handlers.set('node.lease.acquire', (q: { sessionId: string; cwd: string }) => ({ lease: { leaseId: 'ls_' + q.sessionId, deviceId: devPair.deviceId, cwd: q.cwd, sessionId: q.sessionId, acquiredAt: 1 } }))
    dev.handlers.set('node.lease.release', () => ({ released: true }))
    dev.handlers.set('node.session.open', (p: { sessionId: string; agentId: string; cwd?: string; title?: string; writes?: boolean }) => ({
      session: { id: p.sessionId, agentId: p.agentId, title: p.title ?? '', cwd: p.cwd ?? '/tmp/w', state: 'idle', startedBy: 'chief', writes: p.writes ?? true },
    }))
    dev.handlers.set('node.session.send', (p: { sessionId: string; inputId: string }) => ({ sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }))

    // Open Chief session so Chief provenance anchor resolves
    await dev.upsertSession('ses_chief_main', { agentId: 'chief', title: 'Anywhere', startedBy: 'device' })
    await dev.append('ses_chief_main', [
      ev('ses_chief_main', 'user_message', 1, { input: '处理监控员任务候选', evidence: 'acknowledged', origin: { kind: 'automation', source: 'hub' } }),
      ev('ses_chief_main', 'turn_started', 2, {}),
    ])

    // Seed Vault docs
    const seedDoc = async (path: string, body: string) => {
      const r = await env.http('POST', '/api/v1/docs/commit', {
        body: { session: 'system', lang: 'zh', writes: [{ path, body, base_revision: 0 }], description: 'seed' },
      })
      assert.equal(r.status, 200)
    }
    await seedDoc('inbox/tasks', '---\ntype: tasks\ncreated: 2026-11-28\n---\n# 待办清单\n\n## 待办\n\n- [ ] 已有待办\n')
    await seedDoc('projects/alpha', '---\ntype: project\nstatus: active\ncreated: 2026-11-28\n---\n# Alpha 项目\n\n## 目标\n完成实验\n\n## 下一步\n\n## 待办\n\n## 近期日志\n\n- 2026-11-28 初始化\n')

    // Test protected doc approval flow: E_APPROVAL_REQUIRED -> POST /docs/approvals -> commit
    const homeBody = '---\ntype: home\ncreated: 2026-11-28\n---\n# 首页\n\n```home\nmain: [todos]\nside: []\n```\n'
    const needApv = await env.http('POST', '/api/v1/docs/commit', {
      body: { session: 'ui', lang: 'zh', writes: [{ path: 'system/home', body: homeBody, base_revision: 0 }], description: 'create home' },
    })
    assert.equal(needApv.status, 428)
    const minted = await env.http('POST', '/api/v1/docs/approvals', {
      body: { session: 'ui', items: [{ path: 'system/home', body: homeBody }] },
    })
    assert.equal(minted.status, 200)
    const homeOk = await env.http('POST', '/api/v1/docs/commit', {
      body: { session: 'ui', lang: 'zh', approvalToken: minted.body.token, writes: [{ path: 'system/home', body: homeBody, base_revision: 0 }], description: 'create home approved' },
    })
    assert.equal(homeOk.status, 200)

    // Create information source + events + 2 windows (one skipped, one with candidates)
    const now = Date.now()
    await env.db.query(
      `INSERT INTO information_sources(id, kind, name, paused, cloud_analysis, created_at, updated_at)
       VALUES ('src_wx', 'wechat', '微信群与私聊', false, true, $1, $1)`,
      [now],
    )
    const ev1 = (await env.db.query<{ id: number }>(
      `INSERT INTO source_events(source_id, external_id, payload_hash, occurred_at, received_at, kind, actor, subject_id, subject_kind, text)
       VALUES ('src_wx', 'ext_1', 'h1', $1, $1, 'message', '广告号', 'grp_1', 'group', '低价代购广告无关消息') RETURNING id`,
      [now - 60_000],
    )).rows[0]!.id
    const ev2 = (await env.db.query<{ id: number }>(
      `INSERT INTO source_events(source_id, external_id, payload_hash, occurred_at, received_at, kind, actor, subject_id, subject_kind, text)
       VALUES ('src_wx', 'ext_2', 'h2', $1, $1, 'message', '导师', 'p_advisor', 'person', '请周五前提交Alpha论文摘要，同步更新实验记录，顺便帮我看一下旧稿，另外整理服务器部署脚本，以及检查一下GPU配额，并把组会纪要补上，还有把报销单放进待办。') RETURNING id`,
      [now - 30_000],
    )).rows[0]!.id

    await env.db.query(
      `INSERT INTO source_windows(id, source_id, subject_id, subject_kind, from_event_id, to_event_id, event_count, closed_reason, state, closed_at, session_id)
       VALUES
         ('win_skip_1', 'src_wx', 'grp_1', 'group', $1, $1, 1, 'idle', 'processing', $3, 'ses_mon_w1'),
         ('win_work_2', 'src_wx', 'p_advisor', 'person', $2, $2, 1, 'idle', 'processing', $3, 'ses_mon_w2')`,
      [ev1, ev2, now - 10_000],
    )

    const adminPrincipal = { kind: 'admin' as const }

    // 1) Monitor skips win_skip_1
    const skipRes = await env.core.chief.router.call('window_skip', { window: 'win_skip_1', reason: '群聊广告与用户无关' }, adminPrincipal)
    assert.equal(skipRes.ok, true)

    // 2) Monitor submits an invalid candidate (unverified quote) -> rejected by validation
    const badRes = await env.core.chief.router.call('candidate_write', {
      window: 'win_work_2',
      candidates: [{
        kind: 'task',
        title: '不存在的引用',
        goal: '测试校验失败记录',
        doneWhen: ['完成'],
        evidence: [{ externalId: 'ext_2', quote: '这段文字根本不在原消息中' }],
      }],
    }, adminPrincipal)
    assert.equal(badRes.ok, false)

    // 3) Monitor submits 6 task candidates + 1 doc_patch + 1 todo candidate
    const goodRes = await env.core.chief.router.call('candidate_write', {
      window: 'win_work_2',
      candidates: [
        { kind: 'task', title: '任务1-已做过应丢弃', goal: '查看旧稿', doneWhen: ['核实'], evidence: [{ externalId: 'ext_2', quote: '帮我看一下旧稿' }] },
        { kind: 'task', title: '任务2-SuperAgent自己做', goal: '补全组会纪要', doneWhen: ['写完纪要'], evidence: [{ externalId: 'ext_2', quote: '把组会纪要补上' }] },
        { kind: 'task', title: '任务3-直接转待办', goal: '周五前提交Alpha论文摘要', doneWhen: ['已提交'], evidence: [{ externalId: 'ext_2', quote: '周五前提交Alpha论文摘要' }] },
        { kind: 'task', title: '任务4-转待办审批卡', goal: '把报销单放进待办', doneWhen: ['加待办'], evidence: [{ externalId: 'ext_2', quote: '把报销单放进待办' }] },
        { kind: 'task', title: '任务5-生成执行提案', goal: '整理服务器部署脚本', doneWhen: ['脚本跑通'], evidence: [{ externalId: 'ext_2', quote: '整理服务器部署脚本' }] },
        { kind: 'task', title: '任务6-不可行丢弃', goal: '检查GPU配额', doneWhen: ['查清配额'], evidence: [{ externalId: 'ext_2', quote: '检查一下GPU配额' }] },
        {
          kind: 'doc_patch',
          title: '更新Alpha实验记录',
          target: { path: 'projects/alpha', section: '## 近期日志', base_revision: 1 },
          patch: { op: 'append', text: '- 导师提醒同步更新实验记录' },
          evidence: [{ externalId: 'ext_2', quote: '同步更新实验记录' }],
        },
        {
          kind: 'todo',
          title: '直接待办-报销',
          target: { path: 'inbox/tasks', section: '## 待办', base_revision: 1 },
          line: { text: '准备报销单' },
          evidence: [{ externalId: 'ext_2', quote: '把报销单放进待办' }],
        },
      ],
    }, adminPrincipal)
    assert.equal(goodRes.ok, true)
    const createdCands = (goodRes as { ok: true; candidates: Array<{ id: string; kind: string; title: string }> }).candidates
    assert.equal(createdCands.length, 8)
    const byTitle = (t: string) => createdCands.find((c) => c.title === t)!.id

    // Super Agent resolves Task 1 (dismissed)
    const res1 = await env.core.chief.router.call('candidate_resolve', {
      candidate: byTitle('任务1-已做过应丢弃'),
      outcome: 'dismissed',
      summary: '核对项目文档后确认旧稿已评审完毕',
    }, adminPrincipal)
    assert.equal(res1.ok, true)

    // Super Agent resolves Task 2 (super_agent_done)
    const res2 = await env.core.chief.router.call('candidate_resolve', {
      candidate: byTitle('任务2-SuperAgent自己做'),
      outcome: 'done',
      summary: '已直接将组会纪要补全到项目文档',
      doc_path: 'projects/alpha',
    }, adminPrincipal)
    assert.equal(res2.ok, true)

    // Super Agent converts Task 3 directly to todo (apply=true) via candidate_resolve(outcome='todo', todo={...})
    const res3 = await env.core.chief.router.call('candidate_resolve', {
      candidate: byTitle('任务3-直接转待办'),
      outcome: 'todo',
      summary: '需要用户本人周五前提交，直接写入待办',
      todo: { apply: true },
    }, adminPrincipal)
    assert.equal(res3.ok, true)

    // Super Agent converts Task 4 to pending todo approval card (apply=false), then user rejects that derived todo card!
    const res4 = await env.core.chief.router.call('candidate_resolve', {
      candidate: byTitle('任务4-转待办审批卡'),
      outcome: 'todo',
      summary: '先让用户确认是否加待办',
      todo: { apply: false },
    }, adminPrincipal)
    assert.equal(res4.ok, true)
    const derivedTodoId = (res4 as { ok: true; todoCandidate: { id: string } }).todoCandidate.id
    const rejDerived = await env.http('POST', `/api/v1/candidates/${derivedTodoId}/decide`, {
      body: { action: 'reject', reason: '报销已经交过了' },
    })
    assert.equal(rejDerived.status, 200)

    // Super Agent converts Task 5 to proposal -> User DEFERS with note -> User APPROVES with edit + note -> Gate 2 REJECTED with note
    const res5 = await env.core.chief.router.call('proposal_create', {
      candidate: byTitle('任务5-生成执行提案'),
      feasible: true,
      reason: '交给 Claude 执行脚本整理',
      target: { mode: 'new', agent: 'claude', device: devPair.deviceId, cwd: '/tmp/w', permission: 'write', title: '整理部署脚本' },
      message: '整理服务器部署脚本',
      done_when: ['脚本通过检查'],
      risk: 'medium',
    }, adminPrincipal)
    assert.equal(res5.ok, true)
    const propId = (res5 as { ok: true; proposal: { id: string } }).proposal.id

    const deferRes = await env.http('POST', `/api/v1/proposals/${propId}/decide`, {
      body: { action: 'defer', note: '先等晚上再跑' },
    })
    assert.equal(deferRes.status, 200)

    const approveProp = await env.http('POST', `/api/v1/proposals/${propId}/decide`, {
      body: { action: 'approve', message: '整理服务器部署脚本（仅测试目录）', note: '注意别改生产配置' },
    })
    assert.equal(approveProp.status, 200)
    const propTaskId = approveProp.body.proposal.taskId as string
    assert.ok(propTaskId)

    // Move task to review & trigger sweepAcceptances via GET /extraction/inbox (v4 A3 starts in drafting -> promote after 90s)
    await env.db.query(`UPDATE tasks SET state='review', result='脚本已整理完毕' WHERE id=$1`, [propTaskId])
    const inboxDraft = await env.http('GET', '/api/v1/extraction/inbox')
    assert.equal(inboxDraft.status, 200)
    assert.ok(inboxDraft.body.draftingAcceptances[0]?.id, 'Gate 2 sweep must create drafting acceptance card')
    await promoteTimedOutDraftAcceptances(env.db, {}, Date.now() + 95_000)
    const inboxRes = await env.http('GET', '/api/v1/extraction/inbox')
    assert.equal(inboxRes.status, 200)
    const accId = inboxRes.body.acceptances[0]?.id as string
    assert.ok(accId)
    const rejAcc = await env.http('POST', `/api/v1/acceptances/${accId}/decide`, {
      body: { action: 'reject', note: '缺少回滚步骤，请补齐' },
    })
    assert.equal(rejAcc.status, 200)

    // Super Agent marks Task 6 infeasible
    const res6 = await env.core.chief.router.call('proposal_create', {
      candidate: byTitle('任务6-不可行丢弃'),
      feasible: false,
      reason: '当前没有集群管理员权限',
    }, adminPrincipal)
    assert.equal(res6.ok, true)

    // User approves doc_patch WITH edit, then REVERTS the changeset!
    const docPatchId = byTitle('更新Alpha实验记录')
    const appDocPatch = await env.http('POST', `/api/v1/candidates/${docPatchId}/decide`, {
      body: {
        action: 'approve',
        reason: '微调文案后通过',
        payload: {
          kind: 'doc_patch',
          title: '更新Alpha实验记录（已微调）',
          confidence: 0.9,
          evidence: [{ sourceId: 'src_wx', externalId: 'ext_2', quote: '同步更新实验记录' }],
          target: { path: 'projects/alpha', section: '## 近期日志', base_revision: 1, create: false },
          patch: { op: 'append', text: '- 导师提醒本周五前同步更新实验记录' },
          why: '微调',
        },
      },
    })
    assert.equal(appDocPatch.status, 200)
    const docPatchCsId = appDocPatch.body.changesetId as string
    const revRes = await env.http('POST', `/api/v1/docs/revert/${docPatchCsId}`, { body: { session: 'ui' } })
    assert.equal(revRes.status, 200)

    // User rejects direct monitor todo candidate with note
    const directTodoId = byTitle('直接待办-报销')
    const rejDirectTodo = await env.http('POST', `/api/v1/candidates/${directTodoId}/decide`, {
      body: { action: 'reject', reason: '已在别处记录' },
    })
    assert.equal(rejDirectTodo.status, 200)

    // Super Agent task review (multi-round: reject with note -> accept with note)
    const chiefTask = await env.core.chief.tasks.create('chief', { title: '分析实验日志', goal: '输出报告', origin: 'chief' })
    await env.core.chief.tasks.update(chiefTask.id, { state: 'review', result: '初版完成' })
    const rr1 = await env.core.chief.router.call('review_request', { task: chiefTask.id, summary: '请验收初版报告' }, adminPrincipal)
    assert.equal(rr1.ok, true)
    const trRej = await env.http('POST', `/api/v1/tasks/${chiefTask.id}/review`, {
      body: { decision: 'reject', result: '图表缺少误差棒' },
    })
    assert.equal(trRej.status, 200)
    await env.core.chief.tasks.update(chiefTask.id, { state: 'review', result: '已补误差棒' })
    const rr2 = await env.core.chief.router.call('review_request', { task: chiefTask.id, summary: '已补误差棒，请再次验收' }, adminPrincipal)
    assert.equal(rr2.ok, true)
    const trAcc = await env.http('POST', `/api/v1/tasks/${chiefTask.id}/review`, {
      body: { decision: 'accept', result: '这次很清晰，通过' },
    })
    assert.equal(trAcc.status, 200)

    // ── Verify comprehensive summary ────────────────────────────────────────────────────────────────────────
    const summary = await env.core.analytics.buildSummary()

    // Monitor window & rejection stats
    assert.equal(summary.monitor.windows.total, 2)
    assert.equal(summary.monitor.windows.byState['skipped'], 1)
    assert.equal(summary.monitor.windows.byState['done'], 1)
    assert.equal(summary.monitor.windows.withWorkerSession, 2)
    assert.equal(summary.monitor.windows.skipReasons.length, 1)
    assert.equal(summary.monitor.windows.skipReasons[0]?.reason, '群聊广告与用户无关')
    assert.equal(summary.monitor.windows.skipReasons[0]?.monitorSessionId, 'ses_mon_w1')
    assert.equal(summary.monitor.windows.candidateWriteRejections.total, 1)
    assert.equal(summary.monitor.windows.candidateWriteRejections.byCode['evidence'], 1)

    // Monitor task funnel (exact user requirements!)
    const tf = summary.monitor.taskFunnel
    assert.equal(tf.proposedByMonitor, 6)
    assert.equal(tf.pending, 0)
    assert.equal(tf.discardedTotal, 2)
    assert.equal(tf.discardedBySuperAgent, 1)
    assert.equal(tf.infeasibleDiscarded, 1)
    assert.equal(tf.handledBySuperAgentDirectly, 1)
    assert.equal(tf.convertedToTodoTotal, 2)
    assert.equal(tf.convertedToTodoDirect, 1)
    assert.equal(tf.convertedToTodoPendingCard, 1)
    assert.equal(tf.convertedToTodoOutcomes.applied, 1)
    assert.equal(tf.convertedToTodoOutcomes.userRejected, 1)
    assert.equal(tf.convertedToProposal, 1)
    assert.equal(tf.proposalOutcomes.failed, 1) // rejected at Gate 2
    assert.equal(summary.monitor.candidates.totalMonitorProduced, 8)
    assert.equal(summary.monitor.candidates.totalDerivedFromTask, 2)

    // Doc patch & direct todo funnels
    assert.equal(summary.monitor.docPatchFunnel.proposedByMonitor, 1)
    assert.equal(summary.monitor.docPatchFunnel.userApprovedApplied, 1)
    assert.equal(summary.monitor.docPatchFunnel.editedBeforeApprove, 1)
    assert.equal(summary.monitor.docPatchFunnel.revertedAfterApply, 1)
    assert.equal(summary.monitor.directTodoFunnel.proposedByMonitor, 1)
    assert.equal(summary.monitor.directTodoFunnel.userRejected, 1)

    // Traceability on monitor task items (monitor_session_id + chief_session_id + seq range!)
    const task2Item = summary.monitor.items.find((i) => i.candidateId === byTitle('任务2-SuperAgent自己做'))
    assert.ok(task2Item)
    assert.equal(task2Item.disposition, 'super_agent_done')
    assert.equal(task2Item.resolutionDocPath, 'projects/alpha')
    assert.equal(task2Item.trace.monitorSessionId, 'ses_mon_w2')
    assert.equal(task2Item.trace.chiefSessionId, 'ses_chief_main')
    assert.equal(task2Item.trace.chiefSeqFrom, 2)

    // Proposal Gate 1 decision history preserves BOTH defer note and approve note!
    const propApv = summary.approvals.records.find((r) => r.category === 'proposal_gate1' && r.trace.proposalId === propId)
    assert.ok(propApv)
    assert.equal(propApv.status, 'approved')
    assert.equal(propApv.note, '注意别改生产配置')
    assert.equal(propApv.editedByUser, true)
    assert.equal(propApv.decisionHistory.length, 2)
    assert.ok(summary.approvals.remarks.onDefer.some((r) => r.note === '先等晚上再跑'))
    assert.ok(summary.approvals.remarks.onApprove.some((r) => r.note === '注意别改生产配置'))

    // Gate 2 acceptance rejection remark
    const accApv = summary.approvals.records.find((r) => r.category === 'acceptance_gate2' && r.trace.acceptanceId === accId)
    assert.ok(accApv)
    assert.equal(accApv.status, 'rejected')
    assert.equal(accApv.note, '缺少回滚步骤，请补齐')

    // Multi-round task reviews (both reject and accept preserved!)
    const trCat = summary.approvals.byCategory['task_review']
    assert.ok(trCat)
    assert.equal(trCat.total, 2)
    assert.equal(trCat.approved, 1)
    assert.equal(trCat.rejected, 1)
    assert.ok(summary.approvals.remarks.onReject.some((r) => r.note === '图表缺少误差棒'))
    assert.ok(summary.approvals.remarks.onApprove.some((r) => r.note === '这次很清晰，通过'))

    // Protected document approval & commit failure stats
    assert.equal(summary.approvals.byCategory['doc_approval']?.approved, 1)
    assert.equal(summary.overview.documents.commitFailuresByCode['E_APPROVAL_REQUIRED'], 1)
    assert.equal(summary.overview.documents.revertedByAuthorGroup['extract'], 1)

    // ── Materialized snapshots (DB + disk under ${AA_DATA_DIR}/analytics/) ──────────────────────────────────
    const snap = await env.core.analytics.refreshSnapshots()
    assert.equal(snap.cumulativeKey, 'cumulative:latest')
    assert.ok(snap.dailyKeys.length >= 1)
    const latestFile = join(dataDir, 'analytics', 'summary-latest.json')
    const manifestFile = join(dataDir, 'analytics', 'manifest.json')
    assert.ok(existsSync(latestFile), 'summary-latest.json must exist on disk')
    assert.ok(existsSync(manifestFile), 'manifest.json must exist on disk')
    const parsedLatest = JSON.parse(readFileSync(latestFile, 'utf8'))
    assert.equal(parsedLatest.monitor.taskFunnel.proposedByMonitor, 6)
    const dbSnap = (await env.db.query<{ snapshot_key: string }>(`SELECT snapshot_key FROM analytics_snapshots WHERE scope IN ('cumulative','daily')`)).rows
    assert.ok(dbSnap.some((r) => r.snapshot_key === 'cumulative:latest'))

    // ── Volunteer research anonymization export ─────────────────────────────────────────────────────────────
    const anonBundle = await env.core.analytics.exportBundle({ anonymize: true, stripFreeText: true })
    assert.equal(anonBundle.mode, 'research_anonymized')
    const serialized = JSON.stringify(anonBundle)
    assert.ok(!serialized.includes('ses_chief_main'), 'raw session id must not leak in anonymized export')
    assert.ok(!serialized.includes('ses_mon_w2'), 'raw monitor session id must not leak in anonymized export')
    assert.ok(!serialized.includes('注意别改生产配置'), 'free text must be redacted when stripFreeText=true')
    assert.ok(!serialized.includes(propId), 'raw proposal id must not leak')
    // Referential integrity preserved across anonymized entities!
    const anonPropRec = anonBundle.summary.approvals.records.find((r) => r.category === 'proposal_gate1')
    const anonTask5 = anonBundle.summary.monitor.items.find((i) => i.disposition === 'converted_to_proposal')
    assert.ok(anonPropRec && anonTask5)
    assert.equal(anonPropRec.trace.proposalId, anonTask5.trace.proposalId)
    assert.equal(anonPropRec.trace.candidateId, anonTask5.candidateId)

    // ── Idempotent historical backfill ──────────────────────────────────────────────────────────────────────
    await env.db.query(`DELETE FROM analytics_approvals; DELETE FROM analytics_monitor_items`)
    const bf1 = await env.core.analytics.backfill()
    assert.ok(bf1.monitorItems >= 8)
    assert.ok(bf1.proposals >= 1)
    assert.ok(bf1.acceptances >= 1)
    const bf2 = await env.core.analytics.backfill()
    assert.equal(bf2.proposals, 0, 'second backfill must not duplicate proposals')
    assert.equal(bf2.acceptances, 0, 'second backfill must not duplicate acceptances')
    const afterBf = await env.core.analytics.buildSummary()
    assert.equal(afterBf.monitor.taskFunnel.proposedByMonitor, 6)
    assert.equal(afterBf.monitor.taskFunnel.handledBySuperAgentDirectly, 1)
    assert.equal(afterBf.monitor.taskFunnel.discardedBySuperAgent, 1)
    assert.equal(afterBf.monitor.taskFunnel.infeasibleDiscarded, 1)
    assert.equal(afterBf.monitor.taskFunnel.convertedToTodoTotal, 2)
    assert.equal(afterBf.monitor.taskFunnel.convertedToProposal, 1)
    assert.equal(afterBf.monitor.docPatchFunnel.revertedAfterApply, 1)

    dev.close()
  } finally {
    await env.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('analytics is strictly fail-open and never disrupts primary platform operations when disabled or failing', async () => {
  const dataDir = tmpDataDir()
  const env = await makeEnv({ AA_DATA_DIR: dataDir, AA_ANALYTICS_ENABLED: 'true', AA_ANALYTICS_BACKFILL_DELAY_MS: '60000' })
  try {
    // Deliberately break analytics tables to simulate a DB failure isolated to analytics
    await env.db.query(`DROP TABLE analytics_events, analytics_approvals, analytics_monitor_items`)

    const devPair = await env.pairDevice('dev-failopen')
    const dev = new TestDevice(env, devPair.token, 'dev-failopen')
    await dev.connect()
    dev.handlers.set('node.session.answer', () => ({ accepted: true }))

    await dev.upsertSession('ses_fo_1', { title: '正常业务不能受影响' })
    await dev.append('ses_fo_1', [
      ev('ses_fo_1', 'app_request', 1, { requestId: 'rq_fo', type: 'approval', requestKind: 'approval', action: 'bash', detail: 'echo ok' }),
    ])
    const ans = await env.http('POST', '/api/v1/sessions/ses_fo_1/answers', {
      body: { requestId: 'rq_fo', by: 'user', decision: 'allow_once', message: '继续' },
    })
    assert.equal(ans.status, 202)
    assert.equal(ans.body.accepted, true)

    const doc = await env.http('POST', '/api/v1/docs/commit', {
      body: { session: 'ui', lang: 'zh', writes: [{ path: 'notes/ok', body: '---\ntype: note\ncreated: 2026-11-28\n---\n# OK\n\n## 核心结论\n正常\n\n## 记录\n测试\n', base_revision: 0 }], description: 'must succeed' },
    })
    assert.equal(doc.status, 200)
    assert.equal(doc.body.ok, true)

    await env.core.analytics.flush()
    assert.ok(env.core.analytics.recorder.stats.errors > 0, 'errors were caught and counted safely inside background queue')
    dev.close()
  } finally {
    await env.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
