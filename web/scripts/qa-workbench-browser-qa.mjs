/**
 * Live headless Chromium QA suite for AnywhereAI Chat, Orca Transcript, Right Inspector Workbench & MCP Settings.
 *
 * Serves production `web/dist` and a deterministic mock Hub HTTP + SSE backend on a single local loopback origin
 * (default port 19276, inside the isolated QA port range) and drives real Chromium interactions across all 5 areas:
 *   1. Draft session no-op, open-failure rollback + project/abandon isolation, open-succeeded send-rejected recovery,
 *      busy after_turn send failure draft restore, QueueDock edit/Escape/Enter/remove races, True Fork UI
 *   2. Unified ModePicker (no duplicate Plan toggle), slash Tab completion safety, busy /compact alias block,
 *      attachment XHR AbortController cancel on remove, pure-attachment send, zero Bearer token in DOM
 *   3. Orca tool parameter rendering (real params, not `{}`), read-tool outputTruncated banner, subagent isolation
 *   4. Right Inspector Workbench: Files concurrent loadDir race + nested filter + exact A/M badge, Changes binary/large
 *      diff guards, Subagents dropdown switcher draft isolation, Terminal exited-resize guard, Browser web fallback
 *   5. MCP Settings list, secret masking (`type="password"`), SSE `mcp_changed` deleted-server live purge (zero 404 GET)
 *
 * Run (after `npm run build` in `web/`):
 *   node scripts/qa-workbench-browser-qa.mjs
 */
import { createRequire } from 'node:module'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const here = fileURLToPath(new URL('.', import.meta.url))
const webRoot = resolve(here, '..')
const distDir = join(webRoot, 'dist')
if (!existsSync(join(distDir, 'index.html'))) {
  console.error('web/dist is missing — run `npm run build` in web/ first')
  process.exit(1)
}

const require = createRequire(import.meta.url)
const pwManifest = process.env.AA_BROWSER_TOOLS_MANIFEST
  || resolve(webRoot, '../node_modules/playwright-core/package.json')
const { chromium } = require(pwManifest.endsWith('package.json') ? resolve(pwManifest, '..') : pwManifest)

const PORT = Number(process.env.QA_PORT || 19276)
const TEMP_ROOT = process.env.QA_TEMP_ROOT || '/tmp/aa-qa-agents/workbench-ui-qa/browser-qa'
const TOKEN = 'qa-test-bearer-token-never-in-dom'

const SAMPLE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const waitFor = async (fn, label, timeoutMs = 15000) => {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    if (await fn()) return
    await sleep(60)
  }
  throw new Error(`timeout waiting for: ${label}`)
}

const checks = []
async function check(name, fn) {
  const started = Date.now()
  try {
    await fn()
    checks.push({ name, status: 'PASS', ms: Date.now() - started })
    console.log(`PASS [${Date.now() - started}ms] ${name}`)
  } catch (err) {
    checks.push({ name, status: 'FAIL', ms: Date.now() - started, error: err?.message ?? String(err) })
    console.error(`FAIL [${Date.now() - started}ms] ${name}:`, err?.message ?? err)
    throw err
  }
}

function readJsonBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      if (!raw) return resolveBody({})
      try { resolveBody(JSON.parse(raw)) } catch { resolveBody({}) }
    })
    req.on('error', rejectBody)
  })
}

