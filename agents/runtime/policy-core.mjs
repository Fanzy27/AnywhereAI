// Unified runtime policy core for ALL AnywhereAI Bot roles (Chief, Custom Subordinate Bots, Project Bots, Monitor, Reporter).
// Centralizes:
//   1) `tools.restrict({ allow })` for global DSH tools (refreshed on `tools/change`);
//   2) `llm/stream` tool filtering for locally-scoped tools (DS-Bot `rt.teamTools`, MCP tools, etc.) with
//      proper `markAgentLoopRequest` resolution across workspace & packaged desktop install anchors;
//   3) `system-prompt/assemble` filtering to strip DS-Bot's conflicting `bot-identity` section (group chat / create_bot /
//      "no headings" rules) and `tool:<name>` guidance for every disallowed tool;
//   4) `tools/pre-execute` hard guard and idempotent `anywhere-platform-contract` section registration.
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

/** Native DSH read/search tools. */
export const NATIVE_READ_TOOLS = new Set([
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

/** Native DSH file mutation tools. */
export const NATIVE_WRITE_TOOLS = new Set([
  'write',
  'edit',
  'apply_patch',
  'write_file',
  'edit_file',
  'multi_edit',
  'replace_file_content',
])

export const NATIVE_FILE_TOOLS = new Set([
  ...NATIVE_READ_TOOLS,
  ...NATIVE_WRITE_TOOLS,
])

/** Native DSH shell, web, and skill tools permitted for Chief & Custom Subordinate Bots (excludes schedule_*, *_mcp_resource*, plugin_manager, todo_write). */
export const NATIVE_EXEC_WEB_TOOLS = new Set([
  'bash',
  'pwsh',
  'job_output',
  'job_list',
  'job_kill',
  'working_directory',
  'web_search',
  'web_fetch',
  'skill',
  'present',
])

/** DS-Bot team tools actually supported by AnywhereAI UI & multi-bot collaboration. */
export const DS_BOT_COLLAB_TOOLS = new Set([
  'ask_user',
  'list_bots',
  'message_bot',
])

/** DS-Bot persistent browser plugin tool surfaces (`task` = 1 tool; `script` = 3 tools). */
export const DS_BOT_BROWSER_TASK_TOOLS = new Set([
  'browser_task',
])

export const DS_BOT_BROWSER_SCRIPT_TOOLS = new Set([
  'browser_exec',
  'browser_handoff',
  'browser_resume',
])

export const DS_BOT_ALL_BROWSER_TOOLS = new Set([
  ...DS_BOT_BROWSER_TASK_TOOLS,
  ...DS_BOT_BROWSER_SCRIPT_TOOLS,
])

/**
 * Canonical Hub MCP whitelist for Chief (built-in Super Agent, 28 tools).
 * Excludes worker-only tools (`project_escalate`, `candidate_write`, `window_skip`, `report_deliver`, `notify_anywhere`,
 * `source_window_get`, `source_windows_list`) and all deprecated/removed tools.
 */
export const CHIEF_MCP_TOOLS = new Set([
  'mcp__anywhere__chief_board',
  'mcp__anywhere__project_board',
  'mcp__anywhere__agent_list',
  'mcp__anywhere__session_list',
  'mcp__anywhere__session_outline',
  'mcp__anywhere__session_read',
  'mcp__anywhere__session_grep',
  'mcp__anywhere__agent_ask',
  'mcp__anywhere__agent_send',
  'mcp__anywhere__agent_stop',
  'mcp__anywhere__session_archive',
  'mcp__anywhere__project_dispatch',
  'mcp__anywhere__review_request',
  'mcp__anywhere__inbox_request',
  'mcp__anywhere__todo_add',
  'mcp__anywhere__proposal_create',
  'mcp__anywhere__device_list',
  'mcp__anywhere__device_call',
  'mcp__anywhere__project_status_update',
  'mcp__anywhere__sources_list',
  'mcp__anywhere__source_query',
  'mcp__anywhere__custom_source',
  'mcp__anywhere__candidates_pending',
  'mcp__anywhere__candidate_resolve',
  'mcp__anywhere__reminder',
  'mcp__anywhere__schedule',
  'mcp__anywhere__watcher',
  'mcp__anywhere__pack',
])

/**
 * Default Hub MCP whitelist for Custom Subordinate Bots (11 tools; `project_dispatch` added dynamically only when
 * `bots/org.md` assigns supervised Managed Project Bots).
 */
export const CUSTOM_BOT_DEFAULT_MCP_TOOLS = new Set([
  'mcp__anywhere__agent_list',
  'mcp__anywhere__session_list',
  'mcp__anywhere__session_outline',
  'mcp__anywhere__session_read',
  'mcp__anywhere__session_grep',
  'mcp__anywhere__agent_ask',
  'mcp__anywhere__agent_send',
  'mcp__anywhere__review_request',
  'mcp__anywhere__inbox_request',
  'mcp__anywhere__proposal_create',
  'mcp__anywhere__notify_anywhere',
])

export const CHIEF_NATIVE_TOOLS = new Set([
  ...NATIVE_FILE_TOOLS,
  ...NATIVE_EXEC_WEB_TOOLS,
])

/**
 * DS-Bot prompt sections that actively conflict with AnywhereAI's platform contract (`bot-identity` injects DS-Bot's
 * English group-chat / `create_bot` / `show_view` / `request_secret` / "no headings" rules + duplicate `instructions`).
 */
export const DEFAULT_DROPPED_PROMPT_SECTIONS = new Set([
  'bot-identity',
])

export const CHIEF_DENY_REASON =
  '该工具不属于当前总管（Anywhere）的授权白名单（如群聊、DS-Bot 独立记忆/建 Bot、冲突的 schedule_* 或非总管专用工具已被平台屏蔽）；请使用平台原生文件工具、ask_user、message_bot、browser_task 或已授权的 mcp__anywhere__* / 外部 MCP 工具。'

export const SUBORDINATE_BOT_DENY_REASON =
  '该工具不属于当前专项 Bot 的授权白名单；请使用原生文件/执行工具、ask_user、message_bot、已授权的 mcp__anywhere__* 协作工具或显式绑定的外部 MCP 工具。'

/**
 * Resolve DS-Bot persistent browser plugin configuration from env (`AA_BROWSER_PLUGIN=task|script|off`).
 * Defaults to `'task'` (single isolated `browser_task(goal)` tool with per-Bot persistent profile & ARIA refs).
 */
export function resolveBrowserPluginConfig(env = process.env) {
  const raw = typeof env?.AA_BROWSER_PLUGIN === 'string' ? env.AA_BROWSER_PLUGIN.trim().toLowerCase() : ''
  const plugin = raw === 'off' || raw === 'none' || raw === '0' || raw === 'false'
    ? null
    : raw === 'script'
      ? 'script'
      : 'task'
  const allowedTools = plugin === 'script'
    ? new Set(DS_BOT_BROWSER_SCRIPT_TOOLS)
    : plugin === 'task'
      ? new Set(DS_BOT_BROWSER_TASK_TOOLS)
      : new Set()
  const headless = env?.AA_BROWSER_HEADLESS === '0' || env?.AA_BROWSER_HEADLESS === 'false' ? false : true
  return { plugin, allowedTools, headless }
}

/**
 * Matches third-party MCP tool names (`mcp__<slug>__<tool>`) while strictly excluding reserved platform
 * `mcp__anywhere__*` tools (which must pass each role's explicit allowlist).
 */
export function isUserMcpToolName(name) {
  return (
    typeof name === 'string' &&
    name.startsWith('mcp__') &&
    !name.startsWith('mcp__anywhere__') &&
    name.indexOf('__', 5) > 5
  )
}

export function isChiefToolAllowed(name, opts = {}) {
  if (typeof name !== 'string' || name === '') return false
  if (CHIEF_NATIVE_TOOLS.has(name)) return true
  if (DS_BOT_COLLAB_TOOLS.has(name)) return true
  const browserCfg = opts.browserPlugin !== undefined
    ? resolveBrowserPluginConfig({ AA_BROWSER_PLUGIN: opts.browserPlugin === null ? 'off' : String(opts.browserPlugin) })
    : resolveBrowserPluginConfig()
  if (browserCfg.allowedTools.has(name)) return true
  if (CHIEF_MCP_TOOLS.has(name)) return true
  if (isUserMcpToolName(name)) {
    return typeof opts.isUserMcpTool === 'function' ? Boolean(opts.isUserMcpTool(name)) : true
  }
  return false
}

export function isSubordinateBotToolAllowed(name, opts = {}) {
  if (typeof name !== 'string' || name === '') return false
  if (CHIEF_NATIVE_TOOLS.has(name)) return true
  if (DS_BOT_COLLAB_TOOLS.has(name)) return true
  if (opts.allowBrowser === true) {
    const browserCfg = opts.browserPlugin !== undefined
      ? resolveBrowserPluginConfig({ AA_BROWSER_PLUGIN: opts.browserPlugin === null ? 'off' : String(opts.browserPlugin) })
      : resolveBrowserPluginConfig()
    if (browserCfg.allowedTools.has(name)) return true
  }
  if (CUSTOM_BOT_DEFAULT_MCP_TOOLS.has(name)) return true
  if (opts.allowProjectDispatch === true && name === 'mcp__anywhere__project_dispatch') return true
  if (isUserMcpToolName(name)) {
    return typeof opts.isUserMcpTool === 'function' ? Boolean(opts.isUserMcpTool(name)) : true
  }
  return false
}

// ── Shared DSH runtime enforcement primitives ────────────────────────────────────────────────────────────────

let markAgentLoopRequestFn
let markAgentLoopRequestPromise

export function ensureMarkAgentLoopRequest() {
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

const rootLlmFilters = new WeakMap()

/**
 * Filter `options.tools` in `llm/stream` for a single agent/session. This catches locally-scoped tools
 * (like DS-Bot `rt.teamTools`) that DSH's `tools.restrict()` cannot mask.
 */
export function registerSessionLlmToolFilter(agent, predicate, label = 'anywhere: llm tool filter') {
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
    }, label)
  }
}

