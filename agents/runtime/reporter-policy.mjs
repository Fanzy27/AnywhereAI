// Restricted runtime enforcement for the built-in periodic report worker bot (简报Bot).
// The reporter bot reads sessions/sources via its restricted `mcp__anywhere__*` tools, inspects the Vault via native
// read tools, and may ONLY write Markdown files inside the local Vault directory (no shell/exec/browser/subagent, no
// writes outside Vault). Enforced via `policy-core.mjs` + Vault realpath write validation.
// Keep `REPORTER_MCP_TOOLS` in sync with core's `REPORTER_BOT_TOOLS` (`server/core/src/reports/runner.ts`).
import { realpathSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import {
  NATIVE_FILE_TOOLS,
  NATIVE_READ_TOOLS,
  NATIVE_WRITE_TOOLS,
  attachGlobalToolRestriction,
  attachPromptAssemblyFilter,
  registerSessionLlmToolFilter,
  syncContractSection,
} from './policy-core.mjs'

export const REPORTER_MCP_TOOL = 'mcp__anywhere__report_deliver'

export const REPORTER_MCP_TOOLS = new Set([
  'mcp__anywhere__chief_board',
  'mcp__anywhere__agent_list',
  'mcp__anywhere__session_list',
  'mcp__anywhere__session_outline',
  'mcp__anywhere__session_read',
  'mcp__anywhere__session_grep',
  'mcp__anywhere__sources_list',
  'mcp__anywhere__source_query',
  'mcp__anywhere__source_windows_list',
  'mcp__anywhere__source_window_get',
  'mcp__anywhere__candidates_pending',
  'mcp__anywhere__reminder',
  'mcp__anywhere__report_deliver',
])

export const REPORTER_NATIVE_READ_TOOLS = NATIVE_READ_TOOLS
export const REPORTER_NATIVE_WRITE_TOOLS = NATIVE_WRITE_TOOLS
export const REPORTER_NATIVE_TOOLS = NATIVE_FILE_TOOLS

export const REPORTER_DENY_REASON =
  '简报Bot 仅允许使用原生文档读写工具（限 Vault 目录）与已授权的只读查询/report_deliver 工具，不能执行终端命令、操控浏览器或派发其他 Agent。'

export const REPORTER_VAULT_ONLY_REASON =
  '简报Bot 只能修改文档库（Vault）目录内的 Markdown 文档，禁止写入 Vault 之外的任意路径。'

export function isReporterToolAllowed(name) {
  if (typeof name !== 'string' || name === '') return false
  if (REPORTER_NATIVE_TOOLS.has(name)) return true
  if (REPORTER_MCP_TOOLS.has(name)) return true
  return false
}

/** Resolve canonical real path even when the target file (or nested new folders) does not exist yet. */
function canonicalPath(p) {
  const abs = resolve(p)
  let cur = abs
  const suffix = []
  for (;;) {
    try {
      const real = realpathSync(cur)
      return suffix.length === 0 ? real : resolve(real, ...suffix.reverse())
    } catch {
      const parent = dirname(cur)
      if (parent === cur) return abs
      suffix.push(cur.slice(parent.length).replace(/^[\\/]+/, ''))
      cur = parent
    }
  }
}

/** Return true iff `candidate` resolves strictly inside (or equal to) `vaultRoot`. */
export function isPathInsideVault(candidate, vaultRoot, baseDir) {
  if (typeof vaultRoot !== 'string' || vaultRoot.trim() === '') return false
  if (typeof candidate !== 'string' || candidate.trim() === '') return false
  const realVault = canonicalPath(vaultRoot)
  const resolvedCandidate = isAbsolute(candidate) ? resolve(candidate) : resolve(baseDir || realVault, candidate)
  const realCandidate = canonicalPath(resolvedCandidate)
  if (realCandidate === realVault) return true
  const rel = relative(realVault, realCandidate)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) && realCandidate.startsWith(realVault + sep)
}

