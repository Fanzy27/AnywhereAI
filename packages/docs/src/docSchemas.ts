// Single-source-of-truth cognitive-psychology-grounded schemas for every AnywhereAI document type,
// plus pure helpers for the persistent Agent Memory & Live Vault Atlas document (`memory.md`).
// Pure, React-free; imported by guideSeeds.ts, server/core/src/docs/memory.ts, and web templates.

import type { Lang } from './types.ts'
import { FIXED_SECTIONS, parseFrontmatter } from './validate.ts'

export const MEMORY_PATH = 'memory'
export const VAULT_ATLAS_START = '<!-- vault-atlas:start -->'
export const VAULT_ATLAS_END = '<!-- vault-atlas:end -->'

/** Semantic layer of a document type:
 *  - `entity`: first-class objects (projects, areas, people, papers)
 *  - `subdoc`: attached logs/decisions belonging to a parent entity (never shown as top-level project cards)
 *  - `temporal`: chronological or general capture records (daily, reviews, calendar, tasks, note)
 *  - `meta`: system configuration & agent memory/guides
 */
export type DocRole = 'entity' | 'subdoc' | 'temporal' | 'meta'

/** Intended primary reader of a document (`human` default for main docs; `agent` routes doc to Agent & System tier). */
export type DocAudience = 'human' | 'agent'

/**
 * Logical display tier for Docs sidebar & search (v4 E1):
 *  - `main`: human-facing main sidebar (`entity` / `temporal` with `audience !== 'agent'`, including `calendar` & `project-decisions`)
 *  - `ai_memory`: dedicated visible entry for `memory.md` (with `vault-atlas` collapsed by default)
 *  - `project_log`: append-only `projects/<slug>/log` folded into the owning project page footer
 *  - `agent_system`: collapsed 「Agent 与系统」 section (`meta`, `bots/*`, `handoffs/*`, `system/*`, `project-config`, `isTodoDetail`, `audience: agent`)
 */
export type DocDisplayTier = 'main' | 'ai_memory' | 'project_log' | 'agent_system'

export interface DocDisplayTierInput {
  path: string
  type?: string | undefined
  body?: string | undefined
  audience?: DocAudience | undefined
  head?: string | undefined
  headings?: readonly string[] | undefined
}

export interface DocTypeSpec {
  type: string
  role: DocRole
  pathPattern: string
  frontmatter: { required: string[]; recommended: string[] }
  /** Canonical required headings pulled from FIXED_SECTIONS (zh / en). Empty when freeform. */
  requiredSections: { zh: string; en: string }[]
  /** Recommended optional sections that reduce cognitive load without failing validation. */
  optionalSections: { zh: string; en: string }[]
  purpose: { zh: string; en: string }
  cognitiveRule: { zh: string; en: string }
}

const req = (type: string): { zh: string; en: string }[] =>
  (FIXED_SECTIONS[type] ?? []).map((v) => ({ zh: v[0], en: v[1] }))

