/**
 * Unified Bot Role Contract & Steward Anchor Builder (Single Source of Truth across ALL executors:
 * `dsh-builtin`, `claude`, `codex`, `antigravity`/ACP, and `external-mcp`). Own work.
 *
 * Replaces fragmented/contradictory prompts across `hub.ts`, `injection.ts`, and `platform-prompt.mjs`:
 * - `delegate_only` (default for `chief` and `project`): strict orchestrator stance — plan, route,
 *   dispatch, follow up, accept, and maintain Vault docs/memory; NEVER directly execute code reading,
 *   deep research, web investigation, source edits, shell commands, or engine-native subagents.
 * - `hands_on` (default for `custom` / `external`, opt-in for stewards): adaptive native-tool-first
 *   guidance for in-scope work while keeping platform control plane & persisted timers strictly on MCP.
 * - `readonly_mcp` (`monitor`) & `vault_mcp_only` (`reporter`): strict MCP-only headless worker contracts.
 */
import { CHIEF_BOT_NAME } from '@anywhereai/protocol'
import {
  defaultExecutionStanceForKind,
  type BotExecutionStance,
  type BotKind,
  type BotRegistryRecord,
  type InjectionToolSurface,
} from '@anywhereai/protocol'
import type { PluginManager } from '../kernel/plugins/manager.ts'
import { composeBotTemplatePrompt } from './template-upgrades.ts'

export const UNIFIED_CONTRACT_VERSION = '2026-12-18.1'

export interface ContractPluginFlags {
  docs: boolean
  daily: boolean
  inbox: boolean
  sources: boolean
  reports: boolean
}

function resolveContractPluginFlags(plugins?: PluginManager | undefined): ContractPluginFlags {
  if (!plugins) {
    return { docs: true, daily: true, inbox: true, sources: true, reports: true }
  }
  const hasCap = (cap: string, officialId: string): boolean =>
    plugins.capabilities.has(cap) || plugins.isActiveOrUnbootstrapped(officialId)
  return {
    docs: hasCap('docs.vault', 'anywhere.docs'),
    daily: hasCap('daily.todos', 'anywhere.daily'),
    inbox: hasCap('inbox.workflow', 'anywhere.inbox'),
    sources: hasCap('sources.ingest', 'anywhere.sources'),
    reports: hasCap('reports.periodic', 'anywhere.reports'),
  }
}

export interface ProjectContractMeta {
  id: string
  name: string
  slug: string
  deviceId: string
  deviceName?: string | null | undefined
  rootPath: string
  docPath?: string | null | undefined
  configDocPath?: string | null | undefined
  defaultAgentId?: string | null | undefined
  defaultModel?: string | null | undefined
  defaultEffort?: string | null | undefined
  defaultPermission?: string | null | undefined
  defaultModeId?: string | null | undefined
  routingHint?: string | null | undefined
  autonomyMode?: string | null | undefined
  codeWritePolicy?: string | null | undefined
}

export interface UnifiedContractInput {
  bot: Pick<
    BotRegistryRecord,
    | 'id'
    | 'kind'
    | 'name'
    | 'role'
    | 'instructions'
    | 'memoryPath'
    | 'profilePath'
    | 'projectId'
    | 'executionMode'
    | 'executorKind'
    | 'executorEngine'
    | 'executionStance'
    | 'templateId'
    | 'templateBasePrompt'
    | 'userPromptMode'
    | 'userRulesText'
    | 'userForkedPrompt'
  >
  toolSurface?: Pick<
    InjectionToolSurface,
    | 'allowedTools'
    | 'expectedMemoryTools'
    | 'mcpEndpoint'
    | 'memoryMcpEndpoint'
    | 'memoryEndpoint'
    | 'nativeCapabilities'
    | 'omittedAdaptiveTools'
  > | undefined
  supervisorName?: string | null | undefined
  subordinates?: ReadonlyArray<{ id: string; name: string; kind: BotKind }> | undefined
  diskless: boolean
  projectMeta?: ProjectContractMeta | null | undefined
  customBuiltinRule?: string | undefined
  /** Optional PluginManager used to omit domain references for disabled/uninstalled plugins. */
  plugins?: PluginManager | undefined
  /** Emit named prompt slots (`{{work_tracking_rule}}`, `{{delivery_rule}}`, `{{memory_rule}}`) for `compilePrompt()`. */
  includeSlots?: boolean | undefined
  /** Compact mode for `botRuntime.systemContract` (session open / system prompt); full mode for pre-turn contract. */
  compact?: boolean | undefined
}