export function resolveRestrictableToolNames(agent, scopedTools, globalSource) {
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
 * Apply and maintain `tools.restrict({ allow })` for global DSH tools on `agent.ctx`, refreshing on `tools/change`.
 */
export function attachGlobalToolRestriction(agent, { rootTools, isGlobalAllowed }) {
  const allowedGlobal = []
  const deniedGlobal = []
  const scopedTools = typeof agent?.ctx?.get === 'function' ? agent.ctx.get('tools') : undefined
  const globalSource = rootTools ?? scopedTools
  let reapply
  if (scopedTools && typeof scopedTools.restrict === 'function') {
    let restrictDisposer
    let lastKey = ''
    const applyRestriction = (recordInitial) => {
      const candidateNames = resolveRestrictableToolNames(agent, scopedTools, globalSource)
      const allow = candidateNames.filter((n) => isGlobalAllowed(n)).sort()
      const deny = candidateNames.filter((n) => !isGlobalAllowed(n)).sort()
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
    reapply = () => applyRestriction(false)
    applyRestriction(true)
    if (typeof agent.ctx.on === 'function') {
      agent.ctx.on('tools/change', () => applyRestriction(false))
    }
  }
  return { allowedGlobal, deniedGlobal, reapply }
}

const promptFiltersInstalled = new WeakSet()

/**
 * Filter assembled system-prompt sections on `agent.ctx` via DSH's `system-prompt/assemble` hook:
 * - Drops DS-Bot's conflicting `bot-identity` section (group chat / create_bot / show_view / "no headings");
 * - Drops `tool:<name>` guidance sections for any tool disallowed by `isToolAllowed`;
 * - Filters `assembled.tools` when present on older DSH assemblies.
 */
export function attachPromptAssemblyFilter(agent, { dropSections = DEFAULT_DROPPED_PROMPT_SECTIONS, isToolAllowed } = {}) {
  if (!agent?.ctx || typeof agent.ctx.on !== 'function') return false
  if (promptFiltersInstalled.has(agent)) return true
  promptFiltersInstalled.add(agent)
  agent.ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
    const assembled = await next()
    if (!assembled || typeof assembled !== 'object') return assembled
    const nextSections = Array.isArray(assembled.sections)
      ? assembled.sections.filter((section) => {
          const sname = typeof section?.name === 'string' ? section.name : ''
          if (dropSections.has(sname)) return false
          if (sname.startsWith('tool:') && typeof isToolAllowed === 'function') {
            const toolName = sname.slice(5)
            if (toolName && !isToolAllowed(toolName)) return false
          }
          return true
        })
      : assembled.sections
    const nextTools = Array.isArray(assembled.tools) && typeof isToolAllowed === 'function'
      ? assembled.tools.filter((tool) => isToolAllowed(tool?.name ?? tool?.function?.name))
      : assembled.tools
    return {
      ...assembled,
      sections: nextSections,
      ...(Array.isArray(assembled.tools) ? { tools: nextTools } : {}),
    }
  })
  return true
}