export const DOC_TYPE_SPECS: readonly DocTypeSpec[] = [
  {
    type: 'project',
    role: 'entity',
    pathPattern: 'projects/<slug>（支持子项目 projects/<父>/<子>）',
    frontmatter: { required: ['type', 'created'], recommended: ['status', 'summary', 'deadline', 'area', 'pinned', 'order'] },
    requiredSections: req('project'),
    optionalSections: [{ zh: '关键思路与难点', en: 'Key ideas & challenges' }],
    purpose: { zh: '项目/课题主工作台（单屏可扫视，支持嵌套子项目）', en: 'Project / research-topic cockpit (scannable, supports nested sub-projects)' },
    cognitiveRule: {
      zh: '主文档只留热信息：目标（1-3句）、关键思路与难点（复杂/科研课题用）、下一步（≤3条具体动作）、待办（建议用 tasks project=self 汇总子树）、最近3-5条日志；课题实验与历史全量放子文档，大方向下可嵌套子项目 projects/<父>/<子>',
      en: 'Keep only hot context in the main doc: goal (1-3 sentences), key ideas & challenges, next steps (<=3 concrete actions), tasks (prefer `tasks project=self` to aggregate sub-projects), and latest 3-5 log lines; offload logs/decisions/experiments to child docs and nest sub-projects at projects/<parent>/<child>',
    },
  },
  {
    type: 'project-log',
    role: 'subdoc',
    pathPattern: 'projects/<slug>/log',
    frontmatter: { required: ['type', 'created'], recommended: ['project', 'summary'] },
    requiredSections: req('project-log'),
    optionalSections: [],
    purpose: { zh: '项目/子项目追加式进展与实验日志（附属子文档）', en: 'Append-only project/sub-project progress & experiment log (sub-doc)' },
    cognitiveRule: {
      zh: '按日期倒序追加，记录实验数据、会议进展与踩坑，永不挤占首页项目推进栏',
      en: 'Append reverse-chronologically (experiments, meetings, findings) so the main project page stays concise and never clutters top-level project cards',
    },
  },
  {
    type: 'project-decisions',
    role: 'subdoc',
    pathPattern: 'projects/<slug>/decisions',
    frontmatter: { required: ['type', 'created'], recommended: ['project', 'summary'] },
    requiredSections: req('project-decisions'),
    optionalSections: [],
    purpose: { zh: '项目/子项目关键决策记录（ADR-lite，附属子文档）', en: 'Project/sub-project decision log (ADR-lite sub-doc)' },
    cognitiveRule: {
      zh: '每条写清「背景 / 结论 / 放弃的方案与理由」，避免数周后重复争论同一问题',
      en: 'Record context, decision, and rejected alternatives so you never re-litigate settled choices',
    },
  },
  {
    type: 'project-config',
    role: 'subdoc',
    pathPattern: 'projects/<slug>/config',
    frontmatter: {
      required: ['type', 'created'],
      recommended: ['project_id', 'project', 'name', 'status', 'device_id', 'root_path', 'default_agent', 'default_model', 'default_effort', 'default_permission', 'default_mode', 'autonomy_mode', 'code_write_policy', 'audience'],
    },
    requiredSections: req('project-config'),
    optionalSections: [
      { zh: '路由指引', en: 'Routing hint' },
      { zh: '项目说明', en: 'Description' },
    ],
    purpose: { zh: '托管项目执行配置与路由指引（与项目设置及项目管家默认参数双向同步）', en: 'Managed project execution settings & routing hints (two-way synced with project config & Project Bot tool defaults)' },
    cognitiveRule: {
      zh: '修改此文档或让项目管家修改即可即时生效；「## 路由指引」拥有最高优先级，优先于默认 Agent / 模型 / 思考档位 / 权限',
      en: 'Edit this file directly or ask the Project Bot to update it; `## Routing hint` has highest priority over default agent/model/effort/permission',
    },
  },
  {
    type: 'daily',
    role: 'temporal',
    pathPattern: 'journal/YYYY/MM/YYYY-MM-DD',
    frontmatter: { required: ['type', 'created'], recommended: ['summary'] },
    requiredSections: req('daily'),
    optionalSections: [{ zh: '收尾与明日', en: 'Wrap-up & tomorrow' }],
    purpose: { zh: '每日重点、零摩擦流水记录与晚间收尾', en: 'Daily focus, zero-friction capture, and evening shutdown' },
    cognitiveRule: {
      zh: '今日重点严格 ≤3 条（控制工作记忆负载）；记录区按时间零格式负担随手写；晚间用 2 分钟写「收尾与明日」释放悬念（蔡格尼克效应）并消除次日冷启动成本',
      en: 'Limit focus to <=3 outcomes; capture notes chronologically with zero friction; spend 2 minutes on evening wrap-up + tomorrow’s first step to release mental loops and eliminate morning cold-start',
    },
  },
  {
    type: 'review-week',
    role: 'temporal',
    pathPattern: 'journal/YYYY/YYYY-Www',
    frontmatter: { required: ['type', 'created'], recommended: ['summary'] },
    requiredSections: req('review-week'),
    optionalSections: [
      { zh: '本周推进', en: 'Progress' },
      { zh: '卡点与教训', en: 'Friction & lessons' },
      { zh: '下周主线', en: 'Next week focus' },
    ],
    purpose: { zh: 'ISO 周复盘（归属周四所在年）', en: 'ISO weekly review (owned by Thursday’s year)' },
    cognitiveRule: {
      zh: '只提炼 3 块：本周真正推进了什么、最耗时的卡点/判断偏差、下周 ≤3 条主线，不照抄每日流水',
      en: 'Distill into 3 blocks—real progress, friction/lessons, and <=3 priorities for next week—instead of copying daily logs',
    },
  },
  {
    type: 'review-month',
    role: 'temporal',
    pathPattern: 'journal/YYYY/YYYY-MM',
    frontmatter: { required: ['type', 'created'], recommended: ['summary'] },
    requiredSections: req('review-month'),
    optionalSections: [
      { zh: '本月里程碑', en: 'Milestones' },
      { zh: '方向与节奏复盘', en: 'Direction & pace' },
      { zh: '下月目标', en: 'Next month goals' },
    ],
    purpose: { zh: '月度复盘与方向校准', en: 'Monthly review and direction calibration' },
    cognitiveRule: {
      zh: '拉高视角检视精力分配与长期目标是否对齐，决定下月要「做什么」和「不做/暂停什么」',
      en: 'Zoom out to check alignment between energy spent and long-term goals; decide what to push and what to pause',
    },
  },
  {
    type: 'person',
    role: 'entity',
    pathPattern: 'people/<slug>',
    frontmatter: { required: ['type', 'created'], recommended: ['role', 'org', 'summary'] },
    requiredSections: req('person'),
    optionalSections: [
      { zh: '关注与协作', en: 'Focus & collaboration' },
      { zh: '待跟进', en: 'Follow-ups' },
    ],
    purpose: { zh: '人物上下文与互动备忘', en: 'Person context and interaction log' },
    cognitiveRule: {
      zh: '会前 3 秒恢复关系上下文：顶部基本信息，紧接倒序最近互动，把双方承诺收进待跟进',
      en: 'Restore relational context in 3 seconds before a meeting: basics on top, reverse-chronological contact next, commitments in follow-ups',
    },
  },
  {
    type: 'paper',
    role: 'entity',
    pathPattern: 'knowledge/papers/<slug>',
    frontmatter: { required: ['type', 'created'], recommended: ['authors', 'venue', 'year', 'summary', 'related'] },
    requiredSections: req('paper'),
    optionalSections: [
      { zh: '元数据', en: 'Metadata' },
      { zh: '与我相关', en: 'Relevance' },
    ],
    purpose: { zh: '跨项目复用的他人论文卡片（知识资产，与项目松耦合）', en: 'Reusable external literature card (knowledge asset, loosely linked to projects)' },
    cognitiveRule: {
      zh: '先逼自己写「一句话摘要」（检索线索），笔记聚焦「核心洞见 / 方法 / 证据 / 局限」，并用「与我相关」显式双链到多个 [[projects/...]]（自己推进的论文课题放在 projects/ 下）',
      en: 'Force a one-line summary as a retrieval cue; focus notes on core insight, method, evidence, and limits; link explicitly to your [[projects/...]] under Relevance (your own active paper projects live in projects/)',
    },
  },
  {
    type: 'note',
    role: 'temporal',
    pathPattern: 'knowledge/<slug>（或任意目录）',
    frontmatter: { required: ['type', 'created'], recommended: ['summary', 'tags', 'pinned', 'audience'] },
    requiredSections: req('note'),
    optionalSections: [
      { zh: '核心结论', en: 'Key takeaway' },
      { zh: '展开', en: 'Details' },
      { zh: '关联', en: 'Links' },
    ],
    purpose: { zh: '通用原子笔记、手册与任意子文档', en: 'General-purpose atomic note, runbook, or child document' },
    cognitiveRule: {
      zh: '无强制章节以保零摩擦，推荐倒金字塔「核心结论（3行内）→ 展开 → [[关联]]」把新概念接入既有知识网络',
      en: 'No mandatory headings to preserve capture speed; prefer an inverted pyramid (Key takeaway -> Details -> [[Links]])',
    },
  },
  {
    type: 'tasks',
    role: 'temporal',
    pathPattern: 'inbox/tasks',
    frontmatter: { required: ['type', 'created'], recommended: ['summary'] },
    requiredSections: req('tasks'),
    optionalSections: [{ zh: '等待与搁置', en: 'Waiting / someday' }],
    purpose: { zh: '无归属杂事的统一收件箱', en: 'Single inbox for loose non-project tasks' },
    cognitiveRule: {
      zh: '把脑中零散事项立刻外化到「待办」；委派或被阻塞的事项挪到「等待与搁置」，避免产生虚假紧迫感',
      en: 'Externalize loose tasks immediately into Tasks; move delegated/blocked items to Waiting so they do not create false urgency',
    },
  },
  {
    type: 'area',
    role: 'entity',
    pathPattern: 'life/<slug>',
    frontmatter: { required: ['type', 'created'], recommended: ['summary'] },
    requiredSections: req('area'),
    optionalSections: [
      { zh: '长期标准', en: 'Standards' },
      { zh: '关联项目', en: 'Projects' },
    ],
    purpose: { zh: '无截止日期的长期生活/责任领域', en: 'Ongoing life or responsibility area (no end date)' },
    cognitiveRule: {
      zh: '区分「有终点的项目」与「持续维护的领域」，用领域页聚合旗下项目与底线标准',
      en: 'Separate finite projects from ongoing responsibilities; aggregate related projects and standing criteria here',
    },
  },
  {
    type: 'calendar',
    role: 'temporal',
    pathPattern: 'calendar/YYYY-MM',
    frontmatter: { required: ['type', 'created', 'month'], recommended: [] },
    requiredSections: req('calendar'),
    optionalSections: [],
    purpose: { zh: '按月记录的日程事实来源', en: 'Monthly source-of-truth calendar events' },
    cognitiveRule: {
      zh: '每月一篇按时间排序，只放确定时间锚点，细节链接到项目或日记',
      en: 'One chronologically ordered doc per month for hard time anchors; keep details in project or daily docs',
    },
  },
  {
    type: 'memory',
    role: 'meta',
    pathPattern: 'memory',
    frontmatter: { required: ['type', 'created'], recommended: ['updated', 'summary'] },
    requiredSections: req('memory'),
    optionalSections: [
      { zh: '当前主线', en: 'Current focus' },
      { zh: '偏好与约定', en: 'Preferences & glossary' },
      { zh: '近期阶段背景', en: 'Recent context' },
    ],
    purpose: { zh: 'Agent 长期记忆 + 系统自动维护的文档库精简地图', en: 'Persistent agent memory + auto-maintained compact vault atlas' },
    cognitiveRule: {
      zh: '前半部分（关于我 / 当前主线 / 偏好与约定 / 近期阶段背景）由人与 Agent 共同维护，沉淀身份、当前重点、沟通偏好、专有术语与带过期时间的阶段安排；后半部分「文档库全景」标记内由系统自动刷新，禁止手改',
      en: 'Top half (About me / Current focus / Preferences & glossary / Recent context) is co-maintained by human and agent for durable background, domain acronyms, and time-bounded context; bottom Vault atlas markers are auto-refreshed by the system—never hand-edit inside the markers',
    },
  },
  {
    type: 'bot-org',
    role: 'meta',
    pathPattern: 'bots/org',
    frontmatter: { required: ['type', 'created'], recommended: ['updated', 'root', 'summary'] },
    requiredSections: req('bot-org'),
    optionalSections: [],
    purpose: { zh: 'Bot 组织架构与汇报关系配置（内置总管 chief 为唯一根）', en: 'File-based Bot organization & reporting hierarchy (built-in chief is sole root)' },
    cognitiveRule: {
      zh: '定义各 Bot 谁给谁汇报（默认全部汇报给 chief）；用户与 Bot 可直接用原生文件工具修改 reports_to，系统自动校验环路与根节点',
      en: 'Defines who reports to whom (all non-Chief bots report to chief by default); editable via native file tools with cycle and root validation',
    },
  },
  {
    type: 'bot-profile',
    role: 'meta',
    pathPattern: 'bots/<bot_id>/profile',
    frontmatter: { required: ['type', 'created'], recommended: ['bot_id', 'bot_name', 'kind', 'updated', 'summary'] },
    requiredSections: req('bot-profile'),
    optionalSections: [{ zh: '协作边界与说明', en: 'Collaboration notes' }],
    purpose: { zh: '非总管 Bot 的自维护名牌（职责、擅长与可承接任务）', en: 'Self-maintained nameplate for every non-Chief bot (role, strengths, delegatable tasks)' },
    cognitiveRule: {
      zh: '除总管外每个 Bot 各有一张名牌并由自己维护，让自身明确边界，也让总管和上级准确派发任务',
      en: 'Every non-Chief bot maintains its own nameplate so both the bot and Chief/supervisors know what tasks belong to it',
    },
  },
  {
    type: 'bot-memory',
    role: 'meta',
    pathPattern: 'bots/<bot_id>/memory',
    frontmatter: { required: ['type', 'created'], recommended: ['bot_id', 'bot_name', 'updated', 'summary'] },
    requiredSections: req('bot-memory'),
    optionalSections: [],
    purpose: { zh: '单个 Bot 专属长期记忆（每个 Bot 含总管各一份）', en: 'Dedicated long-term memory for an individual bot (including bots/chief/memory)' },
    cognitiveRule: {
      zh: '存放针对单个 Bot 的长期非共性要求、输出约束与专属经验；全局共性背景与术语仍放根目录 memory.md',
      en: 'Stores long-term bot-specific standing instructions and lessons; keep shared user background and glossary in root memory.md',
    },
  },
] as const

