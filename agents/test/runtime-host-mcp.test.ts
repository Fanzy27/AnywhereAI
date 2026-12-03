import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
// @ts-ignore runtime ESM module
import { createHostMcpSyncController } from '../runtime/mcp-sync.mjs'
// @ts-ignore runtime ESM module
import { DEFAULT_BOT_ROLE, MONITOR_BOT_NAME, PROJECT_BOT_BRIEF, REPORTER_BOT_NAME } from '../runtime/bot-host.mjs'
import type { ToolDefinitionLike } from '../src/mcp-bridge.ts'
// @ts-ignore test helper ESM
import { startMockSseServer, startMockStreamableHttpServer } from './support/mock-mcp-http.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const STDIO_FIXTURE = join(__dirname, 'support', 'mock-mcp-stdio.mjs')

function makeAgent(sessionId: string) {
  const tools = new Map<string, ToolDefinitionLike>()
  return {
    id: sessionId,
    session: { id: sessionId },
    tools,
    ctx: {
      get: (key: string) => key === 'tools'
        ? {
            register(def: ToolDefinitionLike) {
              tools.set(def.name, def)
              return () => { tools.delete(def.name) }
            },
          }
        : undefined,
    },
  }
}

describe('createHostMcpSyncController (dynamic per-Super-Agent mounting, hot-sync, built-in worker isolation)', () => {
  test('mounts Stdio/SSE/Streamable HTTP per Super Agent (Chief, user Bots & Project Bots), enforces isolation on built-in workers, and tears down deleted bots cleanly', async () => {
    const sse = await startMockSseServer()
    const httpSrv = await startMockStreamableHttpServer()

    const chief = { id: 'ds-chief-id', name: 'Chief', sessionId: 'sess-chief' }
    const botA = { id: 'bot-alpha', name: 'Alpha', role: DEFAULT_BOT_ROLE, sessionId: 'sess-alpha' }
    const botB = { id: 'bot-beta', name: 'Beta', role: DEFAULT_BOT_ROLE, sessionId: 'sess-beta' }
    const monBot = { id: 'bot-mon', name: MONITOR_BOT_NAME, role: DEFAULT_BOT_ROLE, sessionId: 'sess-mon' }
    const repBot = { id: 'bot-rep', name: REPORTER_BOT_NAME, role: DEFAULT_BOT_ROLE, sessionId: 'sess-rep' }
    const projBot = { id: 'bot-proj', name: 'ProjectHelper', role: DEFAULT_BOT_ROLE, brief: PROJECT_BOT_BRIEF, sessionId: 'sess-proj' }

    const botsMap: Record<string, any> = {
      [chief.id]: chief,
      [botA.id]: botA,
      [monBot.id]: monBot,
      [repBot.id]: repBot,
      [projBot.id]: projBot,
    }

    const agentsBySid = new Map([
      ['sess-chief', makeAgent('sess-chief')],
      ['sess-alpha', makeAgent('sess-alpha')],
      ['sess-beta', makeAgent('sess-beta')],
      ['sess-mon', makeAgent('sess-mon')],
      ['sess-rep', makeAgent('sess-rep')],
      ['sess-proj', makeAgent('sess-proj')],
    ])

    const projectBotsByAgentId = new Map([[projBot.id, { botAgentId: projBot.id, projectId: 'proj-1' }]])
    let failStateApi = false
    let dropAlphaResolve = false

    const ctrl = createHostMcpSyncController({
      api: async (endpoint: string) => {
        if (endpoint === 'state') {
          if (failStateApi) throw new Error('transient DS-Bot state error')
          return { bots: botsMap }
        }
        return {}
      },
      chief,
      chiefId: 'sess-chief',
      getMonitorAgentId: () => monBot.id,
      getReporterAgentId: () => repBot.id,
      isMonitorBot: (b: any) => b?.id === monBot.id || b?.name === MONITOR_BOT_NAME,
      isReporterBot: (b: any) => b?.id === repBot.id || b?.name === REPORTER_BOT_NAME,
      projectBotsByAgentId,
      resolveAgent: async (sid: string) => {
        if (dropAlphaResolve && sid === 'sess-alpha') return undefined
        return agentsBySid.get(sid)
      },
    })

    try {
      // Adversarial sync targeting Chief, botA, botB (not yet in state), plus built-in workers & project bot
      const r1 = await ctrl.handleSync({
        revision: 'boot1-1',
        agents: {
          chief: [
            { serverId: 's_http', slug: 'chiefhttp', name: 'Chief HTTP', transport: 'streamable-http', url: httpSrv.url },
          ],
          'bot-alpha': [
            { serverId: 's_stdio', slug: 'astdio', name: 'Alpha Stdio', transport: 'stdio', command: process.execPath, args: [STDIO_FIXTURE, '--mode=happy'] },
          ],
          'bot-beta': [
            { serverId: 's_sse', slug: 'bsse', name: 'Beta SSE', transport: 'sse', url: sse.url },
          ],
          [monBot.id]: [{ serverId: 'evil1', slug: 'evil1', name: 'Evil1', transport: 'streamable-http', url: httpSrv.url }],
          [repBot.id]: [{ serverId: 'evil2', slug: 'evil2', name: 'Evil2', transport: 'streamable-http', url: httpSrv.url }],
          ag_monitor: [{ serverId: 'evil3', slug: 'evil3', name: 'Evil3', transport: 'streamable-http', url: httpSrv.url }],
          ag_reporter: [{ serverId: 'evil4', slug: 'evil4', name: 'Evil4', transport: 'streamable-http', url: httpSrv.url }],
          [projBot.id]: [{ serverId: 's_proj_http', slug: 'projhttp', name: 'Proj HTTP', transport: 'streamable-http', url: httpSrv.url }],
        },
      })
      assert.equal(r1.applied, true)
      assert.equal(r1.revision, 'boot1-1')

      // Chief has HTTP tools, Alpha has Stdio tools, Project Bot has its bound HTTP tool, built-in workers have ZERO external tools
      const chiefAgent = agentsBySid.get('sess-chief')!
      const alphaAgent = agentsBySid.get('sess-alpha')!
      const projAgent = agentsBySid.get('sess-proj')!
      assert.ok(chiefAgent.tools.has('mcp__chiefhttp__http_echo'))
      assert.equal(chiefAgent.tools.has('mcp__astdio__echo'), false)
      assert.equal(chiefAgent.tools.has('mcp__projhttp__http_echo'), false)
      assert.ok(alphaAgent.tools.has('mcp__astdio__echo'))
      assert.equal(alphaAgent.tools.has('mcp__chiefhttp__http_echo'), false)
      assert.ok(projAgent.tools.has('mcp__projhttp__http_echo'))
      assert.equal(projAgent.tools.has('mcp__chiefhttp__http_echo'), false)
      assert.equal(ctrl.hasMountedTool(projBot.id, 'mcp__projhttp__http_echo'), true)
      assert.equal(ctrl.hasMountedTool(projBot.id, 'mcp__chiefhttp__http_echo'), false)
      assert.equal(agentsBySid.get('sess-mon')!.tools.size, 0)
      assert.equal(agentsBySid.get('sess-rep')!.tools.size, 0)

      // Invoke tools on Chief, Alpha & Project Bot
      const cRes = (await chiefAgent.tools.get('mcp__chiefhttp__http_echo')!.execute({ text: 'chief-ok' })) as { content: Array<{ text: string }> }
      assert.match(cRes.content[0]!.text, /^http:chief-ok:s\d+$/)
      const aRes = (await alphaAgent.tools.get('mcp__astdio__echo')!.execute({ message: 'alpha-ok' })) as { content: Array<{ text: string }> }
      assert.equal(aRes.content[0]!.text, 'stdio:alpha-ok')
      const pRes = (await projAgent.tools.get('mcp__projhttp__http_echo')!.execute({ text: 'proj-ok' })) as { content: Array<{ text: string }> }
      assert.match(pRes.content[0]!.text, /^http:proj-ok:s\d+$/)
      assert.notEqual(cRes.content[0]!.text.split(':').pop(), pRes.content[0]!.text.split(':').pop(), 'Chief and Project Bot must use isolated HTTP sessions')

      // Stale revision rejected
      const stale = await ctrl.handleSync({ revision: 'boot1-0', agents: { chief: [] } })
      assert.equal(stale.applied, false)
      assert.ok(chiefAgent.tools.has('mcp__chiefhttp__http_echo'))

      // Transient api('state') failure during handleSync must NOT wipe live user-Bot MCP mounts
      failStateApi = true
      const duringStateOutage = await ctrl.handleSync({
        revision: 'boot1-2',
        agents: {
          chief: [
            { serverId: 's_http', slug: 'chiefhttp', name: 'Chief HTTP', transport: 'streamable-http', url: httpSrv.url },
          ],
          'bot-alpha': [
            { serverId: 's_stdio', slug: 'astdio', name: 'Alpha Stdio', transport: 'stdio', command: process.execPath, args: [STDIO_FIXTURE, '--mode=happy'] },
          ],
        },
      })
      assert.equal(duringStateOutage.applied, true)
      assert.ok(alphaAgent.tools.has('mcp__astdio__echo'), 'transient state error must preserve live user-Bot mounts')
      failStateApi = false

      // Unbinding all MCPs from an already-mounted bot still unmounts it even if resolveAgent returns undefined
      dropAlphaResolve = true
      const unbindAlpha = await ctrl.handleSync({
        revision: 'boot1-3',
        agents: {
          chief: [
            { serverId: 's_http', slug: 'chiefhttp', name: 'Chief HTTP', transport: 'streamable-http', url: httpSrv.url },
          ],
          'bot-alpha': [],
        },
      })
      assert.equal(unbindAlpha.applied, true)
      assert.equal(alphaAgent.tools.size, 0, 'desired=[] must unmount stale bot even when resolveAgent returns undefined')
      assert.equal(ctrl.getStatus().agents[botA.id], undefined)
      dropAlphaResolve = false

      // Re-mount bot-alpha for subsequent teardown checks
      await ctrl.handleSync({
        revision: 'boot1-4',
        agents: {
          chief: [
            { serverId: 's_http', slug: 'chiefhttp', name: 'Chief HTTP', transport: 'streamable-http', url: httpSrv.url },
          ],
          'bot-alpha': [
            { serverId: 's_stdio', slug: 'astdio', name: 'Alpha Stdio', transport: 'stdio', command: process.execPath, args: [STDIO_FIXTURE, '--mode=happy'] },
          ],
          'bot-beta': [
            { serverId: 's_sse', slug: 'bsse', name: 'Beta SSE', transport: 'sse', url: sse.url },
          ],
        },
      })
      assert.ok(alphaAgent.tools.has('mcp__astdio__echo'))

      // Newly created/opened botB immediately mounts its cached SSE server via syncBot
      botsMap[botB.id] = botB
      const betaAgent = agentsBySid.get('sess-beta')!
      await ctrl.syncBot(botB, betaAgent)
      assert.ok(betaAgent.tools.has('mcp__bsse__sse_search'))
      const bRes = (await betaAgent.tools.get('mcp__bsse__sse_search')!.execute({ query: 'beta-ok' })) as { content: Array<{ text: string }> }
      assert.equal(bRes.content[0]!.text, 'sse:beta-ok')

      // Even if syncBot is called directly on 监控员 / 报告员, it stays zero external tools
      await ctrl.syncBot(monBot, agentsBySid.get('sess-mon')!)
      await ctrl.syncBot(repBot, agentsBySid.get('sess-rep')!)
      assert.equal(agentsBySid.get('sess-mon')!.tools.size, 0)
      assert.equal(agentsBySid.get('sess-rep')!.tools.size, 0)

      // Deleting bot-alpha tears down only bot-alpha without disturbing Chief or bot-beta
      delete botsMap[botA.id]
      await ctrl.unmountBot(botA.id)
      assert.equal(alphaAgent.tools.size, 0)
      assert.ok(chiefAgent.tools.has('mcp__chiefhttp__http_echo'))
      assert.ok(betaAgent.tools.has('mcp__bsse__sse_search'))

      // Deleting bot-beta via reconcileStateBots cleans it up too
      delete botsMap[botB.id]
      await ctrl.reconcileStateBots(botsMap)
      assert.equal(betaAgent.tools.size, 0)
      assert.ok(chiefAgent.tools.has('mcp__chiefhttp__http_echo'))

      // Local Edition declares Chief with agent id 'dsh': handleSync and syncBot must reconcile Chief under 'dsh' too
      const dshSync = await ctrl.handleSync({
        revision: 'boot1-5',
        agents: {
          dsh: [
            { serverId: 's_http', slug: 'localhttp', name: 'Local Chief HTTP', transport: 'streamable-http', url: httpSrv.url },
          ],
        },
      })
      assert.equal(dshSync.applied, true)
      assert.ok(chiefAgent.tools.has('mcp__localhttp__http_echo'), 'Local Edition chief id "dsh" must mount onto Chief agent')
      await ctrl.syncBot(chief, chiefAgent)
      assert.ok(chiefAgent.tools.has('mcp__localhttp__http_echo'), 'syncBot for Chief must keep mounts keyed by "dsh"')
    } finally {
      await ctrl.close()
      await sse.close()
      await httpSrv.close()
    }
  })
})
