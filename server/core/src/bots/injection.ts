/**
 * Unified Server-Side Bot Capability Injection Layer (`BotInjectionService`, Outcomes 3 & 4). Own work.
 *
 * Replaces host-only hooks as the single source of pre-turn context assembly, role-scoped tool surface
 * generation, capability parity gating, and injection receipt / drift detection.
 *
 * Consumers:
 *   1) Built-in DSH Host (`agents/src/bridge.ts` -> `POST /api/v1/bots/:id/injection/prepare` & `/ack`)
 *   2) Hub -> Local CLI/ACP executors (`Hub.deliver` -> `contextEnvelope` on `node.session.send` -> `injectionAck`)
 *   3) External executors (`botKind: 'external'` via `BotRuntimeClient` over HTTP using their own revocable token)
 *
 * Security invariants (Batch 1 coexistence):
 * - A sub-bot token can ONLY prepare/ack injections for its OWN `agentId` (never Chief, never another Bot).
 * - Chief board & Vault overview are NEVER included for non-Chief Bots.
 * - Memory & document snippets strictly respect `AGENT_VISIBLE_DOC_SQL` (zero `sealed/` or `agent_access='none'` leak).
 * - Tool surface strictly mirrors `ToolRouter.listFor(principal)` and blocks external MCP for `monitor`/`reporter`.
 */
import { createHash } from 'node:crypto'
import { CHIEF_BOT_ID, CHIEF_BOT_NAME, projectConfigDocPath } from '@anywhereai/protocol'
import { resolveEffectiveBotPolicy } from './policy.ts'
import {
  AGENT_TOOL_NAMES,
  BOT_MEMORY_ALL_TOOLS,
  ProtocolError,
  type AgentDecl,
  type BotCircuitBreakerState,
  type BotExecutionMode,
  type BotExecutorKind,
  type BotKind,
  type BotRegistryRecord,
  type ExternalMcpSurfaceItem,
  type InjectionAck,
  type InjectionContextDelta,
  type InjectionDriftReport,
  type InjectionToolSurface,
  type McpServerHealthEntry,
  type NodeHello,
  type PreTurnInjectionBundle,
  type PreTurnInjectionRequest,
} from '@anywhereai/protocol'
import type { Db } from '../db/pool.ts'
import type { Config } from '../config.ts'
import type { Log } from '../util/logger.ts'
import type { Hub } from '../hub/hub.ts'
import type { Principal } from '../auth/service.ts'
import type { ToolRouter } from '../chief/tools.ts'
import { buildChiefBoard } from '../chief/board.ts'
import { buildVaultOverview } from '../docs/structure.ts'
import { buildBotMemoryContext } from '../docs/memory.ts'
import { compilePromptAsync } from '../kernel/prompt-compiler.ts'
import { injectionScopesForBotKind, type SessionToolEpoch } from '../kernel/plugins/index.ts'
import { newId } from '../util/ids.ts'
import {
  evaluateCapabilityParity,
  extractNativeCapabilities,
  normalizeHubMcpToolName,
  normalizeMemoryMcpToolName,
  resolveAcpDialectId,
  resolveBotEffectiveTools,
  resolveExecutorCapabilities,
} from './capabilities.ts'
import {
  UNIFIED_CONTRACT_VERSION,
  buildStewardPerTurnAnchor,
  buildUnifiedRoleContract,
  resolveEffectiveExecutionStance,
  type ProjectContractMeta,
} from './contract.ts'
import { buildPostRebindHandoffSnapshot } from './handoff.ts'
import type { BotRegistryService } from './registry.ts'

export const UNIFIED_INJECTION_CONTRACT_VERSION = UNIFIED_CONTRACT_VERSION

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
const ALL_HUB_TOOL_SET = new Set<string>(AGENT_TOOL_NAMES)
const ALL_MEMORY_TOOL_SET = new Set<string>(BOT_MEMORY_ALL_TOOLS)

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')

function formatTimeContext(nowMs: number, timeZone: string): string {
  let tz = timeZone
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
  } catch {
    tz = 'Asia/Shanghai'
  }
  const now = new Date(nowMs)
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(now).map((p) => [p.type, p.value]),
  )
  const date = `${parts['year']}-${parts['month']}-${parts['day']}`
  const weekday = WEEKDAYS[new Date(`${date}T12:00:00Z`).getUTCDay()] ?? ''
  return `[当前时间] 用户本地时间 ${date}（${weekday}）${parts['hour']}:${parts['minute']}，时区 ${tz}。"今天""明天""周五""下周二"等相对日期都按这个时间换算；这条是系统上下文，不是用户的话。`
}

function shortBoardPath(p: unknown): string {
  if (typeof p !== 'string' || !p.trim()) return ''
  const parts = p.trim().split(/[\\/]+/).filter(Boolean)
  if (parts.length <= 2) return p.trim().replace(/^\/Users\/[^/]+|^\/home\/[^/]+|^[A-Za-z]:\\Users\\[^\\]+/, '~')
  return '…/' + parts.slice(-2).join('/')
}

function stripDevicePrefix(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) return ''
  const s = raw.trim()
  const idx = s.indexOf(':')
  return idx > 0 ? s.slice(idx + 1).trim() || s : s
}

function boundText(text: string, maxChars: number, marker: string): string {
  const clean = text.replace(/\r\n/g, '\n').trim()
  const points = Array.from(clean)
  if (points.length <= maxChars) return clean
  const budget = Math.max(0, maxChars - Array.from(marker).length)
  let cut = points.slice(0, budget).join('')
  const lastBreak = cut.lastIndexOf('\n')
  if (lastBreak > budget * 0.5) cut = cut.slice(0, lastBreak)
  return cut + marker
}

