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

export const MONITOR_MCP_TOOL = 'mcp__anywhere__source_window_get'

/**
 * The platform MCP tools the monitor bot may be granted. `source_windows_list` and the widened `source_query`
 * (multi-source + cursor paging) are its "full information" read surface: a window is the delivery boundary, not
 * the access boundary. Only these names pass the pre-execute guard; core's per-agent tool policy is the same list.
 */
export const MONITOR_MCP_TOOLS = new Set([
  'mcp__anywhere__source_window_get',
  'mcp__anywhere__source_query',
  'mcp__anywhere__source_windows_list',
  'mcp__anywhere__candidate_write',
  'mcp__anywhere__window_skip',
  'mcp__anywhere__notify_anywhere',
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

/**
 * Lock one monitor bot agent scope to strict native read-only + its granted `mcp__anywhere__*` tools.
 * Idempotent per agent instance so repeated `open`/`bind`/`refresh` passes never stack listeners or prompt sections.
 */
export function enforceMonitorReadOnly({ agent, rootTools, setSandboxMode, contractText } = {}) {
  if (!agent || !agent.ctx) {
    return { alreadyApplied: false, allowedGlobal: [], deniedGlobal: [], sandboxReadOnly: false, guarded: false, promptOverridden: false }
  }
  if (guardedAgents.has(agent)) {
    return { alreadyApplied: true, allowedGlobal: [], deniedGlobal: [], sandboxReadOnly: true, guarded: true, promptOverridden: Boolean(contractText) }
  }
  guardedAgents.add(agent)

  const allowedGlobal = []
  const deniedGlobal = []
  const scopedTools = typeof agent.ctx.get === 'function' ? agent.ctx.get('tools') : undefined
  const globalSource = rootTools ?? scopedTools
  if (scopedTools && typeof scopedTools.restrict === 'function' && globalSource && typeof globalSource.definitions === 'function') {
    // Global definitions (no scope arg) are the exact `restrictableNames` DSH `tools.restrict()` accepts.
    // The monitor bot's own scoped `mcp__anywhere__*` registrations stay exempt and visible.
    const globalDefs = globalSource.definitions() ?? []
    const globalNames = [...new Set(globalDefs.map((t) => t?.name).filter((n) => typeof n === 'string' && n !== '' && n !== 'run_code'))]
    const allow = globalNames.filter((n) => MONITOR_NATIVE_READ_TOOLS.has(n))
    const deny = globalNames.filter((n) => !MONITOR_NATIVE_READ_TOOLS.has(n))
    if (allow.length > 0) {
      scopedTools.restrict({ allow })
      allowedGlobal.push(...allow)
      deniedGlobal.push(...deny)
    } else if (deny.length > 0) {
      scopedTools.restrict({ deny })
      deniedGlobal.push(...deny)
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