/** Extract all file paths targeted by a native write/edit/apply_patch tool invocation. */
export function extractWriteTargetPaths(toolName, rawArgs) {
  const paths = []
  if (rawArgs === null || rawArgs === undefined) return paths
  let args = rawArgs
  if (typeof args === 'string') {
    if (toolName === 'apply_patch') {
      return extractApplyPatchPaths(args)
    }
    try { args = JSON.parse(args) } catch { return paths }
  }
  if (typeof args !== 'object' || Array.isArray(args)) return paths

  for (const key of ['path', 'file_path', 'filePath', 'target_file', 'targetFile', 'filename', 'file', 'TargetFile', 'Path']) {
    if (typeof args[key] === 'string' && args[key].trim() !== '') paths.push(args[key].trim())
  }
  if (typeof args.patch === 'string') paths.push(...extractApplyPatchPaths(args.patch))
  if (typeof args.input === 'string' && toolName === 'apply_patch') paths.push(...extractApplyPatchPaths(args.input))
  if (Array.isArray(args.edits)) {
    for (const e of args.edits) {
      if (e && typeof e === 'object') {
        for (const key of ['path', 'file_path', 'filePath']) {
          if (typeof e[key] === 'string' && e[key].trim() !== '') paths.push(e[key].trim())
        }
      }
    }
  }
  return [...new Set(paths)]
}

function extractApplyPatchPaths(patchText) {
  const out = []
  const re = /^\*\*\*\s+(?:Add|Update|Delete)\s+File:\s*(.+)$|^\*\*\*\s+Move to:\s*(.+)$/gm
  let m
  while ((m = re.exec(patchText)) !== null) {
    const p = (m[1] ?? m[2] ?? '').trim()
    if (p !== '') out.push(p)
  }
  return out
}

/** Validate that a native write tool invocation targets at least one path and every path stays inside `vault`. */
export function validateVaultWriteCall(toolName, rawArgs, vaultRoot, baseDir) {
  if (typeof vaultRoot !== 'string' || vaultRoot.trim() === '') return { ok: false, reason: REPORTER_VAULT_ONLY_REASON }
  const targets = extractWriteTargetPaths(toolName, rawArgs)
  if (targets.length === 0) return { ok: false, reason: REPORTER_VAULT_ONLY_REASON }
  for (const target of targets) {
    if (!isPathInsideVault(target, vaultRoot, baseDir)) {
      return { ok: false, reason: `${REPORTER_VAULT_ONLY_REASON}（拦截路径：${target}）` }
    }
  }
  return { ok: true, targets }
}

const guardedAgents = new WeakSet()

/**
 * Lock one reporter bot agent scope to native read + Vault-only write + its granted `mcp__anywhere__*` tools.
 * Idempotent per agent instance so repeated `open`/`bind`/`refresh` passes never stack listeners or prompt sections.
 */
export function enforceReporterPolicy({ agent, rootTools, setSandboxMode, vault, contractText } = {}) {
  if (!agent || !agent.ctx) {
    return { alreadyApplied: false, allowedGlobal: [], deniedGlobal: [], sandboxConfigured: false, guarded: false, promptOverridden: false }
  }
  registerSessionLlmToolFilter(agent, isReporterToolAllowed, 'anywhere: reporter llm tool filter')
  if (guardedAgents.has(agent)) {
    const promptOverridden = syncContractSection(agent, contractText, 'anywhere: reporter platform contract')
    return { alreadyApplied: true, allowedGlobal: [], deniedGlobal: [], sandboxConfigured: true, guarded: true, promptOverridden }
  }
  guardedAgents.add(agent)

  const { allowedGlobal, deniedGlobal } = attachGlobalToolRestriction(agent, {
    rootTools,
    isGlobalAllowed: (name) => REPORTER_NATIVE_TOOLS.has(name),
  })
  attachPromptAssemblyFilter(agent, { isToolAllowed: isReporterToolAllowed })

  let sandboxConfigured = false
  if (typeof setSandboxMode === 'function' && agent.session) {
    setSandboxMode(agent.session, 'workspace-write')
    sandboxConfigured = true
  }

  let guarded = false
  if (typeof agent.ctx.on === 'function') {
    agent.ctx.on('tools/pre-execute', async (exec, next) => {
      const name = exec?.name
      if (!isReporterToolAllowed(name)) {
        return { kind: 'deny', reason: REPORTER_DENY_REASON }
      }
      if (REPORTER_NATIVE_WRITE_TOOLS.has(name)) {
        const rawArgs = exec?.input ?? exec?.args ?? exec?.arguments ?? exec?.params
        const baseDir = exec?.cwd ?? agent?.session?.cwd ?? vault
        const check = validateVaultWriteCall(name, rawArgs, vault, baseDir)
        if (!check.ok) {
          return { kind: 'deny', reason: check.reason }
        }
      }
      return next()
    })
    guarded = true
  }

  const promptOverridden = syncContractSection(agent, contractText, 'anywhere: reporter platform contract')
  return { alreadyApplied: false, allowedGlobal, deniedGlobal, sandboxConfigured, guarded, promptOverridden }
}