export function formatScopedProjectBoard(
  board: Record<string, unknown>,
  maxChars: number,
  opts: { docsEnabled?: boolean } = {},
): string {
  const p = (board['project'] ?? {}) as Record<string, unknown>
  const docOverview = (board['docOverview'] ?? null) as Record<string, unknown> | null
  const statusMeta = (p['statusMeta'] ?? {}) as Record<string, unknown>
  const lines: string[] = []
  const devName = typeof p['deviceName'] === 'string' && p['deviceName'] !== '' ? `${p['deviceName']} (${String(p['deviceId'] ?? '')})` : String(p['deviceId'] ?? '')
  lines.push(`[Project Board] ${String(p['name'] ?? '')} (id=${String(p['id'] ?? '')}, slug=${String(p['slug'] ?? '')}) · status=${String(p['status'] ?? 'active')} · device=${devName} [${board['deviceOnline'] === true ? 'online' : 'offline'}] · tier=${String(board['effectiveTier'] ?? 'read')} · autonomy=${String(p['autonomyMode'] ?? 'auto_low_risk')}`)
  const docsOn = opts.docsEnabled !== false
  const docPath = typeof docOverview?.['path'] === 'string' ? docOverview['path'] : (typeof p['docPath'] === 'string' ? p['docPath'] : null)
  lines.push(docsOn ? `root=${String(p['rootPath'] ?? '')} · doc=${docPath ?? '(unbound)'}` : `root=${String(p['rootPath'] ?? '')}`)
  const defaultAgent = stripDevicePrefix(p['defaultAgentId']) || 'auto'
  const defaultModel = typeof p['defaultModel'] === 'string' && p['defaultModel'] ? p['defaultModel'] : 'default'
  const defaultEffort = typeof p['defaultEffort'] === 'string' && p['defaultEffort'] ? p['defaultEffort'] : 'default'
  const defaultPerm = typeof p['defaultModeId'] === 'string' && p['defaultModeId']
    ? `${String(p['defaultPermission'] ?? 'full')}(${p['defaultModeId']})`
    : String(p['defaultPermission'] ?? 'full')
  lines.push(`defaults: agent=${defaultAgent} · model=${defaultModel} · effort=${defaultEffort} · perm=${defaultPerm}`)
  if (typeof p['routingHint'] === 'string' && p['routingHint'].trim() !== '') {
    lines.push(`routingHint: ${p['routingHint'].trim().slice(0, 240)}`)
  }
  const devAgents = Array.isArray(board['deviceAgents']) ? (board['deviceAgents'] as Array<Record<string, unknown>>) : []
  if (devAgents.length > 0) {
    lines.push(`deviceAgents: ${devAgents.slice(0, 10).map((a) => `${String(a['id'] ?? '?')}(${String(a['state'] ?? '?')})`).join(', ')}`)
  }
  if (typeof p['statusSummary'] === 'string' && p['statusSummary'].trim() !== '') {
    lines.push(`statusSummary: ${p['statusSummary'].trim()}`)
  }
  if (typeof statusMeta['focus'] === 'string' && statusMeta['focus'].trim() !== '') {
    lines.push(`focus: ${statusMeta['focus'].trim().slice(0, 160)}`)
  }
  const blockers = Array.isArray(statusMeta['blockers']) ? (statusMeta['blockers'] as unknown[]).filter((x): x is string => typeof x === 'string' && x.trim() !== '') : []
  if (blockers.length > 0) {
    lines.push(`blockers: ${blockers.slice(0, 4).join('; ').slice(0, 220)}`)
  }
  const waitingApprovals = Array.isArray(board['waitingApprovals']) ? (board['waitingApprovals'] as Array<Record<string, unknown>>) : []
  if (waitingApprovals.length > 0) {
    lines.push(`waitingApprovals (${String(waitingApprovals.length)}): ${waitingApprovals.slice(0, 4).map((w) => `${String(w['sessionId'] ?? '?')}:${String(w['kind'] ?? 'approval')}`).join(', ')}`)
  }
  const pendingCards = Array.isArray(board['pendingAcceptances']) ? (board['pendingAcceptances'] as Array<Record<string, unknown>>) : []
  if (pendingCards.length > 0) {
    lines.push(`pendingCards (${String(pendingCards.length)}) [更新须传原 card="acc_xxx"，严禁另开新卡]:`)
    for (const c of pendingCards.slice(0, 6)) {
      const todos = Array.isArray(c['todoIds']) ? (c['todoIds'] as unknown[]).filter((x): x is string => typeof x === 'string' && x !== '') : []
      const todoTag = todos.length > 0 ? ` todo=${todos.slice(0, 2).join(',')}` : ''
      const sessTag = typeof c['sessionId'] === 'string' && c['sessionId'] !== '' ? ` ses=${c['sessionId']}` : ''
      lines.push(`- ${String(c['id'] ?? '')} [${String(c['cardKind'] ?? 'acceptance')}/${String(c['turnState'] ?? 'needs_user')}] "${String(c['title'] ?? c['id'] ?? '')}"${todoTag}${sessTag}`)
    }
  }
  const sessions = Array.isArray(board['sessions']) ? (board['sessions'] as Array<Record<string, unknown>>) : []
  if (sessions.length > 0) {
    const cap = 15
    const headerSuffix = sessions.length > cap ? ` (showing ${String(cap)} of ${String(sessions.length)}; use session_list(query=..., include_archived=true) for more)` : ''
    lines.push(`sessions (${String(sessions.length)})${headerSuffix}:`)
    for (const s of sessions.slice(0, cap)) {
      const title = typeof s['title'] === 'string' && s['title'] !== '' ? s['title'] : String(s['id'] ?? '')
      const pend = typeof s['pendingCount'] === 'number' && s['pendingCount'] > 0 ? `/${String(s['pendingCount'])}待审` : ''
      const cwdTag = shortBoardPath(s['cwd']) ? ` cwd=${shortBoardPath(s['cwd'])}` : ''
      const taskTag = typeof s['taskId'] === 'string' && s['taskId'] !== '' ? ` task=${s['taskId']}` : ''
      const userTag = s['startedBy'] === 'you' ? ' origin=user' : ''
      const filesArr = Array.isArray(s['filesTouched']) ? (s['filesTouched'] as unknown[]).filter((x): x is string => typeof x === 'string' && x !== '').slice(0, 3) : []
      const filesTag = filesArr.length > 0 ? ` · files=${filesArr.map((f) => f.split('/').pop() ?? f).join(',')}` : ''
      const rawSum = typeof s['rollingSummary'] === 'string' && s['rollingSummary'].trim() !== '' ? s['rollingSummary'].trim().replace(/\s+/g, ' ') : ''
      const sumTag = rawSum ? ` · 摘要: ${rawSum.length > 80 ? `${rawSum.slice(0, 80)}…` : rawSum}` : ''
      lines.push(`- ${String(s['id'] ?? '')} [${String(s['state'] ?? 'idle')}${pend}] ${String(s['agentId'] ?? '')} "${title}"${cwdTag}${taskTag}${userTag}${filesTag}${sumTag}`)
    }
  } else {
    lines.push('sessions: none')
  }
  return boundText(lines.join('\n'), maxChars, '\n... [project board truncated]')
}

export interface BotInjectionDeps {
  db: Db
  hub: Hub
  cfg: Config
  log: Log
  registry: BotRegistryService
  router: ToolRouter
  now?: (() => number) | undefined
}

interface ReceiptRow {
  id: string
  bot_id: string
  session_id: string | null
  turn: number
  bundle_hash: string
  contract_hash: string
  tool_surface_hash: string
  expected_tools: string[]
  expected_memory_tools: string[] | null
  executor_kind: BotExecutorKind
  execution_mode: BotExecutionMode
  injected_sections: string[]
  skipped_sections: string[]
  degraded_capabilities: string[]
  prompt_compensated: string[]
  client_ack_hash: string | null
  client_applied_sections: string[] | null
  client_tool_names: string[] | null
  client_memory_tool_names: string[] | null
  mcp_server_statuses: McpServerHealthEntry[] | null
  live_verified: boolean | null
  drift_detected: boolean
  drift_details: Record<string, unknown> | null
  issued_at: number
  acked_at: number | null
}

export class BotInjectionService {
  private readonly db: Db
  private readonly hub: Hub
  private readonly cfg: Config
  private readonly log: Log
  private readonly registry: BotRegistryService
  private readonly router: ToolRouter
  private readonly now: () => number

  constructor(deps: BotInjectionDeps) {
    this.db = deps.db
    this.hub = deps.hub
    this.cfg = deps.cfg
    this.log = deps.log
    this.registry = deps.registry
    this.router = deps.router
    this.now = deps.now ?? Date.now
  }

