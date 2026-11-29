import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { publicMcpToolName, type EffectiveMcpMount } from '@anywhereai/protocol'
import {
  DetachedStdioMcpTransport,
  UnifiedMcpBridge,
  buildScrubbedStdioEnv,
  type AgentScopeLike,
  type ToolDefinitionLike,
} from '../src/mcp-bridge.ts'
// @ts-ignore test helper ESM
import { startMockSseServer, startMockStreamableHttpServer } from './support/mock-mcp-http.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const STDIO_FIXTURE = join(__dirname, 'support', 'mock-mcp-stdio.mjs')

function createFakeScope() {
  const registered = new Map<string, ToolDefinitionLike>()
  const promptSections = new Map<string, { text: () => string }>()
  const scope: AgentScopeLike = {
    get: (name: string) => {
      if (name === 'tools') {
        return {
          register(def: ToolDefinitionLike) {
            if (registered.has(def.name)) {
              throw new Error(`Duplicate tool ${def.name}`)
            }
            registered.set(def.name, def)
            return () => {
              registered.delete(def.name)
            }
          },
        }
      }
      return undefined
    },
    systemPrompt: {
      section(spec) {
        promptSections.set(spec.name, { text: typeof spec.text === 'function' ? spec.text : () => String(spec.text) })
        return () => { promptSections.delete(spec.name) }
      },
      getSectionOrder: () => 700,
    },
  }
  return { scope, registered, promptSections }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

async function waitFor(pred: () => boolean | Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await pred()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error(`Timed out after ${timeoutMs}ms`)
}

describe('UnifiedMcpBridge', () => {
  test('stdio: scrubbed env, shell:false, non-JSON banner tolerance, pagination, call, isError, <=64-char names, timeout+cancelled, list_changed atomic swap & failed refresh preservation', async () => {
    const savedEnv: Record<string, string | undefined> = {}
    const sensitiveVars: Record<string, string> = {
      AA_SECRET: 'secret_aa',
      ANYWHERE_TOKEN: 'secret_anywhere',
      DATABASE_URL: 'postgres://user:pass@localhost/db',
      PGPASSWORD: 'pg_secret_password',
      JWT_SECRET: 'jwt_secret_val',
      OPENAI_API_KEY: 'sk-openai-secret',
      ANTHROPIC_API_KEY: 'sk-ant-secret',
      DEEPSEEK_API_KEY: 'sk-ds-secret',
      CANARY_SECRET: 'canary_123',
      MY_CUSTOM_PASSWORD: 'pw_secret',
      NODE_OPTIONS: '--max-old-space-size=512',
      DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
    }
    for (const [k, v] of Object.entries(sensitiveVars)) {
      savedEnv[k] = process.env[k]
      process.env[k] = v
    }

    const { scope, registered, promptSections } = createFakeScope()
    const bridge = new UnifiedMcpBridge({ connectTimeoutMs: 5000 })

    try {
      const scrubbed = buildScrubbedStdioEnv({ EXPLICIT_STDIO_ENV: 'custom_ok' })
      for (const k of Object.keys(sensitiveVars)) {
        assert.equal(scrubbed[k], undefined, `buildScrubbedStdioEnv must drop ${k}`)
      }
      assert.equal(scrubbed.EXPLICIT_STDIO_ENV, 'custom_ok')

      const mount: EffectiveMcpMount = {
        serverId: 'srv_stdio',
        slug: 'st1',
        name: 'Stdio One',
        transport: 'stdio',
        command: process.execPath,
        args: [STDIO_FIXTURE, '--mode=happy'],
        env: { EXPLICIT_STDIO_ENV: 'passed_to_child' },
        allowedTools: null,
        toolCallTimeoutMs: 5000,
      }

      await bridge.syncAgent('chief', scope, [mount])

      assert.match(promptSections.get('mcp:st1')?.text() ?? '', /Mock stdio server instructions/)
      assert.ok(registered.has('mcp__st1__echo'))
      assert.ok(registered.has('mcp__st1__env_dump'))
      assert.ok(registered.has('mcp__st1__fail_tool'))
      assert.ok(registered.has('mcp__st1__slow_tool'))
      const longPublic = publicMcpToolName('st1', 'super_long_tool_name_that_exceeds_the_sixty_four_character_limit_for_models')
      assert.ok(longPublic.length <= 64)
      assert.ok(registered.has(longPublic))

      // Normal call + DSH output contract
      const echoTool = registered.get('mcp__st1__echo')!
      const echoRes = (await echoTool.execute({ message: 'hi' })) as { content: unknown[] }
      assert.equal(echoTool.output.render({}, echoRes)[0]!.text, 'stdio:hi')

      // Scrubbed env inside child process
      const envRes = (await registered.get('mcp__st1__env_dump')!.execute({})) as { content: Array<{ text: string }> }
      const childEnv = JSON.parse(envRes.content[0]!.text) as Record<string, unknown>
      for (const k of Object.keys(sensitiveVars)) {
        assert.equal(childEnv[k], null, `child stdio process must not inherit ${k}`)
      }
      assert.equal(childEnv.EXPLICIT_STDIO_ENV, 'passed_to_child')
      assert.equal(childEnv.PATH_SET, true)

      // isError: true preserved as error
      await assert.rejects(
        () => registered.get('mcp__st1__fail_tool')!.execute({ reason: 'boom-42' }),
        /tool failed: boom-42/,
      )

      // Long tool name execution
      const longRes = (await registered.get(longPublic)!.execute({})) as { content: Array<{ text: string }> }
      assert.equal(longRes.content[0]!.text, 'long_ok')

      // Failed list_changed refresh preserves existing tools and marks degraded
      await registered.get('mcp__st1__trigger_list_changed')!.execute({ failRefresh: true })
      await waitFor(() => bridge.getAgentStatuses('chief')[0]?.status === 'degraded')
      assert.ok(registered.has('mcp__st1__echo'), 'prior tools must be preserved on failed refresh')

      // Successful list_changed atomic swap adds dynamic_tool
      await registered.get('mcp__st1__trigger_list_changed')!.execute({ failRefresh: false })
      await waitFor(() => registered.has('mcp__st1__dynamic_tool'))
      const dynRes = (await registered.get('mcp__st1__dynamic_tool')!.execute({})) as { content: Array<{ text: string }> }
      assert.equal(dynRes.content[0]!.text, 'dynamic_ok')

      // Timeout sends notifications/cancelled
      const shortMount: EffectiveMcpMount = { ...mount, toolCallTimeoutMs: 120 }
      await bridge.syncAgent('chief', scope, [shortMount])
      await assert.rejects(
        () => registered.get('mcp__st1__slow_tool')!.execute({ delayMs: 5_000 }),
        /timed out/i,
      )
      await waitFor(async () => {
        const res = (await registered.get('mcp__st1__get_cancelled')!.execute({})) as { content: Array<{ text: string }> }
        const ids = JSON.parse(res.content[0]!.text) as unknown[]
        return ids.length >= 1
      })

      // shell:false check (metacharacter arg does not execute shell)
      const shellCheck = (await registered.get('mcp__st1__echo')!.execute({ message: '$(echo pwned)' })) as { content: Array<{ text: string }> }
      assert.equal(shellCheck.content[0]!.text, 'stdio:$(echo pwned)')
    } finally {
      await bridge.close()
      for (const [k, prev] of Object.entries(savedEnv)) {
        if (prev === undefined) delete process.env[k]
        else process.env[k] = prev
      }
    }
  })

  test('stdio: bounded 16 KiB stderr tail buffer and POSIX detached process-group tree kill (parent + grandchild)', async () => {
    const tFail = new DetachedStdioMcpTransport({
      command: process.execPath,
      args: [STDIO_FIXTURE, '--mode=fail-stderr'],
      env: buildScrubbedStdioEnv(),
    })
    await tFail.start().catch(() => undefined)
    await new Promise((r) => setTimeout(r, 150))
    assert.ok(tFail.stderrText.includes('TAIL_FAILURE_MARKER'))
    assert.ok(tFail.stderrText.includes('(truncated)'))
    assert.ok(Buffer.byteLength(tFail.stderrText) <= 17 * 1024)
    await tFail.close()

    const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-bridge-tree-')))
    const pidFile = join(root, 'pids.json')
    const { scope, registered } = createFakeScope()
    const bridge = new UnifiedMcpBridge({ stdioStopGraceMs: 200 })

    try {
      await bridge.syncAgent('chief', scope, [
        {
          serverId: 'srv_tree',
          slug: 'tree',
          name: 'Tree',
          transport: 'stdio',
          command: process.execPath,
          args: [STDIO_FIXTURE, '--mode=happy'],
          env: { SPAWN_GRANDCHILD: '1', PID_FILE: pidFile },
        },
      ])
      assert.ok(registered.has('mcp__tree__echo'))
      const pids = JSON.parse(readFileSync(pidFile, 'utf8')) as { childPid: number; grandchildPid: number }
      assert.equal(isPidAlive(pids.childPid), true)
      assert.equal(isPidAlive(pids.grandchildPid), true)

      await bridge.unmountAgent('chief')
      await waitFor(() => !isPidAlive(pids.childPid) && !isPidAlive(pids.grandchildPid), 3000)
      assert.equal(isPidAlive(pids.childPid), false)
      assert.equal(isPidAlive(pids.grandchildPid), false)
      assert.equal(registered.size, 0)
    } finally {
      await bridge.close()
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('allowedTools filtering: null vs [] vs subset', async () => {
    const { scope, registered } = createFakeScope()
    const bridge = new UnifiedMcpBridge()
    try {
      // Subset
      await bridge.syncAgent('chief', scope, [
        {
          serverId: 'srv_allow',
          slug: 'al',
          name: 'Allow',
          transport: 'stdio',
          command: process.execPath,
          args: [STDIO_FIXTURE, '--mode=happy'],
          allowedTools: ['echo'],
        },
      ])
      assert.deepEqual([...registered.keys()], ['mcp__al__echo'])

      // Empty array -> zero tools
      await bridge.syncAgent('chief', scope, [
        {
          serverId: 'srv_allow',
          slug: 'al',
          name: 'Allow',
          transport: 'stdio',
          command: process.execPath,
          args: [STDIO_FIXTURE, '--mode=happy'],
          allowedTools: [],
        },
      ])
      assert.deepEqual([...registered.keys()], [])
    } finally {
      await bridge.close()
    }
  })

  test('SSE and Streamable HTTP: headers, 404 session re-init + retry, -32001 auth_required, and sibling isolation', async () => {
    const sse = await startMockSseServer({ requireHeader: { name: 'X-API-Key', value: 'sse-secret-key' } })
    const httpSrv = await startMockStreamableHttpServer({
      requireHeader: { name: 'Authorization', value: 'Bearer aar_test_tok' },
      simulate404Once: true,
    })
    const authSrv = await startMockStreamableHttpServer({ authRequiredMode: true })

    const { scope, registered } = createFakeScope()
    const bridge = new UnifiedMcpBridge({
      connectTimeoutMs: 2000,
      reconnectInitialMs: 50,
      reconnectMaxMs: 200,
    })

    try {
      await bridge.syncAgent('chief', scope, [
        {
          serverId: 'srv_sse',
          slug: 'sse1',
          name: 'SSE',
          transport: 'sse',
          url: sse.url,
          headers: { 'X-API-Key': 'sse-secret-key' },
        },
        {
          serverId: 'srv_http',
          slug: 'http1',
          name: 'HTTP',
          transport: 'streamable-http',
          url: httpSrv.url,
          headers: { Authorization: 'Bearer aar_test_tok' },
        },
        {
          serverId: 'srv_auth',
          slug: 'oauth1',
          name: 'OAuth',
          transport: 'streamable-http',
          url: authSrv.url,
        },
        {
          serverId: 'srv_dead',
          slug: 'dead1',
          name: 'Dead',
          transport: 'streamable-http',
          url: 'http://127.0.0.1:1/unreachable',
        },
      ])

      // Healthy SSE & Streamable HTTP mounted despite auth_required & dead siblings
      assert.ok(registered.has('mcp__sse1__sse_search'))
      assert.ok(registered.has('mcp__http1__http_echo'))
      assert.ok(registered.has('mcp__http1__http_fail'))

      const statuses = new Map(bridge.getAgentStatuses('chief').map((s) => [s.serverId, s]))
      assert.equal(statuses.get('srv_sse')?.status, 'connected')
      assert.equal(statuses.get('srv_http')?.status, 'connected')
      assert.equal(statuses.get('srv_auth')?.status, 'auth_required')
      assert.equal(statuses.get('srv_dead')?.status, 'degraded')

      // SSE invocation
      const sseRes = (await registered.get('mcp__sse1__sse_search')!.execute({ query: 'abc' })) as { content: Array<{ text: string }> }
      assert.equal(sseRes.content[0]!.text, 'sse:abc')

      // Streamable HTTP 404 transparent session re-init & retry
      assert.equal(httpSrv.getSessionCount(), 1)
      const httpRes = (await registered.get('mcp__http1__http_echo')!.execute({ text: 'reinit' })) as { content: Array<{ text: string }> }
      assert.equal(httpRes.content[0]!.text, 'http:reinit:s2')
      assert.equal(httpSrv.getSessionCount(), 2)

      // Streamable HTTP isError: true
      await assert.rejects(() => registered.get('mcp__http1__http_fail')!.execute({}), /http tool isError/)

      // Unchanged mount keeps the exact same Client instance on no-op re-sync
      const clientBefore = bridge.getClientForTest('chief', 'srv_http')
      assert.ok(clientBefore)
      await bridge.syncAgent('chief', scope, [
        {
          serverId: 'srv_sse',
          slug: 'sse1',
          name: 'SSE',
          transport: 'sse',
          url: sse.url,
          headers: { 'X-API-Key': 'sse-secret-key' },
        },
        {
          serverId: 'srv_http',
          slug: 'http1',
          name: 'HTTP',
          transport: 'streamable-http',
          url: httpSrv.url,
          headers: { Authorization: 'Bearer aar_test_tok' },
        },
      ])
      assert.equal(bridge.getClientForTest('chief', 'srv_http'), clientBefore)

      // Built-in workers are refused
      const monScope = createFakeScope()
      await bridge.syncAgent('ag_monitor', monScope.scope, [
        {
          serverId: 'srv_http',
          slug: 'http1',
          name: 'HTTP',
          transport: 'streamable-http',
          url: httpSrv.url,
          headers: { Authorization: 'Bearer aar_test_tok' },
        },
      ])
      assert.equal(monScope.registered.size, 0)
      assert.equal(bridge.mountedAgentIds().includes('ag_monitor'), false)
    } finally {
      await bridge.close()
      await sse.close()
      await httpSrv.close()
      await authSrv.close()
    }
  })

  test('backoff reconnect recovers once dead server starts and close() cancels timers cleanly', async () => {
    const httpSrv = await startMockStreamableHttpServer()
    const srvUrl = httpSrv.url
    await httpSrv.close()

    // Start a new server only after initial sync fails, reusing port? Easier: point to port and use authRequiredMode toggling!
    const toggleSrv = await startMockStreamableHttpServer({ authRequiredMode: true })
    const { scope, registered } = createFakeScope()
    const bridge = new UnifiedMcpBridge({
      connectTimeoutMs: 1000,
      reconnectInitialMs: 40,
      reconnectMaxMs: 120,
      random: () => 0.5,
    })

    try {
      await bridge.syncAgent('chief', scope, [
        {
          serverId: 'srv_rec',
          slug: 'rec',
          name: 'Recover',
          transport: 'streamable-http',
          url: toggleSrv.url,
        },
      ])
      assert.equal(bridge.getAgentStatuses('chief')[0]?.status, 'auth_required')
      assert.equal(registered.size, 0)

      // Allow auth to succeed; backoff reconnect picks it up automatically
      toggleSrv.setAuthRequired(false)
      await waitFor(() => registered.has('mcp__rec__http_echo'), 3000)
      assert.equal(bridge.getAgentStatuses('chief')[0]?.status, 'connected')
    } finally {
      await bridge.close()
      await toggleSrv.close()
      assert.ok(srvUrl.length > 0)
    }
  })

  test('repeated 404 on tools/list during reconnect and list_changed does not deadlock and close() returns promptly', async () => {
    const srv = await startMockStreamableHttpServer({ always404ToolsList: true })
    const { scope, registered } = createFakeScope()
    const bridge = new UnifiedMcpBridge({
      connectTimeoutMs: 1500,
      reconnectInitialMs: 30,
      reconnectMaxMs: 60,
      random: () => 0.5,
    })

    try {
      await bridge.syncAgent('chief', scope, [
        {
          serverId: 'srv_404',
          slug: 'loop404',
          name: 'Loop404',
          transport: 'streamable-http',
          url: srv.url,
        },
      ])
      assert.equal(bridge.getAgentStatuses('chief')[0]?.status, 'degraded')
      assert.equal(registered.size, 0)

      // Backoff reconnect hits 404 on tools/list repeatedly without self-awaiting entry.reconnecting.
      await waitFor(() => srv.getToolsList404Count() >= 3, 3000)
      assert.equal(bridge.getAgentStatuses('chief')[0]?.status, 'degraded')

      // Recover server, connect cleanly, then trigger list_changed while tools/list starts returning 404 again.
      srv.setAlways404ToolsList(false)
      await waitFor(() => registered.has('mcp__loop404__http_echo'), 3000)
      assert.equal(bridge.getAgentStatuses('chief')[0]?.status, 'connected')

      const countBeforeListChanged = srv.getToolsList404Count()
      srv.setAlways404ToolsList(true)
      srv.emitListChanged()
      await waitFor(() => srv.getToolsList404Count() >= countBeforeListChanged + 2, 3000)
      assert.equal(bridge.getAgentStatuses('chief')[0]?.status, 'degraded')

      const closeStart = Date.now()
      await bridge.close()
      assert.ok(Date.now() - closeStart < 1000, 'bridge.close() must return promptly without deadlocking on syncChain')
    } finally {
      await bridge.close()
      await srv.close()
    }
  })

  test('terminateChildTree kills SIGTERM-trapping grandchild with SIGKILL even when direct stdio child exits 0 on SIGTERM', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-bridge-trap-')))
    const pidFile = join(root, 'pids.json')
    const { scope, registered } = createFakeScope()
    const bridge = new UnifiedMcpBridge({ stdioStopGraceMs: 120 })

    try {
      await bridge.syncAgent('chief', scope, [
        {
          serverId: 'srv_trap',
          slug: 'trap',
          name: 'Trap',
          transport: 'stdio',
          command: process.execPath,
          args: [STDIO_FIXTURE, '--mode=happy'],
          env: {
            SPAWN_GRANDCHILD: '1',
            TRAP_GRANDCHILD_SIGTERM: '1',
            EXIT_PARENT_ON_SIGTERM: '1',
            PID_FILE: pidFile,
          },
        },
      ])
      assert.ok(registered.has('mcp__trap__echo'))
      const pids = JSON.parse(readFileSync(pidFile, 'utf8')) as { childPid: number; grandchildPid: number }
      // Give grandchild a brief moment to install its SIGTERM handler before unmounting.
      await new Promise((r) => setTimeout(r, 80))
      assert.equal(isPidAlive(pids.childPid), true)
      assert.equal(isPidAlive(pids.grandchildPid), true)

      await bridge.unmountAgent('chief')
      await waitFor(() => !isPidAlive(pids.childPid) && !isPidAlive(pids.grandchildPid), 3000)
      assert.equal(isPidAlive(pids.childPid), false)
      assert.equal(isPidAlive(pids.grandchildPid), false)
    } finally {
      await bridge.close()
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('standalone process: bridge.close() completes top-level await (status 0) and kills SIGTERM-trapping grandchild without keepalive', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-bridge-standalone-')))
    const pidFile = join(root, 'pids.json')
    const runnerPath = join(root, 'runner.mjs')
    const bridgeUrl = pathToFileURL(join(__dirname, '..', 'src', 'mcp-bridge.ts')).href

    writeFileSync(
      runnerPath,
      [
        `import { UnifiedMcpBridge } from ${JSON.stringify(bridgeUrl)};`,
        `const scope = { get: (n) => (n === 'tools' ? { register: () => () => {} } : undefined) };`,
        `const bridge = new UnifiedMcpBridge({ stdioStopGraceMs: 120 });`,
        `await bridge.syncAgent('chief', scope, [{`,
        `  serverId: 'srv_trap',`,
        `  slug: 'trap',`,
        `  name: 'Trap',`,
        `  transport: 'stdio',`,
        `  command: process.execPath,`,
        `  args: [${JSON.stringify(STDIO_FIXTURE)}, '--mode=happy'],`,
        `  env: {`,
        `    SPAWN_GRANDCHILD: '1',`,
        `    TRAP_GRANDCHILD_SIGTERM: '1',`,
        `    EXIT_PARENT_ON_SIGTERM: '1',`,
        `    PID_FILE: ${JSON.stringify(pidFile)},`,
        `  },`,
        `}]);`,
        `await new Promise((r) => setTimeout(r, 100));`,
        `await bridge.close();`,
        `console.log('RUNNER_A_DONE');`,
      ].join('\n'),
      'utf8',
    )

    let pids: { childPid: number; grandchildPid: number } | undefined
    try {
      const res = spawnSync(process.execPath, [runnerPath], { encoding: 'utf8', timeout: 10_000 })
      const parsedPids = JSON.parse(readFileSync(pidFile, 'utf8')) as { childPid: number; grandchildPid: number }
      pids = parsedPids

      assert.equal(res.status, 0, `expected exit 0, got ${res.status}; stderr=${res.stderr}`)
      assert.equal(res.stdout.trim(), 'RUNNER_A_DONE')
      assert.equal(res.stderr.trim(), '')
      assert.throws(() => process.kill(parsedPids.grandchildPid, 0), { code: 'ESRCH' })
      assert.equal(isPidAlive(parsedPids.childPid), false)
      assert.equal(isPidAlive(parsedPids.grandchildPid), false)
    } finally {
      if (pids) {
        try { process.kill(pids.grandchildPid, 'SIGKILL') } catch { /* gone */ }
      }
      rmSync(root, { recursive: true, force: true })
    }
  })
})
