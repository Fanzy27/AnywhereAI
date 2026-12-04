/**
 * Phase 3 regression tests for `@anywhereai/node`:
 * - DO-1.5: `createDeviceManager` wires `DeviceNode.onRevoked` to stop `VaultReplica`
 *   (on both `node.auth.revoked` push and `E_TOKEN_REVOKED` hello rejection) and forwards `o.onRevoked?.()`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type ServerResponse } from 'node:http'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { WebSocketServer, type WebSocket } from 'ws'
import { decodeFrame, encodeFrame, makeError, parseRequest } from '@anywhereai/protocol'
import { createDeviceManager } from '../src/manager.ts'
import { waitFor } from './helpers/fake-hub.ts'

const TEMP_BASE = '/tmp/aa-p3-node-agents'

function makeTempDir(prefix: string): string {
  mkdirSync(TEMP_BASE, { recursive: true })
  return realpathSync(mkdtempSync(join(TEMP_BASE, prefix)))
}

async function startMockHubWithDocs() {
  const pairCodes = new Set<string>()
  const tokens = new Map<string, string>()
  const activeSse = new Set<ServerResponse>()
  let sseOpened = 0
  let sseClosed = 0
  let syncCalls = 0
  let commitCalls = 0
  let helloCalls = 0
  let activeWs: WebSocket | undefined

  const httpServer = createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'GET' && u.pathname === '/api/v1/docs/sync') {
      syncCalls++
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ asOfSeq: 1, docs: [], folders: [] }))
      return
    }
    if (req.method === 'POST' && u.pathname === '/api/v1/docs/sync-ticket') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ticket: 'tk_test' }))
      return
    }
    if (req.method === 'GET' && u.pathname === '/api/v1/docs/stream') {
      sseOpened++
      activeSse.add(res)
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      })
      res.write('event: subscribed\ndata: {"latestSeq":1}\n\n')
      res.on('close', () => {
        if (activeSse.delete(res)) sseClosed++
      })
      return
    }
    if (req.method === 'POST' && u.pathname === '/api/v1/docs/commit') {
      commitCalls++
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, revisions: [] }))
      return
    }
    res.writeHead(404)
    res.end()
  })

  const wss = new WebSocketServer({ server: httpServer, path: '/ws' })
  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const decoded = decodeFrame(raw.toString())
      if (!decoded.ok || decoded.value.type !== 'request') return
      const f = decoded.value
      const parsed = parseRequest(f, 'device_to_hub')
      if (!parsed.ok) {
        ws.send(encodeFrame({ type: 'response', id: f.id, ok: false, error: parsed.error }))
        return
      }
      const params = parsed.value.params as Record<string, any>
      const reply = (result: unknown) => {
        ws.send(encodeFrame({ type: 'response', id: f.id, ok: true, result: result as never }))
      }
      const fail = (code: Parameters<typeof makeError>[0], msg: string) => {
        ws.send(encodeFrame({ type: 'response', id: f.id, ok: false, error: makeError(code, msg) }))
      }
      if (parsed.value.method === 'core.pair') {
        if (!pairCodes.delete(params.pairingCode)) {
          fail('E_PAIRING_INVALID', 'bad code')
          return
        }
        const token = `tok_${randomUUID()}`
        const deviceId = `dev_${randomUUID().slice(0, 8)}`
        tokens.set(token, deviceId)
        reply({ selectedVersion: '1.0', deviceId, deviceToken: token, tokenId: 't1', issuedAt: Date.now() })
        return
      }
      if (parsed.value.method === 'core.hello') {
        helloCalls++
        const deviceId = tokens.get(params.deviceToken)
        if (!deviceId) {
          fail('E_TOKEN_REVOKED', 'revoked')
          return
        }
        activeWs = ws
        reply({
          selectedVersion: '1.0',
          serverVersion: 'mock',
          features: [],
          deviceId,
          connectionId: randomUUID(),
          serverTime: Date.now(),
          heartbeatMs: 1_000,
          limits: { maxFrameBytes: 1_048_576, maxBatchEvents: 500 },
          cursors: [],
          nodeRevision: 0,
        })
        return
      }
      if (parsed.value.method === 'core.ping') {
        reply({ serverTime: Date.now() })
        return
      }
      reply({})
    })
  })

  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()))
  const port = (httpServer.address() as { port: number }).port
  const wsUrl = `ws://127.0.0.1:${String(port)}/ws`

  return {
    wsUrl,
    pairCodes,
    tokens,
    stats: () => ({ sseOpened, sseClosed, activeSse: activeSse.size, syncCalls, commitCalls, helloCalls }),
    pushRevoked: (reason = 'admin_revoked') => {
      activeWs?.send(encodeFrame({ type: 'notification', method: 'node.auth.revoked', params: { reason } as never }))
    },
    dropSocket: () => {
      activeWs?.terminate()
      activeWs = undefined
    },
    close: async () => {
      for (const res of [...activeSse]) {
        try { res.end() } catch { /* ignore */ }
      }
      for (const c of wss.clients) c.terminate()
      httpServer.closeAllConnections?.()
      await new Promise<void>((resolve) => wss.close(() => resolve()))
      await new Promise<void>((resolve) => httpServer.close(() => resolve()))
    },
  }
}

