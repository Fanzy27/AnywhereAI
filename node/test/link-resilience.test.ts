import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DeviceNode, type TerminalController } from '../src/node.ts'
import { HubLink } from '../src/link/client.ts'
import { fileTokenStore, type StoredCredentials, type TokenStore } from '../src/link/token-store.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'aa-link-res-')))

test('DeviceNode: transient WS backoff preserves open terminals during grace window and closes them after grace expires', async () => {
  const root = tmp()
  const homeDir = join(root, 'home')
  const stateDir = join(root, 'state')
  mkdirSync(homeDir)
  mkdirSync(stateDir)
  const hub = await FakeHub.start()
  let closeAllCalls = 0
  const fakeTerminals: TerminalController = {
    open: (p) => ({
      terminalId: p.terminalId, sessionId: p.sessionId, cwd: p.cwd, shell: '/bin/sh', pid: 1234, cols: p.cols, rows: p.rows,
    }),
    read: () => ({ terminalId: 't1', cursor: 0, truncated: false, chunks: [], status: 'running' as const, exitCode: null }),
    input: () => ({ accepted: true }),
    resize: () => ({ accepted: true }),
    close: () => ({ closed: true }),
    closeSession: async () => {},
    closeAll: async () => { closeAllCalls++ },
  }
  const node = new DeviceNode({
    hubUrl: hub.url,
    stateDir,
    homeDir,
    store: fileTokenStore(join(stateDir, 'token.json')),
    locations: resolveLocations({ homeDir, userDataDir: join(root, 'ud'), args: { home: join(root, 'h'), vault: join(root, 'v'), workspace: join(root, 'w') } }),
    device: { name: 'ResNode', platform: 'linux', os: {}, app: { name: 'n', version: '1' } },
    agents: [],
    remoteTerminals: fakeTerminals,
    terminalDisconnectGraceMs: 250,
    backoff: { baseMs: 20, capMs: 60 },
  })
  try {
    hub.pairCodes.add('code-res-0001')
    await node.link.pair('code-res-0001')
    await node.start()
    await waitFor(() => hub.hellos.length === 1, 4000)

    // Brief disconnect (<250ms): reconnects without closing terminals
    node.link.forceDisconnect()
    await waitFor(() => hub.hellos.length >= 2, 4000)
    assert.equal(closeAllCalls, 0, 'transient disconnect within grace window must NOT kill terminals')

    // Wake hook kicks backoff immediately
    await hub.close()
    await waitFor(() => node.link.state() === 'backoff', 3000)
    // Stay disconnected longer than 250ms grace -> terminals close cleanly
    await waitFor(() => closeAllCalls >= 1, 2000)
    assert.ok(closeAllCalls >= 1, 'sustained disconnect past grace window must close terminals')
  } finally {
    await node.stop()
    await hub.close().catch(() => {})
  }
})

test('HubLink.kick(): immediately wakes a link waiting in long backoff', async () => {
  const root = tmp()
  const homeDir = join(root, 'home')
  const stateDir = join(root, 'state')
  mkdirSync(homeDir)
  mkdirSync(stateDir)
  const hub = await FakeHub.start()
  const node = new DeviceNode({
    hubUrl: hub.url,
    stateDir,
    homeDir,
    store: fileTokenStore(join(stateDir, 'token.json')),
    locations: resolveLocations({ homeDir, userDataDir: join(root, 'ud'), args: { home: join(root, 'h'), vault: join(root, 'v'), workspace: join(root, 'w') } }),
    device: { name: 'KickNode', platform: 'linux', os: {}, app: { name: 'n', version: '1' } },
    agents: [],
    // Long backoff so without kick() it would wait ~10s
    backoff: { baseMs: 10_000, capMs: 10_000 },
    random: () => 0.99,
  })
  try {
    hub.pairCodes.add('code-kick-0001')
    await node.link.pair('code-kick-0001')
    await node.start()
    await waitFor(() => hub.hellos.length === 1, 4000)

    node.link.forceDisconnect()
    await waitFor(() => node.link.state() === 'backoff', 2000)
    const t0 = Date.now()
    node.wake()
    await waitFor(() => hub.hellos.length >= 2 && node.link.state() === 'online', 2000)
    assert.ok(Date.now() - t0 < 2000, 'wake()/kick() must bypass long backoff and reconnect immediately')
  } finally {
    await node.stop()
    await hub.close()
  }
})

