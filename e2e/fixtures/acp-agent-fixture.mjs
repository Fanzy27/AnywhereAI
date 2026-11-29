#!/usr/bin/env node
/**
 * Opaque-box external ACP JSON-RPC 2.0 stdio test double.
 * Speaks `initialize` (configurable `promptCapabilities.image`), `session/new` (with `modes` + `availableModes`
 * + `currentModeId` + `configOptions`), `session/set_mode`, `session/set_config_option`, `session/set_model`,
 * `session/prompt`, `session/cancel`, plus `available_commands_update` & `current_mode_update` notifications.
 */
import { createInterface } from 'node:readline'
import { appendFileSync, existsSync } from 'node:fs'

const args = process.argv.slice(2)
if (args.includes('--version')) {
  process.stdout.write('acp-fixture 1.0.0\n')
  process.exit(0)
}

const LOG = process.env.AA_ACP_FIXTURE_LOG
const logWire = (method, params) => {
  if (!LOG) return
  try {
    appendFileSync(LOG, `${JSON.stringify({ ts: Date.now(), method, params })}\n`)
  } catch { /* ignore */ }
}

const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`)
const supportsImage = process.env.AA_ACP_IMAGE_CAP !== 'false'

const DEFAULT_COMMANDS = [
  { name: 'plan', description: 'Switch ACP agent to planning mode' },
  { name: 'acp-audit', description: 'Run ACP dialect repository audit', input: { hint: '<scope>' } },
  { name: 'acp-custom-check', description: 'Run dialect custom verification' },
]

let initialCommands = DEFAULT_COMMANDS
if (process.env.AA_ACP_COMMANDS_JSON) {
  try {
    initialCommands = JSON.parse(process.env.AA_ACP_COMMANDS_JSON)
  } catch { /* fallback */ }
}

let currentModel = 'acp-large'
let currentEffort = 'low'
let currentModeId = 'default'
const availableModes = [
  { id: 'default', name: 'Default', description: 'Standard read-write execution' },
  { id: 'plan', name: 'Plan', description: 'Planning mode without writes' },
  { id: 'architect', name: 'Architect', description: 'Architecture design mode' },
]

const configOptions = () => [
  { id: 'model', category: 'model', name: 'Model', currentValue: currentModel, options: [{ value: 'acp-large', name: 'ACP Large' }, { value: 'acp-small', name: 'ACP Small' }] },
  { id: 'thought_level', category: 'thought_level', name: 'Thinking', currentValue: currentEffort, options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
  { id: 'mode', category: 'mode', name: 'Mode', currentValue: currentModeId, options: availableModes.map((m) => ({ value: m.id, name: m.name })) },
]

const emitUpdate = (sessionId, update) => {
  out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } })
}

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

const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  let m
  try {
    m = JSON.parse(line)
  } catch {
    return
  }
  if (typeof m.method !== 'string') return
  logWire(m.method, m.params)
  const respond = (r) => out({ jsonrpc: '2.0', id: m.id, result: r })

  if (m.method === 'initialize') {
    respond({
      protocolVersion: 1,
      agentCapabilities: {
        sessionCapabilities: {},
        promptCapabilities: { image: supportsImage, embeddedContext: true },
      },
    })
    return
  }

  if (m.method === 'session/new' || m.method === 'session/load' || m.method === 'session/resume') {
    const sid = m.params?.sessionId ?? 'acp-fixture-ses-1'
    respond({
      sessionId: sid,
      models: {
        availableModels: [
          { modelId: 'acp-large', name: 'ACP Large' },
          { modelId: 'acp-small', name: 'ACP Small' },
        ],
        currentModelId: currentModel,
      },
      modes: {
        availableModes,
        currentModeId,
      },
      configOptions: configOptions(),
    })
    setImmediate(() => {
      emitUpdate(sid, {
        sessionUpdate: 'available_commands_update',
        availableCommands: initialCommands,
      })
    })
    return
  }

  if (m.method === 'session/set_mode') {
    const sid = m.params?.sessionId ?? 'acp-fixture-ses-1'
    currentModeId = String(m.params?.modeId ?? 'default')
    respond({ currentModeId })
    emitUpdate(sid, { sessionUpdate: 'current_mode_update', currentModeId })
    return
  }

  if (m.method === 'session/set_config_option') {
    const sid = m.params?.sessionId ?? 'acp-fixture-ses-1'
    if (m.params?.configId === 'thought_level') currentEffort = String(m.params.value)
    else if (m.params?.configId === 'model' || m.params?.configId?.includes('model')) currentModel = String(m.params.value)
    else if (m.params?.configId === 'mode') {
      currentModeId = String(m.params.value)
      emitUpdate(sid, { sessionUpdate: 'current_mode_update', currentModeId })
    }
    respond({ configOptions: configOptions() })
    return
  }

  if (m.method === 'session/set_model') {
    currentModel = String(m.params?.modelId ?? currentModel)
    respond({})
    return
  }

  if (m.method === 'session/prompt') {
    const sid = m.params?.sessionId ?? 'acp-fixture-ses-1'
    const blocks = Array.isArray(m.params?.prompt) ? m.params.prompt : []
    const text = blocks.filter((b) => b?.type === 'text').map((b) => String(b.text ?? '')).join('\n')
    const images = blocks.filter((b) => b?.type === 'image')
    logWire('prompt_blocks', { sid, text, imageCount: images.length, blocks })

    const pushDynamicCommands = () => {
      emitUpdate(sid, {
        sessionUpdate: 'available_commands_update',
        availableCommands: [
          ...initialCommands,
          { name: 'acp-dynamic-cmd', description: 'Dynamically pushed ACP command' },
        ],
      })
      emitUpdate(sid, { sessionUpdate: 'current_mode_update', currentModeId: 'plan' })
      currentModeId = 'plan'
    }

    const isDynamicPush = text.includes('DYNAMIC_COMMANDS_PUSH')
    const isSlow = text.includes('SLOW')
    if (isDynamicPush && !isSlow) {
      pushDynamicCommands()
    }

    const sendTurn = () => {
      if (isDynamicPush && isSlow) {
        pushDynamicCommands()
      }
      emitUpdate(sid, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `[acp:mode=${currentModeId}:imgs=${images.length}:imgCap=${supportsImage}] echo:${text}` },
      })
      respond({ stopReason: 'end_turn' })
    }

    if (isSlow) {
      waitSlowGate().then(sendTurn)
      return
    }
    sendTurn()
    return
  }

  if (m.method === 'session/cancel') return
  out({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `method not found: ${m.method}` } })
})

setTimeout(() => {}, 60_000).unref()
process.on('SIGTERM', () => process.exit(0))
rl.on('close', () => process.exit(0))