const contractSections = new WeakMap()

/**
 * Idempotently register/update `anywhere-platform-contract` on `agent.ctx` (never root `ctx`).
 */
export function syncContractSection(agent, contractText, label = 'anywhere: platform contract') {
  if (typeof contractText !== 'string' || contractText === '') return false
  if (!agent?.ctx?.systemPrompt || typeof agent.ctx.systemPrompt.section !== 'function') return false
  const prev = contractSections.get(agent)
  if (prev && prev.text === contractText) return true
  if (typeof prev?.dispose === 'function') {
    try { prev.dispose() } catch { /* ignore */ }
  }
  let sectionDispose
  const reg = () => {
    sectionDispose = agent.ctx.systemPrompt.section({
      name: 'anywhere-platform-contract',
      order: 640,
      interpolate: false,
      text: contractText,
    })
    return sectionDispose
  }
  const effectDispose = typeof agent.ctx.effect === 'function'
    ? agent.ctx.effect(reg, label)
    : reg()
  contractSections.set(agent, {
    text: contractText,
    dispose: () => {
      if (typeof effectDispose === 'function') effectDispose()
      else if (typeof sectionDispose === 'function') sectionDispose()
    },
  })
  return true
}

// ── Chief & Custom Subordinate Bot 3-layer policy enforcers ──────────────────────────────────────────────────

