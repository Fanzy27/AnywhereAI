// DSH plugin entry: `@anywhereai/agents` (anywhere-bridge). Mounted by cordis.patch.yml after ds-bot.
import { AnywhereBridge } from './bridge.ts'
import { describeConfig, resolveConfig, type BridgeConfigInput } from './config.ts'
import { createDshHost, type DshAgent, type DshCtx } from './dsh-adapter.ts'
import { StateJsonLocator, StaticChiefLocator, type ChiefLocator } from './locator.ts'
import { TurnCollector, type SessionEventLike, type TurnSink } from './turns.ts'

export const name = 'anywhere-bridge'
export const inject = ['sessionController']

export interface PluginConfig extends BridgeConfigInput {
  /** Receives one digest per finished turn of any dsh session (hub endpoint pending). */
  onTurnEnd?: TurnSink
  /** Host-owned observer; the host forwards only its bound sessions over DeviceNode WS. */
  onSessionEvent?: (sessionId: string, event: SessionEventLike) => void
  onAssistantStream?: (sessionId: string, frame: unknown) => void
}

export async function apply(ctx: DshCtx, config: PluginConfig = {}): Promise<void> {
  if (config.onTurnEnd !== undefined) {
    const collector = new TurnCollector(config.onTurnEnd)
    ctx.on('session/event', ((session: { id: string }, event: SessionEventLike) => { collector.onEvent(session.id, event) }) as never)
  }
  if (config.onSessionEvent !== undefined) {
    ctx.on('session/event', ((session: { id: string }, event: SessionEventLike) => config.onSessionEvent?.(session.id, event)) as never)
  }
  if (config.onAssistantStream !== undefined) {
    ctx.on('agent/assistant-stream', ((payload: { agent: DshAgent; frame: unknown }) => config.onAssistantStream?.(payload.agent.id, payload.frame)) as never)
  }

  const resolved = resolveConfig(config)
  if (resolved === undefined) {
    ctx.logger?.info('anywhere-bridge: ANYWHERE_HUB_URL / ANYWHERE_AGENT_TOKEN not set; bridge inactive')
    return
  }
  const llm = await import('@deepseek-ai/dsh-llm') as unknown as Parameters<typeof createDshHost>[1]
  const locator: ChiefLocator = resolved.statePath === undefined ? new StaticChiefLocator([]) : new StateJsonLocator(resolved.statePath, resolved.chiefName)
  const logger = ctx.logger
  const emitWarnDiag = (message: string): void => {
    logger?.warn(message)
    if (message.includes('wake')) {
      try { process.stderr.write(JSON.stringify({ level: 'warn', code: 'E_BRIDGE_WAKE', message: message.slice(0, 240) }) + '\n') } catch { /* ignore */ }
    }
  }
  const bridge = new AnywhereBridge({
    config: resolved,
    host: createDshHost(ctx, llm),
    locator,
    log: {
      info: (message) => logger?.info(message),
      warn: emitWarnDiag,
    },
  })
  logger?.info(`anywhere-bridge: active (${describeConfig(resolved)})`)

  ctx.on('session/event', ((session: { id: string }, event: SessionEventLike) => {
    bridge.onSessionEvent(session.id, event)
  }) as never)

  ctx.on('agent/created', (async ({ agent }: { agent: DshAgent }) => {
    try { await bridge.onAgentCreated(agent) } catch (error) { logger?.warn(`anywhere-bridge: agent/created failed: ${String(error)}`) }
  }) as never)

  ctx.on('agent/pre-step', (async (payload: { agent: DshAgent; turn: number; step: number; signal: AbortSignal; messages: unknown[] }, next: () => Promise<{ kind: string; messages?: unknown[] }>) => {
    const decision = await next()
    if (decision.kind === 'reject' || payload.signal.aborted) return decision
    try {
      const extra = await bridge.onPreStep({ agent: payload.agent, turn: payload.turn, step: payload.step, signal: payload.signal })
      return extra.length === 0 ? decision : { ...decision, messages: [...(decision.messages ?? payload.messages), ...extra] }
    } catch (error) {
      // Never block a turn on the bridge.
      logger?.warn(`anywhere-bridge: pre-step skipped: ${String(error)}`)
      return decision
    }
  }) as never)


  bridge.start()
  ctx.effect(() => () => bridge.stop(), 'anywhere-bridge: events stream')
}
