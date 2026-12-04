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
interface DshSessionsService { flush?(session: unknown): Promise<void> }
interface LlmModule { createUserMessage(input: { content: Array<{ type: 'text'; text: string }>; source: Record<string, unknown> }): unknown }

const MCP_CLIENT = '@deepseek-ai/dsh-mcp-client'
const MCP_MOUNT_TIMEOUT_MS = 10_000
const RESOLVE_AGENT_TIMEOUT_MS = 15_000
const SESSION_FLUSH_TIMEOUT_MS = 5_000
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
      let source: Record<string, unknown>
      if (kind === 'anywhere-digest' || kind === 'anywhere-vault' || kind === 'anywhere-memory') {
        source = { kind, form: 'snapshot', sections: [{ name: kind, text }] }
      } else if (kind === 'anywhere-event' || kind === 'anywhere-daily-digest') {
        // Use `kind: 'bot'` + `role: 'anywhere-wake'` + `anywhereKind` so ds-bot's part-rotation forwarder
        // (`parts.js`) treats wakes as turn-waking `followup()` messages rather than silent `inject()` (`wakeup=false`)
        // or canned `HANDOFF_ACK` swallows, while `projector.mjs` preserves exact Anywhere provenance via `anywhereKind`.
        source = {
          kind: 'bot',
          role: 'anywhere-wake',
          anywhereKind: kind,
          form: 'notice',
          summary: text.split('\n')[0]?.slice(0, 120) ?? kind,
        }
      } else {
        source = { kind, form: 'notice', summary: text.split('\n')[0]?.slice(0, 120) ?? kind }
      }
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
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const resolved = await Promise.race([
          controller.resolveAgent(sessionId),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error('resolveAgent timed out')), RESOLVE_AGENT_TIMEOUT_MS)
            timer.unref?.()
          }),
        ])
        return 'agent' in resolved ? resolved.agent : undefined
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    },
    async flushSession(agent) {
      const sessions = ctx.get('sessions') as DshSessionsService | undefined
      const session = (agent as DshAgent).session
      if (typeof sessions?.flush !== 'function' || session === undefined) return
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          sessions.flush(session),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, SESSION_FLUSH_TIMEOUT_MS)
            timer.unref?.()
          }),
        ])
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    },
  }
}

export type { SessionEventLike }
