// Runtime policy for Managed Project Bots (项目管家).
// A Project Bot acts as a lightweight Router + project collaborator with full native filesystem read/write access on the
// host machine (`danger-full-access`, with Vault Markdown edits synchronously validated/synced by `vault-observer.mjs`),
// `ask_user`, its 18 canonical granted `mcp__anywhere__*` tools (including `device_list` / `device_call` for project &
// host devices, and `task_cancel` for project-scoped Core tasks), and explicitly bound third-party user MCP tools.
// Shell/exec/browser/subagent/create_bot/message_bot/run_code and unapproved `mcp__*` tools remain denied via
// `policy-core.mjs` (`tools.restrict({ allow })`, `llm/stream`, `system-prompt/assemble`, and `tools/pre-execute`).
// Keep `PROJECT_BOT_MCP_TOOLS` in sync with `PROJECT_BOT_TOOLS` (`packages/protocol/src/project.ts`).
import {
  NATIVE_READ_TOOLS,
  NATIVE_WRITE_TOOLS,
  attachGlobalToolRestriction,
  attachPromptAssemblyFilter,
  isUserMcpToolName,
  registerSessionLlmToolFilter,
  syncContractSection,
} from './policy-core.mjs'
import {
  canonicalPath,
  checkSensitiveHostPath,
  extractNativeToolPaths,
  isPathWithin,
  resolveCandidatePath,
  validateBotVaultWriteScope,
  vaultRelativePosix,
} from './path-guard.mjs'

export { isUserMcpToolName }

export const PROJECT_BOT_MCP_TOOL = 'mcp__anywhere__project_board'

export const PROJECT_BOT_MCP_TOOLS = new Set([
  'mcp__anywhere__project_board',
  'mcp__anywhere__device_list',
  'mcp__anywhere__device_call',
  'mcp__anywhere__agent_list',
  'mcp__anywhere__session_list',
  'mcp__anywhere__session_outline',
  'mcp__anywhere__session_read',
  'mcp__anywhere__session_grep',
  'mcp__anywhere__agent_ask',
  'mcp__anywhere__agent_send',
  'mcp__anywhere__agent_stop',
  'mcp__anywhere__task_cancel',
  'mcp__anywhere__proposal_create',
  'mcp__anywhere__review_request',
  'mcp__anywhere__inbox_request',
  'mcp__anywhere__todo_add',
  'mcp__anywhere__project_status_update',
  'mcp__anywhere__project_escalate',
])

export const PROJECT_BOT_NATIVE_READ_TOOLS = NATIVE_READ_TOOLS
export const PROJECT_BOT_NATIVE_WRITE_TOOLS = NATIVE_WRITE_TOOLS

export const PROJECT_BOT_NATIVE_INTERACTION_TOOLS = new Set([
  'ask_user',
  'read_own_chat',
])

export const PROJECT_BOT_NATIVE_TOOLS = new Set([
  ...PROJECT_BOT_NATIVE_READ_TOOLS,
  ...PROJECT_BOT_NATIVE_WRITE_TOOLS,
  ...PROJECT_BOT_NATIVE_INTERACTION_TOOLS,
])

export const PROJECT_BOT_DENY_REASON =
  '项目管家仅允许使用原生文件读写工具、ask_user、read_own_chat、已授权的 18 个项目/设备 MCP 工具及显式绑定的外部 MCP 工具，禁止执行终端命令、操控浏览器、启动子 Agent 或调用其他 Bot。'

export function isProjectBotToolAllowed(name, opts) {
  if (typeof name !== 'string' || name === '') return false
  if (PROJECT_BOT_NATIVE_TOOLS.has(name)) return true
  if (PROJECT_BOT_MCP_TOOLS.has(name)) return true
  if (typeof opts?.isUserMcpTool === 'function' && isUserMcpToolName(name)) {
    return Boolean(opts.isUserMcpTool(name))
  }
  return false
}