const ROLE_BY_TYPE = new Map<string, DocRole>([
  ...DOC_TYPE_SPECS.map((s) => [s.type, s.role] as const),
  ['system', 'meta'],
  ['workbench', 'meta'],
  ['nav', 'meta'],
  ['guide', 'meta'],
  ['module', 'meta'],
])

/** Semantic layer of any document type; unknown user types default to `'temporal'` (ordinary note-like doc). */
export function docRoleOf(type: string | undefined): DocRole {
  return (type ? ROLE_BY_TYPE.get(type) : undefined) ?? 'temporal'
}

function normalizeDocPathForClassify(rawPath: string): string {
  return rawPath.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').replace(/\.md$/i, '')
}

function unquoteSimpleFm(raw: string | undefined): string {
  if (!raw) return ''
  const v = raw.replace(/\s+#.*$/, '').trim()
  if (v.length >= 2 && ((v[0] === '"' && v.endsWith('"')) || (v[0] === "'" && v.endsWith("'")))) {
    return v.slice(1, -1).trim()
  }
  return v
}

/** Parse explicit frontmatter `audience: human | agent` from a Markdown body, if present. */
export function parseDocAudience(body: string | undefined): DocAudience | undefined {
  if (!body) return undefined
  const fm = parseFrontmatter(body)
  if (!fm || 'unclosed' in fm) return undefined
  const val = unquoteSimpleFm(fm.fields.audience).toLowerCase()
  if (val === 'human' || val === 'agent') return val
  return undefined
}

function parseDocTypeFromBody(body: string | undefined): string | undefined {
  if (!body) return undefined
  const fm = parseFrontmatter(body)
  if (!fm || 'unclosed' in fm) return undefined
  const t = unquoteSimpleFm(fm.fields.type)
  return t || undefined
}

/** True when a path belongs to an Agent/System namespace (`bots/<id>`, `handoffs/<id>`, `system/<name>`, `AGENTS.md`, `_module.md`, `projects/<slug>/config`). */
export function isAgentSystemPath(path: string): boolean {
  const norm = normalizeDocPathForClassify(path)
  if (!norm) return false
  const lower = norm.toLowerCase()
  const base = lower.split('/').pop() ?? ''
  if (lower === 'bots' || lower.startsWith('bots/')) return true
  if (lower === 'handoffs' || lower.startsWith('handoffs/')) return true
  if (lower === 'system' || lower.startsWith('system/')) return true
  if (lower === 'literature/_items' || lower.startsWith('literature/_items/')) return true
  if (base === 'agents' || base === '_module') return true
  if (/^projects\/.+\/config$/.test(lower)) return true
  return false
}

/**
 * Resolve effective document audience (`'human' | 'agent'`).
 * Explicit frontmatter `audience` wins; otherwise system/bot/handoff/config/todo-detail/meta docs
 * (except `memory.md`) resolve to `'agent'`, and all human-facing docs (including `calendar/<YYYY-MM>` and `projects/<slug>/log`) resolve to `'human'`.
 */
export function resolveDocAudience(path: string, type?: string, body?: string): DocAudience {
  const explicit = parseDocAudience(body)
  if (explicit) return explicit
  const norm = normalizeDocPathForClassify(path)
  const lower = norm.toLowerCase()
  const docType = (type?.trim() || parseDocTypeFromBody(body)) || undefined
  if (lower === MEMORY_PATH || docType === 'memory') return 'human'
  if (isAgentSystemPath(norm)) return 'agent'
  if (docType === 'project-config') return 'agent'
  if (docType && docRoleOf(docType) === 'meta') return 'agent'
  if (isTodoDetailDoc({ path: norm, type: docType, head: body ? body.slice(0, 800) : undefined })) return 'agent'
  return 'human'
}

/**
 * Classify a document into its E1 logical display tier (`main` | `ai_memory` | `project_log` | `agent_system`).
 * Accepts either a structured object or positional `(path, type?, body?)`.
 */
export function classifyDocDisplayTier(
  input: DocDisplayTierInput | string,
  typeArg?: string,
  bodyArg?: string,
): DocDisplayTier {
  const opts: DocDisplayTierInput = typeof input === 'string'
    ? { path: input, type: typeArg, body: bodyArg }
    : input
  const norm = normalizeDocPathForClassify(opts.path)
  const lower = norm.toLowerCase()
  const docType = (opts.type?.trim() || parseDocTypeFromBody(opts.body)) || undefined

  // Dedicated visible entry for `memory.md` (with `vault-atlas` collapsed in renderer).
  if (lower === MEMORY_PATH || docType === 'memory') return 'ai_memory'

  const explicitAudience = opts.audience ?? parseDocAudience(opts.body)
  if (explicitAudience === 'agent') return 'agent_system'

  if (docType === 'project-config' || isAgentSystemPath(norm) || (docType && docRoleOf(docType) === 'meta')) {
    return 'agent_system'
  }
  if (isTodoDetailDoc({
    path: norm,
    type: docType,
    head: opts.head ?? (opts.body ? opts.body.slice(0, 800) : undefined),
    headings: opts.headings,
  })) {
    return 'agent_system'
  }

  if (docType === 'project-log' || /^projects\/.+\/log$/.test(lower)) {
    return 'project_log'
  }

  return 'main'
}

/** Generate the Markdown table of all document types + required headings directly from DOC_TYPE_SPECS / FIXED_SECTIONS. */
export function renderDocTypeTable(lang: Lang): string {
  const zh = lang === 'zh'
  const header = zh
    ? ['| `type` | 推荐路径 | 必填 `##` 章节（缺则校验拒绝） | 建议可选章节与认知要点 |', '|---|---|---|---|']
    : ['| `type` | Path convention | Required `##` headings (validated) | Recommended optional sections & rationale |', '|---|---|---|---|']
  const rows = DOC_TYPE_SPECS.map((s) => {
    const reqStr = s.requiredSections.length
      ? s.requiredSections.map((h) => `\`## ${zh ? h.zh : h.en}\``).join(' · ')
      : (zh ? '无固定章节（自由组织）' : 'None (freeform)')
    const optStr = s.optionalSections.length
      ? s.optionalSections.map((h) => `\`${zh ? h.zh : h.en}\``).join(' / ') + (zh ? ' — ' : ' — ') + (zh ? s.purpose.zh : s.purpose.en)
      : (zh ? s.purpose.zh : s.purpose.en)
    return `| \`${s.type}\` | \`${s.pathPattern}\` | ${reqStr} | ${optStr} |`
  })
  return [...header, ...rows].join('\n')
}

/** Generate a fresh `memory.md` seed document containing curated sections + the auto-maintained atlas markers. */
export function renderMemorySeedDoc(lang: Lang, date: string, atlasInner?: string): string {
  const zh = lang === 'zh'
  const inner = (atlasInner?.trim() || (zh ? '_（文档库地图会在文档变更后自动刷新。）_' : '_(The vault atlas refreshes automatically whenever documents change.)_'))
  return zh ? [
    '---',
    'type: memory',
    `created: ${date}`,
    `updated: ${date}`,
    'summary: 个人长期记忆与文档库全景地图（供 Agent 快速建立上下文）',
    '---',
    '# 个人记忆与文档地图',
    '',
    '> 给 Agent 的快速上下文入口。前半部分（关于我 / 当前主线 / 偏好与约定）由你与 Agent 共同维护，系统刷新时原样保留；后半部分「文档库全景」标记内由系统在文档变更后自动更新，请勿手改标记内内容。',
    '',
    '## 关于我',
    '- 身份与方向：',
    '- 工作习惯与沟通风格：',
    '',
    '## 当前主线',
    '- ',
    '',
    '## 偏好与约定',
    '- 专有术语与缩写（如内部框架名、项目简称，写清全称与含义，避免 Agent 误判）：',
    '- 文档与协作偏好：',
    '',
    '## 近期阶段背景',
    '- （跨周有效的阶段安排可写在此处，带 [until: YYYY-MM-DD] 到期自动清理）',
    '',
    '## 文档库全景',
    VAULT_ATLAS_START,
    inner,
    VAULT_ATLAS_END,
    '',
  ].join('\n') : [
    '---',
    'type: memory',
    `created: ${date}`,
    `updated: ${date}`,
    'summary: Persistent personal memory and auto-maintained vault atlas for agents',
    '---',
    '# Personal Memory & Vault Atlas',
    '',
    '> Quick-start context for agents. The top sections (About me / Current focus / Preferences & glossary) are co-maintained by you and agents and preserved verbatim; the Vault atlas block inside the markers below is refreshed automatically by the system—do not hand-edit inside the markers.',
    '',
    '## About me',
    '- Role & focus: ',
    '- Working style & communication preferences: ',
    '',
    '## Current focus',
    '- ',
    '',
    '## Preferences & glossary',
    '- Domain terms & acronyms (define internal frameworks or shorthand here so agents never misguess): ',
    '- Documentation & workflow preferences: ',
    '',
    '## Recent context',
    '- (Time-bounded context with [until: YYYY-MM-DD] auto-cleans after expiry)',
    '',
    '## Vault atlas',
    VAULT_ATLAS_START,
    inner,
    VAULT_ATLAS_END,
    '',
  ].join('\n')
}

/**
 * Update ONLY the `<!-- vault-atlas:start --> ... <!-- vault-atlas:end -->` region of `memory.md`
 * (and `updated:` in frontmatter when the atlas actually changed). Everything written by the user
 * or agents outside those markers is preserved byte-for-byte.
 */
export function mergeMemoryAtlas(
  existingBody: string | undefined,
  atlasInner: string,
  lang: Lang,
  date: string,
): { body: string; changed: boolean } {
  const cleanInner = atlasInner.trim()
  if (!existingBody || !existingBody.trim()) {
    return { body: renderMemorySeedDoc(lang, date, cleanInner), changed: true }
  }
  const startIdx = existingBody.indexOf(VAULT_ATLAS_START)
  const endIdx = startIdx >= 0 ? existingBody.indexOf(VAULT_ATLAS_END, startIdx + VAULT_ATLAS_START.length) : -1
  let next: string
  if (startIdx >= 0 && endIdx > startIdx) {
    const currentInner = existingBody.slice(startIdx + VAULT_ATLAS_START.length, endIdx).trim()
    if (currentInner === cleanInner) return { body: existingBody, changed: false }
    next = existingBody.slice(0, startIdx + VAULT_ATLAS_START.length)
      + '\n' + cleanInner + '\n'
      + existingBody.slice(endIdx)
  } else {
    // Existing memory.md lacks markers (e.g. created manually): append the atlas section cleanly without touching user prose.
    const hasHeading = /^##\s+(文档库全景|Vault atlas)\s*$/im.test(existingBody)
    const suffix = (existingBody.endsWith('\n') ? '' : '\n')
      + (hasHeading ? '\n' : `\n## ${lang === 'zh' ? '文档库全景' : 'Vault atlas'}\n`)
      + VAULT_ATLAS_START + '\n' + cleanInner + '\n' + VAULT_ATLAS_END + '\n'
    next = existingBody + suffix
  }
  // Bump `updated:` in frontmatter only when the atlas body actually changed.
  const fmMatch = /^\uFEFF?---(\r?\n)([\s\S]*?)(\r?\n---(?:\r?\n|$))/.exec(next)
  if (fmMatch) {
    const eol = fmMatch[1]!
    const fmInner = fmMatch[2]!
    const updatedInner = /^updated\s*:[^\r\n]*/m.test(fmInner)
      ? fmInner.replace(/^updated\s*:[^\r\n]*/m, `updated: ${date}`)
      : fmInner + `${eol}updated: ${date}`
    next = (next.startsWith('\uFEFF') ? '\uFEFF' : '') + '---' + eol + updatedInner + fmMatch[3]! + next.slice(fmMatch[0].length)
  }
  return { body: next, changed: next !== existingBody }
}

const PLACEHOLDER_LINE = /^[-*]\s*(?:[^：:]{1,28}[：:]\s*|（[^）]*）\s*|\([^)]*\)\s*)?$/