test('DO-1.5: createDeviceManager stops VaultReplica and forwards onRevoked on node.auth.revoked push', async () => {
  const root = makeTempDir('do15-push-')
  const hub = await startMockHubWithDocs()
  const states: string[] = []
  let revokedCalls = 0
  const env = {
    AA_HOME: join(root, 'aa-home'),
    AA_VAULT: join(root, 'vault'),
    AA_WORKSPACE: join(root, 'workspace'),
  }
  const manager = createDeviceManager({
    userDataDir: join(root, 'userData'),
    homeDir: join(root, 'home'),
    appVersion: '0.1.0',
    platform: process.platform,
    env,
    agents: [],
    vaultSync: {
      onState: (s) => { states.push(s.state) },
    },
    onRevoked: () => { revokedCalls++ },
  })

  try {
    hub.pairCodes.add('pair-do15-push')
    await manager.pair({ code: 'pair-do15-push', hubUrl: hub.wsUrl })
    await manager.start()

    await waitFor(() => manager.status().state === 'online' && hub.stats().sseOpened >= 1 && states.includes('live'), 5_000, 'online and replica live')

    // Revoke device live via Hub push notification
    hub.pushRevoked('revoked_by_owner')

    await waitFor(
      () => revokedCalls === 1 && manager.status().state === 'revoked' && states.at(-1) === 'stopped' && hub.stats().activeSse === 0,
      5_000,
      'replica stopped and SSE closed on node.auth.revoked',
    )
    assert.equal(revokedCalls, 1)
    assert.equal(manager.status().paired, false)

    // Local vault write after revocation must NOT trigger VaultReplica scan/commit requests
    const commitsBefore = hub.stats().commitCalls
    writeFileSync(join(env.AA_VAULT, 'after-revoke.md'), '# ignored after revoke\n', 'utf8')
    await new Promise((r) => setTimeout(r, 1_200)) // > 2 replica scan intervals (500 ms)
    assert.equal(hub.stats().commitCalls, commitsBefore, 'stopped VaultReplica must not upload after revocation')
  } finally {
    await manager.stop().catch(() => undefined)
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('DO-1.5: createDeviceManager stops VaultReplica on E_TOKEN_REVOKED reconnect and does not start replica when revoked at boot', async () => {
  const root = makeTempDir('do15-reconnect-')
  const hub = await startMockHubWithDocs()
  const states: string[] = []
  let revokedCalls = 0
  const env = {
    AA_HOME: join(root, 'aa-home'),
    AA_VAULT: join(root, 'vault'),
    AA_WORKSPACE: join(root, 'workspace'),
  }
  const manager = createDeviceManager({
    userDataDir: join(root, 'userData'),
    homeDir: join(root, 'home'),
    appVersion: '0.1.0',
    platform: process.platform,
    env,
    agents: [],
    vaultSync: {
      onState: (s) => { states.push(s.state) },
    },
    onRevoked: () => { revokedCalls++ },
  })

  try {
    hub.pairCodes.add('pair-do15-reconn')
    await manager.pair({ code: 'pair-do15-reconn', hubUrl: hub.wsUrl })
    await manager.start()
    await waitFor(() => manager.status().state === 'online' && hub.stats().sseOpened >= 1 && states.includes('live'), 5_000, 'online and replica live')

    // Revoke token server-side and drop socket -> reconnect hello gets E_TOKEN_REVOKED
    hub.tokens.clear()
    hub.dropSocket()

    await waitFor(
      () => revokedCalls === 1 && manager.status().state === 'revoked' && states.at(-1) === 'stopped' && hub.stats().activeSse === 0,
      6_000,
      'replica stopped on E_TOKEN_REVOKED reconnect',
    )
    const hellosAfterRevoke = hub.stats().helloCalls
    await new Promise((r) => setTimeout(r, 250))
    assert.equal(hub.stats().helloCalls, hellosAfterRevoke, 'must not hot-loop hello after E_TOKEN_REVOKED')

    // Adopt a pre-revoked token and call start() -> replica must not remain running
    await manager.adoptDevice({ hubUrl: hub.wsUrl, deviceId: 'dev_stale', deviceToken: 'tok_already_revoked' })
    const syncBeforeBoot = hub.stats().syncCalls
    await manager.start()
    await waitFor(() => revokedCalls === 2 && manager.status().state === 'revoked', 5_000, 'revoked at boot')
    await waitFor(() => hub.stats().activeSse === 0, 5_000, 'no active SSE left after boot revocation')
    assert.ok(hub.stats().syncCalls <= syncBeforeBoot + 1, 'no recurring sync loop after boot revocation')
  } finally {
    await manager.stop().catch(() => undefined)
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('vaultSync.enabled=false (desktop local mode) never starts a VaultReplica on the shared vault directory', async () => {
  const root = makeTempDir('vault-disabled-')
  const hub = await startMockHubWithDocs()
  const states: string[] = []
  const env = { AA_HOME: join(root, 'aa-home'), AA_VAULT: join(root, 'vault'), AA_WORKSPACE: join(root, 'workspace') }
  const manager = createDeviceManager({
    userDataDir: join(root, 'userData'), homeDir: join(root, 'home'), appVersion: '0.1.0', platform: process.platform, env, agents: [],
    vaultSync: { enabled: () => false, onState: (s) => { states.push(s.state) } },
  })
  try {
    hub.pairCodes.add('pair-vault-disabled')
    await manager.pair({ code: 'pair-vault-disabled', hubUrl: hub.wsUrl })
    await manager.start()
    await waitFor(() => manager.status().state === 'online', 5_000, 'online')
    await new Promise((r) => setTimeout(r, 1_200))
    assert.equal(hub.stats().sseOpened, 0, 'no replica sync stream when vault sync is disabled')
    assert.deepEqual(states, [], 'replica never reported a state')
  } finally {
    await manager.stop().catch(() => undefined)
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})
