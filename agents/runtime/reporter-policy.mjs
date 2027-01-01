// Restricted runtime enforcement for the built-in periodic report worker bot (简报Bot).
// The reporter bot reads sessions/sources via its restricted `mcp__anywhere__*` tools, inspects the Vault via native
// read tools, and may ONLY write Markdown files inside the local Vault directory (no shell/exec/browser/subagent, no
// writes outside Vault). Enforced via `policy-core.mjs` + Vault realpath write validation.
// Keep `REPORTER_MCP_TOOLS` in sync with core's `REPORTER_BOT_TOOLS` (`server/core/src/reports/runner.ts`).
import {
  NATIVE_FILE_TOOLS,
  NATIVE_READ_TOOLS,
  NATIVE_WRITE_TOOLS,
  attachGlobalToolRestriction,
  attachPromptAssemblyFilter,
  registerSessionLlmToolFilter,
  syncContractSection,
} from './policy-core.mjs'
import {
  ATTACHMENT_FILE_READ_TOOLS,
  DIRECTORY_SEARCH_READ_TOOLS,
  checkSensitiveHostPath,
  extractNativeToolPaths,
  isAllowedReadAttachmentPath,
  isVaultAncestorOrRoot,
  resolveCandidatePath,
  validateBotVaultReadScope,
  validateBotVaultWriteScope,
  vaultRelativePosix,
} from './path-guard.mjs'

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

/** Return true iff `candidate` resolves strictly inside `vaultRoot` (never `vaultRoot` itself, `sealed/`, or dotfiles). */
export function isPathInsideVault(candidate, vaultRoot, baseDir) {
  if (typeof vaultRoot !== 'string' || vaultRoot.trim() === '') return false
  if (typeof candidate !== 'string' || candidate.trim() === '') return false
  const resolved = resolveCandidatePath(candidate, baseDir || vaultRoot)
  if (!resolved) return false
  const relPosix = vaultRelativePosix(resolved, vaultRoot)
  if (relPosix === null || relPosix === '') return false
  const hostCheck = checkSensitiveHostPath(resolved, { mode: 'read', vaultRoot, rawPath: candidate })
  return hostCheck.ok
}

/** Extract all file paths targeted by a native write/edit/apply_patch tool invocation. */
export function extractWriteTargetPaths(toolName, rawArgs) {
  return extractNativeToolPaths(toolName, rawArgs, 'write')
}

/**
 * Validate that a native write tool invocation targets at least one path and every path stays within the
 * reporter bot's allowed Vault scope (`journal/**` and own `bots/<self>/**`, `.md` only).
 */
export function validateVaultWriteCall(toolName, rawArgs, vaultRoot, baseDir, opts = {}) {
  if (typeof vaultRoot !== 'string' || vaultRoot.trim() === '') return { ok: false, reason: REPORTER_VAULT_ONLY_REASON }
  const targets = extractWriteTargetPaths(toolName, rawArgs)
  if (targets.length === 0) return { ok: false, reason: REPORTER_VAULT_ONLY_REASON }
  const botId = typeof opts?.botId === 'string' && opts.botId.trim() !== '' ? opts.botId.trim() : null
  for (const target of targets) {
    const resolved = resolveCandidatePath(target, baseDir || vaultRoot)
    if (!resolved) return { ok: false, reason: `${REPORTER_VAULT_ONLY_REASON}（拦截路径：${target}）` }
    const hostCheck = checkSensitiveHostPath(resolved, { mode: 'write', vaultRoot, rawPath: target })
    if (!hostCheck.ok) return { ok: false, reason: hostCheck.reason }
    const relPosix = vaultRelativePosix(resolved, vaultRoot)
    if (relPosix === null || relPosix === '') {
      return { ok: false, reason: `${REPORTER_VAULT_ONLY_REASON}（拦截路径：${target}）` }
    }
    const scope = validateBotVaultWriteScope({ relPosix, role: 'reporter', botId })
    if (!scope.ok) return { ok: false, reason: scope.reason }
  }
  return { ok: true, targets }
}

const guardedAgents = new WeakMap()

/**
 * Lock one reporter bot agent scope to Vault-only native read + scoped Vault write + its granted `mcp__anywhere__*` tools.
 * Idempotent per agent instance so repeated `open`/`bind`/`refresh` passes never stack listeners or prompt sections.
 */