test('HubLink dual-layer heartbeat: detects wedged hub answering WS pong when core.ping times out', async () => {
  const root = tmp()
  const stateDir = join(root, 'state')
  mkdirSync(stateDir)
  const hub = await FakeHub.start()
  const homeDir = join(root, 'home')
  mkdirSync(homeDir)
  const locs = resolveLocations({ homeDir, userDataDir: join(root, 'ud'), args: { home: join(root, 'h'), vault: join(root, 'v'), workspace: join(root, 'w') } })
  const device = { id: 'dev-apphb-1', name: 'AppHbNode', platform: 'linux' as const, os: {}, app: { name: 'n', version: '1' } }
  const makeHello = () => ({
    device,
    presence: { state: 'online' as const, since: Date.now() },
    tools: [],
    agents: [],
    paths: { home: { ...locs.home }, vault: { ...locs.vault }, workspace: { ...locs.workspace }, shellData: { ...locs.shellData }, denied: [] },
    revision: 1,
    meta: {},
  })
  const link = new HubLink({
    url: hub.url,
    store: fileTokenStore(join(stateDir, 'token.json')),
    device,
    hello: makeHello,
    backoff: { baseMs: 30, capMs: 80 },
    appHeartbeatMs: 300,
    appHeartbeatTimeoutMs: 350,
    stableConnectionMs: 0,
  })
  try {
    hub.pairCodes.add('code-apphb-0001')
    await link.pair('code-apphb-0001')
    link.start()
    await waitFor(() => hub.hellos.length === 1 && link.state() === 'online', 3000)

    // Hub still answers RFC 6455 WS ping/pong automatically (ws default), but stops replying to `core.ping`.
    hub.dropCorePing = true
    await waitFor(() => hub.corePingCalls >= 1, 3000, 'app heartbeat core.ping sent')
    // App heartbeat timeout must tear down the fake-alive socket and reconnect cleanly!
    hub.dropCorePing = false
    await waitFor(() => hub.hellos.length >= 2 && link.state() === 'online', 4000, 'reconnected after app heartbeat timeout')
    assert.ok(hub.hellos.length >= 2)
  } finally {
    await link.stop()
    await hub.close()
  }
})

