/**
 * End-to-end verification of Super Agent (and Project Bot) unified async queueing:
 * Real PostgreSQL + Core Hub + real DeviceNode + real createDshAdapter (simulated DSH HostChannel).
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DeviceNode, DraftEmitter, fileTokenStore } from '../../../node/src/index.ts'
// @ts-expect-error production runtime is plain ESM
import { createDshAdapter } from '../../../agents/runtime/adapter.mjs'
import { createProposal } from '../src/proposals/service.ts'
import { flushDebouncedUserTurnReports, reportUserTurnToSupervisor } from '../src/chief/user-turn-report.ts'
import { makeEnv, stopShared, waitFor, ADMIN, type Env } from './helpers.ts'

after(async () => { await stopShared() })

async function pairChiefToken(env: Env): Promise<string> {
  const code = await env.auth.createPairingCode({ kind: 'admin' }, { role: 'client', agent: true })
  const r = await env.auth.pair(
    {
      protocolVersions: ['1.0'],
      pairingCode: code.pairingCode,
      device: { id: 'chief-host-' + Math.random().toString(36).slice(2, 6), name: 'chief', platform: 'linux', os: { name: 'linux' }, app: { name: 'test', version: '0' } },
      client: { kind: 'node', version: '0' },
    },
    '127.0.0.1',
  )
  return r.deviceToken
}

async function mcpCall(env: Env, token: string, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const r = await env.http('POST', '/api/v1/mcp', {
    token,
    body: { jsonrpc: '2.0', id: Math.floor(Math.random() * 10_000), method: 'tools/call', params: { name, arguments: args } },
  })
  assert.equal(r.status, 200, `MCP HTTP status for ${name}: ${JSON.stringify(r.body)}`)
  const text = r.body?.result?.content?.[0]?.text
  assert.equal(typeof text, 'string', `MCP text payload missing for ${name}: ${JSON.stringify(r.body)}`)
  return JSON.parse(text) as Record<string, unknown>
}

interface RecordedDshSend {
  platformSessionId: string
  nativeSessionId: string
  inputId: string
  text: string
  origin?: { kind?: string; source?: string }
  hidden?: boolean
}

/** Realistic simulated DSH HostChannel: async turn/start after `send`, stays running until `finishTurn()`. */
function createMockDshHostChannel() {
  const listeners = new Set<(m: unknown) => void>()
  const emit = (m: unknown) => { for (const fn of listeners) fn(m) }
  const nativeByPlatform = new Map<string, string>()
  const seqByNative = new Map<string, number>()
  const turnByNative = new Map<string, number>()
  const sends: RecordedDshSend[] = []
  const stops: string[] = []
  let disposed = false

  const nextSeq = (nativeId: string) => {
    const n = (seqByNative.get(nativeId) ?? 0) + 1
    seqByNative.set(nativeId, n)
    return n
  }

  const channel = {
    ready: Promise.resolve({}),
    dead: false,
    onMessage(cb: (m: unknown) => void) {
      listeners.add(cb)
      return () => { listeners.delete(cb) }
    },
    send() {},
    async request(method: string, params: Record<string, unknown> = {}) {
      if (method === 'open') {
        const psid = String(params.platformSessionId)
        const botId = typeof params.botId === 'string' && params.botId ? params.botId : 'chief'
        const nativeId = nativeByPlatform.get(psid) ?? `native:${botId}:${psid}`
        nativeByPlatform.set(psid, nativeId)
        return { engineRef: nativeId, botId }
      }
      if (method === 'state') {
        return { bots: {}, questions: {}, work: { approvals: [] } }
      }
      if (method === 'models') {
        return { models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }], model: 'deepseek-chat', canSwitch: true, source: 'runtime' }
      }
      if (method === 'send') {
        const psid = String(params.platformSessionId)
        const nativeId = nativeByPlatform.get(psid) ?? `native:chief:${psid}`
        const rec: RecordedDshSend = {
          platformSessionId: psid,
          nativeSessionId: nativeId,
          inputId: String(params.inputId ?? ''),
          text: String(params.text ?? ''),
          ...(params.origin && typeof params.origin === 'object' ? { origin: params.origin as { kind?: string; source?: string } } : {}),
          ...(params.hidden === true ? { hidden: true } : {}),
        }
        sends.push(rec)
        // Simulate real async IPC delay between `send` RPC response and DSH emitting `user/message` + `turn/start`.
        const turnNo = (turnByNative.get(nativeId) ?? 0) + 1
        turnByNative.set(nativeId, turnNo)
        setTimeout(() => {
          if (disposed) return
          const isHidden = rec.hidden === true
          const isAuto = rec.origin?.kind && rec.origin.kind !== 'user'
          const source = isHidden || isAuto
            ? {
                kind: 'bot',
                role: 'anywhere-wake',
                anywhereKind: isHidden ? 'anywhere-daily-digest' : 'anywhere-event',
                ...(rec.origin ? { anywhereOrigin: rec.origin } : {}),
                ...(rec.inputId ? { anywhereInputId: rec.inputId } : {}),
              }
            : { kind: 'user' }
          emit({
            type: 'session-event',
            id: nativeId,
            event: {
              type: 'user/message',
              seq: nextSeq(nativeId),
              data: { message: { id: `m_${rec.inputId}`, content: [{ type: 'text', text: rec.text }], source } },
            },
          })
          emit({
            type: 'session-event',
            id: nativeId,
            event: { type: 'turn/start', seq: nextSeq(nativeId), data: { turn: turnNo } },
          })
        }, 15)
        return { sent: true }
      }
      if (method === 'stop') {
        const psid = String(params.platformSessionId ?? '')
        stops.push(psid)
        const nativeId = nativeByPlatform.get(psid)
        if (nativeId) {
          const turnNo = turnByNative.get(nativeId) ?? 1
          setTimeout(() => {
            if (disposed) return
            emit({
              type: 'session-event',
              id: nativeId,
              event: { type: 'turn/end', seq: nextSeq(nativeId), data: { turn: turnNo, reason: { kind: 'aborted' } } },
            })
          }, 10)
        }
        return { stopped: true, running: false }
      }
      return {}
    },
    async dispose() {
      disposed = true
      channel.dead = true
      listeners.clear()
    },
  }

  const finishTurn = (platformSessionId: string, replyText: string) => {
    const nativeId = nativeByPlatform.get(platformSessionId)
    assert.ok(nativeId, `no native session for ${platformSessionId}`)
    const turnNo = turnByNative.get(nativeId) ?? 1
    emit({
      type: 'session-event',
      id: nativeId,
      event: {
        type: 'assistant/message',
        seq: nextSeq(nativeId),
        data: { message: { id: `asst_${turnNo}`, content: [{ type: 'text', text: replyText }] } },
      },
    })
    emit({
      type: 'session-event',
      id: nativeId,
      event: {
        type: 'turn/end',
        seq: nextSeq(nativeId),
        data: { turn: turnNo, reason: { kind: 'completed' } },
      },
    })
  }

  const emitCompaction = (platformSessionId: string, phase: 'start' | 'end') => {
    const nativeId = nativeByPlatform.get(platformSessionId)
    assert.ok(nativeId, `no native session for ${platformSessionId}`)
    emit({
      type: 'session-event',
      id: nativeId,
      event: {
        type: phase === 'start' ? 'compaction/start' : 'compaction/end',
        seq: nextSeq(nativeId),
        data: {},
      },
    })
  }

  return { channel, sends, stops, finishTurn, emitCompaction }
}