const chiefStates = new WeakMap()

export function enforceChiefPolicy({ agent, rootTools, contractText, isUserMcpTool, browserPlugin } = {}) {
  if (!agent || !agent.ctx) {
    return { alreadyApplied: false, updated: false, allowedGlobal: [], deniedGlobal: [], guarded: false, promptOverridden: false, promptFiltered: false }
  }
  const existing = chiefStates.get(agent)
  if (existing) {
    const nextUserMcp = typeof isUserMcpTool === 'function' ? isUserMcpTool : existing.isUserMcpTool
    const nextBrowser = browserPlugin !== undefined ? browserPlugin : existing.browserPlugin
    const mcpChanged = nextUserMcp !== existing.isUserMcpTool || nextBrowser !== existing.browserPlugin
    existing.isUserMcpTool = nextUserMcp
    existing.browserPlugin = nextBrowser
    registerSessionLlmToolFilter(agent, existing.checkToolAllowed, 'anywhere: chief llm tool filter')
    if (mcpChanged && typeof existing.reapplyRestriction === 'function') existing.reapplyRestriction()
    const promptOverridden = syncContractSection(agent, contractText, 'anywhere: chief platform contract')
    return { alreadyApplied: true, updated: mcpChanged || promptOverridden, allowedGlobal: [], deniedGlobal: [], guarded: true, promptOverridden, promptFiltered: true }
  }

  const state = {
    isUserMcpTool: typeof isUserMcpTool === 'function' ? isUserMcpTool : undefined,
    browserPlugin,
    reapplyRestriction: undefined,
    checkToolAllowed: null,
  }
  state.checkToolAllowed = (name) => isChiefToolAllowed(name, { isUserMcpTool: state.isUserMcpTool, browserPlugin: state.browserPlugin })
  chiefStates.set(agent, state)

  registerSessionLlmToolFilter(agent, state.checkToolAllowed, 'anywhere: chief llm tool filter')
  const { allowedGlobal, deniedGlobal, reapply } = attachGlobalToolRestriction(agent, {
    rootTools,
    isGlobalAllowed: (name) => state.checkToolAllowed(name),
  })
  state.reapplyRestriction = reapply
  const promptFiltered = attachPromptAssemblyFilter(agent, {
    isToolAllowed: (name) => state.checkToolAllowed(name),
  })

  let guarded = false
  if (typeof agent.ctx.on === 'function') {
    agent.ctx.on('tools/pre-execute', async (exec, next) => {
      if (state.checkToolAllowed(exec?.name)) return next()
      return { kind: 'deny', reason: CHIEF_DENY_REASON }
    })
    guarded = true
  }

  const promptOverridden = syncContractSection(agent, contractText, 'anywhere: chief platform contract')
  return { alreadyApplied: false, updated: false, allowedGlobal, deniedGlobal, guarded, promptOverridden, promptFiltered }
}