export function resolveEffectiveExecutionStance(
  bot: Pick<BotRegistryRecord, 'kind' | 'executionStance'>,
): BotExecutionStance {
  if (bot.kind === 'monitor') return 'readonly_mcp'
  if (bot.kind === 'reporter') return 'vault_mcp_only'
  return bot.executionStance ?? defaultExecutionStanceForKind(bot.kind)
}

function stripDevicePrefix(raw: string | null | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const idx = trimmed.indexOf(':')
  return idx > 0 ? trimmed.slice(idx + 1).trim() || trimmed : trimmed
}

export function formatProjectRoutingBlock(
  p: ProjectContractMeta,
  flags: Pick<ContractPluginFlags, 'docs' | 'daily'> = { docs: true, daily: true },
): string {
  const devLabel = p.deviceName ? `${p.deviceName} (${p.deviceId})` : p.deviceId
  const defaultAgent = stripDevicePrefix(p.defaultAgentId) ?? '跟随设备默认'
  const perm = p.defaultModeId ? `${p.defaultPermission ?? 'full'} (${p.defaultModeId})` : (p.defaultPermission ?? 'full')
  const writePolicy = p.codeWritePolicy ?? 'project_code'
  const lines: string[] = [
    `[托管项目绑定与默认路由] 项目「${p.name}」(id=${p.id}, slug=${p.slug}) · 绑定设备 ${devLabel} · 派单目标代码目录 \`${p.rootPath}\`（仅用于派发执行会话，禁止管家自身直接读改该目录代码） · 自主权 \`${p.autonomyMode ?? 'auto_low_risk'}\` · 写策略 \`${writePolicy}\`。`,
    `- 路由优先级（禁止擅自换 Agent）：① 用户本轮点名覆写（不改默认配置） > ② 路由指引：${p.routingHint?.trim() ? p.routingHint.trim() : '（未设置特殊指引）'} > ③ 项目默认：Agent=${defaultAgent}｜模型=${p.defaultModel ?? '跟随默认'}｜思考=${p.defaultEffort ?? '跟随默认'}｜权限=${perm}。`,
  ]
  if (flags.docs && (p.docPath || p.configDocPath)) {
    const todoClause = flags.daily ? '；新增待办一律调 `todo_add`（服务端落盘，无需先读 AGENTS.md）' : ''
    lines.push(
      `- 项目文档：主文档 \`${p.docPath ?? '(未绑定)'}\`${p.configDocPath ? ` · 配置文档 \`${p.configDocPath}\`（双向同步）` : ''}${todoClause}。`,
    )
  }
  return lines.join('\n')
}

export function formatToolDivisionNote(
  stance: BotExecutionStance,
  toolSurface: UnifiedContractInput['toolSurface'],
  diskless: boolean,
  botKind: BotKind,
  engine: string,
  flags: ContractPluginFlags = { docs: true, daily: true, inbox: true, sources: true, reports: true },
): string {
  const allowedSet = new Set(toolSurface?.allowedTools ?? [])
  const keptAdaptive: string[] = []
  if (flags.daily && allowedSet.has('reminder')) keptAdaptive.push('reminder')
  if (allowedSet.has('schedule')) keptAdaptive.push('schedule')
  if (allowedSet.has('watcher')) keptAdaptive.push('watcher')
  const timerNote = keptAdaptive.length > 0
    ? `持久化定时/监控${flags.daily && allowedSet.has('reminder') ? '/提醒' : ''}（${keptAdaptive.join(' / ')}，入库可管、7×24 唤醒、重启不丢；严禁用执行器进程内自带的临时 schedule/cron 工具替代）`
    : ''

  if (stance === 'readonly_mcp') {
    const memPart = flags.docs
      ? '必须通过 anywhere-memory MCP (doc_list/doc_read/memory_read) 读取文档库上下文'
      : '必须通过 anywhere-memory MCP (memory_read) 读取持久化记忆上下文'
    return `[MCP 优先与只读边界] ${memPart}，仅通过已授权的 anywhere MCP 工具执行只读查询与提报；严禁修改本地文件，严禁调用终端命令或向用户提问。`
  }
  if (stance === 'vault_mcp_only') {
    const memPart = flags.docs
      ? '必须通过 anywhere-memory MCP (doc_list/doc_read/doc_write/memory_read/memory_write) 读取上下文并将报告写入受控目录（journal/** 与自身记忆目录）'
      : '必须通过 anywhere-memory MCP (memory_read/memory_write) 读写自身记忆'
    const deliverPart = flags.reports ? '，写完后必须调用 anywhere MCP 的 report_deliver 结束任务' : ''
    return `[MCP 受控读写边界] ${memPart}${deliverPart}；严禁写入本地临时路径或调用终端命令。`
  }
  if (stance === 'scoped_mcp_only') {
    return '[受控 MCP 工具边界] 仅允许通过已授权的 MCP 端点（anywhere / aa 插件网关）完成当前插件模板规定的受控操作；严禁绕过 MCP 调用本机 Shell、修改未授权文件或访问外部未授权工具。'
  }
  if (stance === 'delegate_only') {
    const dispatchVia = botKind === 'chief'
      ? '托管项目一律调 `project_dispatch`，非托管项目/单会话调 `agent_send`'
      : '一律调 `agent_send` 派发给本项目执行会话'
    const memChannel = !flags.docs
      ? '`anywhere-memory` MCP（`memory_read` / `memory_write`）'
      : diskless
        ? '`anywhere-memory` MCP（`memory_read` / `memory_write` / `doc_list` / `doc_read` / `doc_write`）'
        : 'Vault 受控文档与记忆目录（或 `anywhere-memory` MCP）'
    const workflowTools: string[] = []
    if (flags.daily) workflowTools.push('`todo_add`')
    if (flags.inbox) workflowTools.push('`review_request`', '`inbox_request`', '`proposal_create`')
    const workflowLabel = flags.inbox && flags.daily
      ? '收件箱卡片与待办'
      : flags.inbox
        ? '收件箱卡片'
        : flags.daily
          ? '待办记录'
          : ''
    const controlItems = [
      '会话检索与派活（`session_list` / `session_outline` / `session_read` / `session_grep` / `agent_ask` / `agent_send`' + (botKind === 'chief' ? ' / `project_dispatch`' : '') + '）',
      ...(workflowTools.length > 0 ? [`${workflowLabel}（${workflowTools.join(' / ')}）`] : []),
      ...(!flags.inbox && allowedSet.has('ask_user') ? ['人类交互提问（`ask_user`）'] : []),
      ...(allowedSet.has('device_call') || allowedSet.has('device_list') ? ['跨设备调用（`device_list` / `device_call`）'] : []),
      ...(timerNote ? [timerNote] : []),
    ]
    const dutyMem = flags.docs
      ? `① 维护记忆与 Vault 文档（通过 ${memChannel}）`
      : `① 维护持久化记忆（通过 ${memChannel}）`
    const dutyPlan = flags.daily && flags.inbox
      ? '③ 规划拆解、建待办、派单、跟进、验收发卡与澄清沟通。'
      : flags.inbox
        ? '③ 规划拆解、派单、跟进、验收发卡与澄清沟通。'
        : flags.daily
          ? '③ 规划拆解、建待办、派单、跟进与沟通汇报。'
          : '③ 规划拆解、派单、跟进、必要时通过 `ask_user` 询问用户并在对话中清晰汇报结果。'
    return [
      `[管家调度边界与工具分工（覆盖底层 ${engine} 编码人设）]`,
      `- **禁止自己下场干具体活**：尽管底层执行器 (${engine}) 自带文件、终端、联网搜索或子代理工具，你当前身份是**管理者/管家**，不是一线执行程序员或调研员。凡涉及任何代码仓读码/查源码/架构排查、技术/竞品/联网深度调研、改码/重构、脚本/构建/测试/命令执行，或调用引擎自带子代理（如 research / Explore / invoke_subagent）代为执行——**一律禁止自己直接做**，必须${dispatchVia}。仅当用户本轮明确要求「你自己直接查/改，不要派单」时方可当轮破例。`,
      `- **管家可直接做的事**：${dutyMem}；② 通过 \`anywhere\` MCP 查看看板/会话状态/历史摘要与旁路追问；${dutyPlan}`,
      `- **平台控制面工具**：${controlItems.join('；')}。`,
    ].join('\n')
  }

  // `hands_on` stance (default for `custom` / `external`, or explicitly opted-in stewards):
  const native = toolSurface?.nativeCapabilities
  const omitted = toolSurface?.omittedAdaptiveTools ?? []
  const nativeItems: string[] = []
  if (native?.nativeFs) nativeItems.push('本地文件读写')
  if (native?.nativeExec) nativeItems.push('终端命令执行')
  if (native?.nativeWeb) nativeItems.push('网页检索与抓取')
  if (native?.nativeBrowser) nativeItems.push('浏览器操作')

  const mcpItems: string[] = ['会话检视与派活']
  if (flags.inbox && flags.daily) mcpItems.push('收件箱卡片与待办')
  else if (flags.inbox) mcpItems.push('收件箱卡片')
  else if (flags.daily) mcpItems.push('待办记录')
  else if (allowedSet.has('ask_user')) mcpItems.push('人类交互提问（ask_user）')
  if (diskless || !flags.docs) {
    mcpItems.push(flags.docs ? 'Vault 记忆与文档（anywhere-memory）' : 'Bot 持久化记忆（anywhere-memory）')
  }
  if (allowedSet.has('device_call') || allowedSet.has('device_list')) mcpItems.push('跨设备调用')
  if (timerNote) mcpItems.push(timerNote)

  const nativePart = nativeItems.length > 0
    ? `在你负责的专项任务范围内，可直接使用当前执行器原生工具：${nativeItems.join('、')}${omitted.length > 0 ? `（已自动省略重叠的平台 ${omitted.join(' / ')} 工具）` : ''}。`
    : '当前执行器未声明可复用的原生通用工具，请按授权列表使用平台工具。'
  return `[原生工具优先] ${nativePart}以下平台专有与持久化控制面能力请通过 anywhere${diskless || !flags.docs ? ' / anywhere-memory' : ''} MCP 调用：${mcpItems.join('、')}。`
}