async function startRealChiefDeviceNode(env: Env, opts: { deviceName?: string } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aa-super-queue-')))
  for (const sub of ['home', 'node', 'workspace', 'vault', 'shell']) {
    mkdirSync(join(dir, sub), { recursive: true })
  }
  const mock = createMockDshHostChannel()
  const chiefAdapter = createDshAdapter({
    channel: mock.channel,
    DraftEmitter,
    model: 'deepseek-chat',
    role: 'chief',
  })
  const projectBotAdapter = createDshAdapter({
    channel: mock.channel,
    DraftEmitter,
    model: 'deepseek-chat',
    role: 'chief',
    fixedBotId: 'bot_proj_1',
  })
  const projectBot2Adapter = createDshAdapter({
    channel: mock.channel,
    DraftEmitter,
    model: 'deepseek-chat',
    role: 'chief',
    fixedBotId: 'bot_proj_2',
  })
  const wsUrl = env.base.replace(/^http/, 'ws') + '/api/v1/link'
  const pairCode = await env.auth.createPairingCode({ kind: 'admin' }, { role: 'device' })
  const store = fileTokenStore(join(dir, 'node', 'device-token.json'))
  const loc = (sub: string) => ({ path: join(dir, sub), source: 'env' as const })
  const node = new DeviceNode({
    hubUrl: wsUrl,
    stateDir: join(dir, 'node'),
    homeDir: join(dir, 'home'),
    locations: { home: loc('home'), workspace: loc('workspace'), vault: loc('vault'), shellData: loc('shell') },
    store,
    device: { name: opts.deviceName ?? 'Super Host', platform: 'macos', os: { name: 'darwin' }, app: { name: 'Test Chief', version: '0.1.0' } },
    agents: [
      { id: 'chief', name: 'Anywhere', kind: 'super', model: 'deepseek-chat', eagerResume: true, adapter: chiefAdapter },
      { id: 'bot_proj_1', name: 'Alpha 管家', kind: 'server-bot', model: 'deepseek-chat', eagerResume: true, adapter: projectBotAdapter },
      { id: 'bot_proj_2', name: 'Beta 管家', kind: 'server-bot', model: 'deepseek-chat', eagerResume: true, adapter: projectBot2Adapter },
    ],
    backoff: { baseMs: 20, capMs: 100 },
  })
  await node.link.pair(pairCode.pairingCode)
  await node.start()
  const deviceId = store.load()!.deviceId
  await waitFor(() => env.hub.isOnline(deviceId), 5_000)
  const cleanup = async () => {
    await node.stop().catch(() => undefined)
    await chiefAdapter.dispose().catch(() => undefined)
    await projectBotAdapter.dispose().catch(() => undefined)
    await projectBot2Adapter.dispose().catch(() => undefined)
    rmSync(dir, { recursive: true, force: true })
  }
  return { node, deviceId, mock, cleanup }
}

async function openSseQueueCollector(env: Env, sessionId: string) {
  const ac = new AbortController()
  const queueFrames: Array<{ revision: number; items: Array<Record<string, unknown>> }> = []
  const res = await fetch(`${env.base}/api/v1/stream`, {
    headers: { authorization: `Bearer ${ADMIN}`, accept: 'text/event-stream' },
    signal: ac.signal,
  })
  assert.equal(res.status, 200)
  const reader = res.body!.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  const pump = (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        buf += decoder.decode(value, { stream: true })
        let idx: number
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, idx)
          buf = buf.slice(idx + 2)
          const dataLine = frame.split('\n').find((l) => l.startsWith('data: '))
          if (!dataLine) continue
          try {
            const parsed = JSON.parse(dataLine.slice(6)) as { type?: string; sessionId?: string; queue?: { sessionId?: string; revision: number; items: Array<Record<string, unknown>> } }
            if (parsed.type === 'queue' && parsed.queue && (parsed.sessionId === sessionId || parsed.queue.sessionId === sessionId)) {
              queueFrames.push(parsed.queue)
            }
          } catch { /* ignore non-JSON frames */ }
        }
      }
    } catch { /* aborted on cleanup */ }
  })()
  return {
    queueFrames,
    close: async () => {
      ac.abort()
      await reader.cancel().catch(() => undefined)
      await pump.catch(() => undefined)
    },
  }
}