/**
 * Extract only the human/agent-curated personal memory from `memory.md` (everything before the
 * auto-generated Vault atlas section/markers, ignoring unfilled template placeholders).
 */
export function extractCuratedMemoryText(body: string, maxChars = 1200): string {
  if (!body) return ''
  let text = body.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n?/, '')
  const markerIdx = text.indexOf(VAULT_ATLAS_START)
  if (markerIdx >= 0) text = text.slice(0, markerIdx)
  text = text.replace(/\n##\s+(文档库全景|Vault atlas)\b[\s\S]*$/i, '')

  const sections: { heading: string; lines: string[] }[] = []
  let current: { heading: string; lines: string[] } | null = null
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('# ') || line.startsWith('>')) continue
    const hm = line.match(/^##\s+(.+?)\s*$/)
    if (hm) {
      current = { heading: hm[1], lines: [] }
      sections.push(current)
      continue
    }
    if (!current) continue
    // Skip unfilled template prompts like "- 身份与方向：" or "- "
    if (PLACEHOLDER_LINE.test(line)) continue
    current.lines.push(line)
  }
  const nonEmpty = sections.filter((s) => s.lines.length > 0)
  if (!nonEmpty.length) return ''
  const rendered = nonEmpty.map((s) => `### ${s.heading}\n${s.lines.join('\n')}`).join('\n')
  return rendered.length > maxChars ? rendered.slice(0, maxChars).trimEnd() + '…' : rendered
}

