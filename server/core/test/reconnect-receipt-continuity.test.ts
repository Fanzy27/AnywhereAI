/**
 * End-to-end regression suite for:
 *  - Issue #13: Turn ordinal collision after device/relay reconnect or adoption must still persist
 *    digest entries and automatically complete & deliver dispatch receipts / wakes.
 *  - Issue #14: Unstable connections must preserve running sessions on non-revoked offline devices
 *    instead of prematurely aborting them, then sync completions and trigger receipts on reconnect.
 */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, nodeHello, TestDevice, ev, waitFor, stopShared, type Env } from './helpers.ts'
import { ProtocolError } from '@anywhereai/protocol'

after(async () => { await stopShared() })

const cliDecl = (id: string, name = id) => ({
  ...(nodeHello().agents[0] as any),
  id,
  kind: 'cli',
  name,
})

const superDecl = (id = 'chief', name = 'Anywhere') => {
  const base = nodeHello().agents[0] as any
  return {
    ...base,
    id,
    kind: 'super',
    name,
    capabilities: {
      ...base.capabilities,
      queue: { ...base.capabilities.queue, supported: true, unifiedWakes: true },
    },
  }
}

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

async function mcpCall(env: Env, token: string, name: string, args: Record<string, unknown> = {}) {
  const res = await env.http('POST', '/api/v1/mcp', {
    token,
    body: { jsonrpc: '2.0', id: Math.floor(Math.random() * 100_000), method: 'tools/call', params: { name, arguments: args } },
  })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  const text = res.body?.result?.content?.[0]?.text
  assert.equal(typeof text, 'string', JSON.stringify(res.body))
  return JSON.parse(text) as Record<string, any>
}

function wireWorkHandlers(device: TestDevice, defaultCwd = '/repo/work', opts: { requireOpenFirst?: boolean } = {}) {
  const opens: Array<Record<string, any>> = []
  const openedIds = new Set<string>()
  const sends: Array<{ sessionId: string; inputId: string; text: string }> = []
  device.handlers.set('node.lease.acquire', (p: any) => ({
    lease: { leaseId: 'lease_' + p.sessionId, deviceId: 'dev', cwd: p.cwd, sessionId: p.sessionId, acquiredAt: Date.now() },
  }))
  device.handlers.set('node.lease.release', () => ({ released: true }))
  device.handlers.set('node.session.list', () => ({ sessions: [] }))
  device.handlers.set('node.session.digest_pull', (p: any) => ({ entries: [], throughSeq: p.sinceSeq ?? 0, hasMore: false }))
  device.handlers.set('node.session.open', (p: any) => {
    opens.push(p)
    openedIds.add(p.sessionId)
    return {
      session: {
        id: p.sessionId,
        agentId: p.agentId,
        title: p.title ?? '',
        state: 'idle',
        startedBy: p.startedBy ?? 'chief',
        writes: p.writes,
        cwd: p.cwd ?? defaultCwd,
        ...(p.engineRef ? { engineRef: p.engineRef } : {}),
      },
    }
  })
  device.handlers.set('node.session.send', (p: any) => {
    if (opts.requireOpenFirst && !openedIds.has(p.sessionId)) {
      throw new ProtocolError('E_SESSION_NOT_FOUND', 'session not yet open on adopted device')
    }
    sends.push({ sessionId: p.sessionId, inputId: p.inputId, text: p.text })
    return { sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }
  })
  return { opens, sends }
}

