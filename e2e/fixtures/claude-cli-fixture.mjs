#!/usr/bin/env node
/**
 * Opaque-box external Claude Code CLI wire-protocol test double (`stream-json` stdio).
 * Speaks real Claude Code CLI flags (`--version`, `--print`, `--permission-mode`, `--resume`, `--model`, `--effort`,
 * `--input-format stream-json`, `--output-format stream-json`) and control protocol (`list_models`, `supported_commands`,
 * `set_permission_mode`, `set_model`, `interrupt`, `can_use_tool`), plus filesystem `.claude/{commands,skills}` discovery.
 */
import { createInterface } from 'node:readline'
import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
if (args.includes('--version')) {
  process.stdout.write('2.1.112 (Claude Code Fixture)\n')
  process.exit(0)
}

const LOG = process.env.AA_CLAUDE_FIXTURE_LOG
const logWire = (type, payload) => {
  if (!LOG) return
  try {
    appendFileSync(LOG, `${JSON.stringify({ ts: Date.now(), type, payload })}\n`)
  } catch { /* ignore */ }
}

const argVal = (flag) => {
  const i = args.indexOf(flag)
  return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined
}

const resume = argVal('--resume')
const sessionId = resume ? `${resume}-r` : 'claude-fixture-ses-1'
let permissionMode = argVal('--permission-mode') ?? 'default'
let currentModel = argVal('--model') ?? 'claude-opus-5.5'
let currentEffort = argVal('--effort') ?? 'high'