test('HubLink.kick(): decisive end-to-end wake probe recycles proxy-pong fake-alive socket and aborts stalled connecting handshakes', async () => {
  const root = tmp()
  const stateDir = join(root, 'state')
  mkdirSync(stateDir)
  const hub = await FakeHub.start()
  const homeDir = join(root, 'home')
  mkdirSync(homeDir)
  const locs = resolveLocations({ homeDir, userDataDir: join(root, 'ud'), args: { home: join(root, 'h'), vault: join(root, 'v'), workspace: join(root, 'w') } })
  const device = { id: 'dev-wake-1', name: 'WakeProbeNode', platform: 'linux' as const, os: {}, app: { name: 'n', version: '1' } }
  const makeHello = () => ({
    device,
    presence: { state: 'online' as const, since: Date.now() },
    tools: [],
    agents: [],
    paths: { home: { ...locs.home }, vault: { ...locs.vault }, workspace: { ...locs.workspace }, shellData: { ...locs.shellData }, denied: [] },
    revision: 1,
    meta: {},
  })
  const link = new HubLink({
    url: hub.url,
    store: fileTokenStore(join(stateDir, 'token.json')),
    device,
    hello: makeHello,
    backoff: { baseMs: 25, capMs: 60 },
    wakeProbeTimeoutMs: 300,
    wakeRecentActivityMs: 0,
    staleConnectMs: 50,
    stableConnectionMs: 0,
  })
  try {
    hub.pairCodes.add('code-wake-0001')
    await link.pair('code-wake-0001')
    link.start()
    await waitFor(() => hub.hellos.length === 1 && link.state() === 'online', 3000)

    // 1) Wake probe on healthy link verifies end-to-end `core.ping` without tearing down the socket.
    const pingsBefore = hub.corePingCalls
    link.kick()
    await waitFor(() => hub.corePingCalls > pingsBefore, 2000, 'healthy wake probe core.ping')
    await new Promise((r) => setTimeout(r, 400))
    assert.equal(hub.hellos.length, 1, 'healthy link must stay on the same socket across wake probe')

    // 2) Fake-alive link (WS pong still works, `core.ping` dropped): decisive wake probe kills & reconnects fast.
    hub.dropCorePing = true
    const t0 = Date.now()
    link.kick()
    await new Promise((r) => setTimeout(r, 350))
    hub.dropCorePing = false
    await waitFor(() => hub.hellos.length >= 2 && link.state() === 'online', 3000, 'decisive wake probe reconnect')
    assert.ok(Date.now() - t0 < 2500, 'decisive wake probe must recycle fake-alive link rapidly')

    // 3) Stalled `connecting` handshake (core.hello never answered): kick() aborts it and redials immediately.
    hub.holdNextHello = true
    link.forceDisconnect()
    await waitFor(() => link.state() === 'connecting', 2000, 'entered stalled connecting state')
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(link.state(), 'connecting')
    link.kick()
    await waitFor(() => hub.hellos.length >= 3 && link.state() === 'online', 3000, 'stalled handshake aborted and reconnected on kick()')
  } finally {
    await link.stop()
    await hub.close()
  }
})

test('HubLink tolerates transient E_UNAUTHENTICATED without wiping credentials, while explicit E_TOKEN_REVOKED revokes immediately', async () => {
  const hub = await FakeHub.start()
  let creds: StoredCredentials | undefined
  let revokedCalls = 0
  const store: TokenStore = {
    load: () => creds,
    save: (c) => { creds = c },
    clear: () => { creds = undefined },
  }
  const device = { id: 'dev-unauth-1', name: 'unauth-dev', platform: 'macos' as const, os: {}, app: { name: 'test', version: '0.1.0' } }
  const link = new HubLink({
    url: hub.url,
    store,
    device,
    hello: () => ({
      revision: 1,
      device,
      presence: { state: 'online' as const, since: Date.now() },
      agents: [],
      tools: [],
      paths: {
        home: { path: '/tmp', source: 'default' as const },
        vault: { path: '/tmp', source: 'default' as const },
        workspace: { path: '/tmp', source: 'default' as const },
        shellData: { path: '/tmp', source: 'default' as const },
        denied: [],
      },
      meta: {},
    }),
    backoff: { baseMs: 25, capMs: 60 },
    stableConnectionMs: 0,
    unauthRevokeThreshold: 3,
    onRevoked: () => { revokedCalls += 1 },
  })
  try {
    hub.pairCodes.add('code-unauth-0001')
    await link.pair('code-unauth-0001')
    assert.ok(creds?.deviceToken, 'paired token stored')

    // 1) Two transient E_UNAUTHENTICATED errors (below threshold=3): MUST NOT clear credentials, and recovers on 3rd attempt.
    hub.failNextHellosWith.push('E_UNAUTHENTICATED', 'E_UNAUTHENTICATED')
    link.start()
    await waitFor(() => hub.hellos.length === 1 && link.state() === 'online', 3000, 'recovered after transient E_UNAUTHENTICATED')
    assert.equal(revokedCalls, 0, 'transient E_UNAUTHENTICATED must not trigger onRevoked')
    assert.ok(creds?.deviceToken, 'credentials must remain intact across transient E_UNAUTHENTICATED')

    // 2) After a successful hello, the counter resets, so 2 more transient errors STILL do not revoke.
    hub.failNextHellosWith.push('E_UNAUTHENTICATED', 'E_UNAUTHENTICATED')
    link.forceDisconnect()
    await waitFor(() => hub.hellos.length === 2 && link.state() === 'online', 3000, 'recovered again after counter reset')
    assert.equal(revokedCalls, 0)
    assert.ok(creds?.deviceToken)

    // 3) Explicit E_TOKEN_REVOKED revokes IMMEDIATELY on the very first attempt and clears credentials.
    hub.failNextHellosWith.push('E_TOKEN_REVOKED')
    link.forceDisconnect()
    await waitFor(() => link.state() === 'revoked', 3000, 'explicit E_TOKEN_REVOKED revokes immediately')
    assert.equal(revokedCalls, 1)
    assert.equal(creds, undefined, 'explicit E_TOKEN_REVOKED must clear stored credentials')
  } finally {
    await link.stop()
    await hub.close()
  }
})

