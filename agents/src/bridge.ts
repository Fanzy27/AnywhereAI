// anywhere-bridge core. Talks to dsh only through the `BridgeHost` interface, so it runs under a fake host
// in tests and under the real dsh adapter (dsh-adapter.ts) in production.
import { BoardInjector, BOARD_SOURCE_KIND } from './board.ts'
import type { BridgeConfig } from './config.ts'
import { EVENT_SOURCE_KIND, parseHubEvent, WakeQueue, type HubEvent } from './events.ts'
import { createHubClient, mcpServerConfig, type FetchLike, type HubClient } from './hub-client.ts'
import type { ChiefLocator } from './locator.ts'
import { subscribe, type SubscribeOptions } from './sse.ts'

/** The slice of a dsh Agent the bridge uses. */
export interface AgentLike {
  readonly id: string
  followup(message: unknown): void
}

export interface BridgeHost {
  /** Build a model-visible user message with the given source kind (dsh: createUserMessage). */
  makeMessage(text: string, kind: string): unknown
  /** Attach the hub MCP server to this agent's scope (dsh: mount @deepseek-ai/dsh-mcp-client). */
  mountMcp(agent: AgentLike, server: ReturnType<typeof mcpServerConfig>): Promise<void>
  /** The Agent of a session (dsh: sessionController.resolveAgent), loading it when it is not live. */
  agentOf(sessionId: string): Promise<AgentLike | undefined>
}

export interface Logger {
  info(message: string): void
  warn(message: string): void
}

export interface PreStepInput {
  agent: AgentLike
  turn: number
  step: number
  signal: AbortSignal
}

export interface BridgeOptions {
  config: BridgeConfig
  host: BridgeHost
  locator: ChiefLocator
  hub?: HubClient
  fetch?: FetchLike
  log?: Logger
  sleep?: SubscribeOptions['sleep']
}

const quiet: Logger = { info() {}, warn() {} }

export class AnywhereBridge {
  readonly config: BridgeConfig
  private readonly host: BridgeHost
  private readonly locator: ChiefLocator
  private readonly hub: HubClient
  private readonly log: Logger
  private readonly board: BoardInjector
  private readonly wake: WakeQueue
  private readonly sleep: SubscribeOptions['sleep']
  private readonly mounted = new WeakMap<object, Promise<void>>()
  private abort: AbortController | undefined
  private delivering: Promise<void> = Promise.resolve()
  private loop: Promise<void> | undefined
  streamState: 'idle' | 'connecting' | 'open' | 'closed' | 'error' = 'idle'
  /** Counters for tests and diagnostics (no content). */
  readonly stats = { boardInjected: 0, boardSkipped: 0, unreachableNotices: 0, wakesDelivered: 0, wakesDropped: 0, eventsSeen: 0 }

  constructor(options: BridgeOptions) {
    this.config = options.config
    this.host = options.host
    this.locator = options.locator
    this.hub = options.hub ?? createHubClient(options.config, options.fetch)
    this.log = options.log ?? quiet
    this.sleep = options.sleep
    this.board = new BoardInjector(this.hub, options.config.boardMaxChars)
    this.wake = new WakeQueue(options.config.wakeBatchMs, (text, events) => this.deliverWake(text, events))
  }

  /** agent/created: attach the hub MCP to the Chief. Never throws; a Chief without the hub still works. */
  async onAgentCreated(agent: AgentLike): Promise<void> {
    if (!this.config.mountMcp) return
    if (this.locator.isChief(agent.id)) { await this.ensureMcp(agent); return }
    // ds-bot records a brand-new Bot's session in state.json just after the Agent exists (store.js save()),
    // so the first look can miss the Chief. Look again shortly; tools then join from the next step.
    void this.recheck(agent)
  }

  private async recheck(agent: AgentLike): Promise<void> {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250))
      if (this.mounted.has(agent)) return
      if (this.locator.isChief(agent.id)) { await this.ensureMcp(agent); return }
    }
  }

  /**
   * agent/pre-step: the messages to append to this step's request (possibly none).
   * Only the first step of a turn gets a board, and only when its text changed since the last injection,
   * so the conversation stays append-only (prefix cache intact) and grows only on real change.
   */
  async onPreStep(input: PreStepInput): Promise<unknown[]> {
    const { agent } = input
    if (!this.locator.isChief(agent.id)) return []
    // The first Chief session of a fresh team is recorded after its agent exists: mount lazily here.
    if (this.config.mountMcp && !this.mounted.has(agent)) void this.ensureMcp(agent)
    if (!this.config.injectBoard || input.step !== 1) return []
    const decision = await this.board.next(agent.id, input.signal)
    if (decision.kind === 'skip') { this.stats.boardSkipped += 1; return [] }
    this.stats.boardInjected += 1
    if (decision.reason === 'unreachable') this.stats.unreachableNotices += 1
    return [this.host.makeMessage(decision.text, BOARD_SOURCE_KIND)]
  }

  private ensureMcp(agent: AgentLike): Promise<void> {
    let held = this.mounted.get(agent)
    if (held === undefined) {
      held = this.host.mountMcp(agent, mcpServerConfig(this.config)).catch((error: unknown) => {
        this.log.warn(`anywhere-bridge: hub MCP not mounted: ${error instanceof Error ? error.message : 'error'}`)
      })
      this.mounted.set(agent, held)
    }
    return held
  }

  /** Start the events subscription. Idempotent. */
  start(): void {
    if (this.abort !== undefined || !this.config.wakeOnEvents) return
    const abort = new AbortController()
    this.abort = abort
    this.loop = subscribe({
      hub: this.hub,
      backoffInitialMs: this.config.sseBackoffInitialMs,
      backoffMaxMs: this.config.sseBackoffMaxMs,
      ...(this.sleep === undefined ? {} : { sleep: this.sleep }),
      onState: (state, detail) => {
        this.streamState = state
        if (state === 'error') this.log.warn(`anywhere-bridge: events stream error: ${detail ?? ''}`)
        else if (state === 'open') this.log.info('anywhere-bridge: events stream open')
      },
      onMessage: (message) => {
        const event = parseHubEvent(message)
        if (event === undefined) return
        this.stats.eventsSeen += 1
        this.wake.add(event)
      },
    }, abort.signal)
  }

  async stop(): Promise<void> {
    this.wake.dispose()
    this.abort?.abort()
    await this.delivering
    await this.loop
    this.abort = undefined
    this.loop = undefined
    this.streamState = 'idle'
  }

  private deliverWake(text: string, events: HubEvent[]): void {
    this.delivering = this.delivering.then(() => this.deliverNow(text, events))
  }

  private async deliverNow(text: string, events: HubEvent[]): Promise<void> {
    for (const sessionId of this.locator.chiefSessionIds()) {
      try {
        const agent = await this.host.agentOf(sessionId)
        if (agent === undefined) continue
        agent.followup(this.host.makeMessage(text, EVENT_SOURCE_KIND))
        this.stats.wakesDelivered += events.length
        return
      } catch (error) {
        this.log.warn(`anywhere-bridge: wake failed: ${error instanceof Error ? error.message : 'error'}`)
      }
    }
    // No Chief session could take it: the events stay in the hub (board + agent_digest show them next turn).
    this.stats.wakesDropped += events.length
  }

  /** Resolves when every wake handed over so far has been delivered (tests, shutdown). */
  async drain(): Promise<void> {
    this.wake.flush()
    await this.delivering
  }
}