test('Super Agent busy with multi-source messages (daily report, user, reminder, receipt, user): unified FIFO queue, SSE visibility, cancel permissions, zero turn interruption', async () => {
  const dayNow = Date.parse('2026-12-02T14:00:00+08:00')
  const env = await makeEnv({}, { chiefNow: () => dayNow, docNow: () => dayNow })
  let dev: Awaited<ReturnType<typeof startRealChiefDeviceNode>> | undefined
  let sse: { queueFrames: Array<{ revision: number; items: Array<Record<string, unknown>> }>; close: () => Promise<void> } | undefined
  try {
    dev = await startRealChiefDeviceNode(env)
    // Open Chief's permanent session
    const opened = await env.http('POST', '/api/v1/sessions', {
      body: { deviceId: dev.deviceId, agentId: 'chief', mode: 'new' },
    })
    assert.equal(opened.status, 201, JSON.stringify(opened.body))
    const chiefSid = opened.body.session.id as string

    sse = await openSseQueueCollector(env, chiefSid)

    // Start Turn 1 (human user message) -> Super Agent enters running state
    const t1 = await env.http('POST', `/api/v1/sessions/${chiefSid}/messages`, {
      body: { text: '先帮我梳理 Q4 架构排期', when: 'now' },
    })
    assert.equal(t1.status, 202, JSON.stringify(t1.body))
    assert.equal(t1.body.landed, 'prompt')

    await waitFor(async () => {
      const snap = await env.http('GET', `/api/v1/sessions/${chiefSid}/snapshot`)
      return snap.body.session?.state === 'running' && dev!.mock.sends.length === 1
    }, 5_000)

    // ── While Turn 1 is actively running, send 5 messages from 5 distinct sources in exact chronological order ──

    // #1: Daily report handoff (`report_handoff`, `hidden: true`, raw internal prompt instructions)
    const reportWakeId = await env.core.chief.wakes.enqueue({
      kind: 'report_handoff',
      priority: 68,
      hidden: true,
      dedupeKey: 'e2e-report-handoff-1',
      text: '[内部转告提示词] 报告员已完成每日日报，请勿向用户暴露内部编号，原样读取后整理转告。',
      payload: {
        reportKind: 'daily_digest',
        reportLabel: '每日日报',
        periodKey: '2026-12-02',
        headline: '今日完成 3 项核心推进',
      },
    })
    assert.ok(reportWakeId)
    await waitFor(async () => {
      const snap = await env.http('GET', `/api/v1/sessions/${chiefSid}/snapshot`)
      return (snap.body.queue?.items?.length ?? 0) === 1
    }, 5_000)

    // #2: Human user message A
    const userA = await env.http('POST', `/api/v1/sessions/${chiefSid}/messages`, {
      body: { text: '顺便帮我看一下明天的会议安排', when: 'after_turn' },
    })
    assert.equal(userA.status, 202)
    assert.equal(userA.body.landed, 'queue')
    const userAInputId = userA.body.inputId as string
    await waitFor(async () => {
      const snap = await env.http('GET', `/api/v1/sessions/${chiefSid}/snapshot`)
      return (snap.body.queue?.items?.length ?? 0) === 2
    }, 5_000)

    // #3: Scheduled reminder (`reminder_due`)
    const remWakeId = await env.core.chief.wakes.enqueue({
      kind: 'reminder_due',
      priority: 80,
      dedupeKey: 'e2e-rem-1',
      text: '提醒到期：下午 3 点架构评审（请自然提醒用户，不要暴露内部编号）',
      payload: { reminderId: 'rem_1', title: '下午 3 点架构评审', body: '准备 RFC 文档' },
    })
    assert.ok(remWakeId)
    await waitFor(async () => {
      const snap = await env.http('GET', `/api/v1/sessions/${chiefSid}/snapshot`)
      return (snap.body.queue?.items?.length ?? 0) === 3
    }, 5_000)

    // #4: Dispatch receipt (`turn_done` with `receipt: true, replyTo: 'chief'`) via ChiefEvents
    env.core.chief.events.emit({
      kind: 'turn_done',
      sessionId: 'ses_worker_1',
      deviceId: dev.deviceId,
      summary: 'Delivery req_alpha completed (done)',
      replySummary: 'API 限流补丁已完成并通过单测',
      details: { receipt: true, replyTo: 'chief', requestId: 'req_alpha', outcome: 'done' },
    })
    await waitFor(async () => {
      const snap = await env.http('GET', `/api/v1/sessions/${chiefSid}/snapshot`)
      return (snap.body.queue?.items?.length ?? 0) === 4
    }, 5_000)

    // #5: Human user message B
    const userB = await env.http('POST', `/api/v1/sessions/${chiefSid}/messages`, {
      body: { text: '最后给我发一份简要结论', when: 'after_turn' },
    })
    assert.equal(userB.status, 202)
    assert.equal(userB.body.landed, 'queue')
    const userBInputId = userB.body.inputId as string
    await waitFor(async () => {
      const snap = await env.http('GET', `/api/v1/sessions/${chiefSid}/snapshot`)
      return (snap.body.queue?.items?.length ?? 0) === 5
    }, 5_000)

    // ── Assertions while Turn 1 is STILL running ──
    assert.equal(dev.mock.sends.length, 1, 'Turn 1 must NOT be interrupted or spliced by any of the 5 incoming messages')
    assert.equal(dev.mock.stops.length, 0, 'stop must never be invoked while queueing')

    const snap = await env.http('GET', `/api/v1/sessions/${chiefSid}/snapshot`)
    const items = snap.body.queue.items as Array<{ inputId: string; position: number; preview?: string; origin?: { kind: string; source?: string }; cancellable?: boolean }>
    assert.equal(items.length, 5)
    assert.deepEqual(items.map((x) => x.position), [0, 1, 2, 3, 4])

    // Exact FIFO arrival order across mixed sources (all items are cancellable & force-sendable)
    assert.equal(items[0]!.origin?.kind, 'automation')
    assert.equal(items[0]!.origin?.source, 'report_handoff:daily_digest')
    assert.equal(items[0]!.cancellable, true)
    assert.equal(items[0]!.preview, '每日日报 · 2026-12-02：今日完成 3 项核心推进', 'report preview must be clean human summary, not raw prompt')

    assert.equal(items[1]!.inputId, userAInputId)
    assert.equal(items[1]!.origin?.kind, 'user')
    assert.equal(items[1]!.cancellable, true)
    assert.equal(items[1]!.preview, '顺便帮我看一下明天的会议安排')

    assert.equal(items[2]!.origin?.kind, 'automation')
    assert.equal(items[2]!.origin?.source, 'wake:reminder_due')
    assert.equal(items[2]!.cancellable, true)
    assert.match(items[2]!.preview ?? '', /下午 3 点架构评审/)

    assert.equal(items[3]!.origin?.kind, 'automation')
    assert.equal(items[3]!.origin?.source, 'wake:turn_done')
    assert.equal(items[3]!.cancellable, true)
    assert.equal(items[3]!.preview, '任务回执（完成）：API 限流补丁已完成并通过单测')
    assert.doesNotMatch(items[3]!.preview ?? '', /Delivery req_alpha/)

    assert.equal(items[4]!.inputId, userBInputId)
    assert.equal(items[4]!.origin?.kind, 'user')
    assert.equal(items[4]!.cancellable, true)
    assert.equal(items[4]!.preview, '最后给我发一份简要结论')

    // SSE stream pushed the live 5-item queue state to connected Desktop/Mobile clients
    await waitFor(() => sse!.queueFrames.some((f) => f.items.length === 5), 3_000)

    // Legacy `/api/v1/chief/wakes/next` must not steal or duplicate wakes managed by WakeDispatcher
    const pollNext = await env.http('GET', '/api/v1/chief/wakes/next?targetAgentId=*')
    assert.equal(pollNext.status, 200)
    assert.equal(pollNext.body.wake, null)

    // ── Verify edit stays user-only while cancel / steer are allowed for automatic items too ──
    const editRem = await env.http('PATCH', `/api/v1/sessions/${chiefSid}/queue/${items[2]!.inputId}`, { body: { text: 'hijack' } })
    assert.equal(editRem.status, 403)
    assert.equal(editRem.body.error?.code, 'E_FORBIDDEN')
    assert.equal(editRem.body.error?.details?.code, 'not_cancellable')

    // User's own queued message A CAN be cancelled
    const delUserA = await env.http('DELETE', `/api/v1/sessions/${chiefSid}/queue/${userAInputId}`)
    assert.equal(delUserA.status, 200, JSON.stringify(delUserA.body))
    assert.equal(delUserA.body.withdrawn, true)
    assert.equal(delUserA.body.queue.items.length, 4)

    // ── Complete turns one by one and verify strict FIFO single-turn draining ──
    dev.mock.finishTurn(chiefSid, 'Q4 排期已梳理完成。')
    await waitFor(() => dev!.mock.sends.length === 2, 5_000)
    // Pause briefly to confirm promptPending prevented bursting #3/#4/#5 into Turn 2!
    await new Promise((r) => setTimeout(r, 150))
    assert.equal(dev.mock.sends.length, 2, 'must send strictly ONE queued turn at a time (no burst before turn/start)')
    assert.equal(dev.mock.sends[1]!.origin?.source, 'report_handoff:daily_digest')
    assert.equal(dev.mock.sends[1]!.hidden, true, 'hidden report wake keeps hidden=true through DeviceNode -> DSH')

    dev.mock.finishTurn(chiefSid, '今天的每日日报已完成，共有 3 项核心推进。')
    await waitFor(() => dev!.mock.sends.length === 3, 5_000)
    await new Promise((r) => setTimeout(r, 150))
    assert.equal(dev.mock.sends.length, 3)
    assert.equal(dev.mock.sends[2]!.origin?.source, 'wake:reminder_due')

    dev.mock.finishTurn(chiefSid, '提醒你：下午 3 点有架构评审。')
    await waitFor(() => dev!.mock.sends.length === 4, 5_000)
    await new Promise((r) => setTimeout(r, 150))
    assert.equal(dev.mock.sends.length, 4)
    assert.equal(dev.mock.sends[3]!.origin?.source, 'wake:turn_done')

    dev.mock.finishTurn(chiefSid, '收到回执：API 限流补丁已完成。')
    await waitFor(() => dev!.mock.sends.length === 5, 5_000)
    await new Promise((r) => setTimeout(r, 150))
    assert.equal(dev.mock.sends.length, 5)
    assert.equal(dev.mock.sends[4]!.text, '最后给我发一份简要结论')
    assert.equal(dev.mock.sends[4]!.origin?.kind, 'user')

    dev.mock.finishTurn(chiefSid, '这是最终简要结论。')
    await waitFor(async () => {
      const s = await env.http('GET', `/api/v1/sessions/${chiefSid}/snapshot`)
      return s.body.session?.state === 'idle' && (s.body.queue?.items?.length ?? 0) === 0
    }, 5_000)

    // Verify hidden daily report prompt was NOT leaked as a user_message bubble, while its assistant reply IS present
    const finalSnap = await env.http('GET', `/api/v1/sessions/${chiefSid}/snapshot`)
    const evs = finalSnap.body.events as Array<{ kind: string; input?: string; text?: string }>
    assert.ok(!evs.some((e) => e.kind === 'user_message' && (e.input ?? '').includes('[内部转告提示词]')), 'hidden report prompt must not appear as user bubble')
    assert.ok(evs.some((e) => e.kind === 'text_delta' && (e.text ?? '').includes('今天的每日日报已完成')), 'assistant reply to daily report must appear in transcript')
    assert.ok(!evs.some((e) => e.kind === 'user_message' && (e.input ?? '').includes('明天的会议安排')), 'cancelled user A message must never be delivered')
  } finally {
    await sse?.close()
    await dev?.cleanup()
    await env.close()
  }
})

