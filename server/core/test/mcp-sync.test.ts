import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, TestDevice, nodeHello, stopShared, waitFor, type Env } from './helpers.ts'

const decl = (id: string, kind: string, name?: string) => ({
  ...(nodeHello().agents[0] as Record<string, unknown>),
  id,
  kind,
  ...(name ? { name } : {}),
})

describe('MCP node.mcp.sync push & built-in worker isolation', () => {
  let env: Env
  let clientToken: string

  before(async () => {
    env = await makeEnv()
    clientToken = (await env.pairDevice('sync-ui', 'client', 'full')).token
  })

  after(async () => {
    await env.close()
    await stopShared()
  })

  test('pushes node.mcp.sync on connect, binding/server changes, and core.node.update, omitting built-in workers and upstream secrets', async () => {
    const devPair = await env.pairDevice('sync-host', 'device', 'full')
    const device = new TestDevice(env, devPair.token, 'sync-host')
    device.agents = [
      decl('chief', 'super', 'Anywhere'),
      decl('bot-user-1', 'server-bot', 'Research Bot'),
      decl('ag_monitor', 'server-bot', 'Monitor Worker'),
      decl('ag_reporter', 'server-bot', 'Reporter Worker'),
      decl('bot-fake-mon', 'server-bot', '监控员'),
      decl('bot-fake-rep', 'server-bot', '报告员'),
      decl('agent-cli-1', 'cli', 'Claude Code'),
    ]

    const syncPayloads: Array<{ agents: Record<string, any[]>; revision: string }> = []
    device.handlers.set('node.mcp.sync', (p) => {
      syncPayloads.push(p)
      return { applied: true, agentCount: Object.keys(p.agents).length, revision: p.revision }
    })

    // 1) Create remote + stdio servers before device connects
    const remoteRes = await env.http('POST', '/api/v1/mcp-servers', {
      token: clientToken,
      body: {
        slug: 'remote-gh',
        name: 'GitHub',
        transport: 'streamable-http',
        url: 'https://api.githubcopilot.com/mcp/',
        authType: 'bearer',
        credentials: { bearerToken: { value: 'ghp_raw_secret_never_sync' } },
      },
    })
    assert.equal(remoteRes.status, 201)
    const remoteId = remoteRes.body.server.id as string

    const stdioRes = await env.http('POST', '/api/v1/mcp-servers', {
      token: clientToken,
      body: {
        slug: 'local-fs',
        name: 'Local FS',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-filesystem'],
        authType: 'none',
        credentials: { env: [{ key: 'ROOT_KEY', value: 'local-env-secret' }] },
      },
    })
    assert.equal(stdioRes.status, 201)
    const stdioId = stdioRes.body.server.id as string

    const bindChief = await env.http('PUT', `/api/v1/mcp-servers/${remoteId}/bindings/chief`, {
      token: clientToken,
      body: { enabled: true, allowedTools: ['search_code'] },
    })
    assert.equal(bindChief.status, 200)

    try {
      // 2) Device connects -> registers bot-user-1 and fires initial sync
      await device.connect()
      await waitFor(() => syncPayloads.length >= 1, 3000)

      // Bind stdio server to bot-user-1 now that device hello declared bot-user-1
      const bindBotStdio = await env.http('PUT', `/api/v1/mcp-servers/${stdioId}/bindings/bot-user-1`, {
        token: clientToken,
        body: { enabled: true },
      })
      assert.equal(bindBotStdio.status, 200)
      await waitFor(() => syncPayloads.length >= 2, 3000)
      const initial = syncPayloads.at(-1)!

      // Built-in workers and cli MUST NEVER appear in payload.agents
      assert.deepEqual(Object.keys(initial.agents).sort(), ['bot-user-1', 'chief'])
      assert.equal(initial.agents['ag_monitor'], undefined)
      assert.equal(initial.agents['ag_reporter'], undefined)
      assert.equal(initial.agents['bot-fake-mon'], undefined)
      assert.equal(initial.agents['bot-fake-rep'], undefined)
      assert.equal(initial.agents['agent-cli-1'], undefined)

      // Remote server uses Hub relay URL + scoped aar_... token (never raw upstream bearer!)
      const chiefMounts = initial.agents['chief']!
      assert.equal(chiefMounts.length, 1)
      assert.equal(chiefMounts[0].transport, 'streamable-http')
      assert.equal(chiefMounts[0].url, `${env.base}/api/v1/mcp/relay/${remoteId}`)
      assert.ok(chiefMounts[0].headers?.Authorization?.startsWith('Bearer aar_'))
      assert.deepEqual(chiefMounts[0].allowedTools, ['search_code'])
      assert.ok(!JSON.stringify(initial).includes('ghp_raw_secret_never_sync'))

      // Stdio server emits direct command/args/env
      const botMounts = initial.agents['bot-user-1']!
      assert.equal(botMounts.length, 1)
      assert.equal(botMounts[0].transport, 'stdio')
      assert.equal(botMounts[0].command, 'npx')
      assert.equal(botMounts[0].env?.ROOT_KEY, 'local-env-secret')

      // 3) Binding mutation triggers incremental sync
      const countBeforeBind = syncPayloads.length
      await env.http('PUT', `/api/v1/mcp-servers/${remoteId}/bindings/bot-user-1`, {
        token: clientToken,
        body: { enabled: true },
      })
      await waitFor(() => syncPayloads.length > countBeforeBind, 3000)
      const afterBind = syncPayloads.at(-1)!
      assert.equal(afterBind.agents['bot-user-1']!.length, 2)

      // 4) core.node.update adding a new user Bot triggers sync automatically
      const countBeforeUpdate = syncPayloads.length
      await device.rpc('core.node.update', {
        node: nodeHello('sync-host', 2, [
          ...device.agents!,
          decl('bot-user-2', 'server-bot', 'Second Bot'),
        ]),
      })
      await waitFor(() => syncPayloads.length > countBeforeUpdate, 3000)
      const afterNodeUpdate = syncPayloads.at(-1)!
      assert.deepEqual(Object.keys(afterNodeUpdate.agents).sort(), ['bot-user-1', 'bot-user-2', 'chief'])

      // 5) Server delete triggers sync and removes mount
      const countBeforeDel = syncPayloads.length
      await env.http('DELETE', `/api/v1/mcp-servers/${remoteId}`, { token: clientToken })
      await waitFor(() => syncPayloads.length > countBeforeDel, 3000)
      const afterDel = syncPayloads.at(-1)!
      assert.equal(afterDel.agents['chief']!.length, 0)
      assert.equal(afterDel.agents['bot-user-1']!.length, 1)
    } finally {
      device.close()
      await waitFor(() => !env.hub.isOnline(devPair.deviceId))
    }
  })

  test('does not send node.mcp.sync to cli-only devices without eligible Super Agents', async () => {
    const cliPair = await env.pairDevice('cli-only-host', 'device', 'full')
    const cliDevice = new TestDevice(env, cliPair.token, 'cli-only-host')
    cliDevice.agents = [decl('agent-cli-only', 'cli', 'Claude Code')]

    let syncCount = 0
    cliDevice.handlers.set('node.mcp.sync', (p) => {
      syncCount++
      return { applied: true, agentCount: Object.keys(p.agents).length, revision: p.revision }
    })

    try {
      await cliDevice.connect()
      await env.core.mcpSync.syncAllOnlineDevices()
      await new Promise((r) => setTimeout(r, 80))
      assert.equal(syncCount, 0, 'cli-only device must not receive unsolicited node.mcp.sync')
    } finally {
      cliDevice.close()
      await waitFor(() => !env.hub.isOnline(cliPair.deviceId))
    }
  })
})
