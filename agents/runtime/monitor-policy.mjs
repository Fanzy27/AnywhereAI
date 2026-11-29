// Read-only runtime enforcement for the built-in monitor bot (监控员).
// The monitor bot inspects the local Markdown Vault using the exact same native read/search tools as the Super Agent
// (`read`, `glob`, `grep`, etc.), while being strictly unable to mutate files, execute commands, or call non-granted tools.
// Three independent layers are enforced on the monitor bot's DSH agent scope:
//   1) `tools.restrict({ allow })`: hides every mutating/exec global tool from the model's visible tool declarations
//      while leaving the monitor bot's own scoped `mcp__anywhere__*` tools intact;
//   2) `setSandboxMode(session, 'read-only')`: pins the DSH session sandbox policy to read-only;
//   3) `tools/pre-execute`: hard-denies any tool call outside the native read allowlist and `MONITOR_MCP_TOOLS`.
// Keep MONITOR_MCP_TOOLS in sync with the core's `MONITOR_BOT_TOOLS` (worker.ts) and the monitor contract in
// `platform-prompt.mjs` / `ops/provision-monitor.mjs` whenever the monitor surface changes.

import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

export const MONITOR_MCP_TOOL = 'mcp__anywhere__source_window_get'

/**
 * The platform MCP tools the monitor bot may be granted:
 * - Source/window read & candidate submission: `source_window_get`, `source_query`, `source_windows_list`,
 *   `candidate_write`, `window_skip`, `notify_anywhere`;
 * - Read-only progressive session/project drilldown (strictly no `chief_board`, `agent_list`, `agent_ask`, or
 *   any mutating/dispatch tool): `project_board`, `project_sessions`, `agent_sessions`, `agent_digest`,
 *   `session_outline`, `session_read`, `session_grep`.
 * Only these 13 names pass the pre-execute guard; core's per-agent tool policy (`MONITOR_BOT_TOOLS`) is the same list.
 */
export const MONITOR_MCP_TOOLS = new Set([
  'mcp__anywhere__source_window_get',
  'mcp__anywhere__source_query',
  'mcp__anywhere__source_windows_list',
  'mcp__anywhere__candidate_write',
  'mcp__anywhere__window_skip',
  'mcp__anywhere__notify_anywhere',
  'mcp__anywhere__project_board',
  'mcp__anywhere__project_sessions',
  'mcp__anywhere__agent_sessions',
  'mcp__anywhere__agent_digest',
  'mcp__anywhere__session_outline',
  'mcp__anywhere__session_read',
  'mcp__anywhere__session_grep',
])

/** Native DSH read/search tools the monitor bot may use to inspect the local Vault. */
export const MONITOR_NATIVE_READ_TOOLS = new Set([
  'read',
  'read_image',
  'glob',
  'grep',
  'ls',
  'list',
  'find',
  'search',
  'read_file',
  'view_file',
])

export const MONITOR_DENY_REASON =
  '监控员仅允许使用原生只读文件工具（read / glob / grep）查阅文档库，不能直接修改文件或执行命令；请通过 mcp__anywhere__candidate_write 提交候选。'

/** Whether a tool name is permitted for the read-only monitor bot. */
export function isMonitorToolAllowed(name) {
  if (typeof name !== 'string' || name === '') return false
  if (MONITOR_NATIVE_READ_TOOLS.has(name)) return true
  if (MONITOR_MCP_TOOLS.has(name)) return true
  return false
}

const guardedAgents = new WeakSet()
const rootLlmFilters = new WeakMap()

