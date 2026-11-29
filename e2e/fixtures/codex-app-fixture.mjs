#!/usr/bin/env node
/**
 * Opaque-box external Codex `app-server` JSON-RPC 2.0 test double.
 * Speaks `initialize`, `initialized`, `model/list`, `config/read`, `skills/list`, `collaborationMode/list`,
 * `thread/start`, `thread/resume`, `thread/fork`, `thread/list`, `thread/settings/update`,
 * `thread/compact/start`, `review/start`, `turn/start` (including `collaborationMode`, `skill`, `localImage`),
 * `turn/interrupt`, `turn/steer`, and dynamic `skills/changed` notifications.
 */
import { createInterface } from 'node:readline'
import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
if (args.includes('--version')) {
  process.stdout.write('codex-cli 0.172.0-fixture\n')
  process.exit(0)
}

const LOG = process.env.AA_CODEX_FIXTURE_LOG
const logCall = (method, params) => {
  if (!LOG) return
  try {
    appendFileSync(LOG, `${JSON.stringify({ ts: Date.now(), method, params })}\n`)
  } catch { /* ignore */ }
}
logCall('argv', { args })

const rl = createInterface({ input: process.stdin })
const write = (o) => process.stdout.write(`${JSON.stringify(o)}\n`)
let nextId = 100
const peer = { pending: new Map() }
const send = (method, params, timeout = 30000) => new Promise((resolve, reject) => {
  const id = ++nextId
  peer.pending.set(id, { resolve, reject })
  write({ jsonrpc: '2.0', id, method, params })
  setTimeout(() => { if (peer.pending.delete(id)) reject(new Error('timeout')) }, timeout)
})
const notify = (method, params) => write({ jsonrpc: '2.0', method, params })

async function waitSlowGate() {
  const unblockFile = process.env.AA_SLOW_UNBLOCK_FILE
  if (!unblockFile) {
    await new Promise((r) => setTimeout(r, 2500))
    return
  }
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline && !existsSync(unblockFile)) {
    await new Promise((r) => setTimeout(r, 50))
  }
}

