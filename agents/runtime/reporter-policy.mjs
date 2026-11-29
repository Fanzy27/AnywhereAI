// Restricted runtime enforcement for the built-in periodic report worker bot (报告员).
// The reporter bot reads sessions/sources via its restricted `mcp__anywhere__*` tools, inspects the Vault via native
// read tools, and may ONLY write Markdown files inside the local Vault directory (no shell/exec/browser/subagent, no
// writes outside Vault). Three independent layers are enforced on the reporter bot's DSH agent scope:
//   1) `tools.restrict({ allow })`: exposes ONLY native read + Vault-write file tools from global declarations,
//      hiding bash/exec/browser/subagent/etc., while leaving the reporter's scoped `mcp__anywhere__*` tools intact;
//   2) `setSandboxMode(session, 'workspace-write')`: confines DSH sandbox writes;
//   3) `tools/pre-execute`: hard-denies any tool outside `REPORTER_NATIVE_TOOLS` / `REPORTER_MCP_TOOLS`, AND verifies
//      every native write/edit/apply_patch target path resolves strictly inside `vault` (with symlink realpath check).
// Keep `REPORTER_MCP_TOOLS` in sync with core's `REPORTER_BOT_TOOLS` (`server/core/src/reports/runner.ts`).
import { existsSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

export const REPORTER_MCP_TOOL = 'mcp__anywhere__report_deliver'

export const REPORTER_MCP_TOOLS = new Set([
  'mcp__anywhere__agent_digest',
  'mcp__anywhere__agent_sessions',
  'mcp__anywhere__agent_list',
  'mcp__anywhere__session_outline',
  'mcp__anywhere__session_read',
  'mcp__anywhere__session_grep',
  'mcp__anywhere__agent_transcript',
  'mcp__anywhere__task_list',
  'mcp__anywhere__chief_board',
  'mcp__anywhere__sources_list',
  'mcp__anywhere__source_query',
  'mcp__anywhere__source_windows_list',
  'mcp__anywhere__source_window_get',
  'mcp__anywhere__candidates_pending',
  'mcp__anywhere__reminder_list',
  'mcp__anywhere__report_deliver',
])

export const REPORTER_NATIVE_READ_TOOLS = new Set([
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

export const REPORTER_NATIVE_WRITE_TOOLS = new Set([
  'write',
  'edit',
  'apply_patch',
  'write_file',
  'edit_file',
  'multi_edit',
  'replace_file_content',
])

export const REPORTER_NATIVE_TOOLS = new Set([
  ...REPORTER_NATIVE_READ_TOOLS,
  ...REPORTER_NATIVE_WRITE_TOOLS,
])

export const REPORTER_DENY_REASON =
  '报告员仅允许使用原生文档读写工具（限 Vault 目录）与已授权的只读查询/report_deliver 工具，不能执行终端命令、操控浏览器或派发其他 Agent。'

export const REPORTER_VAULT_ONLY_REASON =
  '报告员只能修改文档库（Vault）目录内的 Markdown 文档，禁止写入 Vault 之外的任意路径。'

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
    }, 'anywhere: reporter llm tool filter')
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
 * Lock one reporter bot agent scope to native read + Vault-only write + its granted `mcp__anywhere__*` tools.
 * Idempotent per agent instance so repeated `open`/`bind`/`refresh` passes never stack listeners or prompt sections.
 */
export function enforceReporterPolicy({ agent, rootTools, setSandboxMode, vault, contractText } = {}) {
  if (!agent || !agent.ctx) {
    return { alreadyApplied: false, allowedGlobal: [], deniedGlobal: [], sandboxConfigured: false, guarded: false, promptOverridden: false }
  }
  registerSessionLlmToolFilter(agent, isReporterToolAllowed)
  if (guardedAgents.has(agent)) {
    return { alreadyApplied: true, allowedGlobal: [], deniedGlobal: [], sandboxConfigured: true, guarded: true, promptOverridden: Boolean(contractText) }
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
      const allow = candidateNames.filter((n) => REPORTER_NATIVE_TOOLS.has(n)).sort()
      const deny = candidateNames.filter((n) => !REPORTER_NATIVE_TOOLS.has(n)).sort()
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

  let promptOverridden = false
  if (typeof contractText === 'string' && contractText !== '' && agent.ctx.systemPrompt && typeof agent.ctx.systemPrompt.section === 'function') {
    const reg = () => agent.ctx.systemPrompt.section({
      name: 'anywhere-platform-contract',
      order: 640,
      interpolate: false,
      text: contractText,
    })
    if (typeof agent.ctx.effect === 'function') agent.ctx.effect(reg, 'anywhere: reporter platform contract')
    else reg()
    promptOverridden = true
  }

  return { alreadyApplied: false, allowedGlobal, deniedGlobal, sandboxConfigured, guarded, promptOverridden }
}
