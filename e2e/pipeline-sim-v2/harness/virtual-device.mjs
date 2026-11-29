// Real in-process WebSocket virtual device speaking AnywhereAI's node-link protocol (/api/v1/link).
// Enables 100% real Core ProjectsService (POST /api/v1/projects + hub.createBot), real ToolRouter
// (project_dispatch, agent_send, session_open, agent_stop, session_outline/read/grep, receipts,
// ping-pong & depth circuit breakers), and real folded-session DB seeding — with ZERO real CLI/shell execution!
import WebSocket from 'ws'

const DEFAULT_CAPS = {
  fork: 'none',
  ask: ['digest'],
  steer: true,
  queue: { supported: true, durable: false },
  withdraw: true,
  discover: false,
  resume: true,
}

function normPlatform(p) {
  const s = String(p ?? 'macos').toLowerCase()
  if (s === 'darwin' || s === 'mac' || s === 'macos') return 'macos'
  if (s === 'win' || s === 'win32' || s === 'windows') return 'windows'
  return 'linux'
}

function normState(s) {
  const v = String(s ?? 'ready').toLowerCase()
  if (v === 'ready' || v === 'busy' || v === 'offline' || v === 'needs_login' || v === 'unavailable') return v
  return 'ready'
}

export function buildAgentDecl(a) {
  const runtime =
    typeof a.engine === 'string'
      ? a.engine
      : a.engine?.runtime || (a.kind === 'super' || a.kind === 'server-bot' ? 'dsh' : a.id)
  const model =
    (typeof a.engine === 'object' ? a.engine?.model : undefined) ||
    a.model ||
    (a.kind === 'super' || a.kind === 'server-bot' ? 'deepseek-flash' : 'claude-sonnet-4')
  return {
    id: a.id,
    name: a.name || a.id,
    kind: a.kind || 'cli',
    state: normState(a.state),
    engine: { runtime, model },
    capabilities: DEFAULT_CAPS,
  }
}

export class SimDevice {
  #ws = null
  #pending = new Map()
  #rpcSeq = 1
  #evSeq = 1
  #closed = false

  constructor({
    wsUrl,
    token,
    deviceId,
    seedDeviceId,
    name,
    platform = 'macos',
    vaultDir,
    agents = [],
    telemetry,
    botSessionRegistry,
    pendingBotDeliveries,
    pendingWorkerDispatches,
    nextBotId,
  }) {
    this.wsUrl = wsUrl
    this.token = token
    this.deviceId = deviceId
    this.seedDeviceId = seedDeviceId || deviceId
    this.name = name
    this.platform = normPlatform(platform)
    this.vaultDir = vaultDir
    this.agents = agents.map(buildAgentDecl)
    this.agentModels = new Map()
    for (const raw of agents) {
      if (Array.isArray(raw.models) && raw.models.length > 0) {
        this.agentModels.set(raw.id, raw.models)
      }
    }
    this.telemetry = telemetry
    this.botSessionRegistry = botSessionRegistry // Map<botSessionId, projectContext>
    this.pendingBotDeliveries = pendingBotDeliveries // Array<{ sessionId, projectContext, text, inputId, origin, at }>
    this.pendingWorkerDispatches = pendingWorkerDispatches // Array<{ device, sessionId, agentId, cwd, text, inputId, origin, at }>
    this.nextBotId = nextBotId || (() => `bot_prj_${Math.random().toString(36).slice(2, 8)}`)
    this.sessions = new Map()
    this.handlers = new Map()
    this.#wireDefaultHandlers()
  }

  #wireDefaultHandlers() {
    this.handlers.set('node.lease.acquire', (p) => ({
      lease: {
        leaseId: `lease_${p.sessionId}`,
        deviceId: this.deviceId,
        cwd: p.cwd,
        sessionId: p.sessionId,
        acquiredAt: Date.now(),
      },
    }))
    this.handlers.set('node.lease.release', () => ({ released: true }))