test('Legacy non-worker daily-digest/run while Super Agent is busy queues into unified SessionQueue as cancellable/force-sendable hidden daily_digest', async () => {
  // 23:10 Asia/Shanghai (past default 23:00 daily digest schedule; disable quiet hours so daily_digest fires immediately)
  const lateNow = Date.parse('2026-12-02T23:10:00+08:00')
  const env = await makeEnv({ AA_REPORT_WORKER_SESSIONS: 'false' }, { chiefNow: () => lateNow, docNow: () => lateNow })
  let dev: Awaited<ReturnType<typeof startRealChiefDeviceNode>> | undefined
  try {
    dev = await startRealChiefDeviceNode(env, { deviceName: 'Daily Host' })
    await env.core.chief.proactivity.update({ enabled: true, timezone: 'Asia/Shanghai', quietEnabled: false })
    await env.hub.dailyDigest!.update({ enabled: true, localTime: '23:00', timezone: 'Asia/Shanghai' })

    const opened = await env.http('POST', '/api/v1/sessions', {
      body: { deviceId: dev.deviceId, agentId: 'chief', mode: 'new' },
    })
    assert.equal(opened.status, 201)
    const chiefSid = opened.body.session.id as string

    // Make Chief busy on Turn 1
    await env.http('POST', `/api/v1/sessions/${chiefSid}/messages`, { body: { text: '正在聊一个长话题', when: 'now' } })
    await waitFor(async () => {
      const snap = await env.http('GET', `/api/v1/sessions/${chiefSid}/snapshot`)
      return snap.body.session?.state === 'running' && dev!.mock.sends.length === 1
    }, 5_000)

    // Bridge polls `/api/v1/daily-digest/run` -> Hub enqueues daily_digest into unified SessionQueue instead of bypassing DeviceNode
    const runRes = await env.http('POST', '/api/v1/daily-digest/run', { body: {} })
    assert.equal(runRes.status, 200)
    assert.equal(runRes.body.ok, false)
    assert.equal(runRes.body.queuedByHub, true)

    await waitFor(async () => {
      const snap = await env.http('GET', `/api/v1/sessions/${chiefSid}/snapshot`)
      return (snap.body.queue?.items?.length ?? 0) === 1
    }, 5_000)

    const snap = await env.http('GET', `/api/v1/sessions/${chiefSid}/snapshot`)
    const qItem = snap.body.queue.items[0] as { inputId: string; origin?: { kind: string; source?: string }; cancellable?: boolean; preview?: string }
    assert.equal(qItem.origin?.kind, 'automation')
    assert.equal(qItem.origin?.source, 'daily_digest')
    assert.equal(qItem.cancellable, true)
    assert.equal(qItem.preview, '每日日报 · 2026-12-02')

    // Automatic daily_digest refuses inline edit (PATCH) so truncated preview cannot overwrite the real hidden prompt
    const editRes = await env.http('PATCH', `/api/v1/sessions/${chiefSid}/queue/${qItem.inputId}`, { body: { text: 'tamper' } })
    assert.equal(editRes.status, 403)
    assert.equal(editRes.body.error?.code, 'E_FORBIDDEN')

    // Finish Turn 1 -> daily_digest drains automatically with hidden: true
    dev.mock.finishTurn(chiefSid, '长话题回复完成。')
    await waitFor(() => dev!.mock.sends.length === 2, 5_000)
    assert.equal(dev.mock.sends[1]!.origin?.source, 'daily_digest')
    assert.equal(dev.mock.sends[1]!.hidden, true)
    assert.match(dev.mock.sends[1]!.text, /\[Anywhere daily digest\]/)
  } finally {
    await dev?.cleanup()
    await env.close()
  }
})

