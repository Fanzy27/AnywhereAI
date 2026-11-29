// The only file that knows dsh's runtime shapes. It is deliberately thin and typed against small local interfaces
// (dsh is a pinned peer, not a build dependency), so the package type-checks without a dsh install.
import type { AgentLike, BridgeHost } from './bridge.ts'
import type { mcpServerConfig } from './hub-client.ts'
import type { SessionEventLike } from './turns.ts'

export interface DshAgent extends AgentLike {
  ctx: { plugin(plugin: unknown, config?: unknown): { await(): Promise<unknown> } }
  session?: { id: string }
}

export interface DshCtx {
  get(name: string): unknown
  on(event: string, listener: (...args: never[]) => unknown, options?: { prepend?: boolean }): () => void
  effect(execute: () => () => void | Promise<void>, label?: string): unknown
  logger?: { info(...a: unknown[]): void; warn(...a: unknown[]): void }
}

interface DshLoader { import(name: string): Promise<unknown>; unwrapExports?(exports: unknown): unknown }
interface DshSessionController { resolveAgent(sessionId: string): Promise<{ agent: DshAgent } | { error?: { message?: string } }> }
interface LlmModule { createUserMessage(input: { content: Array<{ type: 'text'; text: string }>; source: Record<string, unknown> }): unknown }

const MCP_CLIENT = '@deepseek-ai/dsh-mcp-client'
const MCP_MOUNT_TIMEOUT_MS = 10_000
const inFlightMounts = new WeakMap<object, Map<string, Promise<void>>>()

export function createDshHost(ctx: DshCtx, llm: LlmModule): BridgeHost {
  let pluginPromise: Promise<unknown> | undefined
  const loadMcpPlugin = (): Promise<unknown> => {
    pluginPromise ??= (async () => {
      const loader = ctx.get('loader') as DshLoader | undefined
      if (typeof loader?.import !== 'function') throw new Error('this dsh cannot load MCP servers')
      const exports = await loader.import(MCP_CLIENT)
      return loader.unwrapExports?.(exports) ?? (exports as { default?: unknown })?.default ?? exports
    })()
    return pluginPromise
  }
  return {
    makeMessage(text, kind) {
      const source = kind === 'anywhere-digest' || kind === 'anywhere-vault'
        ? { kind, form: 'snapshot', sections: [{ name: kind, text }] }
        : { kind, form: 'notice', summary: text.split('\n')[0]?.slice(0, 120) ?? kind }
      return llm.createUserMessage({ content: [{ type: 'text', text }], source })
    },
    async mountMcp(agent, server: ReturnType<typeof mcpServerConfig>) {
      let byServer = inFlightMounts.get(agent)
      if (byServer === undefined) {
        byServer = new Map()
        inFlightMounts.set(agent, byServer)
      }
      const existing = byServer.get(server.serverName)
      if (existing !== undefined) {
        await existing
        return
      }
      const run = (async () => {
        const plugin = await loadMcpPlugin()
        const fiber = (agent as DshAgent).ctx.plugin(plugin, server)
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([
            fiber.await(),
            new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error('hub MCP mount timed out')), MCP_MOUNT_TIMEOUT_MS) }),
          ])
        } finally {
          if (timer !== undefined) clearTimeout(timer)
        }
      })().catch((err) => {
        if (byServer?.get(server.serverName) === run) byServer.delete(server.serverName)
        throw err
      })
      byServer.set(server.serverName, run)
      await run
    },
    async agentOf(sessionId) {
      const controller = ctx.get('sessionController') as DshSessionController | undefined
      if (controller === undefined) return undefined
      const resolved = await controller.resolveAgent(sessionId)
      return 'agent' in resolved ? resolved.agent : undefined
    },
  }
}

export type { SessionEventLike }