function makeMockHub() {
  const now = Date.now()
  const sseClients = new Set()
  let sseSeq = 1

  const emitSse = (eventName, payload) => {
    const id = String(++sseSeq)
    const frame = `id: ${id}\nevent: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`
    for (const res of sseClients) {
      try { res.write(frame) } catch { /* ignore closed */ }
    }
  }

  const device = {
    id: 'dev_qa_1',
    name: 'QA Mac',
    platform: 'macos',
    createdAt: now - 100_000,
    revoked: false,
    online: true,
    state: 'online',
    lastSeenAt: now,
    agents: ['claude'],
  }

  const claudeAgent = {
    id: 'claude',
    deviceId: 'dev_qa_1',
    deviceName: 'QA Mac',
    deviceOnline: true,
    kind: 'cli',
    name: 'Claude Code',
    state: 'ready',
    model: 'claude-sonnet-4-5',
    capabilities: {
      fork: 'native',
      steer: true,
      compact: true,
      commands: true,
      skills: true,
      planMode: true,
      queue: { supported: true, durable: true },
    },
  }

  const commandsPayload = {
    agentId: 'claude',
    commands: [
      { name: 'plan', description: 'Plan mode', source: 'native', modeAction: 'plan' },
      { name: 'compact', description: 'Compact conversation', source: 'native', aliases: ['/summarize'] },
      { name: 'review', description: 'Review diff', source: 'native', aliases: ['/code-review'] },
    ],
    modes: [
      { id: 'default', label: 'Ask before edits', description: 'Ask before edits' },
      { id: 'acceptEdits', label: 'Accept edits', description: 'Accept edits automatically' },
      { id: 'plan', label: 'Plan Mode', description: 'Read-only planning' },
      { id: 'bypassPermissions', label: 'Bypass permissions', description: 'Full access' },
    ],
    source: 'runtime',
  }

  const hugeDiffNewText = 'export const row = 1;\n'.repeat(12_000)

  const sessions = new Map()
  const eventsBySession = new Map()
  const queuesBySession = new Map()

  const runningSession = {
    id: 'ses_running',
    deviceId: 'dev_qa_1',
    agentId: 'claude',
    title: 'QA Workbench Session',
    cwd: '/repo',
    state: 'running',
    startedBy: 'you',
    writes: true,
    permissionMode: 'full',
    model: 'claude-sonnet-4-5',
    effort: 'medium',
    planMode: false,
    modeId: 'bypassPermissions',
    availableModes: commandsPayload.modes,
    commands: commandsPayload.commands,
    createdAt: now - 60_000,
    lastAt: now - 1_000,
    turnCount: 2,
    lastSeq: 16,
    queued: 2,
  }
  sessions.set(runningSession.id, runningSession)

  const Q1_ID = '11111111-1111-4111-8111-111111111111'
  const Q2_ID = '22222222-2222-4222-8222-222222222222'
  const hugeReadText = 'export const appVersion = "1.0.0"\n'.repeat(5000)

  eventsBySession.set(runningSession.id, [
    { seq: 1, sessionId: 'ses_running', agentPath: [], receivedAt: now - 50_000, kind: 'user_message', evidence: 'acknowledged', inputId: 'u_1', input: 'Inspect repo and run tests', origin: { kind: 'user' } },
    { seq: 2, sessionId: 'ses_running', agentPath: [], receivedAt: now - 49_500, kind: 'turn_started', turn: 1 },
    {
      seq: 3, sessionId: 'ses_running', agentPath: [], receivedAt: now - 49_000, kind: 'tool_call_started',
      callId: 't_bash_1', tool: 'Bash', toolKind: 'run', title: 'npm test',
      input: JSON.stringify({ command: 'npm test -- --grep smoke', timeout: 30000 }),
    },
    {
      seq: 4, sessionId: 'ses_running', agentPath: [], receivedAt: now - 48_000, kind: 'tool_call_ended',
      callId: 't_bash_1', result: 'ok', content: [{ type: 'text', text: 'PASS smoke (3/3)' }],
    },
    {
      seq: 5, sessionId: 'ses_running', agentPath: [], receivedAt: now - 47_500, kind: 'tool_call_started',
      callId: 't_read_1', tool: 'Read', toolKind: 'read', title: 'index.ts',
      input: JSON.stringify({ file_path: '/repo/index.ts', offset: 1, limit: 100 }),
    },
    {
      seq: 6, sessionId: 'ses_running', agentPath: [], receivedAt: now - 47_000, kind: 'tool_call_ended',
      callId: 't_read_1', result: 'ok',
      content: [{ type: 'text', text: hugeReadText }],
    },
    {
      seq: 7, sessionId: 'ses_running', agentPath: [], receivedAt: now - 46_000, kind: 'tool_call_started',
      callId: 't_edit_1', tool: 'Edit', toolKind: 'edit', title: 'index.ts',
      input: JSON.stringify({ file_path: 'index.ts' }),
    },
    {
      seq: 8, sessionId: 'ses_running', agentPath: [], receivedAt: now - 45_500, kind: 'tool_call_ended',
      callId: 't_edit_1', result: 'ok',
      diff: [
        { path: 'index.ts', oldText: 'export const v = 1\n', newText: 'export const v = 2\n' },
        { path: 'assets/logo.png', oldText: null, newText: 'PNG\u0000\u0001\u0002binary' },
        { path: 'dist/bundle.js', oldText: '', newText: hugeDiffNewText },
      ],
    },
    { seq: 9, sessionId: 'ses_running', agentPath: [], receivedAt: now - 44_000, kind: 'text_delta', messageId: 'm_1', text: 'Turn 1 finished cleanly.' },
    { seq: 10, sessionId: 'ses_running', agentPath: [], receivedAt: now - 43_000, kind: 'turn_ended', turn: 1, outcome: { kind: 'completed' } },
    { seq: 11, sessionId: 'ses_running', agentPath: [], receivedAt: now - 10_000, kind: 'user_message', evidence: 'acknowledged', inputId: 'u_2', input: 'Continue deep audit', origin: { kind: 'user' } },
    { seq: 12, sessionId: 'ses_running', agentPath: [], receivedAt: now - 9_500, kind: 'turn_started', turn: 2 },
    { seq: 13, sessionId: 'ses_running', agentPath: [], receivedAt: now - 9_000, kind: 'tool_call_started', callId: 'thr_a', tool: 'Agent', toolKind: 'other', title: 'Reviewer' },
    { seq: 14, sessionId: 'ses_running', agentPath: ['thr_a'], receivedAt: now - 8_500, kind: 'text_delta', messageId: 'sm_1', text: 'Subagent A finished review.' },
    { seq: 15, sessionId: 'ses_running', agentPath: ['thr_a'], receivedAt: now - 8_000, kind: 'turn_ended', turn: 1, outcome: { kind: 'completed' } },
    { seq: 16, sessionId: 'ses_running', agentPath: [], receivedAt: now - 5_000, kind: 'text_delta', messageId: 'm_2', text: 'Turn 2 still in progress...' },
  ])

  queuesBySession.set(runningSession.id, {
    sessionId: runningSession.id,
    revision: 1,
    items: [
      { inputId: Q1_ID, status: 'queued', position: 0, preview: 'Queued item one', enqueuedAt: now - 3000, origin: { kind: 'user' }, cancellable: true },
      { inputId: Q2_ID, status: 'queued', position: 1, preview: 'Queued item two', enqueuedAt: now - 2000, origin: { kind: 'user' }, cancellable: true },
    ],
  })

  let mcpServers = [
    {
      id: 'srv_1',
      slug: 'github',
      name: 'GitHub QA',
      enabled: true,
      transport: 'streamable-http',
      url: 'https://mcp.example.com/github',
      args: [],
      authType: 'bearer',
      authConfig: {},
      credentials: { hasApiKey: false, hasBearerToken: true, headers: [], env: [], hasClientSecret: false, hasAccessToken: false, hasRefreshToken: false },
      authStatus: 'configured',
      connectionStatus: 'connected',
      cachedTools: [{ name: 'list_issues' }],
      version: 1,
      createdAt: now - 5000,
      updatedAt: now - 5000,
      toolCount: 1,
      bindingCount: 1,
    },
    {
      id: 'srv_2',
      slug: 'linear',
      name: 'Linear QA',
      enabled: true,
      transport: 'streamable-http',
      url: 'https://mcp.example.com/linear',
      args: [],
      authType: 'none',
      authConfig: {},
      credentials: { hasApiKey: false, hasBearerToken: false, headers: [], env: [], hasClientSecret: false, hasAccessToken: false, hasRefreshToken: false },
      authStatus: 'configured',
      connectionStatus: 'connected',
      cachedTools: [],
      version: 1,
      createdAt: now - 4000,
      updatedAt: now - 4000,
      toolCount: 0,
      bindingCount: 0,
    },
  ]

  const state = {
    failNextOpen: false,
    rejectNextMessage: false,
    failNextMessage: false,
    holdAttachmentUpload: false,
    openCalls: [],
    messageCalls: [],
    forkCalls: [],
    commandCalls: [],
    queuePatches: [],
    queueDeletes: [],
    queueSteers: [],
    mcpGetCalls: [],
    terminalResizeAfterExitCalls: 0,
    terminalPollCount: 0,
    terminalExited: false,
    abortedUploads: 0,
  }

  const dirs = {
    '.': { path: '/repo', entries: [{ name: 'src', kind: 'dir' }, { name: '.hidden', kind: 'dir' }, { name: 'index.ts', kind: 'file' }, { name: 'README.md', kind: 'file' }] },
    '/repo': { path: '/repo', entries: [{ name: 'src', kind: 'dir' }, { name: '.hidden', kind: 'dir' }, { name: 'index.ts', kind: 'file' }, { name: 'README.md', kind: 'file' }] },
    '/repo/src': { path: '/repo/src', entries: [{ name: 'features', kind: 'dir' }, { name: 'index.ts', kind: 'file' }] },
    '/repo/src/features': { path: '/repo/src/features', entries: [{ name: 'deep', kind: 'dir' }] },
    '/repo/src/features/deep': { path: '/repo/src/features/deep', entries: [{ name: 'target.ts', kind: 'file' }] },
    '/repo/.hidden': { path: '/repo/.hidden', entries: [{ name: 'target-hidden.ts', kind: 'file' }] },
  }

  const sendJson = (res, status, obj) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(obj))
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${PORT}`)
    const p = url.pathname
    const m = req.method || 'GET'

    // SSE stream
    if (m === 'GET' && p === '/api/v1/client/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      })
      res.write('event: ready\ndata: {"ok":true}\n\n')
      sseClients.add(res)
      req.on('close', () => sseClients.delete(res))
      return
    }
    if (m === 'POST' && p === '/api/v1/client/events/probe') {
      const body = await readJsonBody(req)
      emitSse('pong', { probeId: body.probeId ?? 'p1' })
      return sendJson(res, 200, { delivered: true })
    }

    // Core API endpoints
    if (m === 'GET' && p === '/api/v1/health') return sendJson(res, 200, { ok: true })
    if (m === 'GET' && p === '/api/v1/auth/me') return sendJson(res, 200, { userId: 'u_qa', role: 'owner' })
    if (m === 'GET' && p === '/api/v1/devices') return sendJson(res, 200, { devices: [device] })
    if (m === 'GET' && p === '/api/v1/agents') return sendJson(res, 200, { agents: [claudeAgent] })
    if (m === 'GET' && p === '/api/v1/projects') return sendJson(res, 200, { projects: [] })
    if (m === 'GET' && p === '/api/v1/sessions') return sendJson(res, 200, { sessions: [...sessions.values()] })

    const agentCatalogMatch = p.match(/^\/api\/v1\/agents\/([^/]+)\/catalog$/)
    if (m === 'GET' && agentCatalogMatch) {
      return sendJson(res, 200, {
        model: 'claude-sonnet-4-5',
        canSwitch: true,
        models: [
          { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', contextWindow: 200_000, efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }] },
        ],
      })
    }
    const agentCmdsMatch = p.match(/^\/api\/v1\/agents\/([^/]+)\/commands$/)
    if (m === 'GET' && agentCmdsMatch) return sendJson(res, 200, commandsPayload)
    if (m === 'PATCH' && p.match(/^\/api\/v1\/agents\/([^/]+)\/preferences$/)) return sendJson(res, 200, { ok: true })

    if (m === 'POST' && p === '/api/v1/sessions') {
      const body = await readJsonBody(req)
      state.openCalls.push(body)
      if (state.failNextOpen) {
        state.failNextOpen = false
        return sendJson(res, 503, { error: { code: 'E_DEVICE_OFFLINE', message: 'Device offline' } })
      }
      const created = {
        id: body.sessionId || `ses_${Date.now()}`,
        deviceId: body.deviceId || 'dev_qa_1',
        agentId: body.agentId || 'claude',
        title: body.title || '',
        cwd: body.cwd || '/repo',
        state: 'idle',
        startedBy: 'you',
        writes: body.permissionMode !== 'read',
        permissionMode: body.permissionMode || 'full',
        model: body.model || 'claude-sonnet-4-5',
        effort: body.effort || 'medium',
        planMode: Boolean(body.planMode),
        modeId: body.modeId || 'bypassPermissions',
        availableModes: commandsPayload.modes,
        commands: commandsPayload.commands,
        createdAt: Date.now(),
        lastAt: Date.now(),
        turnCount: 0,
        lastSeq: 0,
        queued: 0,
      }
      sessions.set(created.id, created)
      eventsBySession.set(created.id, [])
      queuesBySession.set(created.id, { sessionId: created.id, revision: 1, items: [] })
      return sendJson(res, 200, { session: created })
    }

    const snapMatch = p.match(/^\/api\/v1\/sessions\/([^/]+)\/snapshot$/)
    if (m === 'GET' && snapMatch) {
      const sid = decodeURIComponent(snapMatch[1])
      const s = sessions.get(sid)
      if (!s) return sendJson(res, 404, { error: { code: 'E_NOT_FOUND', message: 'not found' } })
      const evs = eventsBySession.get(sid) ?? []
      const asOfSeq = evs.at(-1)?.seq ?? 0
      return sendJson(res, 200, {
        session: s,
        events: evs,
        asOfSeq,
        cursor: `seq:${asOfSeq}`,
        oldestOrderSeq: evs[0]?.seq ?? null,
        hasMoreBefore: false,
        queue: queuesBySession.get(sid) ?? { sessionId: sid, revision: 1, items: [] },
        serverTime: Date.now(),
      })
    }

    const sesCmdsMatch = p.match(/^\/api\/v1\/sessions\/([^/]+)\/commands$/)
    if (sesCmdsMatch) {
      const sid = decodeURIComponent(sesCmdsMatch[1])
      if (m === 'GET') {
        const s = sessions.get(sid)
        return sendJson(res, 200, {
          sessionId: sid,
          commands: commandsPayload.commands,
          modes: commandsPayload.modes,
          planMode: Boolean(s?.planMode),
          modeId: s?.modeId ?? 'bypassPermissions',
        })
      }
      if (m === 'POST') {
        const body = await readJsonBody(req)
        state.commandCalls.push({ sid, body })
        return sendJson(res, 200, { ok: true, handled: true, output: `Ran /${body.command}` })
      }
    }

    const msgMatch = p.match(/^\/api\/v1\/sessions\/([^/]+)\/messages$/)
    if (m === 'POST' && msgMatch) {
      const sid = decodeURIComponent(msgMatch[1])
      const body = await readJsonBody(req)
      state.messageCalls.push({ sid, body })
      if (state.failNextMessage) {
        return sendJson(res, 503, { error: { code: 'E_DEVICE_OFFLINE', message: 'Offline' } })
      }
      if (state.rejectNextMessage) {
        state.rejectNextMessage = false
        return sendJson(res, 200, { ok: true, landed: 'rejected', reason: 'quota_exceeded', code: 'E_QUOTA' })
      }
      const evs = eventsBySession.get(sid) ?? []
      const nextSeq = (evs.at(-1)?.seq ?? 0) + 1
      const ev = {
        seq: nextSeq,
        sessionId: sid,
        agentPath: [],
        receivedAt: Date.now(),
        kind: 'user_message',
        evidence: 'acknowledged',
        inputId: body.inputId || `u_${nextSeq}`,
        input: body.text ?? '',
        ...(Array.isArray(body.attachments) ? { attachments: body.attachments } : {}),
        origin: { kind: 'user' },
      }
      evs.push(ev)
      eventsBySession.set(sid, evs)
      emitSse('event', { type: 'event', event: ev })
      return sendJson(res, 200, { ok: true, landed: body.when === 'after_turn' ? 'queue' : 'sent' })
    }

    const queueItemMatch = p.match(/^\/api\/v1\/sessions\/([^/]+)\/queue\/([^/]+)(\/steer)?$/)
    if (queueItemMatch) {
      const sid = decodeURIComponent(queueItemMatch[1])
      const qid = decodeURIComponent(queueItemMatch[2])
      const isSteer = Boolean(queueItemMatch[3])
      const q = queuesBySession.get(sid) ?? { sessionId: sid, revision: 1, items: [] }
      if (m === 'PATCH' && !isSteer) {
        const body = await readJsonBody(req)
        state.queuePatches.push({ sid, qid, text: body.text })
        q.revision += 1
        q.items = q.items.map((it) => (it.inputId === qid ? { ...it, preview: body.text } : it))
        queuesBySession.set(sid, q)
        emitSse('queue', { type: 'queue', queue: q })
        return sendJson(res, 200, { ok: true, updated: true, inputId: qid, queue: q })
      }
      if (m === 'DELETE' && !isSteer) {
        state.queueDeletes.push({ sid, qid })
        q.revision += 1
        q.items = q.items.filter((it) => it.inputId !== qid)
        queuesBySession.set(sid, q)
        emitSse('queue', { type: 'queue', queue: q })
        return sendJson(res, 200, { ok: true, withdrawn: true, inputId: qid, queue: q })
      }
      if (m === 'POST' && isSteer) {
        state.queueSteers.push({ sid, qid })
        q.revision += 1
        q.items = q.items.filter((it) => it.inputId !== qid)
        queuesBySession.set(sid, q)
        emitSse('queue', { type: 'queue', queue: q })
        return sendJson(res, 200, { ok: true, steered: true, inputId: qid, queue: q })
      }
    }

    const forkMatch = p.match(/^\/api\/v1\/sessions\/([^/]+)\/fork$/)
    if (m === 'POST' && forkMatch) {
      const sid = decodeURIComponent(forkMatch[1])
      const body = await readJsonBody(req)
      state.forkCalls.push({ sid, body })
      await sleep(120) // keep in-flight briefly so rapid double-click tests forkingRef lock
      const forkedId = `ses_fork_${state.forkCalls.length}`
      const forked = {
        ...runningSession,
        id: forkedId,
        title: `${runningSession.title} (fork)`,
        state: 'idle',
        permissionMode: 'read',
        writes: false,
        lastAt: Date.now(),
      }
      sessions.set(forkedId, forked)
      eventsBySession.set(forkedId, (eventsBySession.get(sid) ?? []).slice(0, 10).map((e) => ({ ...e, sessionId: forkedId })))
      queuesBySession.set(forkedId, { sessionId: forkedId, revision: 1, items: [] })
      return sendJson(res, 200, { session: forked })
    }

    const sesPatchMatch = p.match(/^\/api\/v1\/sessions\/([^/]+)$/)
    if (m === 'PATCH' && sesPatchMatch) {
      const sid = decodeURIComponent(sesPatchMatch[1])
      const body = await readJsonBody(req)
      const s = sessions.get(sid)
      if (s) Object.assign(s, body)
      return sendJson(res, 200, { session: s })
    }

    // Attachments
    if (m === 'POST' && p === '/api/v1/attachments') {
      if (state.holdAttachmentUpload) {
        state.holdAttachmentUpload = false
        req.on('close', () => {
          if (!res.writableEnded) state.abortedUploads += 1
        })
        // Deliberately stall so client AbortController cancels when chip is removed
        const timer = setTimeout(() => {
          if (!res.writableEnded) sendJson(res, 200, { id: 'att_late', ref: '/api/v1/attachments/att_late', name: 'late.png', mediaType: 'image/png', sizeBytes: SAMPLE_PNG.length })
        }, 10_000)
        req.on('close', () => clearTimeout(timer))
        return
      }
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const id = `att_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
        sendJson(res, 200, {
          id,
          ref: `/api/v1/attachments/${id}`,
          name: req.headers['x-attachment-name'] ? decodeURIComponent(String(req.headers['x-attachment-name'])) : 'upload.png',
          mediaType: 'image/png',
          sizeBytes: Buffer.concat(chunks).length || SAMPLE_PNG.length,
        })
      })
      return
    }
    if (m === 'GET' && p.startsWith('/api/v1/attachments/')) {
      res.writeHead(200, { 'Content-Type': 'image/png' })
      return res.end(SAMPLE_PNG)
    }

    // Inspector files
    const listMatch = p.match(/^\/api\/v1\/(?:sessions|devices)\/([^/]+)\/files\/list$/)
    if (m === 'GET' && listMatch) {
      const reqPath = url.searchParams.get('path') || '.'
      if (reqPath === '.' || reqPath === '/repo') await sleep(60)
      const found = dirs[reqPath] ?? { path: reqPath, entries: [] }
      return sendJson(res, 200, { path: found.path, entries: found.entries, truncated: false })
    }

    // Subagents
    const subMatch = p.match(/^\/api\/v1\/sessions\/([^/]+)\/subagents$/)
    if (m === 'GET' && subMatch) {
      return sendJson(res, 200, {
        supported: true,
        subagents: [
          { id: 'thr_a', name: 'Reviewer', mode: 'continuable', activity: 'running', depth: 1 },
          { id: 'thr_b', name: 'Tester', mode: 'continuable', activity: 'running', depth: 1 },
        ],
      })
    }

    // Terminals
    const termOpenMatch = p.match(/^\/api\/v1\/sessions\/([^/]+)\/terminals$/)
    if (m === 'POST' && termOpenMatch) {
      const sid = decodeURIComponent(termOpenMatch[1])
      state.terminalPollCount = 0
      state.terminalExited = false
      return sendJson(res, 200, { terminalId: 'term_qa_1', sessionId: sid, cwd: '/repo', shell: '/bin/zsh', pid: 4242, cols: 80, rows: 24 })
    }
    const termReadMatch = p.match(/^\/api\/v1\/sessions\/([^/]+)\/terminals\/([^/]+)$/)
    if (termReadMatch) {
      if (m === 'DELETE') return sendJson(res, 200, { closed: true })
      if (m === 'GET') {
        state.terminalPollCount += 1
        if (state.terminalPollCount === 1) {
          return sendJson(res, 200, {
            terminalId: 'term_qa_1',
            cursor: 1,
            status: 'running',
            exitCode: null,
            truncated: false,
            chunks: [{ seq: 1, data: 'qa-shell$ ready\r\n' }],
          })
        }
        state.terminalExited = true
        return sendJson(res, 200, {
          terminalId: 'term_qa_1',
          cursor: 1,
          status: 'exited',
          exitCode: 0,
          truncated: false,
          chunks: [],
        })
      }
    }
    const termResizeMatch = p.match(/^\/api\/v1\/sessions\/([^/]+)\/terminals\/([^/]+)\/resize$/)
    if (m === 'POST' && termResizeMatch) {
      if (state.terminalExited) {
        state.terminalResizeAfterExitCalls += 1
        return sendJson(res, 410, { error: { code: 'E_TERMINAL_EXITED', message: 'Terminal already exited' } })
      }
      return sendJson(res, 200, { ok: true })
    }

    // MCP Servers
    if (m === 'GET' && p === '/api/v1/mcp-servers') return sendJson(res, 200, { servers: mcpServers })
    if (m === 'GET' && p === '/api/v1/mcp/eligible-agents') return sendJson(res, 200, { agents: [] })
    const mcpGetMatch = p.match(/^\/api\/v1\/mcp-servers\/([^/]+)$/)
    if (mcpGetMatch) {
      const id = decodeURIComponent(mcpGetMatch[1])
      if (m === 'GET') {
        state.mcpGetCalls.push(id)
        const srv = mcpServers.find((x) => x.id === id)
        if (!srv) return sendJson(res, 404, { error: { code: 'E_NOT_FOUND', message: 'not found' } })
        return sendJson(res, 200, { server: srv, bindings: [] })
      }
      if (m === 'PATCH') {
        const body = await readJsonBody(req)
        mcpServers = mcpServers.map((s) => (s.id === id ? { ...s, ...body, version: s.version + 1 } : s))
        const updated = mcpServers.find((x) => x.id === id)
        return sendJson(res, 200, { server: updated })
      }
    }

    // Quiet fallbacks for unrelated background shell polls
    if (p.startsWith('/api/v1/')) {
      if (p.includes('/inbox')) return sendJson(res, 200, { items: [] })
      if (p.includes('/docs')) return sendJson(res, 200, { docs: [], folders: [], items: [] })
      if (p.includes('/candidates')) return sendJson(res, 200, { candidates: [] })
      if (p.includes('/proposals')) return sendJson(res, 200, { proposals: [] })
      if (p.includes('/acceptances')) return sendJson(res, 200, { acceptances: [] })
      if (p.includes('/sources')) return sendJson(res, 200, { sources: [] })
      if (p.includes('/bots')) return sendJson(res, 200, { bots: [] })
      if (p.includes('/monitor')) return sendJson(res, 200, { status: 'idle', online: false })
      if (p.includes('/read')) return sendJson(res, 200, { ok: true })
      if (p.includes('/push')) return sendJson(res, 200, { configured: false, subscriptions: [] })
      return sendJson(res, 200, { ok: true })
    }

    // Static web/dist files
    const rel = p === '/' ? '/index.html' : p
    const filePath = join(distDir, rel)
    if (existsSync(filePath) && !filePath.endsWith('/')) {
      const ext = extname(filePath)
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' })
      return res.end(readFileSync(filePath))
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    return res.end(readFileSync(join(distDir, 'index.html')))
  })

  return {
    server,
    state,
    emitSse,
    deleteMcpServer(id) { mcpServers = mcpServers.filter((s) => s.id !== id) },
    closeAllSse() { for (const r of sseClients) { try { r.end() } catch { /* ignore */ } } sseClients.clear() },
  }
}

