/**
 * End-to-end Hub REST + WebSocket tests for:
 *  - GET /api/v1/devices/:id/external-sessions
 *  - POST /api/v1/sessions/import (full timeline import + idempotent re-import)
 *  - POST /api/v1/sessions/:id/sync-external (incremental catch-up deduplicated by source_stream/source_seq)
 *  - PATCH /api/v1/sessions/:id (title writeback forwarded to device `node.session.configure`)
 *  - GET /api/v1/devices (passes through `meta: { transport: 'ssh-relay', relayedBy, sshHost }`)
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, stopShared, TestDevice, nodeHello, type Env } from './helpers.ts'

let env: Env
let dev: TestDevice
let devId: string
let configureCalls: Array<Record<string, unknown>> = []
let externalTurns = 1

before(async () => {
  env = await makeEnv()
  const p = await env.pairDevice('remote-box-relay')
  devId = p.deviceId
  dev = new TestDevice(env, p.token, 'remote-box-relay')
  dev.agents = [
    {
      id: 'codex',
      kind: 'cli',
      name: 'Codex',
      state: 'ready',
      engine: { runtime: 'codex', model: 'gpt-5.2' },
      capabilities: {
        fork: 'native',
        ask: ['fork', 'snapshot'],
        steer: true,
        queue: { supported: true, durable: false },
        withdraw: false,
        discover: true,
        resume: true,
      },
    },
  ]

  dev.handlers.set('node.lease.acquire', (params: Record<string, unknown>) => ({
    lease: {
      leaseId: 'l1',
      deviceId: devId,
      cwd: String(params['cwd'] ?? '/home/dev/app'),
      sessionId: String(params['sessionId'] ?? 's'),
      acquiredAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    },
  }))
  dev.handlers.set('node.lease.release', () => ({ released: true }))
  dev.handlers.set('node.session.configure', (params: Record<string, unknown>) => {
    configureCalls.push(params)
    return {
      session: {
        id: params['sessionId'],
        agentId: 'codex',
        title: params['title'] ?? '',
        state: 'idle',
        startedBy: 'device',
        writes: true,
      },
    }
  })
  dev.handlers.set('node.session.open', (params: Record<string, unknown>) => ({
    session: {
      id: params['sessionId'],
      agentId: params['agentId'],
      title: params['title'] ?? '',
      cwd: params['cwd'],
      engineRef: params['engineRef'],
      state: 'idle',
      startedBy: params['startedBy'] ?? 'device',
      writes: params['writes'] ?? true,
      permissionMode: params['permissionMode'] ?? 'write',
    },
  }))
  dev.handlers.set('node.session.discover', () => ({
    sessions: [
      {
        agentId: 'codex',
        engine: 'codex',
        engineRef: 'ext-codex-99',
        title: 'Desktop Codex Chat',
        cwd: '/home/dev/app',
        model: 'gpt-5.2',
        lastAt: 1_795_800_000_000,
        sourceStore: 'codex-desktop',
        sourceLabel: 'Codex Desktop (~/.codex)',
        canImportHistory: true,
      },
    ],
  }))
  dev.handlers.set('node.session.import_history', (params: Record<string, unknown>) => {
    const sid = String(params['sessionId'])
    const ref = String(params['engineRef'])
    const after = typeof params['afterSourceSeq'] === 'number' ? params['afterSourceSeq'] : -1
    const all = [
      {
        kind: 'user_message',
        input: 'First desktop prompt',
        evidence: 'conversation',
        sessionId: sid,
        agentPath: [],
        receivedAt: 1_795_800_000_000,
        source: { streamId: `import:${ref}`, seq: 0, index: 0 },
      },
      {
        kind: 'turn_started',
        sessionId: sid,
        agentPath: [],
        receivedAt: 1_795_800_000_001,
        source: { streamId: `import:${ref}`, seq: 1, index: 0 },
      },
      {
        kind: 'text_delta',
        text: 'First desktop reply',
        sessionId: sid,
        agentPath: [],
        receivedAt: 1_795_800_000_002,
        source: { streamId: `import:${ref}`, seq: 2, index: 0 },
      },
      {
        kind: 'turn_ended',
        outcome: { kind: 'completed' },
        sessionId: sid,
        agentPath: [],
        receivedAt: 1_795_800_000_003,
        source: { streamId: `import:${ref}`, seq: 3, index: 0 },
      },
      ...(externalTurns >= 2
        ? [
            {
              kind: 'user_message',
              input: 'Second turn from Codex Desktop',
              evidence: 'conversation',
              sessionId: sid,
              agentPath: [],
              receivedAt: 1_795_800_010_000,
              source: { streamId: `import:${ref}`, seq: 4, index: 0 },
            },
            {
              kind: 'turn_started',
              sessionId: sid,
              agentPath: [],
              receivedAt: 1_795_800_010_001,
              source: { streamId: `import:${ref}`, seq: 5, index: 0 },
            },
            {
              kind: 'text_delta',
              text: 'Second desktop reply',
              sessionId: sid,
              agentPath: [],
              receivedAt: 1_795_800_010_002,
              source: { streamId: `import:${ref}`, seq: 6, index: 0 },
            },
            {
              kind: 'turn_ended',
              outcome: { kind: 'completed' },
              sessionId: sid,
              agentPath: [],
              receivedAt: 1_795_800_010_003,
              source: { streamId: `import:${ref}`, seq: 7, index: 0 },
            },
          ]
        : []),
    ]
    const filtered = all.filter((e) => e.source.seq > after)
    const nextSourceSeq = filtered.length > 0 ? filtered[filtered.length - 1]!.source.seq : Math.max(0, after)
    return {
      title: 'Desktop Codex Chat',
      cwd: '/home/dev/app',
      model: 'gpt-5.2',
      events: filtered,
      nextSourceSeq,
      hasMore: false,
      truncated: false,
    }
  })

  await dev.connect({ hello: false })
  const hello = nodeHello('remote-box-relay', 1, dev.agents, [])
  hello.meta = { transport: 'ssh-relay', sshHost: 'remote-box', relayedBy: 'dev_mac_1' }
  await dev.rpc('core.hello', { protocolVersions: ['1.0'], deviceToken: dev.token, client: { kind: 'node', version: '0' }, node: hello })
})

after(async () => {
  dev.close()
  await env.close()
  await stopShared()
})

test('GET /api/v1/devices exposes ssh-relay metadata from NodeHello', async () => {
  const r = await env.http('GET', '/api/v1/devices')
  assert.equal(r.status, 200)
  const found = (r.body.devices as Array<Record<string, unknown>>).find((d) => d['id'] === devId)
  assert.ok(found)
  assert.deepEqual(found!['meta'], { transport: 'ssh-relay', sshHost: 'remote-box', relayedBy: 'dev_mac_1' })
})

test('external-sessions discover, full import, idempotent re-import, incremental sync, and title writeback work end-to-end', async () => {
  // 1. Discover external sessions (not imported yet)
  const disc1 = await env.http('GET', `/api/v1/devices/${devId}/external-sessions`)
  assert.equal(disc1.status, 200)
  assert.equal(disc1.body.sessions.length, 1)
  assert.equal(disc1.body.sessions[0].engineRef, 'ext-codex-99')
  assert.equal(disc1.body.sessions[0].importedSessionId, undefined)

  // 2. Import full history
  const imp = await env.http('POST', '/api/v1/sessions/import', {
    body: {
      deviceId: devId,
      agentId: 'codex',
      engineRef: 'ext-codex-99',
      sourceStore: 'codex-desktop',
    },
  })
  assert.equal(imp.status, 201, JSON.stringify(imp.body))
  assert.equal(imp.body.alreadyImported, false)
  assert.equal(imp.body.importedEvents, 4)
  const sessionId = imp.body.session.id as string
  assert.equal(imp.body.session.title, 'Desktop Codex Chat')

  const snap1 = await env.http('GET', `/api/v1/sessions/${sessionId}/snapshot`)
  assert.equal(snap1.status, 200)
  assert.equal(snap1.body.events.length, 4)
  assert.equal(snap1.body.events[0].input, 'First desktop prompt')

  // 3. Discover now annotates importedSessionId
  const disc2 = await env.http('GET', `/api/v1/devices/${devId}/external-sessions`)
  assert.equal(disc2.body.sessions[0].importedSessionId, sessionId)

  // 4. Re-importing is idempotent (no duplicate session or duplicate events)
  const impAgain = await env.http('POST', '/api/v1/sessions/import', {
    body: { deviceId: devId, agentId: 'codex', engineRef: 'ext-codex-99' },
  })
  assert.equal(impAgain.status, 200)
  assert.equal(impAgain.body.alreadyImported, true)
  assert.equal(impAgain.body.session.id, sessionId)
  assert.equal(impAgain.body.importedEvents, 0)

  // 5. Incremental sync catches up new turns written in Codex Desktop
  externalTurns = 2
  const synced = await env.http('POST', `/api/v1/sessions/${sessionId}/sync-external`, { body: {} })
  assert.equal(synced.status, 200)
  assert.equal(synced.body.importedEvents, 4)

  const snap2 = await env.http('GET', `/api/v1/sessions/${sessionId}/snapshot`)
  assert.equal(snap2.body.events.length, 8)
  assert.ok(snap2.body.events.some((e: Record<string, unknown>) => e['input'] === 'Second turn from Codex Desktop'))

  // 6. Renaming the session stays hub-owned (no node.session.configure call) and notifies the device via `node.session.title_sync`
  configureCalls = []
  dev.notifications = []
  const patched = await env.http('PATCH', `/api/v1/sessions/${sessionId}`, { body: { title: 'Synced Renamed Title' } })
  assert.equal(patched.status, 200)
  assert.equal(patched.body.session.title, 'Synced Renamed Title')
  const deadline = Date.now() + 2_000
  while (!dev.notifications.some((n) => n.method === 'node.session.title_sync') && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20))
  }
  assert.equal(configureCalls.length, 0, 'title-only PATCH must not call node.session.configure')
  const syncNotif = dev.notifications.find((n) => n.method === 'node.session.title_sync')
  assert.ok(syncNotif, 'expected node.session.title_sync notification')
  assert.deepEqual(syncNotif!.params, { sessionId, title: 'Synced Renamed Title' })
})