let markAgentLoopRequestFn
let markAgentLoopRequestPromise
function ensureMarkAgentLoopRequest() {
  if (typeof markAgentLoopRequestFn === 'function') return Promise.resolve(markAgentLoopRequestFn)
  if (markAgentLoopRequestPromise) return markAgentLoopRequestPromise

  const candidates = [
    import.meta.url,
    process.env.AA_DSH_INSTALL_ANCHOR,
    new URL('../../desktop/runtime/package.json', import.meta.url),
  ]
  for (const anchor of candidates) {
    if (!anchor) continue
    try {
      if (typeof anchor === 'string' && !anchor.startsWith('file:') && !existsSync(anchor)) continue
      const req = createRequire(anchor)
      const mod = req('@deepseek-ai/dsh-llm')
      if (typeof mod?.markAgentLoopRequest === 'function') {
        markAgentLoopRequestFn = mod.markAgentLoopRequest
        markAgentLoopRequestPromise = Promise.resolve(markAgentLoopRequestFn)
        return markAgentLoopRequestPromise
      }
    } catch {
      // Try next anchor or async ESM fallback.
    }
  }

  markAgentLoopRequestPromise = (async () => {
    for (const anchor of candidates) {
      if (!anchor) continue
      try {
        if (anchor === import.meta.url) {
          const mod = await import('@deepseek-ai/dsh-llm')
          if (typeof mod?.markAgentLoopRequest === 'function') {
            markAgentLoopRequestFn = mod.markAgentLoopRequest
            return markAgentLoopRequestFn
          }
        } else {
          if (typeof anchor === 'string' && !anchor.startsWith('file:') && !existsSync(anchor)) continue
          const req = createRequire(anchor)
          const resolved = req.resolve('@deepseek-ai/dsh-llm')
          const mod = await import(pathToFileURL(resolved).href)
          if (typeof mod?.markAgentLoopRequest === 'function') {
            markAgentLoopRequestFn = mod.markAgentLoopRequest
            return markAgentLoopRequestFn
          }
        }
      } catch {
        // Try next candidate.
      }
    }
    return undefined
  })()
  return markAgentLoopRequestPromise
}

function registerSessionLlmToolFilter(agent, predicate) {
  const rootCtx = agent?.ctx?.root ?? agent?.ctx
  if (!rootCtx || typeof rootCtx.on !== 'function') return
  ensureMarkAgentLoopRequest()

  let sessionMap = rootLlmFilters.get(rootCtx)
  if (!sessionMap) {
    sessionMap = new Map()
    rootLlmFilters.set(rootCtx, sessionMap)
    rootCtx.on('llm/stream', (options, next) => {
      const sid = options?.sessionId
      const check = typeof sid === 'string' && sid !== '' ? sessionMap.get(sid) : undefined
      if (!check || !Array.isArray(options?.tools)) return next()
      const filtered = options.tools.filter((tool) => {
        const name = tool?.name ?? tool?.function?.name
        return check(name)
      })
      if (filtered.length === options.tools.length) return next()
      const llm = (typeof rootCtx.get === 'function' ? rootCtx.get('llm') : undefined) ?? rootCtx.llm
      if (llm && typeof llm.stream === 'function') {
        const nextOpts = { ...options, tools: filtered }
        if (typeof markAgentLoopRequestFn === 'function') {
          markAgentLoopRequestFn(nextOpts)
          return llm.stream(nextOpts)
        }
        return (async function* () {
          const mark = await ensureMarkAgentLoopRequest()
          if (typeof mark === 'function') mark(nextOpts)
          const stream = llm.stream(nextOpts)
          if (stream && typeof stream[Symbol.asyncIterator] === 'function') {
            yield* stream
          } else {
            await stream
          }
        })()
      }
      return next()
    })
  }

  const keys = []
  const sessionId = agent?.session?.id
  if (typeof sessionId === 'string' && sessionId !== '') keys.push(sessionId)
  if (typeof agent?.id === 'string' && agent.id !== '' && !keys.includes(agent.id)) keys.push(agent.id)
  const addedKeys = keys.filter((k) => sessionMap.get(k) !== predicate)
  for (const k of addedKeys) sessionMap.set(k, predicate)
  if (addedKeys.length > 0 && typeof agent?.ctx?.effect === 'function') {
    agent.ctx.effect(() => () => {
      for (const k of addedKeys) {
        if (sessionMap.get(k) === predicate) sessionMap.delete(k)
      }
    }, 'anywhere: monitor llm tool filter')
  }
}