test('Project Bot (server-bot) shares unified FIFO queue and treats automatic & user items equally for cancel and force-send', async () => {
  const dayNow = Date.parse('2026-12-02T15:00:00+08:00')
  const env = await makeEnv({}, { chiefNow: () => dayNow, docNow: () => dayNow })
  let dev: Awaited<ReturnType<typeof startRealChiefDeviceNode>> | undefined
  try {
    dev = await startRealChiefDeviceNode(env, { deviceName: 'Bot Host' })
    const opened = await env.http('POST', '/api/v1/sessions', {
      body: { deviceId: dev.deviceId, agentId: 'bot_proj_1', mode: 'new' },
    })
    assert.equal(opened.status, 201, JSON.stringify(opened.body))
    const botSid = opened.body.session.id as string

    // Start Turn 1 on Project Bot
    await env.http('POST', `/api/v1/sessions/${botSid}/messages`, { body: { text: '检查 Alpha 构建状态', when: 'now' } })
    await waitFor(async () => {
      const snap = await env.http('GET', `/api/v1/sessions/${botSid}/snapshot`)
      return snap.body.session?.state === 'running' && dev!.mock.sends.length === 1
    }, 5_000)

    // #1: Targeted child receipt wake (`targetAgentId: 'bot_proj_1'`)
    const botWakeId = await env.core.chief.wakes.enqueue({
      kind: 'turn_done',
      priority: 80,
      targetAgentId: 'bot_proj_1',
      dedupeKey: 'pbot-rcpt-1',
      text: '子会话 Claude 已完成测试修复',
      payload: { requestId: 'req_pbot_1' },
    })
    assert.ok(botWakeId)
    await waitFor(async () => {
      const snap = await env.http('GET', `/api/v1/sessions/${botSid}/snapshot`)
      return (snap.body.queue?.items?.length ?? 0) === 1
    }, 5_000)

    // #2: Direct Hub.deliver from Chief (`origin: { kind: 'automation', source: 'chief' }`)
    const chiefDispatch = await env.hub.deliver(botSid, {
      text: '总管派单：请跟进发布清单',
      when: 'after_turn',
      origin: { kind: 'automation', source: 'chief' },
      clientMessageId: 'chief-dispatch-pbot-1',
    })
    assert.equal(chiefDispatch.landed, 'queue')
    await waitFor(async () => {
      const snap = await env.http('GET', `/api/v1/sessions/${botSid}/snapshot`)
      return (snap.body.queue?.items?.length ?? 0) === 2
    }, 5_000)

    // #3: Human user message
    const userMsg = await env.http('POST', `/api/v1/sessions/${botSid}/messages`, {
      body: { text: '顺便把 changelog 贴一下', when: 'after_turn' },
    })
    assert.equal(userMsg.status, 202)
    assert.equal(userMsg.body.landed, 'queue')
    await waitFor(async () => {
      const snap = await env.http('GET', `/api/v1/sessions/${botSid}/snapshot`)
      return (snap.body.queue?.items?.length ?? 0) === 3
    }, 5_000)

    const snap = await env.http('GET', `/api/v1/sessions/${botSid}/snapshot`)
    const items = snap.body.queue.items as Array<{ inputId: string; origin?: { kind: string; source?: string }; cancellable?: boolean }>
    assert.equal(items.length, 3)
    assert.equal(items[0]!.origin?.source, 'wake:turn_done')
    assert.equal(items[0]!.cancellable, true)
    assert.equal(items[1]!.origin?.source, 'chief')
    assert.equal(items[1]!.cancellable, true)
    assert.equal(items[2]!.origin?.kind, 'user')
    assert.equal(items[2]!.cancellable, true)

    // Automatic items refuse PATCH edit, but ALLOW cancel (DELETE) and force-send (POST .../steer) just like user items!
    assert.equal((await env.http('PATCH', `/api/v1/sessions/${botSid}/queue/${items[0]!.inputId}`, { body: { text: 'overwrite' } })).status, 403)
    assert.equal((await env.http('DELETE', `/api/v1/sessions/${botSid}/queue/${items[2]!.inputId}`)).status, 200)

    // Cancel automatic item #1 (`wake:turn_done`) and force-send automatic item #2 (`chief`) via stopIfUnsupported!
    const delWake = await env.http('DELETE', `/api/v1/sessions/${botSid}/queue/${items[0]!.inputId}`)
    assert.equal(delWake.status, 200, JSON.stringify(delWake.body))
    assert.equal(delWake.body.withdrawn, true)
    assert.equal(delWake.body.queue.items.length, 1)

    const steerChief = await env.http('POST', `/api/v1/sessions/${botSid}/queue/${items[1]!.inputId}/steer`, { body: { stopIfUnsupported: true } })
    assert.equal(steerChief.status, 200, JSON.stringify(steerChief.body))
    assert.equal(steerChief.body.steered, true)
    assert.equal(steerChief.body.stopAndSent, true)

    await waitFor(() => dev!.mock.sends.length === 2, 5_000)
    assert.equal(dev.mock.sends[1]!.text, '总管派单：请跟进发布清单')
    assert.equal(dev.mock.sends[1]!.origin?.source, 'chief')
    assert.ok(!dev.mock.sends.some((s) => s.origin?.source === 'wake:turn_done'), 'cancelled receipt wake must never be sent')
  } finally {
    await dev?.cleanup()
    await env.close()
  }
})