function discoverSkills(cwd) {
  const codexHome = process.env.CODEX_HOME || join(process.env.HOME || '', '.codex')
  const roots = [join(codexHome, 'skills'), cwd ? join(cwd, '.codex', 'skills') : undefined].filter(Boolean)
  const out = [
    { name: 'codex-plan-helper', description: 'Plan changes carefully', path: join(codexHome, 'skills', 'codex-plan-helper', 'SKILL.md'), scope: 'user' },
    { name: 'codex-review-check', description: 'Verify diff quality', path: join(codexHome, 'skills', 'codex-review-check', 'SKILL.md'), scope: 'builtin' },
  ]
  for (const r of roots) {
    if (!existsSync(r)) continue
    try {
      for (const ent of readdirSync(r, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue
        const sf = join(r, ent.name, 'SKILL.md')
        if (!existsSync(sf)) continue
        let description = `Codex skill ${ent.name}`
        try {
          const raw = readFileSync(sf, 'utf8')
          const m = raw.match(/^description:\s*(.+)$/m)
          if (m) description = m[1].trim()
        } catch { /* ignore */ }
        out.push({ name: ent.name, description, path: sf, scope: r.includes(codexHome) ? 'user' : 'project' })
      }
    } catch { /* ignore */ }
  }
  return out
}

const COLLABORATION_MODES = [
  { id: 'default', name: 'Default', description: 'Normal coding mode' },
  { id: 'plan', name: 'Plan', description: 'Read-only planning and architectural analysis' },
]

let threadSeq = 0
const threads = new Map()

rl.on('line', async (line) => {
  let m
  try {
    m = JSON.parse(line)
  } catch {
    return
  }
  if (m.id !== undefined && (m.result !== undefined || m.error !== undefined)) {
    const c = peer.pending.get(m.id)
    if (c) {
      peer.pending.delete(m.id)
      m.error ? c.reject(Object.assign(new Error(m.error.message), m.error)) : c.resolve(m.result)
    }
    return
  }
  if (typeof m.method !== 'string') return
  logCall(m.method, m.params)
  const respond = (r) => write({ jsonrpc: '2.0', id: m.id, result: r })
  const refuse = (c, msg) => write({ jsonrpc: '2.0', id: m.id, error: { code: c, message: msg } })

  if (m.method === 'initialize') {
    respond({ userAgent: 'codex-fixture/0.172', codexHome: process.env.CODEX_HOME || '/tmp/codex', platformFamily: 'unix', platformOs: process.platform === 'darwin' ? 'macos' : 'linux' })
    return
  }
  if (m.method === 'initialized') return

  if (m.method === 'config/read') {
    respond({ config: { model: 'gpt-6.1-sol', model_provider: 'openai', model_reasoning_effort: 'high' } })
    return
  }

  if (m.method === 'model/list') {
    respond({
      data: [
        { model: 'gpt-6.1-sol', displayName: 'GPT 6.1 Sol', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }], defaultReasoningEffort: 'low' },
        { model: 'gpt-mini', displayName: 'GPT Mini', supportedReasoningEfforts: [] },
      ],
    })
    return
  }

  if (m.method === 'skills/list') {
    const cwd = m.params?.cwd ?? m.params?.cwds?.[0]
    const skills = discoverSkills(cwd)
    respond({ skills, data: [{ cwd: cwd ?? process.cwd(), skills }] })
    return
  }

  if (m.method === 'collaborationMode/list') {
    respond({ modes: COLLABORATION_MODES, data: COLLABORATION_MODES })
    return
  }

  if (m.method === 'thread/start') {
    const id = `codex-thread-${++threadSeq}`
    const ephemeral = m.params?.ephemeral === true
    threads.set(id, {
      cwd: m.params?.cwd,
      turn: null,
      ephemeral,
      preview: '',
      collaborationMode: m.params?.collaborationMode ?? 'default',
      model: m.params?.model ?? 'gpt-6.1-sol',
      effort: m.params?.reasoningEffort ?? 'low',
      createdAt: Math.floor(Date.now() / 1000),
    })
    notify('thread/started', { thread: { id, ephemeral, cwd: m.params?.cwd ?? '/w', source: 'appServer', status: { type: 'idle' } } })
    respond({ thread: { id, ephemeral, collaborationMode: m.params?.collaborationMode ?? 'default' } })
    return
  }

  if (m.method === 'thread/resume') {
    respond({ thread: { id: m.params?.threadId ?? 'codex-thread-1' } })
    return
  }

  if (m.method === 'thread/unsubscribe') { respond({}); return }

  if (m.method === 'thread/list') {
    respond({
      data: [...threads.entries()].filter(([, t]) => !t.ephemeral && t.preview !== '').map(([id, t]) => ({
        id, cwd: t.cwd, preview: t.preview, updatedAt: Math.floor(Date.now() / 1000), createdAt: t.createdAt, parentThreadId: null, forkedFromId: null,
      })),
      nextCursor: null,
      backwardsCursor: null,
    })
    return
  }

  if (m.method === 'thread/settings/update') {
    const tid = m.params?.threadId
    const th = threads.get(tid)
    const s = m.params?.settings ?? m.params?.threadSettings ?? m.params ?? {}
    if (th) {
      if (typeof s.model === 'string') th.model = s.model
      if (typeof s.effort === 'string' || typeof s.reasoningEffort === 'string') th.effort = s.effort ?? s.reasoningEffort
      if (typeof s.collaborationMode === 'string') th.collaborationMode = s.collaborationMode
      if (s.collaborationMode && typeof s.collaborationMode === 'object' && typeof s.collaborationMode.mode === 'string') {
        th.collaborationMode = s.collaborationMode.mode
      }
    }
    notify('thread/settings/updated', { threadId: tid, threadSettings: { model: th?.model ?? 'gpt-6.1-sol', effort: th?.effort ?? 'low', collaborationMode: th?.collaborationMode ?? 'default' } })
    respond({ ok: true, collaborationMode: th?.collaborationMode ?? 'default' })
    return
  }

  if (m.method === 'thread/compact/start') {
    const tid = m.params?.threadId
    const turnId = `compact-${++threadSeq}`
    respond({ turnId })
    notify('item/started', { threadId: tid, turnId, item: { type: 'contextCompaction', id: `cc-${threadSeq}` } })
    notify('item/completed', { threadId: tid, turnId, item: { type: 'contextCompaction', id: `cc-${threadSeq}` } })
    return
  }

  if (m.method === 'review/start') {
    const tid = m.params?.threadId
    const turnId = `review-${++threadSeq}`
    respond({ turn: { id: turnId } })
    notify('turn/started', { threadId: tid, turn: { id: turnId } })
    notify('item/started', { threadId: tid, turnId, item: { type: 'agentMessage', id: `rev-${threadSeq}` } })
    notify('item/completed', { threadId: tid, turnId, item: { type: 'agentMessage', id: `rev-${threadSeq}`, text: 'Codex review completed: no issues.' } })
    notify('turn/completed', { threadId: tid, turn: { id: turnId, status: 'completed' } })
    return
  }

  if (m.method === 'turn/start') {
    const tid = m.params?.threadId
    const inputs = Array.isArray(m.params?.input) ? m.params.input : []
    const text = inputs.map((b) => b.text ?? '').join('')
    const skillInputs = inputs.filter((b) => b.type === 'skill')
    const localImages = inputs.filter((b) => b.type === 'localImage')
    const turnId = `turn-${Date.now()}-${++threadSeq}`
    const th = threads.get(tid) ?? { collaborationMode: 'default' }
    th.turn = turnId
    if (m.params?.collaborationMode) {
      th.collaborationMode = typeof m.params.collaborationMode === 'string'
        ? m.params.collaborationMode
        : (m.params.collaborationMode.mode ?? th.collaborationMode)
    }
    if (!th.preview && !th.ephemeral) th.preview = text.slice(0, 80)

    respond({ turn: { id: turnId } })
    notify('turn/started', { threadId: tid, turn: { id: turnId } })

    if (text.includes('NEEDAPPROVAL')) {
      const r = await send('item/commandExecution/requestApproval', {
        kind: 'command', threadId: tid, turnId, reason: `run: ${text}`, command: 'echo codex-approve', itemId: 'item-codex-1', startedAtMs: 1, environmentId: null,
      })
      logCall('response:approval', r)
    }

    if (text.includes('DYNAMIC_COMMANDS_PUSH')) {
      notify('skills/changed', { cwd: th.cwd })
    }

    if (text.includes('SLOW')) {
      await waitSlowGate()
    }

    const modeTag = typeof th.collaborationMode === 'string' ? th.collaborationMode : 'default'
    const reply = `[codex:mode=${modeTag}:skills=${skillInputs.map((s) => s.name).join(',')}:imgs=${localImages.length}] echo:${text}`
    notify('item/started', { threadId: tid, turnId, item: { type: 'agentMessage', id: `am-${threadSeq}` } })
    notify('item/completed', { threadId: tid, turnId, item: { type: 'agentMessage', id: `am-${threadSeq}`, text: reply } })
    notify('turn/completed', { threadId: tid, turn: { id: turnId, status: 'completed' } })
    return
  }

  if (m.method === 'turn/interrupt') {
    notify('turn/completed', { threadId: m.params?.threadId, turn: { id: m.params?.turnId, status: 'interrupted' } })
    respond({})
    return
  }
  if (m.method === 'turn/steer') { respond({}); return }

  refuse(-32601, `unknown method: ${m.method}`)
})

rl.on('close', () => process.exit(0))
process.on('SIGTERM', () => process.exit(0))