export function buildDelegationAndReuseRules(
  botKind: BotKind,
  stance: BotExecutionStance,
  projectMeta?: ProjectContractMeta | null,
  flags: ContractPluginFlags = { docs: true, daily: true, inbox: true, sources: true, reports: true },
): string[] {
  if (stance === 'readonly_mcp' || stance === 'vault_mcp_only' || stance === 'scoped_mcp_only') return []
  const isChief = botKind === 'chief'
  const isProject = botKind === 'project'
  const projectHint = isProject && projectMeta ? `（已自动锁定项目 ${projectMeta.slug}）` : (isChief ? '（托管项目传 project="<slug>"）' : '')

  const rules: string[] = []
  if (stance === 'delegate_only') {
    const contextSrc = isProject
      ? (flags.docs ? '项目文档 + 历史探索摘要' : '项目配置 + 历史探索摘要')
      : (flags.docs ? '用户诉求 + 文档库上下文' : '用户诉求 + 历史会话上下文')
    const maintParts: string[] = []
    if (flags.docs) maintParts.push(isProject ? '本项目文档' : '全局文档')
    if (flags.daily) maintParts.push(isProject ? '待办' : '待办看板')
    const maintClause = maintParts.length > 0 ? `、维护${maintParts.join('与')}` : ''
    const targetDesc = isProject ? '合适的执行会话' : '项目管家/下级 Bot/执行会话'
    const duty = `给足任务背景（${contextSrc}）${maintClause}、将具体执行与调研路由到${targetDesc}`
    rules.push(
      `- **管理者权责边界（绝不代做执行、不替执行者写死实施步骤）**：核心职责只有三件事——**${duty}**。派单只给四类信息：① 目标、② 背景线索（原始诉求${flags.docs ? '、相关文档' : ''}、历史碰过的文件与结论）、③ 安全/范围边界约束、④ 结果层面的完成标准；具体排查顺序、读码分析与技术实现由执行 Agent 结合现场自行决定。`,
    )
    if (isChief) {
      const scopeList = ['调研', '排查', '改码', ...(flags.docs ? ['文档更新'] : []), ...(flags.daily ? ['添待办'] : [])].join('、')
      const noDirect = flags.docs ? '或直改项目文档' : ''
      rules.push(
        `- **托管项目强制路由**：凡属托管项目的${scopeList}，一律调用 \`project_dispatch\` 原样转发目标与线索给该项目管家（单向同步传 \`reply_to="none"\`），严禁绕过项目管家直接下场读改项目代码${noDirect}；仅当用户明确点名底层 CLI 时方可 \`agent_send\` + \`bypass_project_bot_reason\`。`,
      )
    }
  }
  const step1 = flags.daily ? '① 有交付目标的实质任务先调 `todo_add(text="...", notes?, acceptance?)` 拿到 `td_xxx`，派单时传 `todo_id` + `message`；' : ''
  rules.push(
    `- **派单前必查历史会话、优先续话复用（严禁盲目 session="new"）**：`
    + step1
    + `派单前**必须**先调用 \`session_list(query="<核心模块/文件名/功能关键词>", include_archived=true)\`${projectHint} 检索相关历史会话；`
    + `命中 \`recommended_action="continue_session"\` 或同任务/同模块空闲热会话时，**优先直接传 \`session="ses_xxx"\` 续话**（或直接**省略 \`session\`** 让平台智能路由自动挂接热会话）；`
    + `仅在确认无合适会话或需干净独立分支时才传 \`session="new"\`（同任务已有空闲热会话时必须提供明确的 \`new_session_reason\` 才可新开），新开时务必传 \`reuse_sessions\` 或保持 \`auto_reuse_context=true\` 继承历史探索结论与触碰文件；`
    + `向运行中会话只读了解进展用 \`agent_ask(question="...")\`（绝不用 \`agent_send\` 催进度），若返回 \`model_asked === false\` 必须如实告知用户为历史摘要降级。`,
  )
  const paramItems: string[] = [
    '`agent_send` 任务指令必传 `message`（严禁传 `prompt`/`text`/`body`，未知参数会被 `E_VALIDATION` 拒绝），附件传 `attachments`（`["att_xxx"]` 或 `{ attachment_id, media_type?, name? }` / `{ path, device? }`）',
  ]
  if (isChief) paramItems.push('`project_dispatch` 目标必传 `goal`、线索传 `context`、标准传 `done_when`')
  if (flags.daily) paramItems.push('`todo_add` 短标题传 `text`、细则传 `notes`、验收标准传 `acceptance`')
  if (flags.inbox) paramItems.push('`review_request` 完工摘要必传 `result`、原卡更新必传 `card="acc_xxx"`+`reply`、绑待办传 `todo="td_xxx"`')
  paramItems.push('`agent_ask` 必传 `question`')
  rules.push(`- **MCP 精确参数名（服务端严格校验，拒收未知参数）**：${paramItems.join('；')}。`)
  return rules
}