test('Multi-project Project Bots (current + other managed projects): project_dispatch, approved proposal, reply_to=bot receipt, user_turn_report, report/reminder wakes, and human user share isolated FIFO queues on authoritative bot_session_id', async () => {
  const dayNow = Date.parse('2026-12-02T16:00:00+08:00')
  const env = await makeEnv({}, { chiefNow: () => dayNow, docNow: () => dayNow })
  let dev: Awaited<ReturnType<typeof startRealChiefDeviceNode>> | undefined
  let sseAlpha: { queueFrames: Array<{ revision: number; items: Array<Record<string, unknown>> }>; close: () => Promise<void> } | undefined
  let sseBeta: { queueFrames: Array<{ revision: number; items: Array<Record<string, unknown>> }>; close: () => Promise<void> } | undefined
  try {
    dev = await startRealChiefDeviceNode(env, { deviceName: 'Multi-Project Host' })
    const chiefToken = await pairChiefToken(env)

    // Allow Chief to act on this device for project_dispatch / proposals
    await env.http('PATCH', `/api/v1/devices/${dev.deviceId}/tier`, { body: { tier: 'act' } })

    // Open Chief session plus authoritative permanent sessions for Project Alpha & Project Beta
    const chiefOpen = await env.http('POST', '/api/v1/sessions', { body: { deviceId: dev.deviceId, agentId: 'chief', mode: 'new' } })
    const alphaOpen = await env.http('POST', '/api/v1/sessions', { body: { deviceId: dev.deviceId, agentId: 'bot_proj_1', mode: 'new' } })
    const betaOpen = await env.http('POST', '/api/v1/sessions', { body: { deviceId: dev.deviceId, agentId: 'bot_proj_2', mode: 'new' } })
    assert.equal(chiefOpen.status, 201)
    assert.equal(alphaOpen.status, 201)
    assert.equal(betaOpen.status, 201)

    const chiefSid = chiefOpen.body.session.id as string
    const alphaBotSid = alphaOpen.body.session.id as string
    const betaBotSid = betaOpen.body.session.id as string
    // Also insert an earlier orphan session row for `bot_proj_1` to prove WakeDispatcher prefers `projects.bot_session_id`
    const alphaLegacySid = 'ses_alpha_legacy_orphan'
    await env.db.query(
      `INSERT INTO sessions(id, agent_id, device_id, title, state, started_by, writes, kind, worker, privacy, created_at, last_at)
       VALUES ($1, 'bot_proj_1', $2, 'Old Orphan Session', 'idle', 'you', true, 'normal', false, 'normal', $3, $3)`,
      [alphaLegacySid, dev.deviceId, dayNow - 100_000],
    )
    assert.notEqual(alphaLegacySid, alphaBotSid)

    // Register 2 Managed Projects pointing to their authoritative bot_session_id (including alphaBotSid > alphaLegacySid)
    await env.db.query(
      `INSERT INTO projects(id, name, slug, description, device_id, root_path, status, bot_agent_id, bot_device_id, bot_session_id, created_at, updated_at)
       VALUES
         ('prj_alpha', 'AnywhereAI', 'anywhereai', '当前主项目', $1, '/repo/anywhereai', 'active', 'bot_proj_1', $1, $2, $4, $4),
         ('prj_beta', 'Payments', 'payments', '其他托管项目', $1, '/repo/payments', 'active', 'bot_proj_2', $1, $3, $4, $4)`,
      [dev.deviceId, alphaBotSid, betaBotSid, dayNow],
    )

    // Register a child execution session under Project Alpha for real `reportUserTurnToSupervisor` testing
    const alphaChildSid = 'ses_alpha_exec_1'
    await env.db.query(
      `INSERT INTO sessions(id, agent_id, device_id, title, state, started_by, writes, kind, worker, privacy, project_id, project_pin, created_at, last_at)
       VALUES ($1, 'claude', $2, '排查鉴权缓存', 'idle', 'you', true, 'normal', false, 'normal', 'prj_alpha', 'manual', $3, $3)`,
      [alphaChildSid, dev.deviceId, dayNow],
    )

    sseAlpha = await openSseQueueCollector(env, alphaBotSid)
    sseBeta = await openSseQueueCollector(env, betaBotSid)

    // Start Turn 1 concurrently on BOTH Project Bot Alpha and Project Bot Beta
    const alphaT1 = await env.http('POST', `/api/v1/sessions/${alphaBotSid}/messages`, { body: { text: '盘点 AnywhereAI 本周主线', when: 'now' } })
    const betaT1 = await env.http('POST', `/api/v1/sessions/${betaBotSid}/messages`, { body: { text: '盘点 Payments 账务对账', when: 'now' } })
    assert.equal(alphaT1.status, 202)
    assert.equal(betaT1.status, 202)

    await waitFor(async () => {
      const [sa, sb] = await Promise.all([
        env.http('GET', `/api/v1/sessions/${alphaBotSid}/snapshot`),
        env.http('GET', `/api/v1/sessions/${betaBotSid}/snapshot`),
      ])
      return sa.body.session?.state === 'running' && sb.body.session?.state === 'running' && dev!.mock.sends.length === 2
    }, 5_000)

    // ── Project Alpha (busy on Turn 1): arrive 6 distinct real pathways in chronological order ──

    // Alpha #1: Real MCP `project_dispatch` from Chief
    const dispAlpha = await mcpCall(env, chiefToken, 'project_dispatch', {
      project: 'prj_alpha',
      goal: '梳理鉴权链路并补单测',
      context: '重点核对 token 刷新边界',
      request_id: 'mp_disp_alpha_1',
    })
    assert.equal(dispAlpha.ok, true, JSON.stringify(dispAlpha))
    assert.equal(dispAlpha.landed, 'queue')
    await waitFor(async () => (await env.http('GET', `/api/v1/sessions/${alphaBotSid}/snapshot`)).body.queue?.items?.length === 1, 5_000)

    // Alpha #2: Real approved Proposal targeting `mode: 'project_bot'`
    const prop = await createProposal(env.db, {
      title: '升级网关限流策略',
      assessment: {
        feasible: true,
        reason: '高优先级限流策略升级',
        goal: '补充按租户限流',
        doneWhen: ['压测通过'],
        target: { mode: 'project_bot', projectId: 'prj_alpha' },
        message: '请安排执行 Agent 补齐按租户限流配置并跑回归。',
        sideEffects: [],
        risk: 'low',
      },
    })
    assert.ok(prop, 'proposal must be created')
    const decProp = await env.http('POST', `/api/v1/proposals/${prop.id}/decide`, { body: { action: 'approve' } })
    assert.equal(decProp.status, 200, JSON.stringify(decProp.body))
    assert.equal(decProp.body.ok, true)
    await waitFor(async () => (await env.http('GET', `/api/v1/sessions/${alphaBotSid}/snapshot`)).body.queue?.items?.length === 2, 5_000)

    // Alpha #3: Human user message A
    const alphaUserA = await env.http('POST', `/api/v1/sessions/${alphaBotSid}/messages`, {
      body: { text: '顺手核一下发布日志格式', when: 'after_turn' },
    })
    assert.equal(alphaUserA.status, 202)
    assert.equal(alphaUserA.body.landed, 'queue')
    const alphaUserAId = alphaUserA.body.inputId as string
    await waitFor(async () => (await env.http('GET', `/api/v1/sessions/${alphaBotSid}/snapshot`)).body.queue?.items?.length === 3, 5_000)

    // Alpha #4: Real execution-agent `reply_to='bot'` dispatch receipt via ChiefEvents -> wakeForEvent -> WakeDispatcher
    env.core.chief.events.emit({
      kind: 'turn_done',
      sessionId: alphaChildSid,
      deviceId: dev.deviceId,
      summary: 'Delivery req_alpha_exec_9 completed (done)',
      replySummary: '鉴权单测 12/12 通过',
      details: { receipt: true, replyTo: 'bot', targetAgentId: 'bot_proj_1', projectId: 'prj_alpha', requestId: 'req_alpha_exec_9', outcome: 'done' },
    })
    await waitFor(async () => (await env.http('GET', `/api/v1/sessions/${alphaBotSid}/snapshot`)).body.queue?.items?.length === 4, 5_000)

    // Alpha #5: Real `reportUserTurnToSupervisor` (human chatted directly with Project Alpha's child execution session)
    await reportUserTurnToSupervisor(
      env.hub,
      {
        sessionId: alphaChildSid,
        turn: 1,
        outcome: 'done',
        querySummary: '查一下鉴权缓存为什么失效',
        queryOrigin: 'you',
        hasUserQuery: true,
        replySummary: '已定位 Redis TTL 配置缺失并补上单测',
        endedAt: dayNow + 10_000,
        agentId: 'claude',
        deviceId: dev.deviceId,
        startedBy: 'you',
        taskId: null,
        privacy: 'normal',
      },
      env.core.chief.wakes,
      { matchedDispatchReceipt: false, chiefTaskNotified: false },
    )
    // v4 B4 debounces Project Bot user_turn_report by 3m; flush explicitly to verify async queue ingress
    await flushDebouncedUserTurnReports(env.db, { sessionId: alphaChildSid, now: dayNow })
    env.core.chief.wakes.kick()
    await waitFor(async () => (await env.http('GET', `/api/v1/sessions/${alphaBotSid}/snapshot`)).body.queue?.items?.length === 5, 5_000)

    // Alpha #6: Real automatic report/reminder wake targeting Project Bot Alpha
    const alphaReportWake = await env.core.chief.wakes.enqueue({
      kind: 'report_handoff',
      priority: 68,
      hidden: true,
      targetAgentId: 'bot_proj_1',
      dedupeKey: 'mp-alpha-report-1',
      text: '[内部转告] 项目日报已完成，请整理后同步。',
      payload: { reportKind: 'daily_digest', reportLabel: '项目日报', periodKey: '2026-12-02', headline: '鉴权模块 2 项任务收尾' },
    })
    assert.ok(alphaReportWake)
    await waitFor(async () => (await env.http('GET', `/api/v1/sessions/${alphaBotSid}/snapshot`)).body.queue?.items?.length === 6, 5_000)

    // Alpha #7: Human user message B
    const alphaUserB = await env.http('POST', `/api/v1/sessions/${alphaBotSid}/messages`, {
      body: { text: '全部汇总成 3 条要点发我', when: 'after_turn' },
    })
    assert.equal(alphaUserB.status, 202)
    assert.equal(alphaUserB.body.landed, 'queue')
    const alphaUserBId = alphaUserB.body.inputId as string
    await waitFor(async () => (await env.http('GET', `/api/v1/sessions/${alphaBotSid}/snapshot`)).body.queue?.items?.length === 7, 5_000)

    // ── Project Beta (other Managed Project, also busy on Turn 1): concurrently queue 3 mixed sources ──
    const dispBeta = await mcpCall(env, chiefToken, 'project_dispatch', {
      project: 'prj_beta',
      goal: '核对 12 月结算对账脚本',
      request_id: 'mp_disp_beta_1',
    })
    assert.equal(dispBeta.ok, true, JSON.stringify(dispBeta))
    assert.equal(dispBeta.landed, 'queue')
    await waitFor(async () => (await env.http('GET', `/api/v1/sessions/${betaBotSid}/snapshot`)).body.queue?.items?.length === 1, 5_000)

    const betaRemWake = await env.core.chief.wakes.enqueue({
      kind: 'reminder_due',
      priority: 80,
      targetAgentId: 'bot_proj_2',
      dedupeKey: 'mp-beta-rem-1',
      text: '提醒到期：确认支付通道证书续期',
      payload: { reminderId: 'rem_beta_1', title: '确认支付通道证书续期' },
    })
    assert.ok(betaRemWake)
    await waitFor(async () => (await env.http('GET', `/api/v1/sessions/${betaBotSid}/snapshot`)).body.queue?.items?.length === 2, 5_000)

    const betaUser = await env.http('POST', `/api/v1/sessions/${betaBotSid}/messages`, {
      body: { text: '把异常账单列表单独列出来', when: 'after_turn' },
    })
    assert.equal(betaUser.status, 202)
    assert.equal(betaUser.body.landed, 'queue')
    const betaUserId = betaUser.body.inputId as string
    await waitFor(async () => (await env.http('GET', `/api/v1/sessions/${betaBotSid}/snapshot`)).body.queue?.items?.length === 3, 5_000)

    // ── Verify strict cross-project isolation, authoritative bot_session_id targeting, clean previews, and zero interruption ──
    assert.equal(dev.mock.sends.filter((s) => s.platformSessionId === alphaBotSid).length, 1, 'Alpha Turn 1 must not be interrupted')
    assert.equal(dev.mock.sends.filter((s) => s.platformSessionId === betaBotSid).length, 1, 'Beta Turn 1 must not be interrupted')
    assert.equal(dev.mock.sends.filter((s) => s.platformSessionId === alphaLegacySid).length, 0, 'legacy session must receive 0 sends')
    assert.equal(dev.mock.stops.length, 0)

    const [alphaSnap, alphaLegacySnap, betaSnap, chiefSnap] = await Promise.all([
      env.http('GET', `/api/v1/sessions/${alphaBotSid}/snapshot`),
      env.http('GET', `/api/v1/sessions/${alphaLegacySid}/snapshot`),
      env.http('GET', `/api/v1/sessions/${betaBotSid}/snapshot`),
      env.http('GET', `/api/v1/sessions/${chiefSid}/snapshot`),
    ])

    assert.equal(alphaLegacySnap.body.queue?.items?.length ?? 0, 0, 'WakeDispatcher must route to authoritative projects.bot_session_id, not legacy session')
    assert.equal(chiefSnap.body.queue?.items?.length ?? 0, 0, 'Project Bot messages must never leak to Chief')

    const alphaItems = alphaSnap.body.queue.items as Array<{ inputId: string; position: number; preview?: string; origin?: { kind: string; source?: string }; cancellable?: boolean }>
    assert.equal(alphaItems.length, 7)
    assert.deepEqual(alphaItems.map((x) => x.position), [0, 1, 2, 3, 4, 5, 6])

    assert.equal(alphaItems[0]!.origin?.source, 'chief')
    assert.equal(alphaItems[0]!.cancellable, true)
    assert.equal(alphaItems[0]!.preview, '[AnywhereAI] 梳理鉴权链路并补单测')
    assert.doesNotMatch(alphaItems[0]!.preview ?? '', /prj_alpha|Anywhere 转发任务/)

    assert.equal(alphaItems[1]!.origin?.source, 'chief')
    assert.equal(alphaItems[1]!.cancellable, true)
    assert.equal(alphaItems[1]!.preview, '[AnywhereAI] 升级网关限流策略')
    assert.doesNotMatch(alphaItems[1]!.preview ?? '', /proposal=|task=/)

    assert.equal(alphaItems[2]!.inputId, alphaUserAId)
    assert.equal(alphaItems[2]!.origin?.kind, 'user')
    assert.equal(alphaItems[2]!.cancellable, true)

    assert.equal(alphaItems[3]!.origin?.source, 'wake:turn_done')
    assert.equal(alphaItems[3]!.cancellable, true)
    assert.equal(alphaItems[3]!.preview, '任务回执（完成）：鉴权单测 12/12 通过')
    assert.doesNotMatch(alphaItems[3]!.preview ?? '', /Delivery req_alpha_exec_9/)

    assert.equal(alphaItems[4]!.origin?.source, 'wake:user_turn_report')
    assert.equal(alphaItems[4]!.cancellable, true)
    assert.equal(alphaItems[4]!.preview, '[AnywhereAI] 排查鉴权缓存')

    assert.equal(alphaItems[5]!.origin?.source, 'report_handoff:daily_digest')
    assert.equal(alphaItems[5]!.cancellable, true)
    assert.equal(alphaItems[5]!.preview, '项目日报 · 2026-12-02：鉴权模块 2 项任务收尾')

    assert.equal(alphaItems[6]!.inputId, alphaUserBId)
    assert.equal(alphaItems[6]!.origin?.kind, 'user')
    assert.equal(alphaItems[6]!.cancellable, true)

    const betaItems = betaSnap.body.queue.items as Array<{ inputId: string; position: number; preview?: string; origin?: { kind: string; source?: string }; cancellable?: boolean }>
    assert.equal(betaItems.length, 3)
    assert.deepEqual(betaItems.map((x) => x.position), [0, 1, 2])
    assert.equal(betaItems[0]!.origin?.source, 'chief')
    assert.equal(betaItems[0]!.cancellable, true)
    assert.equal(betaItems[0]!.preview, '[Payments] 核对 12 月结算对账脚本')
    assert.equal(betaItems[1]!.origin?.source, 'wake:reminder_due')
    assert.equal(betaItems[1]!.cancellable, true)
    assert.equal(betaItems[1]!.preview, '确认支付通道证书续期')
    assert.equal(betaItems[2]!.inputId, betaUserId)
    assert.equal(betaItems[2]!.origin?.kind, 'user')
    assert.equal(betaItems[2]!.cancellable, true)

    // Both Project Bots pushed live SSE queue updates to Desktop/Mobile clients
    await waitFor(() => sseAlpha!.queueFrames.some((f) => f.items.length === 7), 3_000)
    await waitFor(() => sseBeta!.queueFrames.some((f) => f.items.length === 3), 3_000)

    // ── Permission enforcement: automatic items refuse PATCH edit, while DELETE works for user items too ──
    for (const idx of [0, 1, 3, 4, 5]) {
      const iid = alphaItems[idx]!.inputId
      const p = await env.http('PATCH', `/api/v1/sessions/${alphaBotSid}/queue/${iid}`, { body: { text: 'tamper' } })
      assert.equal(p.status, 403, `alpha auto item #${idx} must reject PATCH`)
      assert.equal(p.body.error?.details?.code, 'not_cancellable')
    }
    assert.equal((await env.http('DELETE', `/api/v1/sessions/${alphaBotSid}/queue/${alphaUserAId}`)).status, 200)
    assert.equal((await env.http('DELETE', `/api/v1/sessions/${betaBotSid}/queue/${betaUserId}`)).status, 200)

    // ── Strict 1-by-1 FIFO draining on Project Bot Alpha (6 remaining turns after cancelling user A) ──
    const alphaSends = () => dev!.mock.sends.filter((s) => s.platformSessionId === alphaBotSid)
    const expectedAlphaOrder = ['chief', 'chief', 'wake:turn_done', 'wake:user_turn_report', 'report_handoff:daily_digest', 'user']
    for (let step = 0; step < expectedAlphaOrder.length; step++) {
      dev.mock.finishTurn(alphaBotSid, `Alpha turn ${step + 1} done`)
      await waitFor(() => alphaSends().length === step + 2, 5_000)
      await new Promise((r) => setTimeout(r, 80))
      assert.equal(alphaSends().length, step + 2, `Alpha must strictly drain 1 turn at a time at step ${step + 1}`)
      const cur = alphaSends()[step + 1]!
      const want = expectedAlphaOrder[step]!
      if (want === 'user') {
        assert.equal(cur.origin?.kind, 'user')
        assert.equal(cur.text, '全部汇总成 3 条要点发我')
      } else {
        assert.equal(cur.origin?.source, want)
      }
      if (want === 'report_handoff:daily_digest') {
        assert.equal(cur.hidden, true, 'Project Bot hidden report wake keeps hidden=true')
      }
    }
    dev.mock.finishTurn(alphaBotSid, 'Alpha final summary')
    await waitFor(async () => {
      const s = await env.http('GET', `/api/v1/sessions/${alphaBotSid}/snapshot`)
      return s.body.session?.state === 'idle' && (s.body.queue?.items?.length ?? 0) === 0
    }, 5_000)
    assert.ok(!alphaSends().some((s) => s.text.includes('发布日志格式')), 'cancelled Alpha user A message must never be sent')

    // ── Strict 1-by-1 FIFO draining on Project Bot Beta (2 remaining turns after cancelling beta user) ──
    const betaSends = () => dev!.mock.sends.filter((s) => s.platformSessionId === betaBotSid)
    dev.mock.finishTurn(betaBotSid, 'Beta turn 1 done')
    await waitFor(() => betaSends().length === 2, 5_000)
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(betaSends().length, 2)
    assert.equal(betaSends()[1]!.origin?.source, 'chief')

    dev.mock.finishTurn(betaBotSid, 'Beta turn 2 done')
    await waitFor(() => betaSends().length === 3, 5_000)
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(betaSends().length, 3)
    assert.equal(betaSends()[2]!.origin?.source, 'wake:reminder_due')

    dev.mock.finishTurn(betaBotSid, 'Beta turn 3 done')
    await waitFor(async () => {
      const s = await env.http('GET', `/api/v1/sessions/${betaBotSid}/snapshot`)
      return s.body.session?.state === 'idle' && (s.body.queue?.items?.length ?? 0) === 0
    }, 5_000)
    assert.ok(!betaSends().some((s) => s.text.includes('异常账单列表')), 'cancelled Beta user message must never be sent')
  } finally {
    await sseAlpha?.close()
    await sseBeta?.close()
    await dev?.cleanup()
    await env.close()
  }
})