async function main() {
  mkdirSync(TEMP_ROOT, { recursive: true })
  const hub = makeMockHub()
  await new Promise((r) => hub.server.listen(PORT, '127.0.0.1', r))
  const origin = `http://127.0.0.1:${PORT}`

  const executablePath = process.env.AA_CHROME_BIN
    || (existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
      ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
      : undefined)

  let browser
  const pageErrors = []
  const keyWarnings = []

  try {
    browser = await chromium.launch({
      ...(executablePath ? { executablePath } : {}),
      headless: true,
      args: ['--no-proxy-server'],
      env: { PATH: process.env.PATH, HOME: TEMP_ROOT, TMPDIR: TEMP_ROOT },
    })
    const ctx = await browser.newContext({ viewport: { width: 1360, height: 920 }, locale: 'en-US' })
    await ctx.addInitScript(({ token }) => {
      localStorage.setItem('aa.hub', JSON.stringify({ url: location.origin, token }))
      localStorage.setItem('aa.settings.v1', JSON.stringify({ onboardingDone: true, packApplied: true, lang: 'en' }))
    }, { token: TOKEN })

    const page = await ctx.newPage()
    page.on('pageerror', (err) => {
      pageErrors.push(err.message)
      console.error('PAGEERROR:', err.message)
    })
    page.on('console', (msg) => {
      const txt = msg.text()
      if (/unique "key" prop/i.test(txt)) keyWarnings.push(txt)
    })

    // ── Check 1: Area 1 Draft Session (open fail rollback + abandon clear + open ok send rejected) ──
    await check('Area 1: Draft open-fail rollback restores text+attachment, abandon clears retry, send-rejected recovers in-session', async () => {
      await page.goto(`${origin}/#/chat/new~dev_qa_1:claude`)
      const ta = page.locator('textarea.chat-input')
      await ta.waitFor({ timeout: 15000 })

      // Upload a PNG attachment and type draft text
      const fileInput = page.locator('input[type="file"]').first()
      await fileInput.setInputFiles({ name: 'draft-shot.png', mimeType: 'image/png', buffer: SAMPLE_PNG })
      await page.locator('.cx-att-chip', { hasText: 'draft-shot.png' }).waitFor({ timeout: 10000 })
      await waitFor(async () => (await page.locator('.cx-att-chip.is-uploading').count()) === 0, 'draft attachment uploaded')
      await ta.fill('First draft message')

      // Fail POST /sessions -> must rollback to draft with exact text + attachment restored
      hub.state.failNextOpen = true
      await ta.press('Enter')
      await waitFor(async () => page.url().includes('new~dev_qa_1:claude') && (await ta.inputValue()) === 'First draft message', 'draft rollback restored text')
      assert.equal(await page.locator('.cx-att-chip', { hasText: 'draft-shot.png' }).count(), 1, 'rollback must restore attachment chip')

      // Navigating away to an existing session clears draftRetry; returning to draft starts clean!
      await page.goto(`${origin}/#/chat/ses_running`)
      await page.getByText('Turn 1 finished cleanly.').waitFor({ timeout: 15000 })
      await page.goto(`${origin}/#/chat/new~dev_qa_1:claude`)
      await ta.waitFor({ timeout: 10000 })
      assert.equal(await ta.inputValue(), '', 'abandoned draftRetry must not resurrect stale text')

      // Open succeeds, first message returns `{ landed: "rejected" }` -> stays in new ses_, restores text, no stuck bubble
      hub.state.rejectNextMessage = true
      await ta.fill('Rejected first message')
      await ta.press('Enter')
      await waitFor(() => /#\/chat\/ses_/.test(page.url()), 'navigated to new ses_ session')
      await waitFor(async () => (await page.locator('textarea.chat-input').inputValue()) === 'Rejected first message', 'rejected first message restored into session composer')
      assert.equal(await page.locator('[data-pending-send]').count(), 0, 'rejected first message must clear optimistic bubble')
    })

    // ── Check 2: Area 1 & 2 Running session: QueueDock, busy restore, Fork UI, ModePicker, Slash Tab & /compact alias ──
    await check('Area 1 & 2: QueueDock races, busy send restore, True Fork UI, unified ModePicker, Tab completion, /compact alias block', async () => {
      await page.goto(`${origin}/#/chat/ses_running`)
      await page.getByText('Turn 1 finished cleanly.').waitFor({ timeout: 15000 })

      // Unified ModePicker: single mode control, zero standalone Plan toggle button
      assert.equal(await page.locator('.cx-mode-trigger').count(), 1, 'unified ModePicker renders')
      assert.equal(await page.locator('button.cx-plan-badge').count(), 0, 'no duplicate standalone Plan toggle')

      // True Fork UI: ONLY Turn 1 (completed) has Fork button; Turn 2 (in-progress) does NOT!
      const forkBtns = page.locator('.cx-actions button .aa-icon-fork')
      assert.equal(await forkBtns.count(), 1, 'only the completed Turn 1 message exposes Fork')

      // QueueDock: Escape cancels edit without PATCH; Enter commits ONCE; Remove while editing does NOT PATCH
      const row1 = page.locator('[data-queue-item="11111111-1111-4111-8111-111111111111"]')
      await row1.waitFor({ timeout: 10000 })
      await row1.locator('[data-queue-action="edit"]').click()
      const qEdit = row1.locator('input.cx-queue-edit')
      await qEdit.fill('Cancelled edit')
      await qEdit.press('Escape')
      await sleep(80)
      assert.equal(hub.state.queuePatches.length, 0, 'Escape cancel must not commit PATCH')

      await row1.locator('[data-queue-action="edit"]').click()
      await qEdit.fill('Edited once')
      await qEdit.press('Enter')
      await waitFor(() => hub.state.queuePatches.length === 1, 'Enter commits PATCH')
      await sleep(80)
      assert.equal(hub.state.queuePatches.length, 1, 'Enter + blur must not double-commit PATCH')

      const row2 = page.locator('[data-queue-item="22222222-2222-4222-8222-222222222222"]')
      await row2.locator('[data-queue-action="edit"]').click()
      await row2.locator('input.cx-queue-edit').fill('Will be deleted')
      await row2.locator('[data-queue-action="remove"]').click()
      await waitFor(() => hub.state.queueDeletes.length === 1, 'remove deletes queued item')
      assert.equal(hub.state.queuePatches.length, 1, 'clicking Remove while editing must not fire spurious PATCH')

      // Busy send failure (`after_turn`) restores draft cleanly instead of losing it
      const ta = page.locator('textarea.chat-input')
      hub.state.failNextMessage = true
      await ta.fill('Queued message that fails')
      await ta.press('Enter')
      await waitFor(async () => (await ta.inputValue()) === 'Queued message that fails', 'failed busy-queue send restores draft')
      hub.state.failNextMessage = false

      // Slash Tab completion on `/st` completes `/stop` WITHOUT executing
      await ta.fill('/st')
      await ta.press('Tab')
      assert.equal(await ta.inputValue(), '/stop', 'Tab on /st completes /stop without executing')

      // Busy `/summarize` (alias of `/compact` without modeAction) is blocked with toast, zero POST /commands
      const cmdCountBefore = hub.state.commandCalls.length
      await ta.fill('/summarize')
      await ta.press('Enter')
      await sleep(120)
      assert.equal(hub.state.commandCalls.length, cmdCountBefore, 'busy /compact alias must be blocked without POST /commands')
      assert.equal(await ta.inputValue(), '/summarize', 'blocked busy compact alias keeps text intact')

      // Attachment abort on remove (AbortController) + zero Bearer token in DOM
      await ta.fill('')
      hub.state.holdAttachmentUpload = true
      const fileInput = page.locator('input[type="file"]').first()
      await fileInput.setInputFiles({ name: 'abort-me.png', mimeType: 'image/png', buffer: SAMPLE_PNG })
      const chip = page.locator('.cx-att-chip', { hasText: 'abort-me.png' })
      await chip.waitFor({ timeout: 10000 })
      await chip.locator('button[aria-label]').last().click()
      await waitFor(() => hub.state.abortedUploads >= 1, 'removing uploading attachment aborts in-flight XHR')

      const domHtml = await page.content()
      assert.equal(domHtml.includes(TOKEN), false, 'Hub Bearer token must NEVER leak into DOM')
    })

    // ── Check 3: Area 3 Orca Tool Params & Read Truncation Banner ──
    await check('Area 3: Orca tool rows show real parameters (not {}) and read-tool outputTruncated banner', async () => {
      // Expand Turn 1's work group if collapsed, then expand Bash & Read rows
      const workToggle = page.locator('.orca-work-summary, .cx-turn-header, [data-disclosure-header]')
      const count = await workToggle.count()
      for (let i = 0; i < count; i++) {
        const el = workToggle.nth(i)
        if ((await el.getAttribute('aria-expanded')) === 'false') {
          await el.click().catch(() => {})
        }
      }
      await page.getByText(/npm test -- --grep smoke/).first().waitFor({ timeout: 10000 })
      await page.getByText(/Output bounded for stability/).first().waitFor({ timeout: 10000 })
    })

    // ── Check 4: Area 4 Right Inspector Workbench (Files, Changes, Subagents, Terminal, Browser) ──
    await check('Area 4: Inspector Files filter/A-M badge, Changes binary/large guard, Subagents isolation, Terminal exit, Browser fallback', async () => {
      const toggleBtn = page.getByRole('button', { name: 'Inspector', exact: true })
      await toggleBtn.click()
      const panel = page.locator('[data-testid="inspector"]')
      await panel.waitFor({ timeout: 10000 })
      // The old Orca activity bar is gone: destinations are workspace tabs (window-bar strip) opened from the
      // "New tab" launcher, and Changes lives inside the Files hub.
      const wsTabbar = page.locator('[data-testid="workspace-tabbar"]').first()
      const openWorkspace = async (kind) => {
        const existing = wsTabbar.locator(`.aa-ws-tab[data-tab-kind="${kind}"]`).first()
        if (await existing.count()) { await existing.getByRole('tab').click(); return }
        await wsTabbar.getByTestId('workspace-new-tab').click()
        await page.getByTestId(`launcher-open-${kind}`).click()
      }

      // Files tab: root resolves to /repo, expand src -> features -> deep, check exact A/M badge + nested filter.
      // The Explorer opens on its hub; the directory tree sits behind the "Toggle file tree" button.
      await panel.locator('[data-testid="inspector-explorer"]').waitFor({ timeout: 10000 })
      const treeToggle = panel.getByTestId('files-toggle-tree')
      if ((await treeToggle.getAttribute('aria-pressed')) !== 'true') await treeToggle.click()
      const explorer = panel.locator('[data-testid="inspector-file-tree-pane"]')
      await explorer.waitFor({ timeout: 10000 })
      await explorer.locator('[data-file-explorer-row][title="/repo/index.ts"]').waitFor({ timeout: 10000 })
      await explorer.locator('[data-file-explorer-row][title="/repo/src"]').click()
      await explorer.locator('[data-file-explorer-row][title="/repo/src/index.ts"]').waitFor({ timeout: 10000 })

      // Exact A/M badge: /repo/index.ts has status class, /repo/src/index.ts does NOT!
      const rootIdxClass = await explorer.locator('[data-file-explorer-row][title="/repo/index.ts"]').getAttribute('class')
      const subIdxClass = await explorer.locator('[data-file-explorer-row][title="/repo/src/index.ts"]').getAttribute('class')
      assert.match(rootIdxClass || '', /has-status-m/, 'root index.ts must carry modified badge')
      assert.doesNotMatch(subIdxClass || '', /has-status-/, 'src/index.ts must NOT falsely inherit root index.ts badge')

      // Expand src/features -> src/features/deep and filter for "target": preserves ancestor folders
      await explorer.locator('[data-file-explorer-row][title="/repo/src/features"]').click()
      await explorer.locator('[data-file-explorer-row][title="/repo/src/features/deep"]').waitFor({ timeout: 10000 })
      await explorer.locator('[data-file-explorer-row][title="/repo/src/features/deep"]').click()
      await explorer.locator('[data-file-explorer-row][title="/repo/src/features/deep/target.ts"]').waitFor({ timeout: 10000 })

      const filterInput = explorer.locator('input.orca-fe-filter-input')
      await filterInput.fill('target')
      await explorer.locator('[data-file-explorer-row][title="/repo/src/features/deep/target.ts"]').waitFor({ timeout: 10000 })
      assert.equal(await explorer.locator('[data-file-explorer-row][title="/repo/src/features"]').count(), 1, 'nested filter preserves intermediate folder src/features')
      assert.equal(await explorer.locator('[data-file-explorer-row][title="/repo/src/features/deep"]').count(), 1, 'nested filter preserves intermediate folder src/features/deep')
      await filterInput.fill('')

      // Changes (inside the Files hub): binary diff & large diff guards
      if ((await treeToggle.getAttribute('aria-pressed')) === 'true') await treeToggle.click()
      await panel.getByTestId('files-hub-changes').click()
      const changesPanel = panel.locator('[data-testid="inspector-changes"]')
      await changesPanel.waitFor({ timeout: 10000 })
      const binRow = changesPanel.locator('.orca-sc-item', { hasText: 'logo.png' })
      if ((await binRow.locator('.orca-sc-row-main').getAttribute('aria-expanded')) === 'false') {
        await binRow.locator('.orca-sc-row-main').click()
      }
      await binRow.locator('[data-diff-guard="binary"]').waitFor({ timeout: 10000 })

      const largeRow = changesPanel.locator('.orca-sc-item', { hasText: 'bundle.js' })
      if ((await largeRow.locator('.orca-sc-row-main').getAttribute('aria-expanded')) === 'false') {
        await largeRow.locator('.orca-sc-row-main').click()
      }
      await largeRow.locator('[data-diff-guard="large"]').waitFor({ timeout: 10000 })

      // Subagents tab: switching subagents via dropdown resets SubagentComposer draft cleanly
      await openWorkspace('subagents')
      const subPanel = panel.locator('[data-testid="inspector-subagents"]')
      await subPanel.waitFor({ timeout: 10000 })
      await subPanel.locator('.orca-sub-card', { hasText: 'Reviewer' }).click()
      const subInput = panel.locator('textarea.orca-sub-input')
      await subInput.waitFor({ timeout: 10000 })
      await subInput.fill('Draft specifically for Reviewer')
      await panel.locator('.orca-sub-switcher-trigger').click()
      await panel.locator('.orca-sub-switcher-item', { hasText: 'Tester' }).click()
      await waitFor(async () => (await panel.locator('.orca-sub-switcher-name').innerText()).includes('Tester'), 'switched to Tester')
      assert.equal(await panel.locator('textarea.orca-sub-input').inputValue(), '', 'switching subagents via dropdown must reset composer draft')

      // Terminal tab: exits cleanly and ignores post-exit resize (does not turn into error!)
      await openWorkspace('terminal')
      const term = panel.locator('[data-testid="terminal-tab"]')
      await term.waitFor({ timeout: 10000 })
      await waitFor(async () => (await term.getAttribute('data-status')) === 'exited', 'terminal exits cleanly')
      await page.setViewportSize({ width: 1260, height: 860 })
      await sleep(250)
      assert.equal(await term.getAttribute('data-status'), 'exited', 'resizing after exit must NOT clobber exited -> error')
      assert.equal(hub.state.terminalResizeAfterExitCalls, 0, 'exited terminal must not POST /resize')
      await page.setViewportSize({ width: 1360, height: 920 })

      // Browser tab: web fallback renders cleanly without throwing
      await openWorkspace('browser')
      await panel.locator('[data-testid="browser-tab"]').first().waitFor({ timeout: 10000 })
    })

    // ── Check 5: Area 1 True Fork double-click lock & navigation ──
    await check('Area 1: True Fork double-click sends single POST /fork with integer upToAt and navigates to forked session', async () => {
      const forkBtn = page.locator('.cx-actions button:has(.aa-icon-fork)').first()
      await forkBtn.dblclick()
      await waitFor(() => /#\/chat\/ses_fork_1/.test(page.url()), 'navigated to forked session')
      assert.equal(hub.state.forkCalls.length, 1, 'double-clicking Fork must send only ONE POST /fork')
      assert.equal(Number.isInteger(hub.state.forkCalls[0].body.upToAt), true, 'upToAt must be an integer')
    })

    // ── Check 6: Area 5 MCP Settings UI, secret masking & SSE deleted-server live purge + Agents PermissionModeTable ──
    await check('Area 5 & Settings: MCP Settings masks secrets, auto-recovers deleted detail on SSE burst (0 404 GET), and PermissionModeTable renders', async () => {
      await page.goto(`${origin}/#/settings/mcp`)
      await page.getByText('GitHub QA', { exact: true }).waitFor({ timeout: 15000 })
      await page.getByText('Linear QA', { exact: true }).waitFor({ timeout: 15000 })

      // Open GitHub QA detail to cache detailsById['srv_1'], verify URL input & masked bearer secret (`type="password"`)
      await page.getByText('GitHub QA', { exact: true }).click()
      await page.locator('input[value="https://mcp.example.com/github"]').waitFor({ timeout: 10000 })
      assert.ok((await page.locator('input[type="password"]').count()) >= 1, 'bearer token secret input must be masked with type="password"')

      // Emit SSE 'updated' + 'deleted' for srv_1 in the SAME debounce window while viewing detail
      // -> auto-recovers back to list, removes srv_1 live, and triggers ZERO doomed 404 GETs
      hub.state.mcpGetCalls.length = 0
      hub.deleteMcpServer('srv_1')
      hub.emitSse('mcp_changed', { type: 'mcp_changed', serverId: 'srv_1', action: 'updated', at: Date.now() })
      hub.emitSse('mcp_changed', { type: 'mcp_changed', serverId: 'srv_1', action: 'deleted', at: Date.now() })

      await page.getByText('Linear QA', { exact: true }).waitFor({ timeout: 10000 })
      assert.equal(await page.getByText('GitHub QA', { exact: true }).count(), 0, 'deleted MCP server purged from UI')
      await sleep(300)
      assert.deepEqual(hub.state.mcpGetCalls, [], 'SSE deleted server must not trigger a doomed 404 GET /mcp-servers/srv_1')

      // Settings > Agents: expand PermissionModeTable disclosure and verify protocol engine rows render cleanly
      await page.goto(`${origin}/#/settings/agents`)
      const foldSummary = page.locator('details summary, button', { hasText: /permission mode|权限模式/i }).first()
      await foldSummary.waitFor({ timeout: 15000 })
      await foldSummary.click()
      const permTable = page.locator('[data-testid="permission-mode-table"]')
      await permTable.waitFor({ timeout: 10000 })
      assert.ok((await permTable.locator('tbody tr[data-engine]').count()) >= 4, 'PermissionModeTable renders protocol engine rows')
    })

    assert.deepEqual(pageErrors, [], `unexpected page errors: ${pageErrors.join('; ')}`)
    assert.deepEqual(keyWarnings, [], `unexpected React key warnings: ${keyWarnings.join('; ')}`)
    console.log(`\n${checks.length}/${checks.length} PASS`)
  } finally {
    if (browser) await browser.close().catch(() => {})
    hub.closeAllSse()
    await new Promise((r) => hub.server.close(r))
    rmSync(TEMP_ROOT, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