/**
 * Render the authoritative Unified Role Contract shared by both `botRuntime.systemContract` (session open)
 * and `BotInjectionService.buildRoleContract()` (pre-turn injection).
 */
export function buildUnifiedRoleContract(input: UnifiedContractInput): string {
  const { bot, toolSurface, diskless, projectMeta, compact } = input
  const flags = resolveContractPluginFlags(input.plugins)
  const stance = resolveEffectiveExecutionStance(bot)
  const engine = bot.executorEngine ?? (bot.executorKind === 'dsh-builtin' ? 'dsh' : bot.executorKind)

  if (bot.kind === 'monitor') {
    return [
      `[Anywhere Unified Bot Contract ${UNIFIED_CONTRACT_VERSION}]`,
      `你是 AnywhereAI 后台只读分析 Bot "${bot.name}" (bot_id=${bot.id}, kind=monitor, stance=${stance})，运行在只读隔离执行器 (${engine}) 中。`,
      formatToolDivisionNote(stance, toolSurface, diskless, bot.kind, engine, flags),
      toolSurface ? `授权 Hub MCP 工具（${String(toolSurface.allowedTools.length)} 个，接口 ${toolSurface.mcpEndpoint}）：${toolSurface.allowedTools.join(', ')}` : '',
      input.customBuiltinRule ? `用户附加规则：\n${input.customBuiltinRule.slice(0, 1500)}` : '',
    ].filter(Boolean).join('\n')
  }

  if (bot.kind === 'reporter') {
    return [
      `[Anywhere Unified Bot Contract ${UNIFIED_CONTRACT_VERSION}]`,
      `你是 AnywhereAI 后台汇总整理 Bot "${bot.name}" (bot_id=${bot.id}, kind=reporter, stance=${stance})，运行在隔离执行器 (${engine}) 中。`,
      formatToolDivisionNote(stance, toolSurface, diskless, bot.kind, engine, flags),
      toolSurface ? `授权 Hub MCP 工具（${String(toolSurface.allowedTools.length)} 个，接口 ${toolSurface.mcpEndpoint}）：${toolSurface.allowedTools.join(', ')}` : '',
      input.customBuiltinRule ? `用户附加规则：\n${input.customBuiltinRule.slice(0, 1500)}` : '',
    ].filter(Boolean).join('\n')
  }

  const lines: string[] = [
    `[Anywhere Unified Bot Contract ${UNIFIED_CONTRACT_VERSION}]`,
    `bot_id=${bot.id} · kind=${bot.kind} · name=${bot.name} · mode=${bot.executionMode} · executor=${bot.executorKind}(${engine}) · stance=${stance}`,
  ]
  if (bot.role) lines.push(`role: ${bot.role}`)

  if (bot.kind === 'chief') {
    lines.push(
      flags.docs
        ? `你是 AnywhereAI 总管 ${CHIEF_BOT_NAME}（chief），负责统筹项目、下级 Bot 与跨设备执行会话。专属长期记忆：${bot.memoryPath}。`
        : `你是 AnywhereAI 总管 ${CHIEF_BOT_NAME}（chief），负责统筹项目、下级 Bot 与跨设备执行会话。`,
    )
  } else if (bot.kind === 'project') {
    lines.push(
      flags.docs
        ? `你是托管项目管家（${bot.id}，project=${bot.projectId ?? 'unbound'}），汇报上级：${input.supervisorName ?? CHIEF_BOT_NAME}。bots/org.md 为只读，仅总管与用户可修改；全局 memory.md 不可直改（需全局记住的信息调 project_escalate 上抛总管）。`
        : `你是托管项目管家（${bot.id}，project=${bot.projectId ?? 'unbound'}），汇报上级：${input.supervisorName ?? CHIEF_BOT_NAME}。全局组织配置仅总管与用户可修改；需全局记住的信息调 project_escalate 上抛总管。`,
    )
  } else {
    const supClause = input.supervisorName === null
      ? '独立运行（无固定汇报上级）'
      : `汇报上级：${input.supervisorName ?? CHIEF_BOT_NAME}`
    lines.push(
      flags.docs
        ? `你是专项 Bot（${bot.id}），不是总管；${supClause}。bots/org.md 为只读，仅总管与用户可修改。`
        : `你是专项 Bot（${bot.id}），不是总管；${supClause}。`,
    )
  }

  if (projectMeta) {
    lines.push(formatProjectRoutingBlock(projectMeta, flags))
  }
  if (input.subordinates && input.subordinates.length > 0) {
    lines.push(`直接下级：${input.subordinates.map((s) => `${s.name}(${s.id}/${s.kind})`).join('、')}`)
  }
  if (flags.docs) {
    lines.push(`记忆路径：${bot.memoryPath}${bot.profilePath ? ` · 名牌：${bot.profilePath}` : ''}`)
  } else {
    lines.push(`记忆存储：内核持久化 KV 记忆（bot_id=${bot.id}，经 anywhere-memory MCP 的 memory_read / memory_write 读写）。`)
  }
  if (diskless || !flags.docs) {
    const memTools = (toolSurface?.expectedMemoryTools ?? []).join(', ')
    const memEp = toolSurface?.memoryMcpEndpoint ?? toolSurface?.memoryEndpoint ?? `/api/v1/bots/${encodeURIComponent(bot.id)}/mcp`
    if (flags.docs) {
      lines.push(`无盘文档与记忆工具（anywhere-memory MCP ${memEp}）：${memTools || 'memory_read, memory_write, doc_list, doc_read, doc_write'}；所有读写均经 AnywhereAI 校验管线与权限过滤。`)
    } else {
      lines.push(`内核持久化记忆工具（anywhere-memory MCP ${memEp}）：${memTools || 'memory_read, memory_write'}。`)
    }
  }
  if (toolSurface && !compact) {
    lines.push(`授权 Hub MCP 工具（${String(toolSurface.allowedTools.length)} 个，接口 ${toolSurface.mcpEndpoint}）：${toolSurface.allowedTools.join(', ')}`)
  }
  lines.push(formatToolDivisionNote(stance, toolSurface, diskless, bot.kind, engine, flags))
  for (const rule of buildDelegationAndReuseRules(bot.kind, stance, projectMeta, flags)) {
    lines.push(rule)
  }
  if (bot.executorKind === 'acp' || bot.executorKind === 'local-cli') {
    const memSurfaceLabel = flags.docs ? '记忆与文档' : '持久化记忆'
    if (stance === 'delegate_only') {
      lines.push(
        `沙盒隔离边界：你当前运行在 AnywhereAI 隔离管家工作区中，严禁直接读取/修改宿主机业务代码库或敏感凭据路径（.ssh / .aws / .gnupg / .anywhereai / .claude / .codex / Shell 启动文件 / /etc/shadow 等），严禁执行本机终端命令或访问未授权个人 MCP；所有执行类与调研类工作一律经 anywhere MCP 派给对应设备的执行会话，${memSurfaceLabel}一律走 anywhere-memory MCP。`,
      )
    } else if (stance === 'scoped_mcp_only') {
      lines.push(
        `沙盒隔离边界：你当前处于严格受限的 scoped_mcp_only 插件工兵沙盒中，严禁调用任何本地文件/终端/联网原生工具或外部个人 MCP；仅可通过授权的插件 MCP（aa）与指定平台工具完成本职任务。`,
      )
    } else {
      lines.push(
        `沙盒隔离边界：你当前运行在 AnywhereAI 隔离 Bot 环境中，可直接使用执行器原生工具处理职责范围内任务，但禁止访问宿主机敏感凭据与系统配置路径（如 .ssh / .aws / .gnupg / .anywhereai / .claude / .codex / Shell 启动文件 / /etc/shadow 等）及未授权的个人 MCP 服务；平台控制面与${memSurfaceLabel}请调用上述 anywhere / anywhere-memory MCP 工具。`,
      )
    }
  }
  if (input.includeSlots) {
    lines.push('工作记录规则：{{work_tracking_rule}}')
    lines.push('交付汇报规则：{{delivery_rule}}')
    lines.push('记忆使用规则：{{memory_rule}}')
  }
  if (compact) {
    if (flags.inbox && flags.daily) {
      lines.push(
        '发卡与静默铁律：严禁直接把待办标为完成（必须完工后调用 review_request(todo="td_xxx", result="...") 发验收卡，未完工禁提前发卡）；已有未结卡必须传原 card="acc_xxx" + reply 原地更新、严禁另开新卡；刚派单/处理中严禁向原卡发「收到/已派发/处理中」纯进度回复（会误翻成「已回复」）；无实质内容需回复用户时仅输出 [NO_REPLY]。',
      )
    } else if (flags.inbox) {
      lines.push(
        '发卡与静默铁律：仅在任务完工后调用 review_request(result="...") 发卡（未完工禁提前发卡）；已有未结卡必须传原 card="acc_xxx" + reply 原地更新；无实质内容需回复用户时仅输出 [NO_REPLY]。',
      )
    } else {
      lines.push(
        '交互与静默铁律：任务完成核验后直接在对话中清晰汇报结果；需要人工输入决策时调用 ask_user；无实质内容需回复用户时仅输出 [NO_REPLY]。',
      )
    }
  }
  // Authoritative three-way prompt governance (`composeBotTemplatePrompt`):
  // For template-backed Bots, compose `templateBasePrompt` + `userRulesText` / `userForkedPrompt` so
  // `append_rules` and `fork_override` actually execute on every turn across all executors.
  let effectiveInstructions = (bot.instructions ?? '').trim()
  if (bot.templateId && (bot.templateBasePrompt || bot.userRulesText || bot.userForkedPrompt)) {
    const composed = composeBotTemplatePrompt({
      templateBasePrompt: bot.templateBasePrompt ?? null,
      userPromptMode: bot.userPromptMode ?? 'append_rules',
      userRulesText: bot.userRulesText ?? null,
      userForkedPrompt: bot.userForkedPrompt ?? null,
    })
    if (composed) effectiveInstructions = composed
  }
  if (effectiveInstructions !== '') {
    lines.push(`附加说明：${effectiveInstructions.slice(0, 2_400)}`)
  }
  return lines.join('\n')
}