/**
 * Extract only genuinely populated standing rules & working lessons from a per-bot memory doc
 * (`bots/<id>/memory.md`, including `bots/chief/memory.md`), stripping frontmatter, quotes, and empty
 * starter-pack template placeholders.
 */
export function extractBotMemoryText(body: string | undefined, maxChars = 800): string {
  if (!body) return ''
  const text = body.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n?/, '')
  const sections: { heading: string; lines: string[] }[] = []
  let current: { heading: string; lines: string[] } | null = null
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('# ') || line.startsWith('>')) continue
    const hm = line.match(/^##\s+(.+?)\s*$/)
    if (hm) {
      current = { heading: hm[1]!, lines: [] }
      sections.push(current)
      continue
    }
    if (PLACEHOLDER_LINE.test(line)) continue
    if (!current) {
      current = { heading: '', lines: [] }
      sections.push(current)
    }
    current.lines.push(line)
  }
  const nonEmpty = sections.filter((s) => s.lines.length > 0)
  if (!nonEmpty.length) return ''
  const rendered = nonEmpty
    .map((s) => (s.heading ? `### ${s.heading}\n${s.lines.join('\n')}` : s.lines.join('\n')))
    .join('\n')
  return rendered.length > maxChars ? rendered.slice(0, maxChars).trimEnd() + '…' : rendered
}