const out = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`)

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

function scanClaudeCommandsDir(dir) {
  const cmds = []
  if (!dir || !existsSync(dir)) return cmds
  try {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.isFile() && ent.name.endsWith('.md')) {
        const name = ent.name.slice(0, -3)
        let description = `Custom command /${name}`
        try {
          const raw = readFileSync(join(dir, ent.name), 'utf8')
          const m = raw.match(/^description:\s*(.+)$/m)
          if (m) description = m[1].trim()
        } catch { /* ignore */ }
        cmds.push({ name, description, source: 'custom' })
      }
    }
  } catch { /* ignore */ }
  return cmds
}

function scanClaudeSkillsDir(dir) {
  const skills = []
  if (!dir || !existsSync(dir)) return skills
  try {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue
      const skillFile = join(dir, ent.name, 'SKILL.md')
      if (!existsSync(skillFile)) continue
      let description = `Skill /${ent.name}`
      try {
        const raw = readFileSync(skillFile, 'utf8')
        const m = raw.match(/^description:\s*(.+)$/m)
        if (m) description = m[1].trim()
      } catch { /* ignore */ }
      skills.push({ name: ent.name, description, source: 'skill' })
    }
  } catch { /* ignore */ }
  return skills
}

function discoverCatalog() {
  const configDir = process.env.CLAUDE_CONFIG_DIR || join(process.env.HOME || '', '.claude')
  const cwd = process.cwd()
  const nativeCommands = [
    { name: 'plan', description: 'Toggle Claude plan permission mode', source: 'native' },
    { name: 'compact', description: 'Compact conversation context', source: 'native' },
    { name: 'clear', description: 'Clear conversation context', source: 'native' },
    { name: 'cost', description: 'Show token and cost usage', source: 'native' },
    { name: 'review', description: 'Review current changes', source: 'native' },
  ]
  const userCmds = scanClaudeCommandsDir(join(configDir, 'commands')).map((c) => ({ ...c, scope: 'user' }))
  const projCmds = scanClaudeCommandsDir(join(cwd, '.claude', 'commands')).map((c) => ({ ...c, scope: 'project' }))
  const userSkills = scanClaudeSkillsDir(join(configDir, 'skills')).map((s) => ({ ...s, scope: 'user' }))
  const projSkills = scanClaudeSkillsDir(join(cwd, '.claude', 'skills')).map((s) => ({ ...s, scope: 'project' }))
  const all = [...nativeCommands, ...userCmds, ...projCmds, ...userSkills, ...projSkills]
  return {
    slash_commands: all.map((c) => c.name),
    skills: [...userSkills, ...projSkills].map((s) => s.name),
    commands: all,
  }
}

logWire('spawn', { args, cwd: process.cwd(), permissionMode, currentModel, currentEffort })

const rl = createInterface({ input: process.stdin })
let awaiting = null
let initSent = false

const emitInit = () => {
  const cat = discoverCatalog()
  out({
    type: 'system',
    subtype: 'init',
    session_id: sessionId,
    model: currentModel,
    permissionMode,
    slash_commands: cat.slash_commands,
    skills: cat.skills,
    commands: cat.commands,
  })
  initSent = true
}

const finish = (resultText = 'done') => {
  out({
    type: 'result',
    subtype: 'success',
    is_error: false,
    num_turns: 1,
    result: resultText,
    usage: { input_tokens: 12, output_tokens: 8 },
  })
}

rl.on('line', (line) => {
  let m
  try {
    m = JSON.parse(line)
  } catch {
    return
  }
  logWire('stdin', m)

  if (m.type === 'control_request') {
    const req = m.request ?? {}
    const sub = req.subtype
    if (sub === 'list_models') {
      out({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: m.request_id,
          response: {
            models: [
              { value: 'default', resolvedModel: 'claude-opus-5.5', displayName: 'Default (recommended)', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'max'] },
              { value: 'opus', resolvedModel: 'claude-opus-5.5', displayName: 'Opus 5.5', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'max'] },
              { value: 'sonnet', resolvedModel: 'claude-sonnet-5.5', displayName: 'Sonnet 5.5', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'] },
            ],
          },
        },
      })
      return
    }
    if (sub === 'supported_commands') {
      const cat = discoverCatalog()
      out({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: m.request_id,
          response: {
            commands: cat.commands,
            slash_commands: cat.slash_commands,
            skills: cat.skills,
            permissionMode,
          },
        },
      })
      return
    }
    if (sub === 'set_permission_mode') {
      permissionMode = String(req.mode ?? 'default')
      logWire('permission_mode_changed', { permissionMode })
      out({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: m.request_id,
          response: { mode: permissionMode },
        },
      })
      return
    }
    if (sub === 'set_model') {
      currentModel = String(req.model ?? currentModel)
      out({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: m.request_id,
          response: { model: currentModel },
        },
      })
      return
    }
    if (sub === 'interrupt') {
      out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'interrupted' })
      return
    }
    out({
      type: 'control_response',
      response: { subtype: 'error', request_id: m.request_id, error: `unsupported control subtype: ${String(sub)}` },
    })
    return
  }

  if (m.type === 'user') {
    const blocks = Array.isArray(m.message?.content) ? m.message.content : []
    const text = blocks.map((b) => (b?.type === 'text' ? String(b.text ?? '') : '')).join('\n')
    const images = blocks.filter((b) => b?.type === 'image')
    logWire('user_turn', { text, imageCount: images.length, permissionMode, blocks })

    if (!initSent) emitInit()
    else {
      const cat = discoverCatalog()
      out({ type: 'system', subtype: 'init', session_id: sessionId, model: currentModel, permissionMode, slash_commands: cat.slash_commands, skills: cat.skills })
    }

    const trimmed = text.trim()
    if (trimmed === '/compact') {
      out({ type: 'system', subtype: 'status', status: 'compacting' })
      out({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 1200 } })
      out({ type: 'assistant', message: { content: [{ type: 'text', text: 'Compacted Claude context.' }], usage: { input_tokens: 4, output_tokens: 5 } } })
      finish('compacted')
      return
    }

    if (trimmed === '/plan') {
      permissionMode = permissionMode === 'plan' ? 'default' : 'plan'
      logWire('slash_plan', { permissionMode })
      out({ type: 'assistant', message: { content: [{ type: 'text', text: `Claude permissionMode=${permissionMode}` }], usage: { input_tokens: 4, output_tokens: 5 } } })
      finish('plan_toggled')
      return
    }

    if (trimmed.includes('DYNAMIC_COMMANDS_PUSH')) {
      const cat = discoverCatalog()
      out({
        type: 'system',
        subtype: 'init',
        session_id: sessionId,
        model: currentModel,
        permissionMode,
        slash_commands: [...cat.slash_commands, 'live-pushed-cmd'],
        skills: [...cat.skills, 'live-pushed-skill'],
      })
    }

    if (text.includes('NEEDTOOL')) {
      out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_claude_1', name: 'Bash', input: { command: 'echo check' } }] } })
      awaiting = 'toolu_claude_1'
      out({ type: 'control_request', request_id: 'req-claude-1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'echo check' }, tool_use_id: 'toolu_claude_1' } })
      return
    }

    if (text.includes('NEEDQUESTION')) {
      const input = { questions: [{ question: 'Pick mode', header: 'Mode', options: [{ label: 'Alpha', description: 'A' }, { label: 'Beta', description: 'B' }], multiSelect: false }] }
      awaiting = 'question-tool'
      out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: awaiting, name: 'AskUserQuestion', input }] } })
      out({ type: 'control_request', request_id: 'question-request', request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', tool_use_id: awaiting, input } })
      return
    }

    const summary = `[claude:mode=${permissionMode}:imgs=${images.length}] echo:${text}`
    out({ type: 'assistant', message: { content: [{ type: 'text', text: summary }], usage: { input_tokens: 10, output_tokens: 8 } } })
    if (text.includes('SLOW')) {
      waitSlowGate().then(() => finish('slow_done'))
      return
    }
    finish()
    return
  }

  if (m.type === 'control_response') {
    const r = m.response?.response
    if (r?.behavior === 'allow') {
      out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: awaiting, content: 'ran ok' }] } })
    } else {
      out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: awaiting, content: 'denied', is_error: true }] } })
    }
    finish()
  }
})

rl.on('close', () => process.exit(0))
process.on('SIGTERM', () => process.exit(0))