test('HubLink.kick({ force: true }): aborts fresh in-flight handshake immediately and probes even within recent activity window', async () => {
  const root = tmp()
  const stateDir = join(root, 'state')
  mkdirSync(stateDir)
  const hub = await FakeHub.start()
  const homeDir = join(root, 'home')
  mkdirSync(homeDir)
  const locs = resolveLocations({ homeDir, userDataDir: join(root, 'ud'), args: { home: join(root, 'h'), vault: join(root, 'v'), workspace: join(root, 'w') } })
  const device = { id: 'dev-force-kick-1', name: 'ForceKickNode', platform: 'linux' as const, os: {}, app: { name: 'n', version: '1' } }
  const link = new HubLink({
    url: hub.url,
    store: fileTokenStore(join(stateDir, 'token.json')),
    device,
    hello: () => ({
      device,
      presence: { state: 'online' as const, since: Date.now() },
      tools: [],
      agents: [],
      paths: { home: { ...locs.home }, vault: { ...locs.vault }, workspace: { ...locs.workspace }, shellData: { ...locs.shellData }, denied: [] },
      revision: 1,
      meta: {},
    }),
    backoff: { baseMs: 25, capMs: 60 },
    wakeProbeTimeoutMs: 300,
    // Large recent-activity & stale-connect windows: non-forced kick() would skip both!
    wakeRecentActivityMs: 60_000,
    staleConnectMs: 60_000,
    stableConnectionMs: 0,
  })
  try {
    hub.pairCodes.add('code-force-0001')
    await link.pair('code-force-0001')
    link.start()
    await waitFor(() => hub.hellos.length === 1 && link.state() === 'online', 3000)

    // 1) Non-forced kick() skips probe within 60s recent window; forced kick({ force: true }) probes immediately!
    const pingsBefore = hub.corePingCalls
    link.kick()
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(hub.corePingCalls, pingsBefore, 'non-forced kick respects recent activity grace')

    link.kick({ force: true })
    await waitFor(() => hub.corePingCalls > pingsBefore, 2000, 'forced kick must probe even within recent activity window')

    // 2) Forced kick({ force: true }) aborts a brand-new hung handshake immediately without waiting 60s staleConnectMs!
    hub.holdNextHello = true
    link.forceDisconnect()
    await waitFor(() => link.state() === 'connecting', 2000, 'entered fresh connecting state')
    link.kick({ force: true })
    await waitFor(() => hub.hellos.length >= 2 && link.state() === 'online', 2500, 'forced kick aborted fresh hung handshake immediately')
  } finally {
    await link.stop()
    await hub.close()
  }
})