test('Regression: post-turn compaction/start -> compaction/end never strands subsequent receipt wakes in the queue', async () => {
  const dayNow = Date.parse('2026-12-09T13:10:00+08:00')
  const env = await makeEnv({}, { chiefNow: () => dayNow, docNow: () => dayNow })
  let dev: Awaited<ReturnType<typeof startRealChiefDeviceNode>> | undefined
  try {
    dev = await startRealChiefDeviceNode(env, { deviceName: 'Compaction Host' })
    const opened = await env.http('POST', '/api/v1/sessions', {
      body: { deviceId: dev.deviceId, agentId: 'bot_proj_1', mode: 'new' },
    })
    assert.equal(opened.status, 201)
    const botSid = opened.body.session.id as string

    // Turn 1 runs and completes normally
    await env.http('POST', `/api/v1/sessions/${botSid}/messages`, { body: { text: '派发排查 fork 上下文问题', when: 'now' } })
    await waitFor(async () => {
      const s = await env.http('GET', `/api/v1/sessions/${botSid}/snapshot`)
      return s.body.session?.state === 'running' && dev!.mock.sends.length === 1
    }, 5_000)
    dev.mock.finishTurn(botSid, '已派发给 Antigravity 执行。')
    await waitFor(async () => {
      const s = await env.http('GET', `/api/v1/sessions/${botSid}/snapshot`)
      return s.body.session?.state === 'idle'
    }, 5_000)

    // Post-turn background compaction runs AFTER turn/end!
    dev.mock.emitCompaction(botSid, 'start')
    await new Promise((r) => setTimeout(r, 40))

    // A failure receipt wake arrives DURING compaction -> safely queues while compacting
    await env.core.chief.wakes.enqueue({
      kind: 'turn_done',
      priority: 80,
      targetAgentId: 'bot_proj_1',
      dedupeKey: 'post-compact-rcpt-1',
      text: '⚠ 执行未完成（上游模型/CLI 返回错误，非平台投递问题）：NOT_FOUND (code 404): Requested entity was not found.',
      payload: { requestId: 'req_fork_404', outcome: 'failed', replySummary: '⚠ 执行未完成：NOT_FOUND (code 404)' },
    })
    await waitFor(async () => {
      const s = await env.http('GET', `/api/v1/sessions/${botSid}/snapshot`)
      return (s.body.queue?.items?.length ?? 0) === 1
    }, 5_000)
    assert.equal(dev.mock.sends.length, 1, 'receipt must wait while compaction is active')

    // Compaction ends -> session returns to idle and queued receipt MUST drain immediately!
    dev.mock.emitCompaction(botSid, 'end')
    await waitFor(async () => {
      const s = await env.http('GET', `/api/v1/sessions/${botSid}/snapshot`)
      return s.body.session?.state === 'running' && dev!.mock.sends.length === 2
    }, 5_000)
    assert.equal(dev.mock.sends[1]!.origin?.source, 'wake:turn_done')

    // Even when a wake arrives AFTER compaction already ended, it must prompt immediately (never stuck in queue!)
    dev.mock.finishTurn(botSid, '已收到失败回执。')
    await waitFor(async () => {
      const s = await env.http('GET', `/api/v1/sessions/${botSid}/snapshot`)
      return s.body.session?.state === 'idle'
    }, 5_000)
    dev.mock.emitCompaction(botSid, 'start')
    dev.mock.emitCompaction(botSid, 'end')
    await new Promise((r) => setTimeout(r, 40))
    const nextRes = await env.hub.deliver(botSid, {
      text: '后续路由派发消息',
      when: 'after_turn',
      origin: { kind: 'automation', source: 'chief' },
      clientMessageId: 'post-compact-next-1',
    })
    assert.equal(nextRes.landed, 'prompt', 'delivery after post-turn compaction ended must prompt immediately instead of sticking in queue')
    await waitFor(() => dev!.mock.sends.length === 3, 5_000)
  } finally {
    await dev?.cleanup()
    await env.close()
  }
})