const TODO_DETAIL_BANNER_RE = /^>\s*(?:所属待办清单|Parent list)[：:]/m
const TODO_DETAIL_SLUG_RE = /(?:^todo[-_]|-(?:td|cand)[a-z0-9]{2,}$)/i

/**
 * Return true when a document is a companion todo-detail note (`inbox/task-details/<slug>`,
 * `projects/<...>/tasks/<slug>`, or legacy `inbox/tasks/<slug>` / `projects/<...>/<slug>` detail note)
 * rather than a durable knowledge/project/structure document.
 * Used to keep `memory.md`'s Vault Atlas and L0 `vault-overview` compact and free of todo-detail noise.
 */
export function isTodoDetailDoc(input: {
  path: string
  type?: string | undefined
  head?: string | undefined
  headings?: readonly string[] | undefined
}): boolean {
  const norm = input.path.replace(/^\/+|\/+$/g, '').replace(/\.md$/i, '')
  const base = norm.split('/').pop() ?? ''
  if (base === 'AGENTS' || base === '_module') return false
  if (norm.startsWith('inbox/task-details/') || norm.startsWith('inbox/tasks/')) return true
  if (input.type && input.type !== 'note') return false
  if (/\/task-details\/.+/.test(norm)) return true
  if (/^projects\/.+\/tasks\/.+/.test(norm)) return true
  if (input.head && TODO_DETAIL_BANNER_RE.test(input.head)) return true
  if (norm.startsWith('projects/')) {
    if (TODO_DETAIL_SLUG_RE.test(base)) return true
    if (Array.isArray(input.headings) && input.headings.length > 0) {
      const hs = new Set(input.headings.map((h) => h.trim().toLowerCase()))
      const hasNotes = hs.has('背景与说明') || hs.has('background') || hs.has('notes')
      const hasAccept = hs.has('验收条件') || hs.has('验收标准') || hs.has('acceptance') || hs.has('acceptance criteria')
      if (hasNotes && hasAccept) return true
    }
  }
  return false
}

const PIN_MARKER_RE = /<!--\s*pin(?:ned)?\s*-->/i
const UNTIL_MARKER_RE = /\[until:\s*(\d{4}-\d{2}-\d{2})\]/i

/** True when a memory bullet line is explicitly pinned by the user (`<!-- pin -->`) and must never be auto-edited/removed. */
export function isMemoryLinePinned(line: string): boolean {
  return PIN_MARKER_RE.test(line)
}

/** Extract an explicit `[until: YYYY-MM-DD]` expiry date from a memory bullet line, if present. */
export function extractMemoryUntilDate(line: string): string | undefined {
  const m = UNTIL_MARKER_RE.exec(line)
  return m?.[1]
}