/** Normalize a Vault-relative project doc path (`projects/foo` — no leading/trailing slashes, no `.md`, no reserved roots). */
export function normalizeProjectDocPath(docPath) {
  if (typeof docPath !== 'string') return null
  const trimmed = docPath.trim()
  if (trimmed === '' || trimmed.includes('\0')) return null
  if (/^[a-zA-Z]:/.test(trimmed) || /^(\\\\|\/\/)/.test(trimmed)) return null
  let clean = trimmed.replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+|\/+$/g, '')
  clean = clean.replace(/\.md$/i, '').replace(/\/+$/g, '')
  if (clean === '') return null
  const segments = clean.split('/')
  if (segments.some((s) => s === '' || s === '.' || s === '..')) return null
  if (segments.some((s) => s.toLowerCase() === 'agents' || s.toLowerCase() === '_module')) return null
  const head = segments[0].toLowerCase()
  if (head === 'sealed' || head === 'system' || head === 'journal' || head === 'inbox' || clean.toLowerCase() === 'memory') {
    return null
  }
  return clean
}

const agentStates = new WeakMap()

/**
 * Configure one Project Bot agent scope with full native host filesystem read/write (`danger-full-access`), `ask_user`,
 * its 17 canonical `mcp__anywhere__*` tools, and explicitly bound third-party user MCP tools approved by `isUserMcpTool`.
 * Idempotent per agent instance; live updates to `docPath`, `configDocPath`, `contractText`, or `isUserMcpTool` refresh
 * enforcement and prompt sections without stacking listeners.
 */
