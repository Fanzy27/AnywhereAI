// Read-only runtime enforcement for the built-in monitor bot (信息源Bot).
// The monitor bot inspects the local Markdown Vault using native read/search tools (`read`, `glob`, `grep`, etc.),
// while being strictly unable to mutate files, execute commands, or call non-granted tools.
// Four independent layers are enforced on the monitor bot's DSH agent scope via `policy-core.mjs`:
//   1) `tools.restrict({ allow })`: hides every mutating/exec global tool;
//   2) `llm/stream` tool filter: hides DS-Bot team tools and non-granted scoped tools;
//   3) `system-prompt/assemble`: strips DS-Bot's conflicting `bot-identity` & disallowed `tool:*` sections;
//   4) `setSandboxMode(session, 'read-only')` + `tools/pre-execute`: hard-denies any non-granted tool call.
// Keep MONITOR_MCP_TOOLS in sync with core's `MONITOR_BOT_TOOLS` (`server/core/src/extract/worker.ts`).
import {
  NATIVE_READ_TOOLS,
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
  vaultRelativePosix,
} from './path-guard.mjs'

export const MONITOR_MCP_TOOL = 'mcp__anywhere__source_window_get'

/**
 * The 11 canonical platform MCP tools granted to the monitor bot:
 * - Source/window read & candidate submission: `source_window_get`, `source_query`, `source_windows_list`,
 *   `candidate_write`, `window_skip`, `notify_anywhere`;
 * - Read-only progressive session/project drilldown: `project_board`, `session_list`, `session_outline`,
 *   `session_read`, `session_grep`.
 */
export const MONITOR_MCP_TOOLS = new Set([
  'mcp__anywhere__source_window_get',
  'mcp__anywhere__source_query',
  'mcp__anywhere__source_windows_list',
  'mcp__anywhere__candidate_write',
  'mcp__anywhere__window_skip',
  'mcp__anywhere__notify_anywhere',
  'mcp__anywhere__project_board',
  'mcp__anywhere__session_list',
  'mcp__anywhere__session_outline',
  'mcp__anywhere__session_read',
  'mcp__anywhere__session_grep',
])

/** Native DSH read/search tools the monitor bot may use to inspect the local Vault. */
export const MONITOR_NATIVE_READ_TOOLS = NATIVE_READ_TOOLS

export const MONITOR_DENY_REASON =
  '信息源Bot 仅允许使用原生只读文件工具（read / glob / grep）查阅文档库，不能直接修改文件或执行命令；请通过 mcp__anywhere__candidate_write 提交候选。'

/** Whether a tool name is permitted for the read-only monitor bot. */
export function isMonitorToolAllowed(name) {
  if (typeof name !== 'string' || name === '') return false
  if (MONITOR_NATIVE_READ_TOOLS.has(name)) return true
  if (MONITOR_MCP_TOOLS.has(name)) return true
  return false
}

const guardedAgents = new WeakMap()

/**
 * Lock one monitor bot agent scope to strict native read-only (Vault-scoped when `vault` is provided) + its granted `mcp__anywhere__*` tools.
 * Idempotent per agent instance so repeated `open`/`bind`/`refresh` passes never stack listeners or prompt sections.
 */
export function enforceMonitorReadOnly({ agent, rootTools, setSandboxMode, setApprovalPolicy, vault = null, contractText, resolveSessionAttachmentAccess, allowedReadFiles, allowedReadDirs } = {}) {
  if (!agent || !agent.ctx) {
    return { alreadyApplied: false, allowedGlobal: [], deniedGlobal: [], sandboxReadOnly: false, guarded: false, promptOverridden: false }
  }
  const normalizedVault = typeof vault === 'string' && vault.trim() !== '' ? vault.trim() : null
  registerSessionLlmToolFilter(agent, isMonitorToolAllowed, 'anywhere: monitor llm tool filter')
  const existing = guardedAgents.get(agent)
  if (existing) {
    if (normalizedVault) existing.vault = normalizedVault
    if (typeof resolveSessionAttachmentAccess === 'function') existing.resolveSessionAttachmentAccess = resolveSessionAttachmentAccess
    if (allowedReadFiles !== undefined) existing.allowedReadFiles = allowedReadFiles
    if (allowedReadDirs !== undefined) existing.allowedReadDirs = allowedReadDirs
    if (typeof setApprovalPolicy === 'function' && existing.approvalPolicy !== 'never') {
      setApprovalPolicy(agent, 'never')
      existing.approvalPolicy = 'never'
    }
    const promptOverridden = syncContractSection(agent, contractText, 'anywhere: monitor platform contract')
    return { alreadyApplied: true, allowedGlobal: [], deniedGlobal: [], sandboxReadOnly: true, guarded: true, promptOverridden }
  }
  const state = {
    vault: normalizedVault,
    approvalPolicy: null,
    resolveSessionAttachmentAccess: typeof resolveSessionAttachmentAccess === 'function' ? resolveSessionAttachmentAccess : undefined,
    allowedReadFiles,
    allowedReadDirs,
  }
  guardedAgents.set(agent, state)

  const { allowedGlobal, deniedGlobal } = attachGlobalToolRestriction(agent, {
    rootTools,
    isGlobalAllowed: (name) => MONITOR_NATIVE_READ_TOOLS.has(name),
  })
  attachPromptAssemblyFilter(agent, { isToolAllowed: isMonitorToolAllowed })

  let sandboxReadOnly = false
  if (typeof setSandboxMode === 'function' && agent.session) {
    setSandboxMode(agent.session, 'read-only')
    sandboxReadOnly = true
  }
  if (typeof setApprovalPolicy === 'function') {
    setApprovalPolicy(agent, 'never')
    state.approvalPolicy = 'never'
  }

  let guarded = false
  if (typeof agent.ctx.on === 'function') {
    agent.ctx.on('tools/pre-execute', async (exec, next) => {
      const name = exec?.name
      if (!isMonitorToolAllowed(name)) {
        return { kind: 'deny', reason: MONITOR_DENY_REASON }
      }
      if (MONITOR_NATIVE_READ_TOOLS.has(name)) {
        const rawArgs = exec?.input ?? exec?.args ?? exec?.arguments ?? exec?.params
        const baseDir = exec?.cwd ?? agent?.session?.cwd ?? state.vault ?? process.cwd()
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
              reason: '信息源Bot 禁止在 Vault 根目录或其上级目录执行递归目录检索（请指定具体子目录）。',
            }
          }
          const vaultRel = state.vault ? vaultRelativePosix(resolved, state.vault) : null
          if (state.vault && vaultRel === null && !isSessionAttachmentRead) {
            return { kind: 'deny', reason: `信息源Bot 仅允许读取 Vault 文档库内的公开文档，禁止读取越界路径（${t}）。` }
          }
          if (vaultRel !== null) {
            const readScope = validateBotVaultReadScope({
              relPosix: vaultRel,
              role: 'monitor',
              botId: agent?.id ?? null,
              isDirectorySearch: isDirSearch,
            })
            if (!readScope.ok) return { kind: 'deny', reason: readScope.reason }
          }
        }
      }
      return next()
    })
    guarded = true
  }

  const promptOverridden = syncContractSection(agent, contractText, 'anywhere: monitor platform contract')
  return { alreadyApplied: false, allowedGlobal, deniedGlobal, sandboxReadOnly, guarded, promptOverridden }
}