    this.handlers.set('node.agent.catalog', (p) => {
      const custom = this.agentModels.get(p.agentId)
      if (custom) {
        return { agentId: p.agentId, models: custom, defaultModel: custom[0]?.id ?? 'deepseek-flash' }
      }
      const isCodex = String(p.agentId).toLowerCase().includes('codex')
      const models = isCodex
        ? [{ id: 'gpt-5-codex', name: 'GPT-5 Codex', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' }]
        : [
            { id: 'claude-sonnet-4', name: 'Claude Sonnet 4', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
            { id: 'deepseek-flash', name: 'DeepSeek Flash', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
          ]
      return { agentId: p.agentId, models, defaultModel: models[0].id }
    })

    this.handlers.set('node.bot.create', (p) => {
      const id = this.nextBotId()
      const agent = buildAgentDecl({
        id,
        name: p.name || id,
        kind: 'server-bot',
        state: 'ready',
        engine: { runtime: 'dsh', model: 'deepseek-flash' },
      })
      this.agents.push(agent)
      return { agent }
    })

    this.handlers.set('node.bot.delete', (p) => {
      this.agents = this.agents.filter((a) => a.id !== p.agentId)
      return { deleted: true }
    })

    this.handlers.set('node.session.open', (p) => {
      const meta = {
        id: p.sessionId,
        agentId: p.agentId,
        title: p.title ?? '',
        state: 'idle',
        startedBy: p.startedBy ?? 'you',
        writes: Boolean(p.writes),
        ...(p.cwd ? { cwd: p.cwd } : {}),
        ...(p.permissionMode ? { permissionMode: p.permissionMode } : {}),
        ...(p.model ? { model: p.model } : {}),
        ...(p.effort ? { effort: p.effort } : {}),
        ...(p.worker ? { worker: p.worker } : {}),
      }
      this.sessions.set(p.sessionId, meta)
      this.telemetry.virtualSessionOpens.push({
        deviceId: this.deviceId,
        seedDeviceId: this.seedDeviceId,
        sessionId: p.sessionId,
        agentId: p.agentId,
        cwd: p.cwd ?? null,
        title: p.title ?? '',
        startedBy: p.startedBy ?? 'you',
        at: Date.now(),
      })
      return { session: meta }
    })

    this.handlers.set('node.session.list', (p) => ({
      sessions: [...this.sessions.values()].filter((s) => s.agentId === p.agentId),
    }))

    this.handlers.set('node.session.send', (p) => {
      const botCtx = this.botSessionRegistry.get(p.sessionId)
      const sessMeta = this.sessions.get(p.sessionId)
      if (botCtx) {
        const rec = {
          sessionId: p.sessionId,
          projectId: botCtx.coreProjectId,
          seedProjectId: botCtx.seedProjectId,
          projectSlug: botCtx.slug,
          botAgentId: botCtx.botAgentId,
          inputId: p.inputId,
          text: String(p.text ?? ''),
          origin: p.origin ?? null,
          at: Date.now(),
        }
        this.telemetry.projectBotDeliveries.push(rec)
        this.pendingBotDeliveries.push({ ...rec, projectCtx: botCtx })
      } else {
        const rec = {
          deviceId: this.deviceId,
          seedDeviceId: this.seedDeviceId,
          sessionId: p.sessionId,
          agentId: sessMeta?.agentId ?? null,
          cwd: sessMeta?.cwd ?? null,
          sessionWrites: Boolean(sessMeta?.writes),
          inputId: p.inputId,
          text: String(p.text ?? ''),
          origin: p.origin ?? null,
          at: Date.now(),
        }
        this.telemetry.workerDispatches.push(rec)
        this.pendingWorkerDispatches.push({ ...rec, device: this })
      }
      return { sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }
    })

    this.handlers.set('node.session.stop', (p) => {
      this.telemetry.virtualSessionStops.push({
        deviceId: this.deviceId,
        sessionId: p.sessionId,
        at: Date.now(),
      })
      return { stopped: true, droppedInputs: 0 }
    })

    this.handlers.set('node.session.archive', () => ({ archived: true }))
  }

  async connect() {
    this.#ws = new WebSocket(this.wsUrl, { maxPayload: 32 * 1024 * 1024 })
    await new Promise((resolve, reject) => {
      this.#ws.once('open', resolve)
      this.#ws.once('error', reject)
    })
    this.#ws.on('message', (data) => void this.#onMessage(data.toString()))
    this.#ws.on('close', () => {
      this.#closed = true
      for (const p of this.#pending.values()) p.reject(new Error('SimDevice WS closed'))
      this.#pending.clear()
    })
    return this.hello(1)
  }

  hello(revision = 1) {
    return this.rpc('core.hello', {
      protocolVersions: ['1.0'],
      deviceToken: this.token,
      client: { kind: 'node', version: '0.1.0' },
      node: {
        device: {
          id: this.deviceId,
          name: this.name,
          platform: this.platform,
          os: { name: this.platform },
          app: { name: 'sim-node', version: '0.1.0' },
        },
        presence: { state: 'online' },
        tools: [],
        revision,
        agents: this.agents,
        paths: {
          home: { path: '/tmp/aa-sim-home', source: 'default' },
          vault: { path: this.vaultDir, source: 'default' },
          workspace: { path: '/tmp/aa-sim-work', source: 'default' },
          denied: ['~/.claude'],
        },
      },
    })
  }

  async #onMessage(text) {
    const f = JSON.parse(text)
    if (f.type === 'response') {
      const p = this.#pending.get(f.id)
      if (p) {
        this.#pending.delete(f.id)
        if (f.ok) p.resolve(f.result)
        else {
          const detailStr = f.error?.details ? ` ${JSON.stringify(f.error.details).slice(0, 600)}` : ''
          p.reject(
            Object.assign(new Error(`${p.method || 'rpc'} failed [${f.error?.code || 'ERR'}]: ${f.error?.message || 'RPC error'}${detailStr}`), {
              code: f.error?.code,
              details: f.error?.details,
            }),
          )
        }
      }
      return
    }
    if (f.type === 'notification') return
    const h = this.handlers.get(f.method)
    if (!h) {
      this.#sendRaw({ type: 'response', id: f.id, ok: false, error: { code: 'E_UNSUPPORTED_METHOD', message: `unsupported ${f.method}` } })
      return
    }
    try {
      const r = await h(f.params)
      this.#sendRaw({ type: 'response', id: f.id, ok: true, result: r ?? {} })
    } catch (err) {
      this.#sendRaw({
        type: 'response',
        id: f.id,
        ok: false,
        error: {
          code: err?.code ?? 'E_INTERNAL',
          message: err instanceof Error ? err.message : String(err),
          ...(err?.details !== undefined ? { details: err.details } : {}),
        },
      })
    }
  }

  #sendRaw(obj) {
    if (this.#ws && !this.#closed && this.#ws.readyState === WebSocket.OPEN) {
      this.#ws.send(JSON.stringify(obj))
    }
  }

  rpc(method, params) {
    const id = `sd_${this.#rpcSeq++}`
    return new Promise((resolve, reject) => {
      if (this.#closed || !this.#ws || this.#ws.readyState !== WebSocket.OPEN) {
        reject(new Error(`SimDevice ${this.name} is not connected`))
        return
      }
      this.#pending.set(id, { resolve, reject, method })
      this.#ws.send(JSON.stringify({ type: 'request', id, method, params }))
    })
  }

  async upsertSession(sessionId, meta) {
    const full = {
      id: sessionId,
      agentId: meta.agentId || this.agents[0]?.id || 'codex',
      title: meta.title || sessionId,
      state: meta.state || 'idle',
      startedBy: meta.startedBy || 'you',
      writes: Boolean(meta.writes),
      ...(meta.cwd ? { cwd: meta.cwd } : {}),
      ...(meta.privacy ? { privacy: meta.privacy } : {}),
      ...(meta.permissionMode ? { permissionMode: meta.permissionMode } : {}),
    }
    this.sessions.set(sessionId, full)
    return this.rpc('core.session.upsert', { session: full })
  }

  async appendEvents(sessionId, events) {
    return this.rpc('core.events.append', { sessionId, events })
  }

  /** Append a complete turn (user_message -> turn_started -> optional edit tool -> text_delta -> turn_ended). */
  async appendTurn(sessionId, query, reply, opts = {}) {
    const baseAt = opts.at ?? Date.now()
    const streamId = `s_${sessionId}`
    const seq1 = this.#evSeq++ * 10
    const events = [
      {
        sessionId,
        agentPath: [],
        receivedAt: baseAt,
        source: { streamId, seq: seq1, index: 0 },
        kind: 'user_message',
        input: query,
        evidence: 'acknowledged',
        ...(opts.inputId ? { inputId: opts.inputId } : {}),
        origin: opts.origin ?? { kind: 'automation', source: 'sim' },
      },
      {
        sessionId,
        agentPath: [],
        receivedAt: baseAt + 10,
        source: { streamId, seq: seq1 + 1, index: 0 },
        kind: 'turn_started',
      },
    ]

    if (Array.isArray(opts.files) && opts.files.length > 0) {
      const callId = `c_${seq1}`
      events.push(
        {
          sessionId,
          agentPath: [],
          receivedAt: baseAt + 15,
          source: { streamId, seq: seq1 + 2, index: 0 },
          kind: 'tool_call_started',
          callId,
          tool: 'edit',
          toolName: 'edit',
          toolKind: 'edit',
          title: 'Edit project files',
          input: '{}',
          locations: opts.files.map((p) => ({ path: p })),
        },
        {
          sessionId,
          agentPath: [],
          receivedAt: baseAt + 16,
          source: { streamId, seq: seq1 + 3, index: 0 },
          kind: 'tool_call_ended',
          callId,
          result: 'ok',
          exitCode: 0,
        },
      )
    }

    events.push(
      {
        sessionId,
        agentPath: [],
        receivedAt: baseAt + 20,
        source: { streamId, seq: seq1 + 4, index: 0 },
        kind: 'text_delta',
        text: reply,
        messageId: `m_${seq1}`,
      },
      {
        sessionId,
        agentPath: [],
        receivedAt: baseAt + 30,
        source: { streamId, seq: seq1 + 5, index: 0 },
        kind: 'turn_ended',
        outcome:
          opts.outcome === 'failed'
            ? { kind: 'failed', failure: 'provider', reason: opts.failReason || 'simulated failure' }
            : { kind: opts.outcome || 'completed' },
      },
    )

    return this.appendEvents(sessionId, events)
  }

  /** Append an active waiting_user approval request so it penetrates chief_board's top banner. */
  async appendWaitingApproval(sessionId, requestId, at) {
    const seq = this.#evSeq++ * 10
    return this.appendEvents(sessionId, [
      {
        sessionId,
        agentPath: [],
        receivedAt: at ?? Date.now(),
        source: { streamId: `s_${sessionId}`, seq, index: 0 },
        kind: 'app_request',
        requestId: requestId || `req_${seq}`,
        type: 'approval',
        requestKind: 'approval',
      },
    ])
  }

  /** Append a live in-progress user_message + turn_started (no turn_ended) so session stays 'running'. */
  async appendRunningTurn(sessionId, liveQuery, at) {
    const seq = this.#evSeq++ * 10
    return this.appendEvents(sessionId, [
      {
        sessionId,
        agentPath: [],
        receivedAt: at ?? Date.now(),
        source: { streamId: `s_${sessionId}`, seq, index: 0 },
        kind: 'user_message',
        input: liveQuery || 'In-progress work',
        evidence: 'acknowledged',
        origin: { kind: 'automation', source: 'sim' },
      },
      {
        sessionId,
        agentPath: [],
        receivedAt: (at ?? Date.now()) + 10,
        source: { streamId: `s_${sessionId}`, seq: seq + 1, index: 0 },
        kind: 'turn_started',
      },
    ])
  }

  close() {
    this.#closed = true
    try {
      this.#ws?.close()
    } catch {
      // ignore
    }
  }
}