export function enforceProjectBotPolicy({ agent, rootTools, setSandboxMode, vault = null, docPath = null, configDocPath = null, rootPath = null, botId = null, contractText, isUserMcpTool } = {}) {
  if (!agent || !agent.ctx) {
    return {
      alreadyApplied: false,
      updated: false,
      docPath: normalizeProjectDocPath(docPath),
      configDocPath: normalizeProjectDocPath(configDocPath),
      allowedGlobal: [],
      deniedGlobal: [],
      sandboxConfigured: false,
      guarded: false,
      promptOverridden: false,
    }
  }

  const normalizedDocPath = normalizeProjectDocPath(docPath)
  const normalizedConfigDocPath = normalizeProjectDocPath(configDocPath)
  const normalizedVault = typeof vault === 'string' && vault.trim() !== '' ? vault.trim() : null
  const normalizedRootPath = typeof rootPath === 'string' && rootPath.trim() !== '' ? rootPath.trim() : null
  const normalizedBotId = typeof botId === 'string' && botId.trim() !== '' ? botId.trim() : (typeof agent.id === 'string' && agent.id.trim() !== '' ? agent.id.trim() : null)
  const existing = agentStates.get(agent)
  if (existing) {
    const nextContract = typeof contractText === 'string' ? contractText : existing.contractText
    const nextUserMcpTool = typeof isUserMcpTool === 'function' ? isUserMcpTool : existing.isUserMcpTool
    const nextVault = normalizedVault ?? existing.vault
    const nextRootPath = rootPath !== undefined ? normalizedRootPath : existing.rootPath
    const nextBotId = normalizedBotId ?? existing.botId
    const docChanged = existing.docPath !== normalizedDocPath
    const cfgChanged = existing.configDocPath !== normalizedConfigDocPath
    const rootChanged = existing.rootPath !== nextRootPath || existing.vault !== nextVault || existing.botId !== nextBotId
    const promptChanged = nextContract !== existing.contractText
    const mcpPredicateChanged = nextUserMcpTool !== existing.isUserMcpTool
    registerSessionLlmToolFilter(agent, existing.checkToolAllowed, 'anywhere: project-bot llm tool filter')
    if (!docChanged && !cfgChanged && !rootChanged && !promptChanged && !mcpPredicateChanged) {
      return {
        alreadyApplied: true,
        updated: false,
        docPath: existing.docPath,
        configDocPath: existing.configDocPath,
        allowedGlobal: [],
        deniedGlobal: [],
        sandboxConfigured: true,
        guarded: true,
        promptOverridden: Boolean(existing.contractText),
      }
    }
    existing.docPath = normalizedDocPath
    existing.configDocPath = normalizedConfigDocPath
    existing.vault = nextVault
    existing.rootPath = nextRootPath
    existing.botId = nextBotId
    existing.isUserMcpTool = nextUserMcpTool
    if (mcpPredicateChanged && typeof existing.reapplyRestriction === 'function') {
      existing.reapplyRestriction()
    }
    if (promptChanged) {
      existing.contractText = nextContract
      syncContractSection(agent, nextContract, 'anywhere: project-bot platform contract')
    }
    return {
      alreadyApplied: true,
      updated: true,
      docPath: existing.docPath,
      configDocPath: existing.configDocPath,
      allowedGlobal: [],
      deniedGlobal: [],
      sandboxConfigured: true,
      guarded: true,
      promptOverridden: Boolean(existing.contractText),
    }
  }

  const state = {
    vault: normalizedVault,
    docPath: normalizedDocPath,
    configDocPath: normalizedConfigDocPath,
    rootPath: normalizedRootPath,
    botId: normalizedBotId,
    contractText: typeof contractText === 'string' ? contractText : '',
    isUserMcpTool: typeof isUserMcpTool === 'function' ? isUserMcpTool : undefined,
    reapplyRestriction: undefined,
    checkToolAllowed: null,
  }
  state.checkToolAllowed = (name) => isProjectBotToolAllowed(name, { isUserMcpTool: state.isUserMcpTool })
  agentStates.set(agent, state)

  registerSessionLlmToolFilter(agent, state.checkToolAllowed, 'anywhere: project-bot llm tool filter')
  const { allowedGlobal, deniedGlobal, reapply } = attachGlobalToolRestriction(agent, {
    rootTools,
    isGlobalAllowed: (name) => state.checkToolAllowed(name),
  })
  state.reapplyRestriction = reapply
  attachPromptAssemblyFilter(agent, { isToolAllowed: (name) => state.checkToolAllowed(name) })

  let sandboxConfigured = false
  if (typeof setSandboxMode === 'function' && agent.session) {
    setSandboxMode(agent.session, 'workspace-write')
    sandboxConfigured = true
  }

  let guarded = false
  if (typeof agent.ctx.on === 'function') {
    agent.ctx.on('tools/pre-execute', async (exec, next) => {
      const name = exec?.name
      if (!state.checkToolAllowed(name)) {
        return { kind: 'deny', reason: PROJECT_BOT_DENY_REASON }
      }
      const rawArgs = exec?.input ?? exec?.args ?? exec?.arguments ?? exec?.params
      const baseDir = exec?.cwd ?? agent?.session?.cwd ?? state.rootPath ?? state.vault ?? process.cwd()
      if (PROJECT_BOT_NATIVE_READ_TOOLS.has(name)) {
        const targets = extractNativeToolPaths(name, rawArgs, 'read')
        for (const t of targets) {
          const resolved = resolveCandidatePath(t, baseDir)
          const hostCheck = checkSensitiveHostPath(resolved, { mode: 'read', vaultRoot: state.vault })
          if (!hostCheck.ok) return { kind: 'deny', reason: hostCheck.reason }
        }
      } else if (PROJECT_BOT_NATIVE_WRITE_TOOLS.has(name)) {
        const targets = extractNativeToolPaths(name, rawArgs, 'write')
        if (targets.length === 0) {
          return { kind: 'deny', reason: '项目管家写入工具必须显式指定合法目标路径。' }
        }
        const canonicalRootPath = state.rootPath ? canonicalPath(state.rootPath) : null
        for (const t of targets) {
          const resolved = resolveCandidatePath(t, baseDir)
          const hostCheck = checkSensitiveHostPath(resolved, { mode: 'write', vaultRoot: state.vault })
          if (!hostCheck.ok) return { kind: 'deny', reason: hostCheck.reason }
          const vaultRel = state.vault ? vaultRelativePosix(resolved, state.vault) : null
          if (vaultRel !== null) {
            const scope = validateBotVaultWriteScope({
              relPosix: vaultRel,
              role: 'project_bot',
              botId: state.botId,
              docPath: state.docPath,
              configDocPath: state.configDocPath,
            })
            if (!scope.ok) return { kind: 'deny', reason: scope.reason }
            continue
          }
          if (canonicalRootPath && isPathWithin(resolved.canonical, canonicalRootPath)) {
            continue
          }
          return {
            kind: 'deny',
            reason: canonicalRootPath
              ? `项目管家仅允许写入绑定项目目录（${state.rootPath}）与项目文档树，禁止写入越界路径（${t}）。`
              : `项目管家未绑定本地代码目录，仅允许写入所绑定项目文档树与自身档案目录，禁止写入（${t}）。`,
          }
        }
      }
      return next()
    })
    guarded = true
  }

  const promptOverridden = syncContractSection(agent, state.contractText, 'anywhere: project-bot platform contract')
  return {
    alreadyApplied: false,
    updated: false,
    docPath: state.docPath,
    configDocPath: state.configDocPath,
    allowedGlobal,
    deniedGlobal,
    sandboxConfigured,
    guarded,
    promptOverridden,
  }
}