const subordinateStates = new WeakMap()

export function enforceSubordinateBotPolicy({
  agent,
  rootTools,
  contractText,
  isUserMcpTool,
  allowProjectDispatch = false,
  allowBrowser = false,
  browserPlugin,
} = {}) {
  if (!agent || !agent.ctx) {
    return { alreadyApplied: false, updated: false, allowedGlobal: [], deniedGlobal: [], guarded: false, promptOverridden: false, promptFiltered: false }
  }
  const existing = subordinateStates.get(agent)
  if (existing) {
    const nextUserMcp = typeof isUserMcpTool === 'function' ? isUserMcpTool : existing.isUserMcpTool
    const nextDispatch = Boolean(allowProjectDispatch)
    const nextBrowser = Boolean(allowBrowser)
    const nextPlugin = browserPlugin !== undefined ? browserPlugin : existing.browserPlugin
    const changed =
      nextUserMcp !== existing.isUserMcpTool ||
      nextDispatch !== existing.allowProjectDispatch ||
      nextBrowser !== existing.allowBrowser ||
      nextPlugin !== existing.browserPlugin
    existing.isUserMcpTool = nextUserMcp
    existing.allowProjectDispatch = nextDispatch
    existing.allowBrowser = nextBrowser
    existing.browserPlugin = nextPlugin
    registerSessionLlmToolFilter(agent, existing.checkToolAllowed, 'anywhere: subordinate-bot llm tool filter')
    if (changed && typeof existing.reapplyRestriction === 'function') existing.reapplyRestriction()
    const promptOverridden = syncContractSection(agent, contractText, 'anywhere: subordinate-bot platform contract')
    return { alreadyApplied: true, updated: changed || promptOverridden, allowedGlobal: [], deniedGlobal: [], guarded: true, promptOverridden, promptFiltered: true }
  }

  const state = {
    isUserMcpTool: typeof isUserMcpTool === 'function' ? isUserMcpTool : undefined,
    allowProjectDispatch: Boolean(allowProjectDispatch),
    allowBrowser: Boolean(allowBrowser),
    browserPlugin,
    reapplyRestriction: undefined,
    checkToolAllowed: null,
  }
  state.checkToolAllowed = (name) => isSubordinateBotToolAllowed(name, {
    isUserMcpTool: state.isUserMcpTool,
    allowProjectDispatch: state.allowProjectDispatch,
    allowBrowser: state.allowBrowser,
    browserPlugin: state.browserPlugin,
  })
  subordinateStates.set(agent, state)

  registerSessionLlmToolFilter(agent, state.checkToolAllowed, 'anywhere: subordinate-bot llm tool filter')
  const { allowedGlobal, deniedGlobal, reapply } = attachGlobalToolRestriction(agent, {
    rootTools,
    isGlobalAllowed: (name) => state.checkToolAllowed(name),
  })
  state.reapplyRestriction = reapply
  const promptFiltered = attachPromptAssemblyFilter(agent, {
    isToolAllowed: (name) => state.checkToolAllowed(name),
  })

  let guarded = false
  if (typeof agent.ctx.on === 'function') {
    agent.ctx.on('tools/pre-execute', async (exec, next) => {
      if (state.checkToolAllowed(exec?.name)) return next()
      return { kind: 'deny', reason: SUBORDINATE_BOT_DENY_REASON }
    })
    guarded = true
  }

  const promptOverridden = syncContractSection(agent, contractText, 'anywhere: subordinate-bot platform contract')
  return { alreadyApplied: false, updated: false, allowedGlobal, deniedGlobal, guarded, promptOverridden, promptFiltered }
}
