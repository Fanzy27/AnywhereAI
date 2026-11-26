/** Removed document & vault_* MCP tools stay unavailable over the real HTTP transport for every caller. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv } from './helpers.ts'

test('MCP lists no document or vault_* tools and rejects every removed doc_* and vault_* method', async () => {
  const env = await makeEnv()
  try {
    const code = await env.auth.createPairingCode({ kind: 'admin' }, { role: 'client', agent: true })
    const p = await env.auth.pair({
      protocolVersions: ['1.0'],
      pairingCode: code.pairingCode,
      device: { id: 'doc-removal', name: 'Test Chief', platform: 'linux', os: { name: 'linux' }, app: { name: 'test', version: '0' } },
      client: { kind: 'node', version: '0' },
    }, '127.0.0.1')
    const invoke = (method: string, params: Record<string, unknown>) =>
      env.http('POST', '/api/v1/mcp', { token: p.deviceToken, body: { jsonrpc: '2.0', id: 1, method, params } })
    const list = await invoke('tools/list', {})
    assert.equal(list.status, 200)
    assert.ok(list.body.result.tools.length > 0)
    assert.ok(!list.body.result.tools.some((t: { name: string }) => t.name.startsWith('doc_')), 'no doc_* tools')
    assert.ok(!list.body.result.tools.some((t: { name: string }) => t.name.startsWith('vault_')), 'no vault_* tools (both Super Agent and Monitor Bot use native Vault tools)')
    for (const name of ['vault_map', 'vault_search', 'vault_read', 'doc_list', 'doc_read', 'doc_search', 'doc_history', 'doc_validate', 'doc_write']) {
      const r = await invoke('tools/call', { name, arguments: {} })
      assert.equal(r.body.result.isError, true)
      assert.equal(r.body.result.structuredContent.code, 'E_UNSUPPORTED_METHOD', `${name} must be removed`)
    }
  } finally {
    await env.close()
  }
})