describe('reconnect receipt & session continuity', () => {
  test('dispatch receipt still fires automatically when a reconnected device emits a colliding turn=0, and ensureDeviceSession propagates turnCount', async () => {
    const env = await makeEnv()
    const chiefTok = await pairChiefToken(env)
    const pairedWork = await env.pairDevice('dev-work-rc1')
    const pairedHost = await env.pairDevice('dev-host-rc1')
    const workDev = new TestDevice(env, pairedWork.token, 'dev-work-rc1')
    const hostDev = new TestDevice(env, pairedHost.token, 'dev-host-rc1')
    let seq = 0
    const nextSeq = () => ++seq

    try {
      const workOps = wireWorkHandlers(workDev, '/repo/work', { requireOpenFirst: true })
      const hostOps = wireWorkHandlers(hostDev)
      hostDev.agents = [superDecl('chief', 'Anywhere')]
      workDev.agents = [cliDecl('claude', 'Claude')]
      await hostDev.connect()
      await workDev.connect()

      // Seed Chief session so wake delivery has a target.
      const chiefSid = 'ses_chief_rc1'
      await hostDev.upsertSession(chiefSid, { agentId: 'chief', title: 'Anywhere', startedBy: 'chief', writes: false })

      // Create an existing worker session with 2 prior turns (turns 0 and 1).
      const sid = env.store.newId('ses')
      await workDev.upsertSession(sid, { agentId: 'claude', title: 'Experiment setup', cwd: '/repo/work', engineRef: 'eng_rc1', startedBy: 'chief', writes: false })
      await workDev.append(sid, [
        ev(sid, 'user_message', nextSeq(), { input: 'initial survey', evidence: 'acknowledged' }),
        ev(sid, 'turn_started', nextSeq()),
        ev(sid, 'text_delta', nextSeq(), { text: 'Survey complete.', messageId: 'm0' }),
        ev(sid, 'turn_ended', nextSeq(), { outcome: { kind: 'completed' }, turn: 0 }),
        ev(sid, 'user_message', nextSeq(), { input: 'second check', evidence: 'acknowledged' }),
        ev(sid, 'turn_started', nextSeq()),
        ev(sid, 'text_delta', nextSeq(), { text: 'Second check complete.', messageId: 'm1' }),
        ev(sid, 'turn_ended', nextSeq(), { outcome: { kind: 'completed' }, turn: 1 }),
      ])
      await env.core.chief.digest.idle()

      // Dispatch a new turn from Chief via MCP agent_send: ensureDeviceSession must forward turnCount=2.
      const dispatch = await mcpCall(env, chiefTok, 'agent_send', {
        session: sid,
        message: 'Document experiment launch steps',
        request_id: 'req-reconnect-collision-1',
      })
      assert.equal(dispatch.ok, true, JSON.stringify(dispatch))
      assert.equal(workOps.opens.length, 1)
      assert.equal(workOps.opens[0]?.turnCount, 2, 'ensureDeviceSession must pass known turnCount on reopen')
      const sentInputId = String(dispatch.input_id)

      // Even if an older/stale device still stamps turn=0 on the dispatched turn, DigestService must reallocate it
      // to turn=2 and complete + deliver the dispatch receipt automatically!
      await workDev.append(sid, [
        ev(sid, 'user_message', nextSeq(), { input: 'Document experiment launch steps', inputId: sentInputId, evidence: 'acknowledged', origin: { kind: 'automation', source: 'chief' } }),
        ev(sid, 'turn_started', nextSeq()),
        ev(sid, 'text_delta', nextSeq(), { text: 'Full experiment launch guide ready.', messageId: 'm2' }),
        ev(sid, 'turn_ended', nextSeq(), { outcome: { kind: 'completed' }, turn: 0 }),
      ])
      await env.core.chief.digest.idle()

      await waitFor(async () => {
        const row = (await env.db.query<{ completed_at: number | null; delivered_at: number | null; completed_turn: number | null }>(
          `SELECT completed_at, delivered_at, completed_turn FROM agent_dispatch_receipts WHERE request_id=$1`,
          ['req-reconnect-collision-1'],
        )).rows[0]
        return Boolean(row?.completed_at && row?.delivered_at)
      }, 5_000)

      const receipt = (await env.db.query<{ completed_turn: number | null; completion: { outcome?: string } | null }>(
        `SELECT completed_turn, completion FROM agent_dispatch_receipts WHERE request_id=$1`,
        ['req-reconnect-collision-1'],
      )).rows[0]
      assert.equal(receipt?.completed_turn, 2)
      assert.equal(receipt?.completion?.outcome, 'done')

      const digestTurns = (await env.db.query<{ turn: number; reply_text: string }>(
        `SELECT turn, reply_text FROM session_digest_entry WHERE session_id=$1 ORDER BY turn`,
        [sid],
      )).rows
      assert.deepEqual(digestTurns.map((r) => r.turn), [0, 1, 2])
      assert.equal(digestTurns[2]?.reply_text, 'Full experiment launch guide ready.')
      // Chief wake dispatcher delivers the receipt wake to Chief's host session.
      await waitFor(() => hostOps.sends.some((s) => s.sessionId === chiefSid), 5_000)
    } finally {
      workDev.close()
      hostDev.close()
      await env.close()
    }
  })

  test('offline non-revoked device session survives stale sweep, completes offline, flushes on reconnect, and triggers dispatch receipt', async () => {
    const env = await makeEnv({ AA_DEVICE_OFFLINE_GRACE_MS: '0' })
    const chiefTok = await pairChiefToken(env)
    const pairedWork = await env.pairDevice('dev-work-offline')
    const pairedHost = await env.pairDevice('dev-host-offline')
    const workDev1 = new TestDevice(env, pairedWork.token, 'dev-work-offline')
    const hostDev = new TestDevice(env, pairedHost.token, 'dev-host-offline')
    let workDev2: TestDevice | undefined
    let seq = 0
    const nextSeq = () => ++seq

    try {
      wireWorkHandlers(workDev1)
      const hostOps = wireWorkHandlers(hostDev)
      hostDev.agents = [superDecl('chief', 'Anywhere')]
      workDev1.agents = [cliDecl('claude', 'Claude')]
      await hostDev.connect()
      await workDev1.connect()

      const chiefSid = 'ses_chief_offline_1'
      await hostDev.upsertSession(chiefSid, { agentId: 'chief', title: 'Anywhere', startedBy: 'chief', writes: false })

      const sid = env.store.newId('ses')
      await workDev1.upsertSession(sid, { agentId: 'claude', title: 'Long remote run', cwd: '/repo/work', startedBy: 'chief', writes: false })

      const dispatch = await mcpCall(env, chiefTok, 'agent_send', {
        session: sid,
        message: 'Run full benchmark offline',
        request_id: 'req-offline-continuity-1',
      })
      assert.equal(dispatch.ok, true, JSON.stringify(dispatch))
      const sentInputId = String(dispatch.input_id)

      // Session begins running on device, then the network drops before turn_ended is sent.
      await workDev1.append(sid, [
        ev(sid, 'user_message', nextSeq(), { input: 'Run full benchmark offline', inputId: sentInputId, evidence: 'acknowledged', origin: { kind: 'automation', source: 'chief' } }),
        ev(sid, 'turn_started', nextSeq()),
      ])
      assert.equal((await env.store.getRow(sid))?.state, 'running')

      workDev1.close()
      await waitFor(() => !env.hub.isOnline(pairedWork.deviceId), 3_000)

      // Simulate a long unstable disconnect (> 60m) and run Hub stale sweeps:
      // non-revoked paired device session MUST stay running and MUST NOT fire a false failure receipt.
      const twoHoursAgo = Date.now() - 2 * 60 * 60_000
      await env.db.query(`UPDATE sessions SET last_at=$2 WHERE id=$1`, [sid, twoHoursAgo])
      await env.db.query(`UPDATE device_presence SET offline_since=$2 WHERE device_id=$1`, [pairedWork.deviceId, twoHoursAgo])
      await env.hub.loadPresence()

      const swept = await env.hub.reconcileStaleSessions({ offlineStaleMs: 60 * 60_000 })
      assert.equal(swept, 0, 'non-revoked offline device session must not be aborted during stale sweep')
      assert.equal((await env.store.getRow(sid))?.state, 'running')
      const receiptWhileOffline = (await env.db.query<{ completed_at: number | null }>(
        `SELECT completed_at FROM agent_dispatch_receipts WHERE request_id=$1`,
        ['req-offline-continuity-1'],
      )).rows[0]
      assert.equal(receiptWhileOffline?.completed_at, null, 'must not emit premature failure receipt while offline')

      // Device reconnects with pending outbox containing the finished turn and flushes it to Hub!
      workDev2 = new TestDevice(env, pairedWork.token, 'dev-work-offline')
      wireWorkHandlers(workDev2)
      workDev2.handlers.set('node.sessions.status', () => ({
        statuses: [{ sessionId: sid, state: 'flushing', source: 'outbox', outboxPending: 2 }],
      }))
      await workDev2.connect({ hello: false })
      await workDev2.rpc('core.hello', {
        protocolVersions: ['1.0'],
        deviceToken: pairedWork.token,
        client: { kind: 'node', version: '0' },
        node: {
          ...nodeHello('dev-work-offline', 2),
          agents: [cliDecl('claude', 'Claude')],
          activeSessions: [],
          pendingOutboxSessions: [sid],
        },
      })
      await workDev2.append(sid, [
        ev(sid, 'text_delta', nextSeq(), { text: 'Benchmark finished cleanly during offline window.', messageId: 'm_off' }),
        ev(sid, 'turn_ended', nextSeq(), { outcome: { kind: 'completed' }, turn: 0 }),
      ])
      await env.core.chief.digest.idle()

      assert.equal((await env.store.getRow(sid))?.state, 'idle')
      assert.equal((await env.store.getRow(sid))?.last_turn_reason, 'done')
      await waitFor(async () => {
        const row = (await env.db.query<{ completed_at: number | null; delivered_at: number | null; completion: { outcome?: string } | null }>(
          `SELECT completed_at, delivered_at, completion FROM agent_dispatch_receipts WHERE request_id=$1`,
          ['req-offline-continuity-1'],
        )).rows[0]
        return Boolean(row?.completed_at && row?.delivered_at && row?.completion?.outcome === 'done')
      }, 5_000)
      await waitFor(() => hostOps.sends.some((s) => s.sessionId === chiefSid), 5_000)
    } finally {
      workDev1.close()
      workDev2?.close()
      hostDev.close()
      await env.close()
    }
  })
})