function resolveRestrictableToolNames(agent, scopedTools, globalSource) {
  const view = typeof scopedTools?.view === 'function' ? scopedTools.view(agent) : undefined
  if (view && view.restrictableNames && typeof view.restrictableNames[Symbol.iterator] === 'function') {
    return [...view.restrictableNames].filter((n) => typeof n === 'string' && n !== '' && n !== 'run_code')
  }
  const scopedDefs = typeof scopedTools?.definitions === 'function' ? (scopedTools.definitions(agent) ?? []) : []
  const fallbackDefs =
    scopedDefs.length > 0
      ? scopedDefs
      : (globalSource && globalSource !== scopedTools && typeof globalSource.definitions === 'function'
          ? (globalSource.definitions() ?? [])
          : [])
  return [...new Set(fallbackDefs.map((t) => t?.name).filter((n) => typeof n === 'string' && n !== '' && n !== 'run_code'))]
}

/**
 * Lock one monitor bot agent scope to strict native read-only + its granted `mcp__anywhere__*` tools.
 * Idempotent per agent instance so repeated `open`/`bind`/`refresh` passes never stack listeners or prompt sections.
 */
export function enforceMonitorReadOnly({ agent, rootTools, setSandboxMode, contractText } = {}) {
  if (!agent || !agent.ctx) {
    return { alreadyApplied: false, allowedGlobal: [], deniedGlobal: [], sandboxReadOnly: false, guarded: false, promptOverridden: false }
  }
  registerSessionLlmToolFilter(agent, isMonitorToolAllowed)
  if (guardedAgents.has(agent)) {
    return { alreadyApplied: true, allowedGlobal: [], deniedGlobal: [], sandboxReadOnly: true, guarded: true, promptOverridden: Boolean(contractText) }
  }
  guardedAgents.add(agent)

  const allowedGlobal = []
  const deniedGlobal = []
  const scopedTools = typeof agent.ctx.get === 'function' ? agent.ctx.get('tools') : undefined
  const globalSource = rootTools ?? scopedTools
  if (scopedTools && typeof scopedTools.restrict === 'function') {
    let restrictDisposer
    let lastKey = ''
    const applyRestriction = (recordInitial) => {
      const candidateNames = resolveRestrictableToolNames(agent, scopedTools, globalSource)
      const allow = candidateNames.filter((n) => MONITOR_NATIVE_READ_TOOLS.has(n)).sort()
      const deny = candidateNames.filter((n) => !MONITOR_NATIVE_READ_TOOLS.has(n)).sort()
      const key = allow.length > 0 ? `allow:${allow.join(',')}` : deny.length > 0 ? `deny:${deny.join(',')}` : ''
      if (key === '' || key === lastKey) return
      lastKey = key
      if (typeof restrictDisposer === 'function') {
        try { restrictDisposer() } catch { /* ignore */ }
        restrictDisposer = undefined
      }
      if (allow.length > 0) {
        restrictDisposer = scopedTools.restrict({ allow })
        if (recordInitial) {
          allowedGlobal.push(...allow)
          deniedGlobal.push(...deny)
        }
      } else if (deny.length > 0) {
        restrictDisposer = scopedTools.restrict({ deny })
        if (recordInitial) {
          deniedGlobal.push(...deny)
        }
      }
    }
    applyRestriction(true)
    if (typeof agent.ctx.on === 'function') {
      agent.ctx.on('tools/change', () => applyRestriction(false))
    }
  }

  let sandboxReadOnly = false
  if (typeof setSandboxMode === 'function' && agent.session) {
    setSandboxMode(agent.session, 'read-only')
    sandboxReadOnly = true
  }

  let guarded = false
  if (typeof agent.ctx.on === 'function') {
    agent.ctx.on('tools/pre-execute', async (exec, next) => {
      if (isMonitorToolAllowed(exec?.name)) return next()
      return { kind: 'deny', reason: MONITOR_DENY_REASON }
    })
    guarded = true
  }

  let promptOverridden = false
  if (typeof contractText === 'string' && contractText !== '' && agent.ctx.systemPrompt && typeof agent.ctx.systemPrompt.section === 'function') {
    const reg = () => agent.ctx.systemPrompt.section({
      name: 'anywhere-platform-contract',
      order: 640,
      interpolate: false,
      text: contractText,
    })
    if (typeof agent.ctx.effect === 'function') agent.ctx.effect(reg, 'anywhere: monitor platform contract')
    else reg()
    promptOverridden = true
  }

  return { alreadyApplied: false, allowedGlobal, deniedGlobal, sandboxReadOnly, guarded, promptOverridden }
}