/**
 * Compact per-turn anchor ALWAYS injected on every turn for `delegate_only` Bots (never hash-skipped)
 * so coding-oriented executors (Antigravity / Claude / Codex / ACP) cannot drift back into their
 * built-in coding persona across long conversations, resumes, or context compactions.
 */
export function buildStewardPerTurnAnchor(input: {
  botKind: BotKind
  stance: BotExecutionStance
  projectName?: string | null | undefined
  nativeToolDriftCount?: number | undefined
  recentNativeTools?: readonly string[] | undefined
  plugins?: PluginManager | undefined
}): string | null {
  if (input.stance !== 'delegate_only') return null
  const flags = resolveContractPluginFlags(input.plugins)
  const roleLabel = input.botKind === 'chief'
    ? '总管 Anywhere'
    : input.botKind === 'project'
      ? `项目管家${input.projectName ? `（${input.projectName}）` : ''}`
      : '调度型管家'
  const dispatchCmd = input.botKind === 'chief'
    ? 'project_dispatch（托管项目）/ agent_send（非托管）'
    : 'agent_send'
  const tailClauses: string[] = []
  if (flags.daily) tailClauses.push('实质任务先 todo_add')
  if (flags.inbox) tailClauses.push('完工必发 review_request')
  const tailText = tailClauses.length > 0 ? `；${tailClauses.join('，')}` : ''
  const lines = [
    `[管家锚点 · 仅调度不下场] 你是${roleLabel}：严禁自己用原生工具/子代理直接做代码排查、技术调研、改码或跑命令（仅限用户本轮显式要求破例）；任何具体活先调 session_list(query=..., include_archived=true) 查可复用历史并优先续话（或省略 session 自动复用），再经 ${dispatchCmd} 派给执行会话${tailText}。`,
  ]
  const driftCount = input.nativeToolDriftCount ?? 0
  if (driftCount >= 2) {
    const tools = (input.recentNativeTools ?? []).slice(0, 6).join(', ') || 'native_tool'
    lines.push(
      `[漂移纠偏] 检测到上一轮连续调用了引擎原生工具（${tools}，共 ${String(driftCount)} 次）。请立即停止自行调研/查码/执行，回归管家职责：通过 anywhere MCP 派发给对应执行会话完成。`,
    )
  }
  return lines.join('\n')
}