  /**
   * Build the effective `Principal` used to evaluate `ToolRouter.listFor` & `ProjectsService.getBoard`
   * for `bot`, ensuring the tool surface strictly matches the Bot's cryptographic role (`botKind`).
   */
  private syntheticPrincipalForBot(bot: BotRegistryRecord): Principal {
    if (bot.kind === 'chief') {
      return { kind: 'token', role: 'client', deviceId: bot.hostDeviceId ?? 'dev_bot_internal', tokenId: 'tok_injection_chief', scope: 'read', agent: true, botKind: 'chief' }
    }
    return {
      kind: 'token',
      role: 'client',
      deviceId: bot.hostDeviceId ?? 'dev_bot_internal',
      tokenId: `tok_injection_${bot.id}`,
      scope: 'read',
      agent: true,
      agentId: bot.id,
      ...(bot.kind === 'project' && bot.projectId ? { projectId: bot.projectId } : {}),
      botKind: bot.kind,
    }
  }

  /**
   * Enforce strict Batch 1 identity isolation:
   * - Admin can prepare/ack for any Bot.
   * - Chief token (`agent=true, agentId=undefined, botKind='chief'|undefined`) can prepare/ack for `'chief'`,
   *   and when `allowHostDelegate` is set (built-in DSH host preparing for a co-hosted subordinate bot) can prepare
   *   with the subordinate bot's own restricted synthetic principal (never leaking Chief's board/tools!).
   * - Any non-Chief Bot token (`agentId !== undefined`) can ONLY prepare/ack for its OWN `botId === principal.agentId`.
   */
  assertCallerAuthorized(botId: string, principal: Principal, opts: { allowHostDelegate?: boolean } = {}): void {
    if (principal.kind === 'admin') return
    if (principal.role !== 'client' || principal.agent !== true) {
      throw new ProtocolError('E_FORBIDDEN', 'bot injection endpoints require an agent-scoped bot token or admin token')
    }
    const isChiefToken = principal.agentId === undefined && (principal.botKind === undefined || principal.botKind === 'chief')
    if (isChiefToken) {
      if (botId === CHIEF_BOT_ID || opts.allowHostDelegate === true) return
      throw new ProtocolError('E_FORBIDDEN', 'chief token cannot impersonate a subordinate bot without host delegation')
    }
    if (principal.agentId !== botId) {
      throw new ProtocolError('E_FORBIDDEN', 'bot token may only access injection bundles for its own botId', {
        tokenBotId: principal.agentId ?? null,
        requestedBotId: botId,
      })
    }
  }

  private async resolveExternalMcpSurface(bot: BotRegistryRecord): Promise<ExternalMcpSurfaceItem[]> {
    if (!bot.permissionProfile.canAccessMcpRelay) return []
    const rows = (await this.db.query<{
      server_id: string
      slug: string
      name: string
      allowed_tools_json: string[] | null
    }>(
      `SELECT s.id AS server_id, s.slug, s.name, b.allowed_tools_json
         FROM mcp_agent_bindings b
         JOIN mcp_servers s ON s.id = b.server_id
        WHERE b.agent_id = $1 AND b.enabled = true AND s.enabled = true
        ORDER BY s.slug ASC, s.id ASC`,
      [bot.id],
    )).rows
    return rows.map((r) => ({
      serverId: r.server_id,
      slug: r.slug,
      name: r.name,
      relayPath: `/api/v1/mcp/relay/${r.server_id}`,
      allowedTools: Array.isArray(r.allowed_tools_json) ? r.allowed_tools_json : null,
    }))
  }

  private async loadProjectContractMeta(projectId: string | null | undefined): Promise<ProjectContractMeta | null> {
    if (!projectId) return null
    const row = (await this.db.query<{
      id: string
      name: string
      slug: string
      device_id: string
      device_name: string | null
      root_path: string
      doc_path: string | null
      default_agent_id: string | null
      default_model: string | null
      default_effort: string | null
      default_permission: string | null
      default_mode_id: string | null
      routing_hint: string | null
      autonomy_mode: string | null
      code_write_policy: string | null
    }>(
      `SELECT p.id, p.name, p.slug, p.device_id, d.name AS device_name, p.root_path, p.doc_path,
              p.default_agent_id, p.default_model, p.default_effort, p.default_permission, p.default_mode_id,
              p.routing_hint, p.autonomy_mode, p.code_write_policy
         FROM projects p
         LEFT JOIN devices d ON d.id = p.device_id
        WHERE p.id = $1
        LIMIT 1`,
      [projectId],
    ).catch(() => ({ rows: [] }))).rows[0]
    if (!row) return null
    return {
      id: row.id,
      name: row.name,
      slug: row.slug,
      deviceId: row.device_id,
      deviceName: row.device_name,
      rootPath: row.root_path,
      docPath: row.doc_path,
      configDocPath: this.hub.plugins.isActiveOrUnbootstrapped('anywhere.docs')
        ? projectConfigDocPath(row.doc_path, row.slug)
        : null,
      defaultAgentId: row.default_agent_id,
      defaultModel: row.default_model,
      defaultEffort: row.default_effort,
      defaultPermission: row.default_permission,
      defaultModeId: row.default_mode_id,
      routingHint: row.routing_hint,
      autonomyMode: row.autonomy_mode,
      codeWritePolicy:
        row.code_write_policy === 'vault_only' && !this.hub.plugins.isActiveOrUnbootstrapped('anywhere.docs')
          ? 'read_only'
          : row.code_write_policy,
    }
  }

  private buildRoleContract(
    bot: BotRegistryRecord,
    toolSurface: InjectionToolSurface,
    opts: {
      supervisorName: string | null
      subordinates: Array<{ id: string; name: string; kind: BotKind }>
      diskless: boolean
      projectMeta?: ProjectContractMeta | null
      includeSlots?: boolean
    },
  ): string {
    return buildUnifiedRoleContract({
      bot,
      toolSurface,
      supervisorName: opts.supervisorName,
      subordinates: opts.subordinates,
      diskless: opts.diskless,
      projectMeta: opts.projectMeta ?? null,
      plugins: this.hub.plugins,
      includeSlots: opts.includeSlots,
      compact: false,
    })
  }