export function enforceReporterPolicy({ agent, rootTools, setSandboxMode, setApprovalPolicy, vault, botId = null, contractText, resolveSessionAttachmentAccess, allowedReadFiles, allowedReadDirs } = {}) {
  if (!agent || !agent.ctx) {
    return { alreadyApplied: false, allowedGlobal: [], deniedGlobal: [], sandboxConfigured: false, guarded: false, promptOverridden: false }
  }
  const normalizedVault = typeof vault === 'string' && vault.trim() !== '' ? vault.trim() : null
  const normalizedBotId = typeof botId === 'string' && botId.trim() !== '' ? botId.trim() : (typeof agent.id === 'string' && agent.id.trim() !== '' ? agent.id.trim() : null)
  registerSessionLlmToolFilter(agent, isReporterToolAllowed, 'anywhere: reporter llm tool filter')
  const existing = guardedAgents.get(agent)
  if (existing) {
    if (normalizedVault) existing.vault = normalizedVault
    if (normalizedBotId) existing.botId = normalizedBotId
    if (typeof resolveSessionAttachmentAccess === 'function') existing.resolveSessionAttachmentAccess = resolveSessionAttachmentAccess
    if (allowedReadFiles !== undefined) existing.allowedReadFiles = allowedReadFiles
    if (allowedReadDirs !== undefined) existing.allowedReadDirs = allowedReadDirs
    if (typeof setApprovalPolicy === 'function' && existing.approvalPolicy !== 'never') {
      setApprovalPolicy(agent, 'never')
      existing.approvalPolicy = 'never'
    }
    const promptOverridden = syncContractSection(agent, contractText, 'anywhere: reporter platform contract')
    return { alreadyApplied: true, allowedGlobal: [], deniedGlobal: [], sandboxConfigured: true, guarded: true, promptOverridden }
  }
  const state = {
    vault: normalizedVault,
    botId: normalizedBotId,
    approvalPolicy: null,
    resolveSessionAttachmentAccess: typeof resolveSessionAttachmentAccess === 'function' ? resolveSessionAttachmentAccess : undefined,
    allowedReadFiles,
    allowedReadDirs,
  }
  guardedAgents.set(agent, state)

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
  if (typeof setApprovalPolicy === 'function') {
    setApprovalPolicy(agent, 'never')
    state.approvalPolicy = 'never'
  }

  let guarded = false
  if (typeof agent.ctx.on === 'function') {
    agent.ctx.on('tools/pre-execute', async (exec, next) => {
      const name = exec?.name
      if (!isReporterToolAllowed(name)) {
        return { kind: 'deny', reason: REPORTER_DENY_REASON }
      }
      const rawArgs = exec?.input ?? exec?.args ?? exec?.arguments ?? exec?.params
      const baseDir = exec?.cwd ?? agent?.session?.cwd ?? state.vault ?? process.cwd()
      if (REPORTER_NATIVE_READ_TOOLS.has(name)) {
        const isDirSearch = DIRECTORY_SEARCH_READ_TOOLS.has(String(name ?? '').toLowerCase())
        const extracted = extractNativeToolPaths(name, rawArgs, 'read')
        const targets = isDirSearch && extracted.length === 0 ? [baseDir] : extracted
        const allowAttachmentRead = ATTACHMENT_FILE_READ_TOOLS.has(name)
        const dyn = allowAttachmentRead && typeof state.resolveSessionAttachmentAccess === 'function'
          ? (state.resolveSessionAttachmentAccess(agent) ?? {})
          : {}
        const attachmentAccess = allowAttachmentRead
          ? {
              allowedReadFiles: [
                ...(state.allowedReadFiles ? state.allowedReadFiles : []),
                ...(dyn.allowedReadFiles ? dyn.allowedReadFiles : []),
              ],
              allowedReadDirs: [
                ...(state.allowedReadDirs ? state.allowedReadDirs : []),
                ...(dyn.allowedReadDirs ? dyn.allowedReadDirs : []),
              ],
            }
          : undefined
        for (const t of targets) {
          const resolved = resolveCandidatePath(t, baseDir)
          const isSessionAttachmentRead =
            allowAttachmentRead
            && isAllowedReadAttachmentPath(resolved, {
              mode: 'read',
              rawPath: t,
              ...attachmentAccess,
            })
          const hostCheck = checkSensitiveHostPath(resolved, {
            mode: 'read',
            vaultRoot: state.vault,
            rawPath: t,
            ...(isSessionAttachmentRead ? attachmentAccess : {}),
          })
          if (!hostCheck.ok) return { kind: 'deny', reason: hostCheck.reason }
          if (isDirSearch && state.vault && isVaultAncestorOrRoot(resolved, state.vault)) {
            return {
              kind: 'deny',
              reason: '简报Bot 禁止在 Vault 根目录或其上级目录执行递归目录检索（请指定具体子目录）。',
            }
          }
          const vaultRel = state.vault ? vaultRelativePosix(resolved, state.vault) : null
          if (state.vault && vaultRel === null && !isSessionAttachmentRead) {
            return { kind: 'deny', reason: `简报Bot 仅允许读取 Vault 文档库内的公开文档，禁止读取越界路径（${t}）。` }
          }
          if (vaultRel !== null) {
            const readScope = validateBotVaultReadScope({
              relPosix: vaultRel,
              role: 'reporter',
              botId: state.botId,
              isDirectorySearch: isDirSearch,
            })
            if (!readScope.ok) return { kind: 'deny', reason: readScope.reason }
          }
        }
      } else if (REPORTER_NATIVE_WRITE_TOOLS.has(name)) {
        const check = validateVaultWriteCall(name, rawArgs, state.vault, baseDir, { botId: state.botId })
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
