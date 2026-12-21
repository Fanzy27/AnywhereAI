import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { VaultReplica, type VaultReplicaStateSummary } from '../src/vault-replica.ts'
import { isBotRuntimeReadOnlyClamped, materializeBotExecutorSandbox } from '../src/bot-executor-isolation.ts'

async function startMockDocsHub(initialEnabled: boolean): Promise<{
  url: string
  getRequestCount: () => number
  resetRequestCount: () => void
  setEnabled: (v: boolean) => void
  close: () => Promise<void>
}> {
  let enabled = initialEnabled
  let requestCount = 0
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    requestCount++
    if (!enabled) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        error: { code: 'E_PLUGIN_DISABLED', message: 'anywhere.docs is disabled' },
        feature_disabled: true,
        pluginId: 'anywhere.docs',
      }))
      return
    }
    const url = req.url ?? '/'
    if (url.startsWith('/api/v1/docs/sync-ticket')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ticket: 'tkt_mock_1' }))
      return
    }
    if (url.startsWith('/api/v1/docs/sync')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ asOfSeq: 1, docs: [], folders: [] }))
      return
    }
    if (url.startsWith('/api/v1/docs/stream')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('event: subscribed\ndata: {"latestSeq":1}\n\n')
      req.on('close', () => { try { res.end() } catch { /* ignore */ } })
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${addr.port}`,
    getRequestCount: () => requestCount,
    resetRequestCount: () => { requestCount = 0 },
    setEnabled: (v: boolean) => { enabled = v },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

describe('0.2.0 Phase 4: VaultReplica plugin lifecycle linkage & node vault_only -> read_only floor', () => {
  test('VaultReplica pauses silently on 404 E_PLUGIN_DISABLED with zero retry storm, and resumes on setPluginEnabled(true)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aa-node-vr-p4-'))
    const mock = await startMockDocsHub(false)
    const states: VaultReplicaStateSummary[] = []
    const replica = new VaultReplica({
      root: join(dir, 'vault'),
      stateDir: join(dir, 'state'),
      hubUrl: mock.url,
      token: () => 'tok_device_test',
      onState: (s) => states.push(s),
    })
    try {
      replica.start()
      // Give initial pull a moment to receive 404 E_PLUGIN_DISABLED and transition to disabled
      await new Promise((r) => setTimeout(r, 250))
      const afterPauseCount = mock.getRequestCount()
      assert.ok(afterPauseCount >= 1 && afterPauseCount <= 3, `expected minimal probe requests, got ${afterPauseCount}`)
      assert.equal(states.at(-1)?.state, 'disabled')

      // Verify zero retry storm while paused
      await new Promise((r) => setTimeout(r, 350))
      assert.equal(mock.getRequestCount(), afterPauseCount, 'must not spam retries while anywhere.docs is disabled')

      // Re-enable plugin on hub + signal VaultReplica via setPluginEnabled(true)
      mock.setEnabled(true)
      mock.resetRequestCount()
      await replica.setPluginEnabled(true)
      await new Promise((r) => setTimeout(r, 150))
      assert.ok(mock.getRequestCount() >= 1, 'VaultReplica must resume syncing after setPluginEnabled(true)')
      assert.equal(replica.stateSummary().state, 'live')

      // Explicit disable via node.plugin.sync -> setPluginEnabled(false) stops cleanly again
      await replica.setPluginEnabled(false)
      await new Promise((r) => setTimeout(r, 120))
      const countAtDisable = mock.getRequestCount()
      assert.equal(states.at(-1)?.state, 'disabled')
      await new Promise((r) => setTimeout(r, 250))
      assert.equal(mock.getRequestCount(), countAtDisable, 'must stay silent after setPluginEnabled(false)')
    } finally {
      await replica.stop()
      await mock.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('materializeBotExecutorSandbox clamps vault_only + docsEnabled:false to readonly_sandbox & permissionMode:read', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aa-node-bot-floor-'))
    try {
      const resolved = materializeBotExecutorSandbox({
        dataDir: dir,
        hubUrl: 'ws://127.0.0.1:43111/api/v1/link',
        runtime: {
          botId: 'ag_proj_floor',
          botKind: 'project',
          executorEngine: 'codex',
          botToken: 'tok_bot_floor_secret',
          mcpPath: '/api/v1/mcp',
          memoryMcpPath: '/api/v1/bots/ag_proj_floor/mcp',
          expectedTools: [],
          expectedMemoryTools: ['memory_read', 'memory_write'],
          isolated: true,
          strictMcp: true,
          permissionMode: 'full',
          codeWritePolicy: 'vault_only',
          docsEnabled: false,
          nativeToolPolicy: 'project_scoped',
        },
      })
      assert.equal(resolved.codeWritePolicy, 'read_only')
      assert.equal(resolved.docsEnabled, false)
      assert.equal(resolved.nativeToolPolicy, 'readonly_sandbox')
      assert.equal(resolved.permissionMode, 'read')

      // Fail-closed: omitting docsEnabled with vault_only MUST still clamp to read-only
      assert.equal(isBotRuntimeReadOnlyClamped({ codeWritePolicy: 'vault_only' }), true)
      assert.equal(isBotRuntimeReadOnlyClamped({ codeWritePolicy: 'vault_only', docsEnabled: false }), true)
      assert.equal(isBotRuntimeReadOnlyClamped({ codeWritePolicy: 'vault_only', docsEnabled: true }), false)
      assert.equal(isBotRuntimeReadOnlyClamped({ codeWritePolicy: 'read_only', docsEnabled: true }), true)
      assert.equal(isBotRuntimeReadOnlyClamped({ codeWritePolicy: 'project_code', docsEnabled: false }), false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