  private buildConventionsBlock(bot: BotRegistryRecord, toolSurface: InjectionToolSurface, diskless: boolean): string {
    const stance = resolveEffectiveExecutionStance(bot)
    const docsEnabled = this.hub.plugins.isActiveOrUnbootstrapped('anywhere.docs')
    const dailyEnabled = this.hub.plugins.isActiveOrUnbootstrapped('anywhere.daily')
    const inboxEnabled = this.hub.plugins.isActiveOrUnbootstrapped('anywhere.inbox')
    const rules: string[] = [
      '[Anywhere 统一行为约定]',
      '- `[NO_REPLY]` 静默约定：若本轮唤醒仅属内部回声/确认/无实质进展且无需向用户回复，完成内部记录后仅输出 `[NO_REPLY]` 结束本轮，切勿刷屏。',
    ]
    if (dailyEnabled && inboxEnabled) {
      rules.push(
        '- 发卡与待办铁律：有 `todo_add` 权限时，派发实质执行任务前先 `todo_add` 建待办再传 `todo_id` 调 `agent_send`；严禁直接将未完成待办改为 `- [x]` 或 `state=done`；仅在任务完工交付时调用 `review_request` 发验收卡（未完工禁提前发卡）；产出可交互 `.html` 原型/演示/报告时必须原样附在 `files`' + (docsEnabled ? '（或 Vault `docs`）' : '') + '直发收件箱供用户交互预览，严禁用静态截图代替可交互 HTML（HTML 须离线自包含，勿依赖外网 CDN 脚本）；已有未结卡必须传原 `card="acc_xxx"` 原地更新，严禁另开新卡；刚派单/处理中严禁向原卡发「收到/已派发/处理中」类纯进度回复（会误将原卡状态翻成「已回复」）。',
      )
    } else if (inboxEnabled) {
      rules.push(
        '- 发卡铁律：仅在任务完工交付时调用 `review_request` 发验收卡（未完工禁提前发卡）；已有未结卡必须传原 `card="acc_xxx"` 原地更新，严禁另开新卡；刚派单/处理中严禁向原卡发纯进度回复。',
      )
    } else if (dailyEnabled) {
      rules.push(
        '- 待办铁律：有 `todo_add` 权限时，派发实质执行任务前先 `todo_add` 建待办再传 `todo_id` 调 `agent_send`；严禁直接将未完成待办标记为完成。',
      )
    } else {
      rules.push(
        '- 交互与汇报约定：任务完成并核验后直接在对话中清晰汇报最终结果与产物路径；需人工决策或澄清时调用 `ask_user`。',
      )
    }
    rules.push(
      '- 会话复用铁律：派单前必先 `session_list(query=..., include_archived=true)` 检索历史；命中可续会话优先传 `session="ses_xxx"` 或省略 `session` 触发自动热复用；仅确认无合适会话时传 `session="new"`（同任务有空闲热会话须提供 `new_session_reason`），新开必继承历史探索摘要。',
      `- 精确参数名约束（未知参数会被 \`E_VALIDATION\` 拒绝）：\`agent_send\` 必用 \`message\`（禁 \`prompt\`/\`text\`/\`body\`）+ \`todo_id\` + \`attachments\`（\`["att_xxx"]\` 或 \`{ attachment_id, media_type?, name? }\` / \`{ path, device? }\`）；${inboxEnabled ? '`review_request` 完工摘要必用 `result`、更新必用 `card`+`reply`、绑待办用 `todo`；' : ''}${dailyEnabled ? '`todo_add` 用 `text`/`notes`/`acceptance`；' : ''}\`agent_ask\` 必用 \`question\`。`,
    )
    if (docsEnabled) {
      rules.push(
        `- 记忆归属与读写：专属长期记忆位于 \`${bot.memoryPath}\`（共享背景在 \`memory\`）；${diskless ? `请直接调用 \`anywhere-memory\` MCP 工具（\`memory_read\` / \`memory_write\` / \`doc_list\` / \`doc_read\` / \`doc_write\`，接口 \`${toolSurface.memoryMcpEndpoint ?? toolSurface.memoryEndpoint}\`）读写记忆与受控文档。` : `可通过本地 Vault 或服务端接口 \`${toolSurface.memoryEndpoint}\` 读写。`}`,
      )
    } else {
      rules.push(
        `- 记忆归属与读写：请通过 \`anywhere-memory\` MCP 工具（\`memory_read\` / \`memory_write\`，接口 \`${toolSurface.memoryMcpEndpoint ?? toolSurface.memoryEndpoint}\`）或服务端记忆接口 \`${toolSurface.memoryEndpoint}\` 读写内核持久化 KV 记忆。`,
      )
    }
    if (stance === 'delegate_only') {
      rules.push('- 管家不下场铁律：任何项目代码读码、调研、改码与命令执行必须派给执行会话，绝不自己用引擎原生工具或子代理直接代做。')
    }
    if (bot.kind !== 'chief' && docsEnabled) {
      rules.push('- 组织关系约束：`bots/org.md` 仅总管 Anywhere 与人类用户可写，下级 Bot 严禁修改组织架构。')
    }
    return rules.join('\n')
  }

  /**
   * Prepare one pre-turn injection bundle + role tool surface + capability parity check,
   * and issue a durable `receiptId` (`inj_*`) for executor acknowledgement & drift detection.
   */
  async prepare(
    botId: string,
    rawReq: PreTurnInjectionRequest,
    principal: Principal,
    opts: { allowHostDelegate?: boolean } = {},
  ): Promise<PreTurnInjectionBundle> {
    this.assertCallerAuthorized(botId, principal, opts)

    let bot = await this.registry.getBot(botId)
    if (!bot && botId === CHIEF_BOT_ID) {
      bot = await this.registry.ensureChiefRow()
    }
    if (!bot || bot.status === 'deleted') {
      throw new ProtocolError('E_NOT_FOUND', 'bot not found in server registry', { botId })
    }

    const executionMode = rawReq.executionMode ?? bot.executionMode
    const executorKind = rawReq.executorKind ?? bot.executorKind
    const sessionId = rawReq.sessionId ?? bot.primarySessionId ?? null
    const turn = rawReq.turn ?? 0

    let agentDecl: AgentDecl | undefined
    let deviceCaps: readonly string[] | undefined
    let deviceTransport: string | undefined
    if (bot.hostDeviceId) {
      const dev = await this.hub.auth.getDevice(bot.hostDeviceId)
      const hello = dev?.node_hello as NodeHello | null | undefined
      agentDecl = hello?.agents?.find((a) => a.id === (bot.hostAgentId ?? bot.id))
      const metaObj = hello?.meta as Record<string, unknown> | undefined
      const rawCaps = metaObj?.['capabilities']
      deviceCaps = Array.isArray(rawCaps) ? rawCaps.filter((x): x is string => typeof x === 'string') : undefined
      if (typeof metaObj?.['transport'] === 'string') deviceTransport = metaObj['transport']
    }

    const effectivePrincipal = this.syntheticPrincipalForBot(bot)
    const [listedTools, externalMcpServers] = await Promise.all([
      this.router.listFor(effectivePrincipal, { skipAdaptiveFilter: true }),
      this.resolveExternalMcpSurface(bot),
    ])

    const hasIsolatedBotAuth = Boolean(bot.executorAuth?.configured && bot.executorAuth.engine === bot.executorEngine)
    const needsTooOldRecheck = agentDecl?.engine?.compatStatus === 'too_old'
    const needsAuthRecheck =
      agentDecl !== undefined
      && !hasIsolatedBotAuth
      && rawReq.declaredCapabilities?.authReady !== false
      && (agentDecl.state === 'needs_login' || agentDecl.state === 'unavailable')
    if (
      bot.hostDeviceId
      && agentDecl
      && (needsTooOldRecheck || needsAuthRecheck)
      && this.hub.isOnline(bot.hostDeviceId)
    ) {
      const refreshed = await this.hub.callDevice(
        bot.hostDeviceId,
        'node.agent.recheck',
        { agentId: agentDecl.id, ...(needsTooOldRecheck ? { force: true } : {}) },
        8_000,
      ).catch(() => undefined)
      const updated = refreshed?.agents?.find((a) => a.id === agentDecl!.id)
        ?? ((await this.hub.auth.getDevice(bot.hostDeviceId))?.node_hello as NodeHello | null | undefined)?.agents?.find((a) => a.id === agentDecl!.id)
      if (updated) agentDecl = updated
    }
    const liveAuthReady = agentDecl !== undefined && !hasIsolatedBotAuth
      ? (agentDecl.state !== 'needs_login' && agentDecl.state !== 'unavailable')
      : undefined
    const declared = resolveExecutorCapabilities({
      executionMode,
      executorKind,
      botKind: bot.kind,
      agentDecl,
      targetAgentId: bot.hostAgentId ?? bot.id,
      deviceCapabilities: deviceCaps,
      deviceTransport,
      hasLocalVaultMirror: executionMode === 'server' ? Boolean(this.cfg.AA_VAULT) : undefined,
      persistedCapabilities: bot.declaredCapabilities,
      overrides: {
        ...(liveAuthReady !== undefined ? { authReady: liveAuthReady } : {}),
        ...(hasIsolatedBotAuth ? { authReady: true } : {}),
        ...(rawReq.declaredCapabilities ?? {}),
      },
    })

    if (Array.isArray(rawReq.declaredCapabilities?.probedNativeTools) && rawReq.declaredCapabilities.probedNativeTools.length > 0) {
      await this.registry.recordProbedNativeTools(bot.id, rawReq.declaredCapabilities.probedNativeTools).catch(() => false)
    }

    const baseAllowedTools = listedTools.map((t) => t.name)
    const effectiveTools = resolveBotEffectiveTools({
      baseTools: baseAllowedTools,
      executorKind,
      executorEngine: declared.executorEngine,
      botKind: bot.kind,
      agentDecl,
      targetAgentId: bot.hostAgentId ?? bot.id,
      persistedDeclared: bot.declaredCapabilities,
      declared: rawReq.declaredCapabilities,
      probedNativeTools: declared.probedNativeTools,
    })
    const allowedTools = effectiveTools.tools
    const omittedAdaptiveTools = effectiveTools.omittedAdaptiveTools
    const nativeCapabilities = extractNativeCapabilities(effectiveTools.nativeCapabilities)

    const docsEnabled = this.hub.plugins.isActiveOrUnbootstrapped('anywhere.docs')
    const inboxEnabled = this.hub.plugins.isActiveOrUnbootstrapped('anywhere.inbox')

    const parity = evaluateCapabilityParity({
      botKind: bot.kind,
      executionMode,
      executorKind,
      declared,
      agentDecl,
      ...(executorKind === 'acp' ? { dialectId: resolveAcpDialectId(agentDecl, bot.hostAgentId ?? bot.id) } : {}),
      allowedTools,
      vaultWriteScope: bot.permissionProfile.vaultWriteScope,
      inboxEnabled,
      docsEnabled,
      now: this.now(),
    })

    if (parity.status === 'rejected') {
      throw new ProtocolError('E_CAPABILITY_UNSUPPORTED', `executor (${executorKind}/${executionMode}) cannot satisfy required capabilities for ${bot.kind} bot`, {
        botId: bot.id,
        capabilityParity: parity as unknown as import('@anywhereai/protocol').JsonValue,
      })
    }
    if (rawReq.strictParity === true && parity.status === 'degraded' && rawReq.allowDegraded !== true) {
      throw new ProtocolError('E_CAPABILITY_DEGRADED', `executor (${executorKind}/${executionMode}) is degraded for ${bot.kind} bot; set allowDegraded=true to accept`, {
        botId: bot.id,
        capabilityParity: parity as unknown as import('@anywhereai/protocol').JsonValue,
      })
    }

    let botProject: { id: string; codeWritePolicy?: string | null } | null = null
    if (bot.projectId) {
      const pRow = (await this.db.query<{ id: string; code_write_policy: string | null }>(
        `SELECT id, code_write_policy FROM projects WHERE id = $1 LIMIT 1`,
        [bot.projectId],
      ).catch(() => ({ rows: [] as Array<{ id: string; code_write_policy: string | null }> }))).rows[0]
      if (pRow) botProject = { id: pRow.id, codeWritePolicy: pRow.code_write_policy }
    }
    const effPolicyForMem = resolveEffectiveBotPolicy({
      bot,
      project: botProject,
      docsEnabled,
      plugins: this.hub.plugins,
      capabilities: this.hub.plugins?.capabilities,
    })
    const expectedMemoryTools = [...effPolicyForMem.allowedMemoryTools]
    const kernelTools = allowedTools.filter((t) => !this.hub.plugins?.isPluginOwnedOfficialTool(t))
    const botScopes = injectionScopesForBotKind(bot.kind)
    const botTemplateId = bot.templateId
      ?? (bot.kind === 'reporter'
        ? 'anywhere.reports:reporter'
        : bot.kind === 'monitor'
          ? 'anywhere.sources:monitor'
          : null)
    // Security (ADR-4): resolve authoritative `sessions.privacy` from DB (fail-closed to 'sensitive' on DB error).
    const targetSessionId = sessionId ?? bot.primarySessionId ?? undefined
    let sessionPrivacy: 'normal' | 'private' | 'sensitive' = 'normal'
    if (targetSessionId) {
      try {
        const sRow = await this.hub.store.getRow(targetSessionId)
        if (sRow) sessionPrivacy = sRow.privacy
      } catch {
        sessionPrivacy = 'sensitive'
      }
    }
    let activeEpoch: SessionToolEpoch | null = null
    if (sessionId && this.hub.toolEpochs) {
      activeEpoch = await this.hub.toolEpochs.ensureActiveEpoch({
        sessionId,
        sessionPrivacy,
        kernelTools,
        scopes: botScopes,
        botId: bot.id,
        botTemplateId,
      }).catch(() => null)
    }
    const toolSurfaceCore = {
      mcpEndpoint: '/api/v1/mcp',
      memoryMcpEndpoint: `/api/v1/bots/${encodeURIComponent(bot.id)}/mcp`,
      memoryEndpoint: `/api/v1/bots/${encodeURIComponent(bot.id)}/memory`,
      docsEndpoint: `/api/v1/bots/${encodeURIComponent(bot.id)}/docs`,
      allowedTools,
      kernelTools,
      ...(activeEpoch ? {
        epochId: activeEpoch.epochId,
        directPluginTools: activeEpoch.directPluginTools.map((t) => t.gatewayToolName),
        foldedReadonlyTools: activeEpoch.foldedReadonlyTools.map((t) => t.gatewayToolName),
      } : {}),
      expectedMemoryTools,
      externalMcpServers,
      docWriteScope: bot.permissionProfile.vaultWriteScope,
      serverDocApiAvailable: docsEnabled,
      nativeCapabilities,
      ...(omittedAdaptiveTools.length > 0 ? { omittedAdaptiveTools } : {}),
    }
    const toolSurface: InjectionToolSurface = {
      ...toolSurfaceCore,
      hash: sha256(JSON.stringify(toolSurfaceCore)),
    }

    // Resolve org supervisor & direct subordinates from server registry
    const allBots = await this.registry.listBots({ includeDeleted: false })
    const supervisor = bot.reportsTo ? allBots.find((b) => b.id === bot.reportsTo) : undefined
    const subordinates = allBots
      .filter((b) => b.reportsTo === bot.id && b.kind !== 'monitor' && b.kind !== 'reporter')
      .map((b) => ({ id: b.id, name: b.name, kind: b.kind }))

    const diskless = !declared.localVaultMirror || !docsEnabled
    const projectMeta = bot.kind === 'project' ? await this.loadProjectContractMeta(bot.projectId) : null
    const rawRoleContract = this.buildRoleContract(bot, toolSurface, {
      supervisorName: supervisor?.name ?? (bot.reportsTo === CHIEF_BOT_ID ? CHIEF_BOT_NAME : bot.reportsTo),
      subordinates,
      diskless,
      projectMeta,
      includeSlots: Boolean(this.hub.plugins?.isBootstrapped),
    })
    // Always compile through Core's single slotted Prompt Compiler when plugins are bootstrapped so
    // slots (`{{work_tracking_rule}}`, `{{delivery_rule}}`, `{{memory_rule}}`) always resolve cleanly
    // (to active plugins OR domain-neutral defaults with zero leaked placeholders).
    const compiled = this.hub.plugins?.isBootstrapped
      ? await compilePromptAsync({
          lang: 'zh',
          sessionId: targetSessionId,
          sessionPrivacy,
          botIdentityText: rawRoleContract,
          epoch: activeEpoch,
          officialAllowedTools: allowedTools,
          officialToolStyle: executorKind === 'dsh-builtin' ? 'bare' : 'mcp',
          scopes: botScopes,
          botTemplateId,
          plugins: this.hub.plugins,
        })
      : null
    const contractText = compiled ? compiled.text : rawRoleContract
    const contractHash = sha256(contractText)
    const reset = rawReq.clientState?.reset === true
    const prevHashes = reset ? {} : (rawReq.clientState?.sectionHashes ?? {})
    const contractChanged = reset || rawReq.clientState?.contractHash !== contractHash

    const contextDeltas: InjectionContextDelta[] = []
    const skippedSections: string[] = []
    const pushSection = (
      kind: InjectionContextDelta['kind'],
      sourceKind: string,
      text: string,
      optsSec: { alwaysInject?: boolean; promptCompensated?: boolean } = {},
    ): void => {
      const clean = text.trim()
      if (!clean) return
      const hash = sha256(clean)
      if (!optsSec.alwaysInject && prevHashes[kind] === hash) {
        skippedSections.push(kind)
        return
      }
      contextDeltas.push({
        kind,
        sourceKind,
        text: clean,
        hash,
        changed: true,
        promptCompensated: optsSec.promptCompensated === true,
      })
    }

    const isInteractive = bot.kind === 'chief' || bot.kind === 'project' || bot.kind === 'custom' || bot.kind === 'external'
    const nowMs = this.now()

    if (isInteractive) {
      const tzSettings = await this.hub.proactivity?.get().catch(() => undefined)
      const tz = tzSettings?.timezone || 'Asia/Shanghai'
      pushSection('time', 'anywhere-time', formatTimeContext(nowMs, tz), { alwaysInject: true })
      const stance = resolveEffectiveExecutionStance(bot)
      const anchor = buildStewardPerTurnAnchor({
        botKind: bot.kind,
        stance,
        projectName: projectMeta?.name ?? null,
        nativeToolDriftCount: rawReq.clientState?.nativeToolDriftCount,
        recentNativeTools: rawReq.clientState?.recentNativeTools,
        plugins: this.hub.plugins,
      })
      if (anchor) {
        pushSection('steward_anchor', 'anywhere-steward-anchor', anchor, {
          alwaysInject: true,
          promptCompensated: executorKind !== 'dsh-builtin',
        })
      }
    }

    if (bot.kind === 'chief') {
      const [board, vaultOverview, mem] = await Promise.all([
        buildChiefBoard(this.db, {
          maxChars: this.cfg.AA_CHIEF_BOARD_CHARS,
          now: nowMs,
          isOnline: (id) => this.hub.isOnline(id),
          offlineSince: (id) => this.hub.offlineSinceOf(id),
        }),
        docsEnabled
          ? (async () => {
              const botTeamSummary = await this.hub.botOrg?.buildChiefTeamOverview().catch(() => undefined)
              return buildVaultOverview(this.db, {
                maxChars: this.cfg.AA_CHIEF_VAULT_CHARS,
                vaultPath: this.cfg.AA_VAULT,
                compact: true,
                includeCuratedMemory: false,
                ...(botTeamSummary ? { botTeamSummary } : {}),
              })
            })()
          : Promise.resolve(null),
        docsEnabled
          ? buildBotMemoryContext(this.db, { botId: CHIEF_BOT_ID, includeActiveProjects: false })
          : this.hub.botKvMemory.buildFallbackMemoryContext({ botId: CHIEF_BOT_ID, includeShared: true }),
      ])
      pushSection('board', 'anywhere-digest', board.text)
      if (vaultOverview?.text) pushSection('vault_overview', 'anywhere-vault', vaultOverview.text)
      if (mem.text) pushSection('memory', 'anywhere-memory', mem.text)
    } else if (bot.kind === 'project') {
      const [projBoard, mem] = await Promise.all([
        bot.projectId && this.hub.projects
          ? this.hub.projects.getBoard(bot.projectId, effectivePrincipal).catch(() => undefined)
          : Promise.resolve(undefined),
        docsEnabled
          ? buildBotMemoryContext(this.db, { botId: bot.id, includeActiveProjects: true })
          : this.hub.botKvMemory.buildFallbackMemoryContext({ botId: bot.id, projectId: bot.projectId, includeShared: true }),
      ])
      if (projBoard) {
        pushSection(
          'project_board',
          'anywhere-digest',
          formatScopedProjectBoard(projBoard as unknown as Record<string, unknown>, this.cfg.AA_CHIEF_BOARD_CHARS, { docsEnabled }),
        )
      }
      if (mem.text) pushSection('memory', 'anywhere-memory', mem.text)
    } else if (bot.kind === 'custom' || bot.kind === 'external') {
      const mem = docsEnabled
        ? await buildBotMemoryContext(this.db, { botId: bot.id, includeActiveProjects: true })
        : await this.hub.botKvMemory.buildFallbackMemoryContext({ botId: bot.id, projectId: bot.projectId, includeShared: true })
      if (mem.text) pushSection('memory', 'anywhere-memory', mem.text)
    }

    if (isInteractive) {
      const promptCompensatedConventions = declared.preTurnHook !== 'native_hook' || declared.noReplySuppression !== 'native'
      pushSection(
        'conventions',
        'anywhere-conventions',
        this.buildConventionsBlock(bot, toolSurface, diskless),
        { promptCompensated: promptCompensatedConventions },
      )
    }

    // If this session was rebound across executors, inject a bounded continuity handoff block once per switch
    // (durably marked consumed via `bot_execution_switches.handoff_acked_at` upon clean ack).
    if (sessionId) {
      const handoff = await buildPostRebindHandoffSnapshot(this.db, bot, sessionId)
      if (handoff?.text) {
        pushSection('handoff', 'anywhere-handoff', handoff.text, { promptCompensated: true })
      }
    }

    const bundleHash = sha256(JSON.stringify({
      botId: bot.id,
      botKind: bot.kind,
      contractHash,
      toolSurfaceHash: toolSurface.hash,
      deltas: contextDeltas.map((d) => ({ kind: d.kind, hash: d.hash })),
      skipped: skippedSections,
    }))

    const receiptId = newId('inj')
    await this.db.query(
      `INSERT INTO bot_injection_receipts(
         id, bot_id, session_id, turn, bundle_hash, contract_hash, tool_surface_hash, expected_tools, expected_memory_tools,
         executor_kind, execution_mode, injected_sections, skipped_sections, degraded_capabilities,
         prompt_compensated, issued_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11,$12::jsonb,$13::jsonb,$14::jsonb,$15::jsonb,$16)`,
      [
        receiptId,
        bot.id,
        sessionId,
        turn,
        bundleHash,
        contractHash,
        toolSurface.hash,
        JSON.stringify(allowedTools),
        JSON.stringify(expectedMemoryTools),
        executorKind,
        executionMode,
        JSON.stringify(contextDeltas.map((d) => d.kind)),
        JSON.stringify(skippedSections),
        JSON.stringify(parity.degradedReasons),
        JSON.stringify(parity.promptCompensatedBehaviors),
        nowMs,
      ],
    )

    return {
      receiptId,
      botId: bot.id,
      botKind: bot.kind,
      sessionId,
      turn,
      executionMode,
      executorKind,
      issuedAt: nowMs,
      bundleHash,
      contract: {
        version: UNIFIED_INJECTION_CONTRACT_VERSION,
        hash: contractHash,
        text: contractText,
        changed: contractChanged,
      },
      contextDeltas,
      skippedSections,
      toolSurface,
      capabilityParity: parity,
      conventions: {
        noReplyToken: '[NO_REPLY]',
        silentAbsorb: isInteractive,
        cardRulesRequired: isInteractive && inboxEnabled,
        memoryPath: bot.memoryPath,
        orgDocReadOnly: bot.kind !== 'chief' && docsEnabled,
      },
    }
  }

  /**
   * Acknowledge an injection bundle from an executor and run drift detection
   * (contract hash, injected sections, missing Hub tools, unauthorized extra Hub tools).
   */
  async ack(
    botId: string,
    input: InjectionAck,
    principal: Principal,
    opts: { allowHostDelegate?: boolean; tripBreakerOnCapabilityLoss?: boolean } = {},
  ): Promise<InjectionDriftReport> {
    this.assertCallerAuthorized(botId, principal, opts)

    const row = (await this.db.query<ReceiptRow>(
      `SELECT * FROM bot_injection_receipts WHERE id = $1 AND bot_id = $2`,
      [input.receiptId, botId],
    )).rows[0]
    if (!row) {
      throw new ProtocolError('E_NOT_FOUND', 'injection receipt not found for this bot', {
        receiptId: input.receiptId,
        botId,
      })
    }

    const contractDrift = input.appliedContractHash !== row.contract_hash
    const bundleDrift = input.appliedBundleHash !== row.bundle_hash

    const appliedSet = new Set(input.appliedSections)
    const missingSections = (row.injected_sections ?? []).filter((s) => !appliedSet.has(s))

    const expectedTools = Array.isArray(row.expected_tools) ? row.expected_tools : []
    const expectedSet = new Set(expectedTools)

    // Circuit Breaker Isolation (design-final.md §3.4.B):
    // Distinguish `kernel_tools` from plugin-owned tools (both Tier 0 plugin aliases and `mcp__aa__*`
    // third-party gateway tools) and dynamic HITL fallback (`ask_user`). Plugin enable/disable churn
    // or plugin gateway errors MUST NEVER trip the host Bot's `E_BOT_CIRCUIT_OPEN` breaker!
    const isPluginToolName = (t: string): boolean =>
      t === 'ask_user' || t.startsWith('mcp__aa__') || this.hub.plugins?.isPluginOwnedOfficialTool(t) === true

    const normalizedMountedHubTools = new Set<string>()
    for (const rawName of input.mountedTools) {
      const clean = rawName.trim()
      if (!clean || clean.startsWith('mcp__aa__')) {
        // Third-party plugin gateway tools (`aa`) are isolated from the `anywhere` hub surface check.
        continue
      }
      const normalized = normalizeHubMcpToolName(clean)
      if (normalized !== clean) {
        normalizedMountedHubTools.add(normalized)
      } else if (ALL_HUB_TOOL_SET.has(clean)) {
        normalizedMountedHubTools.add(clean)
      }
    }

    const missingTools = expectedTools.filter((t) => !normalizedMountedHubTools.has(t))
    const missingKernelTools = missingTools.filter((t) => !isPluginToolName(t))
    const missingPluginTools = missingTools.filter((t) => isPluginToolName(t))

    const unauthorizedExtraTools = [...normalizedMountedHubTools].filter((t) => !expectedSet.has(t))
    const unauthorizedExtraKernelTools = unauthorizedExtraTools.filter((t) => !isPluginToolName(t))
    const unauthorizedExtraPluginTools = unauthorizedExtraTools.filter((t) => isPluginToolName(t))

    // Verify per-Bot Memory MCP tools when reported by live-verified non-DSH executors (`claude`/`codex`)
    const expectedMemoryTools = Array.isArray(row.expected_memory_tools) ? row.expected_memory_tools : []
    const normalizedMountedMemoryTools = new Set<string>()
    if (Array.isArray(input.mountedMemoryTools)) {
      for (const rawName of input.mountedMemoryTools) {
        const clean = rawName.trim()
        if (!clean) continue
        const normalized = normalizeMemoryMcpToolName(clean)
        if (normalized !== clean) {
          normalizedMountedMemoryTools.add(normalized)
        } else if (ALL_MEMORY_TOOL_SET.has(clean)) {
          normalizedMountedMemoryTools.add(clean)
        }
      }
    }
    const checkMemoryTools = input.liveVerified === true || Array.isArray(input.mountedMemoryTools)
    const missingMemoryTools = checkMemoryTools
      ? expectedMemoryTools.filter((t) => !normalizedMountedMemoryTools.has(t))
      : []

    // Verify live MCP server connection statuses when reported.
    // Plugin gateway (`aa`) or plugin sidecar errors are recorded as warnings, NEVER fatal kernel errors!
    const mcpServerErrors: string[] = []
    const pluginMcpWarnings: string[] = []
    const isPluginMcpServerName = (name: string): boolean => {
      const lower = name.trim().toLowerCase()
      return lower === 'aa' || lower.startsWith('plugin_') || lower.startsWith('aa_')
    }
    if (Array.isArray(input.mcpServerStatuses)) {
      for (const st of input.mcpServerStatuses) {
        const statusLower = st.status.toLowerCase()
        const bad = (statusLower !== 'connected' && statusLower !== 'ok' && statusLower !== 'ready') || Boolean(st.error)
        if (!bad) continue
        const msg = `${st.name}: ${st.status}${st.error ? ` (${st.error})` : ''}`
        if (isPluginMcpServerName(st.name)) {
          pluginMcpWarnings.push(msg)
        } else {
          mcpServerErrors.push(msg)
        }
      }
    }

    const driftDetected = contractDrift
      || bundleDrift
      || missingSections.length > 0
      || missingKernelTools.length > 0
      || missingMemoryTools.length > 0
      || unauthorizedExtraKernelTools.length > 0
      || mcpServerErrors.length > 0

    const issues: string[] = []
    if (contractDrift) issues.push('contract_hash_mismatch')
    if (bundleDrift) issues.push('bundle_hash_mismatch')
    if (missingSections.length > 0) issues.push(`missing_sections:${missingSections.join(',')}`)
    if (missingKernelTools.length > 0) issues.push(`missing_tools:${missingKernelTools.join(',')}`)
    if (missingMemoryTools.length > 0) issues.push(`missing_memory_tools:${missingMemoryTools.join(',')}`)
    if (unauthorizedExtraKernelTools.length > 0) issues.push(`unauthorized_extra_tools:${unauthorizedExtraKernelTools.join(',')}`)
    if (mcpServerErrors.length > 0) issues.push(`mcp_server_errors:${mcpServerErrors.join('; ')}`)
    const summary = driftDetected ? `drift detected: ${issues.join('; ')}` : 'ok: injection & tool surface verified'

    const ackedAt = this.now()
    if (Array.isArray(input.probedNativeTools) && input.probedNativeTools.length > 0) {
      await this.registry.recordProbedNativeTools(botId, input.probedNativeTools).catch(() => false)
    }
    const driftDetails = {
      contractDrift,
      bundleDrift,
      missingSections,
      missingTools: missingKernelTools,
      ...(missingPluginTools.length > 0 ? { missingPluginTools } : {}),
      missingMemoryTools,
      unauthorizedExtraTools: unauthorizedExtraKernelTools,
      ...(unauthorizedExtraPluginTools.length > 0 ? { unauthorizedExtraPluginTools } : {}),
      mcpServerErrors,
      ...(pluginMcpWarnings.length > 0 ? { pluginMcpWarnings } : {}),
      liveVerified: input.liveVerified === true,
      ...(input.isolated !== undefined ? { isolated: input.isolated } : {}),
      ...(Array.isArray(input.probedNativeTools) && input.probedNativeTools.length > 0
        ? { probedNativeTools: [...input.probedNativeTools] }
        : {}),
      summary,
      ...(input.notes ? { notes: input.notes } : {}),
    }

    await this.db.query(
      `UPDATE bot_injection_receipts
          SET client_ack_hash = $2,
              client_applied_sections = $3::jsonb,
              client_tool_names = $4::jsonb,
              client_memory_tool_names = $5::jsonb,
              mcp_server_statuses = $6::jsonb,
              live_verified = $7,
              drift_detected = $8,
              drift_details = $9::jsonb,
              acked_at = $10
        WHERE id = $1`,
      [
        row.id,
        input.appliedBundleHash,
        JSON.stringify(input.appliedSections),
        JSON.stringify(input.mountedTools),
        input.mountedMemoryTools !== undefined ? JSON.stringify(input.mountedMemoryTools) : null,
        input.mcpServerStatuses !== undefined ? JSON.stringify(input.mcpServerStatuses) : null,
        input.liveVerified === true,
        driftDetected,
        JSON.stringify(driftDetails),
        ackedAt,
      ],
    )

    // Mark pending switch handoff(s) durably consumed once the incoming executor acknowledges
    // applying the `handoff` section without drift, so Core restarts never re-inject stale handoffs.
    if (!driftDetected && appliedSet.has('handoff') && (row.injected_sections ?? []).includes('handoff')) {
      await this.db.query(
        `UPDATE bot_execution_switches
            SET handoff_acked_at = $2
          WHERE bot_id = $1 AND handoff_acked_at IS NULL`,
        [botId, ackedAt],
      ).catch(() => undefined)
    }

    // Runtime capability-loss circuit breaker (Rule #5 + Phase 1 Isolation):
    // ONLY kernel tool / memory tool / core MCP server (`anywhere` / `anywhere-memory`) loss,
    // unauthorized extra kernel tools, dropped sections, or contract drift trips `E_BOT_CIRCUIT_OPEN`.
    // Plugin enable/disable churn or `aa` gateway failures NEVER kill the host Bot!
    const hasFatalCapabilityLoss = missingKernelTools.length > 0
      || missingMemoryTools.length > 0
      || unauthorizedExtraKernelTools.length > 0
      || mcpServerErrors.length > 0
      || missingSections.length > 0
      || contractDrift
    const shouldTripBreaker = hasFatalCapabilityLoss
      && (opts.tripBreakerOnCapabilityLoss === true || (input.liveVerified === true && (row.executor_kind === 'local-cli' || row.executor_kind === 'acp')))

    let circuitTripped = false
    let circuitBreaker: BotCircuitBreakerState | null = null
    if (shouldTripBreaker) {
      circuitBreaker = await this.registry.tripCircuitBreaker(botId, {
        code: 'E_BOT_CIRCUIT_OPEN',
        reason: summary,
        receiptId: row.id,
        missingTools: missingKernelTools,
        missingMemoryTools,
        unauthorizedExtraTools: unauthorizedExtraKernelTools,
        missingSections,
        mcpServerErrors,
      })
      circuitTripped = true
    }

    if (driftDetected) {
      this.log.warn({ botId, receiptId: row.id, issues, circuitTripped }, 'bot injection drift detected')
    } else if (missingPluginTools.length > 0 || unauthorizedExtraPluginTools.length > 0 || pluginMcpWarnings.length > 0) {
      this.log.info({ botId, receiptId: row.id, missingPluginTools, unauthorizedExtraPluginTools, pluginMcpWarnings }, 'plugin tool surface changed; host bot circuit breaker isolated')
    }

    return {
      ok: true,
      receiptId: row.id,
      botId,
      driftDetected,
      contractDrift,
      bundleDrift,
      missingSections,
      missingTools: missingKernelTools,
      ...(missingMemoryTools.length > 0 ? { missingMemoryTools } : {}),
      unauthorizedExtraTools: unauthorizedExtraKernelTools,
      ...(mcpServerErrors.length > 0 ? { mcpServerErrors } : {}),
      ...(circuitTripped ? { circuitTripped, circuitBreaker } : {}),
      summary,
      ackedAt,
    }
  }

  /** List recent injection receipts & drift summary for a Bot (auditing/verification). */
  async listReceipts(botId: string, limit = 20): Promise<{
    botId: string
    total: number
    driftedCount: number
    receipts: Array<Record<string, unknown>>
  }> {
    const [rowsRes, countRes] = await Promise.all([
      this.db.query<ReceiptRow>(
        `SELECT * FROM bot_injection_receipts WHERE bot_id = $1 ORDER BY issued_at DESC, turn DESC, id DESC LIMIT $2`,
        [botId, Math.max(1, Math.min(100, limit))],
      ),
      this.db.query<{ total: string; drifted: string }>(
        `SELECT count(*)::text AS total, count(*) FILTER (WHERE drift_detected)::text AS drifted
           FROM bot_injection_receipts WHERE bot_id = $1`,
        [botId],
      ),
    ])
    return {
      botId,
      total: Number(countRes.rows[0]?.total ?? 0),
      driftedCount: Number(countRes.rows[0]?.drifted ?? 0),
      receipts: rowsRes.rows.map((r) => {
        const dd = (r.drift_details && typeof r.drift_details === 'object' ? r.drift_details : undefined) as Record<string, unknown> | undefined
        return {
          receiptId: r.id,
          botId: r.bot_id,
          sessionId: r.session_id,
          turn: r.turn,
          bundleHash: r.bundle_hash,
          contractHash: r.contract_hash,
          toolSurfaceHash: r.tool_surface_hash,
          expectedTools: r.expected_tools,
          expectedMemoryTools: r.expected_memory_tools ?? [],
          executorKind: r.executor_kind,
          executionMode: r.execution_mode,
          injectedSections: r.injected_sections,
          skippedSections: r.skipped_sections,
          degradedCapabilities: r.degraded_capabilities,
          promptCompensated: r.prompt_compensated,
          clientAckHash: r.client_ack_hash,
          clientAppliedSections: r.client_applied_sections,
          clientToolNames: r.client_tool_names,
          clientMemoryToolNames: r.client_memory_tool_names ?? null,
          mcpServerStatuses: r.mcp_server_statuses ?? null,
          liveVerified: r.live_verified === true,
          driftDetected: r.drift_detected,
          driftDetails: r.drift_details,
          ...(typeof dd?.['summary'] === 'string' ? { summary: dd['summary'] } : {}),
          ...(Array.isArray(dd?.['missingTools']) ? { missingTools: dd['missingTools'] } : {}),
          ...(Array.isArray(dd?.['missingMemoryTools']) ? { missingMemoryTools: dd['missingMemoryTools'] } : {}),
          ...(Array.isArray(dd?.['mcpServerErrors']) ? { mcpServerErrors: dd['mcpServerErrors'] } : {}),
          issuedAt: Number(r.issued_at),
          ackedAt: r.acked_at !== null ? Number(r.acked_at) : null,
        }
      }),
    }
  }
}
