/**
 * Regression tests for Hub session open/reopen cwd resilience and structured E_VALIDATION diagnostics:
 * 1. Opening a session when device default workspace wasn't pre-created succeeds (auto-healed).
 * 2. Reopening a lost non-project user session whose old cwd was deleted falls back to device default workspace.
 * 3. Missing cwd on a write session returns structured `reason: 'missing_cwd'` (and falls back to paths.home when present).
 * 4. Malformed HTTP JSON body preserves Fastify's diagnostic message instead of bare 'bad request'.
 * 5. Outbound DeviceLink.call schema failure carries structured `details.issues` and `details.method`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { DeviceNode } from '../../../node/src/node.ts'
import { createClaudeAdapter } from '../../../node/src/adapters/claude.ts'
import { fileTokenStore } from '../../../node/src/link/token-store.ts'
import { resolveLocations } from '../../../node/src/locations/resolve.ts'
import { makeEnv, waitFor, stopShared } from './helpers.ts'

test('Hub openSession self-heals missing default workspace and ensureDeviceSession falls back on deleted non-project cwd', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-hub-ws-reopen-')))
  const home = join(root, 'home')
  const defaultWs = join(home, 'AnywhereAI Workspace')
  const tempProjectDir = join(root, 'ephemeral-dir')
  mkdirSync(home, { recursive: true })
  mkdirSync(tempProjectDir, { recursive: true })
  // Deliberately do NOT create defaultWs beforehand!
  assert.equal(existsSync(defaultWs), false)

  const env = await makeEnv({ AA_DATA_DIR: join(root, 'data') })
  const cli = fileURLToPath(new URL('../../../node/test/fake/fake-claude.mjs', import.meta.url))
  const adapter = () => createClaudeAdapter({
    command: process.execPath,
    args: [cli],
    env: { HOME: home, CLAUDE_CONFIG_DIR: join(root, 'cli') },
  })
  const locations = resolveLocations({
    homeDir: home,
    userDataDir: join(root, 'shell'),
    args: { home: join(root, 'state'), vault: join(root, 'vault') },
  })
  const tokenStore = fileTokenStore(join(root, 'token'))
  let node = new DeviceNode({
    hubUrl: env.wsUrl,
    stateDir: join(root, 'node-a'),
    locations,
    homeDir: home,
    store: tokenStore,
    device: { name: 'mac-remote', platform: 'macos', os: { name: 'darwin' }, app: { name: 'AnywhereAI', version: '0.1.2' } },
    agents: [{ id: 'claude', adapter: adapter() }],
  })

  try {
    const code = await env.auth.createPairingCode({ kind: 'admin' }, { role: 'device', scope: 'write' })
    const paired = await node.link.pair(code.pairingCode)
    await node.start()
    await waitFor(() => env.hub.isOnline(paired.deviceId))

    // 1. Brand-new session using default workspace (not pre-created) succeeds!
    const rDefault = await env.http('POST', '/api/v1/sessions', {
      body: { deviceId: paired.deviceId, agentId: 'claude', mode: 'new', permissionMode: 'full' },
    })
    assert.equal(rDefault.status, 201, JSON.stringify(rDefault.body))
    assert.equal(rDefault.body.session.cwd, defaultWs)

    // 2. Open a non-project session in `tempProjectDir`, then simulate device losing state + `tempProjectDir` deleted!
    const rTemp = await env.http('POST', '/api/v1/sessions', {
      body: { deviceId: paired.deviceId, agentId: 'claude', mode: 'new', permissionMode: 'full', cwd: tempProjectDir },
    })
    assert.equal(rTemp.status, 201, JSON.stringify(rTemp.body))
    const sid = rTemp.body.session.id as string

    await node.stop()
    rmSync(tempProjectDir, { recursive: true, force: true })

    // Restart node with a fresh stateDir so it no longer knows `sid`, forcing Hub `ensureDeviceSession` on send!
    node = new DeviceNode({
      hubUrl: env.wsUrl,
      stateDir: join(root, 'node-b'),
      locations,
      homeDir: home,
      store: tokenStore,
      device: { name: 'mac-remote', platform: 'macos', os: { name: 'darwin' }, app: { name: 'AnywhereAI', version: '0.1.2' } },
      agents: [{ id: 'claude', adapter: adapter() }],
    })
    await node.start()
    await waitFor(() => env.hub.isOnline(paired.deviceId))

    const sendRes = await env.http('POST', `/api/v1/sessions/${sid}/messages`, {
      body: { text: 'hello after cwd deletion', clientMessageId: randomUUID() },
    })
    assert.equal(sendRes.status, 202, `expected reopen fallback to default workspace, got: ${JSON.stringify(sendRes.body)}`)
    const updatedMeta = await env.store.getMeta(sid)
    assert.equal(updatedMeta?.cwd, defaultWs, 'reopened session cwd should recover to device default workspace')

    // 3. Malformed JSON request preserves Fastify's diagnostic reason instead of bare 'bad request'
    const badJsonRes = await fetch(`${env.base}/api/v1/sessions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.cfg.AA_ADMIN_TOKEN}`,
        'content-type': 'application/json',
      },
      body: '{"broken": ',
    })
    assert.equal(badJsonRes.status, 400)
    const badJsonBody = await badJsonRes.json() as { error?: { code?: string; message?: string } }
    assert.equal(badJsonBody.error?.code, 'E_VALIDATION')
    assert.notEqual(badJsonBody.error?.message, 'bad request', 'should surface real JSON parse error detail')

    // 4. Outbound DeviceLink.call validation failure carries structured `details.issues` and `details.method`
    await assert.rejects(
      env.hub.callDevice(paired.deviceId, 'node.session.send', { sessionId: sid } as never),
      (e: { code?: string; details?: { method?: string; issues?: unknown[] } }) =>
        e.code === 'E_VALIDATION'
        && e.details?.method === 'node.session.send'
        && Array.isArray(e.details?.issues)
        && e.details.issues.length > 0,
    )

    // 5. Missing cwd when node_hello has no workspace/home paths returns structured `reason: 'missing_cwd'`
    await env.db.query(
      `UPDATE devices
          SET node_hello = jsonb_set(
            node_hello - 'workspaceDefaults',
            '{paths}',
            '{}'::jsonb,
            true
          )
        WHERE id = $1`,
      [paired.deviceId],
    )
    const noCwdRes = await env.http('POST', '/api/v1/sessions', {
      body: { deviceId: paired.deviceId, agentId: 'claude', mode: 'new', permissionMode: 'full' },
    })
    assert.equal(noCwdRes.status, 400)
    assert.equal(noCwdRes.body.error?.code, 'E_VALIDATION')
    assert.equal(noCwdRes.body.error?.details?.reason, 'missing_cwd')
  } finally {
    await node.stop().catch(() => undefined)
    await env.close()
    await stopShared()
    rmSync(root, { recursive: true, force: true })
  }
})