test('VaultReplica.wake(): interrupts long SSE backoff immediately', async () => {
  const http = await import('node:http')
  const { VaultReplica } = await import('../src/vault-replica.ts')
  let ticketCalls = 0
  let failTickets = false
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (u.pathname === '/api/v1/docs/sync') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ asOfSeq: 1, docs: [], folders: [] }))
      return
    }
    if (u.pathname === '/api/v1/docs/sync-ticket') {
      ticketCalls++
      if (failTickets) {
        res.writeHead(503, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'E_INTERNAL' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ticket: `vt_${ticketCalls}` }))
      return
    }
    if (u.pathname === '/api/v1/docs/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      res.write('event: subscribed\ndata: {"cursor":1,"latestSeq":1}\n\n')
      return
    }
    res.writeHead(404); res.end()
  })
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const port = (srv.address() as { port: number }).port
  const root = tmp()
  const vaultDir = join(root, 'vault')
  const stateDir = join(root, 'state')
  mkdirSync(vaultDir)
  mkdirSync(stateDir)
  const states: string[] = []
  const replica = new VaultReplica({
    root: vaultDir,
    stateDir,
    hubUrl: `http://127.0.0.1:${port}`,
    token: () => 'tok-dev',
    onState: (s) => states.push(s.state),
  })
  try {
    failTickets = true
    await replica.start()
    // Let it accumulate a few failed ticket attempts into multi-second backoff
    await waitFor(() => ticketCalls >= 3, 4000, 'accumulated backoff')
    failTickets = false
    const callsBeforeWake = ticketCalls
    const t0 = Date.now()
    replica.wake({ force: true })
    await waitFor(() => ticketCalls > callsBeforeWake, 1500, 'wake() bypassed backoff immediately')
    assert.ok(Date.now() - t0 < 1500)
  } finally {
    await replica.stop()
    srv.closeAllConnections()
    await new Promise<void>((r) => srv.close(() => r()))
  }
})

test('VaultReplica.wake({ force: true }) during subscribe()->bootstrap() retries instead of permanently breaking out of loop (P0-1)', async () => {
  const http = await import('node:http')
  const { VaultReplica } = await import('../src/vault-replica.ts')
  let syncCalls = 0
  let streamCalls = 0
  let releaseSecondSync: (() => void) | null = null
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (u.pathname === '/api/v1/docs/sync') {
      syncCalls++
      if (syncCalls === 1) {
        // Initial start() bootstrap fails so subscribe() owns bootstrap()
        res.writeHead(503, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'E_INTERNAL' } }))
        return
      }
      if (syncCalls === 2) {
        // Second sync (inside subscribe()) responds after wake aborts connCtl so bootstrap returns cleanly while aborted
        const docs = Array.from({ length: 20 }, (_, i) => ({
          path: `notes/d${i}`,
          revision: 1,
          body: `doc-${i}`,
          lang: 'en',
          updatedAt: Date.now(),
        }))
        releaseSecondSync = () => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ asOfSeq: 20, docs, folders: [] }))
          }
        }
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ asOfSeq: 21, docs: [{ path: 'notes/final', revision: 1, body: 'ok', lang: 'en', updatedAt: Date.now() }], folders: [] }))
      return
    }
    if (u.pathname === '/api/v1/docs/sync-ticket') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ticket: 'vt_midboot' }))
      return
    }
    if (u.pathname === '/api/v1/docs/stream') {
      streamCalls++
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      res.write('event: subscribed\ndata: {"cursor":21,"latestSeq":21}\n\n')
      return
    }
    res.writeHead(404); res.end()
  })
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const port = (srv.address() as { port: number }).port
  const root = tmp()
  const vaultDir = join(root, 'vault')
  const stateDir = join(root, 'state')
  mkdirSync(vaultDir)
  mkdirSync(stateDir)
  const replica = new VaultReplica({
    root: vaultDir,
    stateDir,
    hubUrl: `http://127.0.0.1:${port}`,
    token: () => 'tok-dev',
  })
  try {
    await replica.start()
    await waitFor(() => syncCalls === 2 && releaseSecondSync !== null, 3000, 'subscribe entered bootstrap')
    // Release response then immediately wake({ force: true }) to abort connCtl mid-bootstrap
    releaseSecondSync!()
    replica.wake({ force: true })
    await waitFor(() => syncCalls >= 3 && streamCalls >= 1 && replica.stateSummary().state === 'live', 4000, 'subscribe continued after mid-bootstrap wake and reached live')
    assert.ok(syncCalls >= 3)
    assert.ok(streamCalls >= 1)
  } finally {
    await replica.stop()
    srv.closeAllConnections()
    await new Promise<void>((r) => srv.close(() => r()))
  }
})
