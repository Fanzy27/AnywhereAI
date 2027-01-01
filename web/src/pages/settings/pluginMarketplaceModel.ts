/**
 * Pure domain/view-model helpers for the Plugin Store (`#/plugins`) & Settings Marketplace (`#/settings/plugins`).
 * Keeps filtering, curated bundles, consumer presentation derivation, offline/demo catalog fallback,
 * URL/input sanitization, and risk-gate checks React-free for deterministic unit tests.
 */
import {
  resolvePluginText,
  type InstallImpactPreviewView,
  type LocalizedText,
  type MarketplaceBundleView,
  type MarketplaceDiscoverItemView,
  type PluginStoreHighlightView,
  type PluginStorePresentationView,
  type PluginStorePreviewView,
} from '../../lib/api/plugins'

export type MarketplaceTabId = 'discover' | 'installed' | 'archived' | 'developer'

export const MARKETPLACE_CATEGORIES = [
  'all',
  'productivity',
  'knowledge',
  'integration',
  'devtools',
  'research',
  'agent',
  'ui',
] as const

export const MARKETPLACE_TIERS = ['all', 'official', 'verified', 'community_local'] as const

export const REGISTRY_SUBMIT_URL = 'https://github.com/Fanzy27/anywhereai-plugins'
export const MAX_AAPLUG_CLIENT_BYTES = 50 * 1024 * 1024 // 50 MiB
export const MAX_PROFILE_CLIENT_BYTES = 512 * 1024 // 512 KiB
export const MAX_MIGRATION_CLIENT_BYTES = 16 * 1024 * 1024 // 16 MiB

export interface PluginGainChip {
  kind: 'nav' | 'quick' | 'viewer' | 'bot' | 'widget' | 'ai'
  label: LocalizedText
}

export interface ResolvedPluginPresentation {
  icon: string
  accentColor: string
  tagline: LocalizedText
  overview: LocalizedText
  authorName: string
  highlights: PluginStoreHighlightView[]
  preview: PluginStorePreviewView | null
  gains: PluginGainChip[]
}

const DEFAULT_ACCENT_BY_CATEGORY: Record<string, string> = {
  knowledge: '#2563eb',
  productivity: '#0d9488',
  integration: '#0284c7',
  devtools: '#059669',
  research: '#db2777',
  agent: '#7c3aed',
  ui: '#ea580c',
}

const DEFAULT_ICON_BY_ID: Record<string, string> = {
  'anywhere.docs': 'file-text',
  'anywhere.daily': 'calendar-days',
  'anywhere.inbox': 'inbox',
  'anywhere.sources': 'radio',
  'anywhere.reports': 'sparkles',
  'community.git-worktree': 'git-branch',
  'community.literature': 'book-open',
}

const SAFE_HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/

/**
 * Derive consumer-facing presentation copy, accent tint, icon, preview card, and "What you get" gain chips
 * from any plugin catalog item — gracefully falling back when a community plugin omits `manifest.presentation`.
 */
export function resolvePluginPresentation(item: MarketplaceDiscoverItemView): ResolvedPluginPresentation {
  const manifest = (item.manifest && typeof item.manifest === 'object' ? item.manifest : {}) as Record<string, unknown>
  const pres = (manifest['presentation'] && typeof manifest['presentation'] === 'object'
    ? manifest['presentation']
    : undefined) as PluginStorePresentationView | undefined
  const contributes = (manifest['contributes'] && typeof manifest['contributes'] === 'object'
    ? manifest['contributes']
    : {}) as Record<string, unknown>
  const ui = (contributes['ui'] && typeof contributes['ui'] === 'object'
    ? contributes['ui']
    : {}) as Record<string, unknown>

  const rawIcon = typeof manifest['icon'] === 'string' && manifest['icon'].trim()
    ? manifest['icon'].trim()
    : (DEFAULT_ICON_BY_ID[item.id] ?? 'puzzle')
  const rawAccent = typeof pres?.accentColor === 'string' && SAFE_HEX_COLOR_RE.test(pres.accentColor.trim())
    ? pres.accentColor.trim()
    : (DEFAULT_ACCENT_BY_CATEGORY[item.category] ?? '#4f46e5')

  const authorObj = manifest['author'] as { name?: unknown } | undefined
  const authorName = typeof authorObj?.name === 'string' && authorObj.name.trim()
    ? authorObj.name.trim()
    : (item.trustTier === 'official' ? 'AnywhereAI' : 'AnywhereAI Community')

  const gains: PluginGainChip[] = []
  const navItems = Array.isArray(ui['navItems']) ? (ui['navItems'] as Array<{ label?: LocalizedText; placement?: string }>) : []
  const primaryNav = navItems.find((n) => n?.placement === 'primary')
  if (primaryNav?.label) {
    gains.push({
      kind: 'nav',
      label: {
        zh: `侧栏入口「${resolvePluginText(primaryNav.label, 'zh')}」`,
        en: `Sidebar "${resolvePluginText(primaryNav.label, 'en')}"`,
      },
    })
  }
  const quickSettings = Array.isArray(ui['quickSettings'])
    ? (ui['quickSettings'] as Array<{ title?: LocalizedText; kind?: string }>)
    : []
  if (quickSettings.length > 0 && quickSettings[0]?.title) {
    const qsTitle = quickSettings[0].title
    gains.push({
      kind: 'quick',
      label: {
        zh: `快捷设置「${resolvePluginText(qsTitle, 'zh')}」`,
        en: `Quick Settings "${resolvePluginText(qsTitle, 'en')}"`,
      },
    })
  }
  const viewers = Array.isArray(ui['workspaceViewers'])
    ? (ui['workspaceViewers'] as Array<{ title?: LocalizedText }>)
    : []
  if (viewers.length > 0 && viewers[0]?.title) {
    gains.push({
      kind: 'viewer',
      label: {
        zh: `分屏视图「${resolvePluginText(viewers[0].title, 'zh')}」`,
        en: `Split Viewer "${resolvePluginText(viewers[0].title, 'en')}"`,
      },
    })
  }
  const bots = Array.isArray(contributes['botTemplates'])
    ? (contributes['botTemplates'] as Array<{ defaultName?: LocalizedText }>)
    : []
  if (bots.length > 0 && bots[0]?.defaultName) {
    gains.push({
      kind: 'bot',
      label: {
        zh: `内置助手「${resolvePluginText(bots[0].defaultName, 'zh')}」`,
        en: `Bot "${resolvePluginText(bots[0].defaultName, 'en')}"`,
      },
    })
  }
  const widgets = Array.isArray(ui['homeWidgets']) ? ui['homeWidgets'] : []
  if (widgets.length > 0 && gains.length < 3) {
    gains.push({
      kind: 'widget',
      label: { zh: '工作台小组件', en: 'Dashboard Widgets' },
    })
  }
  const tools = Array.isArray(contributes['tools']) ? contributes['tools'] : []
  if (tools.length > 0) {
    gains.push({
      kind: 'ai',
      label: {
        zh: `${tools.length} 项 AI 专属技能`,
        en: `${tools.length} AI Skills`,
      },
    })
  }

  const safeHighlights: PluginStoreHighlightView[] = Array.isArray(pres?.highlights)
    ? pres.highlights.filter(
        (h): h is PluginStoreHighlightView =>
          Boolean(h && typeof h === 'object' && !Array.isArray(h) && (h.title !== undefined || h.description !== undefined)),
      )
    : []

  const rawPreview = pres?.preview
  const safePreview: PluginStorePreviewView | null =
    rawPreview && typeof rawPreview === 'object' && !Array.isArray(rawPreview)
      ? {
          title: rawPreview.title ?? item.displayName,
          lines: Array.isArray(rawPreview.lines)
            ? rawPreview.lines.filter(
                (line): line is LocalizedText =>
                  typeof line === 'string'
                  || Boolean(line && typeof line === 'object' && !Array.isArray(line)),
              )
            : [],
        }
      : null

  return {
    icon: rawIcon,
    accentColor: rawAccent,
    tagline: pres?.tagline ?? item.description,
    overview: pres?.overview ?? item.description,
    authorName,
    highlights: safeHighlights,
    preview: safePreview,
    gains: gains.slice(0, 4),
  }
}

/** Curated offline/fallback scenario bundles matching Core `BUILTIN_MARKETPLACE_BUNDLES`. */
export const BUILTIN_OFFLINE_BUNDLES: readonly MarketplaceBundleView[] = [
  {
    id: 'anywhere-personal-suite',
    name: { zh: '高效个人工作台', en: 'Personal Productivity Suite' },
    tag: { zh: '官方推荐', en: 'Official Pick' },
    tagline: {
      zh: '笔记、待办、收件箱、信息源与每日简报一站配齐，开箱即用。',
      en: 'Docs, daily todos & calendar, inbox, sources, and daily briefings ready out of the box.',
    },
    gradient: 'linear-gradient(135deg, #1d4ed8 0%, #0d9488 100%)',
    pluginIds: ['anywhere.docs', 'anywhere.daily', 'anywhere.inbox', 'anywhere.sources', 'anywhere.reports'],
    mode: 'install',
  },
  {
    id: 'anywhere-research-suite',
    name: { zh: '学术文献精读套件', en: 'Research & Paper Suite' },
    tag: { zh: '科研精选', en: 'Research' },
    tagline: {
      zh: '轻量级 Zotero 文献工作台 + 文档库专属论文笔记 + 日常研究进度管理。',
      en: 'Lightweight Zotero literature workbench, vault-backed paper notes, and daily research tracking.',
    },
    gradient: 'linear-gradient(135deg, #994124 0%, #c26a4a 100%)',
    pluginIds: ['community.literature', 'anywhere.docs', 'anywhere.daily'],
    mode: 'install',
  },
  {
    id: 'anywhere-devops-suite',
    name: { zh: '全栈代码协作套件', en: 'DevOps & Worktree Suite' },
    tag: { zh: '研发协作', en: 'DevOps' },
    tagline: {
      zh: '每会话隔离 Git Worktree + Diff 审查 + 收件箱统一交付验收。',
      en: 'Isolated per-session Git worktrees, sandboxed Diff viewer, and inbox review workflow.',
    },
    gradient: 'linear-gradient(135deg, #047857 0%, #4338ca 100%)',
    pluginIds: ['community.git-worktree', 'anywhere.inbox', 'anywhere.docs'],
    mode: 'install',
  },
  {
    id: 'anywhere-minimal-core',
    name: { zh: '极简纯净对话模式', en: 'Minimal Pure Chat' },
    tag: { zh: '微内核体验', en: 'Microkernel' },
    tagline: {
      zh: '保留数据并折叠全部可选插件，只留最纯粹的 AI 对话与核心紧急确认。',
      en: 'Pause all optional modules (keeping data) for a pure chat & urgent confirmation experience.',
    },
    gradient: 'linear-gradient(135deg, #334155 0%, #0f172a 100%)',
    pluginIds: [],
    mode: 'minimal',
  },
]

/**
 * Strictly validate an external link URL (`https://` or `http://` only).
 * Rejects `javascript:`, `data:`, `vbscript:`, control chars, protocol-relative `//`, and embedded credentials.
 */
export function safeExternalHttpUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 1024 || /[\x00-\x1f\x7f]/.test(trimmed) || trimmed.startsWith('//')) {
    return null
  }
  let u: URL
  try {
    u = new URL(trimmed)
  } catch {
    return null
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null
  if (u.username || u.password) return null
  return u.href
}

/** Validate a custom registry base/mirror URL entered in the Developer & Sources form (`https://` only, no credentials). */
export function validateSourceUrlInput(raw: string): boolean {
  const safe = safeExternalHttpUrl(raw)
  if (!safe) return false
  try {
    const u = new URL(safe)
    if (u.protocol !== 'https:') return false
    if (u.hostname.includes('%') || u.host.includes('%')) return false
    return true
  } catch {
    return false
  }
}

/** Chunked Uint8Array -> base64 encoder (avoids 50M+ per-byte string concatenations & stack overflows). */
export function encodeBytesToBase64Chunked(bytes: Uint8Array): string {
  const CHUNK_SIZE = 32 * 1024
  const parts: string[] = []
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    const slice = bytes.subarray(i, Math.min(i + CHUNK_SIZE, bytes.length))
    parts.push(String.fromCharCode(...slice))
  }
  return btoa(parts.join(''))
}

/** Offline / Demo catalog covering all 5 official built-ins + 2 flagship community plugins. */
export function buildOfflineDiscoverItems(enabledPluginIds: ReadonlySet<string>): MarketplaceDiscoverItemView[] {
  const mk = (
    id: string,
    slug: string,
    zhName: string,
    enName: string,
    zhDesc: string,
    enDesc: string,
    category: string,
    origin: 'builtin' | 'featured',
    capabilityTier: 'high_risk_human_gate' | 'low_risk_auto_index',
    extra: {
      icon: string
      accentColor: string
      overview: LocalizedText
      highlights: PluginStoreHighlightView[]
      preview: PluginStorePreviewView
      requiredDeps?: string[]
      recommendedDeps?: string[]
      contributes?: Record<string, unknown>
    },
  ): MarketplaceDiscoverItemView => {
    const isBuiltin = origin === 'builtin'
    const enabled = isBuiltin ? enabledPluginIds.has(id) : false
    return {
      id,
      slug,
      displayName: { zh: zhName, en: enName },
      description: { zh: zhDesc, en: enDesc },
      version: isBuiltin ? '0.2.0' : '1.0.0',
      latestVersion: isBuiltin ? '0.2.0' : '1.0.0',
      trustTier: isBuiltin ? 'official' : 'community_local',
      capabilityTier,
      category,
      tags: isBuiltin ? ['official', 'builtin', category] : ['flagship', 'community', category],
      origin,
      sourceId: isBuiltin ? null : 'featured-local',
      repo: isBuiltin ? 'Fanzy27/AnywhereAI' : 'Fanzy27/anywhereai-plugins',
      homepage: isBuiltin ? 'https://github.com/Fanzy27/AnywhereAI' : 'https://github.com/Fanzy27/anywhereai-plugins',
      installed: isBuiltin,
      enabled,
      dataState: isBuiltin ? 'active' : 'not_installed',
      installedVersion: isBuiltin ? '0.2.0' : null,
      updateAvailable: false,
      sideloaded: false,
      reviewed: true,
      compatibleWithHost: true,
      revocation: null,
      provenance: null,
      dependencies: {
        required: extra.requiredDeps ?? [],
        recommended: extra.recommendedDeps ?? [],
        missingRequired: [],
        activeDependents: [],
      },
      manifest: {
        id,
        slug,
        icon: extra.icon,
        author: { name: isBuiltin ? 'AnywhereAI' : 'AnywhereAI Community' },
        presentation: {
          tagline: { zh: zhDesc, en: enDesc },
          overview: extra.overview,
          accentColor: extra.accentColor,
          highlights: extra.highlights,
          preview: extra.preview,
        },
        contributes: extra.contributes ?? {},
      },
    }
  }

  return [
    mk(
      'anywhere.docs',
      'docs',
      '文档库与长期记忆',
      'Knowledge Vault & Memory Atlas',
      '像 Notion 一样沉淀笔记与项目文档，让 AI 越用越懂你。',
      'Capture notes and project docs in clean Markdown so AI learns how you work.',
      'knowledge',
      'builtin',
      'low_risk_auto_index',
      {
        icon: 'file-text',
        accentColor: '#2563eb',
        overview: {
          zh: '你的所有项目文档、日记与个人偏好都以清晰的 Markdown 保存在本地与中枢，支持随时编辑、全局搜索与 AI 自动整理沉淀。',
          en: 'All project docs, journals, and preferences stay in clean Markdown across Hub and devices with full-text search and version undo.',
        },
        highlights: [
          {
            title: { zh: '所见即所得文档库', en: 'Clean Markdown Vault' },
            description: { zh: '支持目录树、反向链接、全局秒搜与历史版本撤销', en: 'Folder trees, backlinks, instant search, and revision undo' },
          },
          {
            title: { zh: 'AI 长期记忆图谱', en: 'Durable AI Memory' },
            description: { zh: '自动沉淀你的工作偏好与关键决策，跨会话持续生效', en: 'Automatically remembers key decisions across sessions' },
          },
        ],
        preview: {
          title: { zh: 'knowledge / 工作台指南', en: 'knowledge / Workspace Guide' },
          lines: [
            { zh: '## 核心亮点', en: '## Highlights' },
            { zh: '• 以 Markdown 为事实来源，兼容 Obsidian 仓库', en: '• Markdown-first vault compatible with Obsidian' },
          ],
        },
        recommendedDeps: ['anywhere.inbox', 'anywhere.reports'],
        contributes: {
          ui: { navItems: [{ id: 'docs', label: { zh: '文档', en: 'Docs' }, placement: 'primary' }] },
          tools: [{ name: 'doc_list' }, { name: 'doc_read' }, { name: 'doc_write' }, { name: 'pack' }],
        },
      },
    ),
    mk(
      'anywhere.daily',
      'daily',
      '日常管理（待办与日程）',
      'Daily Manager (Todos & Calendar)',
      '在一个清爽的「今日」视图里搞定待办、看板和外部日历同步。',
      'Organize todos, boards, reminders, and synced calendars in one calm Today view.',
      'productivity',
      'builtin',
      'high_risk_human_gate',
      {
        icon: 'calendar-days',
        accentColor: '#0d9488',
        overview: {
          zh: '聚合每日待办、项目推进与飞书 / CalDAV / ICS 日历双向同步，任意待办可一键交给 AI 启动执行。',
          en: 'Unifies todos, reminders, and Feishu/CalDAV/ICS calendar sync with one-click AI launch from any task.',
        },
        highlights: [
          {
            title: { zh: '聚焦 / 看板 / 日历三视图', en: 'Focus, Board & Calendar Views' },
            description: { zh: '按优先级与截止日期自动排程，轻点即可切换视角', en: 'Switch seamlessly between daily focus, board, and timeline' },
          },
          {
            title: { zh: '待办一键派给 AI', en: 'One-Click AI Launch' },
            description: { zh: '直接从待办发起助手执行，完成后自动汇总进展', en: 'Launch a focused AI session straight from any todo' },
          },
        ],
        preview: {
          title: { zh: '今日聚焦 · 日程与待办', en: 'Today Focus · Schedule & Todos' },
          lines: [
            { zh: '● 14:00  方案评审与里程碑对齐', en: '● 14:00  Milestone & design review' },
            { zh: '○ [高] 体验插件市场与场景套装', en: '○ [High] Explore Plugin Store & bundles' },
          ],
        },
        recommendedDeps: ['anywhere.reports', 'anywhere.inbox'],
        contributes: {
          ui: {
            navItems: [{ id: 'today', label: { zh: '今日', en: 'Today' }, placement: 'primary' }],
            homeWidgets: [{ id: 'todos' }, { id: 'schedule' }],
          },
          tools: [{ name: 'todo_add' }, { name: 'reminder' }, { name: 'todo_list' }, { name: 'todo_patch' }],
        },
      },
    ),
    mk(
      'anywhere.inbox',
      'inbox',
      '统一收件箱与验收台',
      'Unified Inbox & Acceptance Triage',
      '集中验收 AI 交付成果与任务提案，重要操作由你拍板。',
      'Review AI deliverables, blockers, and task proposals calmly in one inbox.',
      'productivity',
      'builtin',
      'low_risk_auto_index',
      {
        icon: 'inbox',
        accentColor: '#ea580c',
        overview: {
          zh: '把多个后台助手的交付验收卡、阻塞求助与派活提案汇集在一屏，轻松完成通过、打回修改或补充意见。',
          en: 'All background deliverables, blockers, and dispatch proposals land in one clean triage queue.',
        },
        highlights: [
          {
            title: { zh: '两段式安全验收', en: 'Two-Step Safe Review' },
            description: { zh: '提案先审后做、成果先验后结单，重要动作绝不越权', en: 'Review proposals before execution and deliverables before close' },
          },
        ],
        preview: {
          title: { zh: '收件箱 · 待你处理', en: 'Inbox · Pending Review' },
          lines: [
            { zh: '[验收] 体验环境就绪检查 · 通过 / 返工', en: '[Review] Preview readiness check · Approve / Rework' },
          ],
        },
        recommendedDeps: ['anywhere.docs', 'anywhere.daily'],
        contributes: {
          ui: { navItems: [{ id: 'inbox', label: { zh: '收件箱', en: 'Inbox' }, placement: 'primary' }] },
          tools: [{ name: 'review_request' }, { name: 'inbox_request' }, { name: 'proposal_create' }],
        },
      },
    ),
    mk(
      'anywhere.sources',
      'sources',
      '信息源连接',
      'Information Sources & Monitor',
      '接入邮件、飞书、Slack 与 Webhook，让只读助手替你盯重要消息。',
      'Connect email, Feishu, Slack & webhooks so a read-only Monitor Bot tracks updates.',
      'integration',
      'builtin',
      'high_risk_human_gate',
      {
        icon: 'radio',
        accentColor: '#0284c7',
        overview: {
          zh: '把邮件、飞书、Slack、Discord、Telegram 与自定义 Webhook 接入平台，由严格只读的监控助手提炼关键动态。',
          en: 'Connect email, Feishu, Slack, Discord, Telegram, and webhooks monitored by a read-only Bot.',
        },
        highlights: [
          {
            title: { zh: '快捷设置浮层直达', en: 'Quick Settings Shortcut' },
            description: { zh: '在左下角设置浮层即可查看状态并进入管理', en: 'Manage connected feeds straight from Quick Settings' },
          },
        ],
        preview: {
          title: { zh: '已连接信息源', en: 'Connected Sources' },
          lines: [{ zh: '● 动态订阅流 (Webhook) · 同步正常', en: '● Updates Feed (Webhook) · Active' }],
        },
        recommendedDeps: ['anywhere.inbox', 'anywhere.reports'],
        contributes: {
          ui: { quickSettings: [{ id: 'sources', title: { zh: '信息源', en: 'Sources' }, kind: 'tile' }] },
          botTemplates: [{ key: 'monitor', defaultName: { zh: '信息源监控助手', en: 'Monitor Bot' } }],
          tools: [{ name: 'sources_list' }, { name: 'source_query' }, { name: 'candidates_pending' }],
        },
      },
    ),
    mk(
      'anywhere.reports',
      'reports',
      '周期简报与日报',
      'Periodic Reports & Daily Digest',
      '每天定时帮你总结进展、复盘本周 AI 沉淀，一键随时开关。',
      'Automatically summarizes daily progress and weekly AI insights on your schedule.',
      'productivity',
      'builtin',
      'low_risk_auto_index',
      {
        icon: 'sparkles',
        accentColor: '#7c3aed',
        overview: {
          zh: '内置只读简报助手按时整理早报、晚间日报与周复盘，并在快捷设置浮层提供一键开关。',
          en: 'Built-in Reporter Bot delivers morning, daily, and weekly digests with a one-tap Quick Settings toggle.',
        },
        highlights: [
          {
            title: { zh: '快捷设置一键启停', en: 'One-Tap Quick Toggle' },
            description: { zh: '在左下角设置浮层里随时开启或暂停每日简报', en: 'Toggle daily digests right inside the Quick Settings popover' },
          },
        ],
        preview: {
          title: { zh: '每日简报 · 自动送达', en: 'Daily Digest · Scheduled' },
          lines: [{ zh: '✓ 今日完成 4 项推进，沉淀 2 篇知识文档', en: '✓ Completed 4 items and captured 2 notes' }],
        },
        recommendedDeps: ['anywhere.daily', 'anywhere.docs', 'anywhere.sources'],
        contributes: {
          ui: {
            quickSettings: [{ id: 'daily-digest', title: { zh: '每日简报', en: 'Daily Digest' }, kind: 'toggle' }],
            homeWidgets: [{ id: 'weekly_digest' }],
          },
          botTemplates: [{ key: 'reporter', defaultName: { zh: '简报助手', en: 'Reporter Bot' } }],
          tools: [{ name: 'report_deliver' }],
        },
      },
    ),
    mk(
      'community.git-worktree',
      'gitwt',
      'Git & Worktree 工作流',
      'Git & Worktree',
      '每次编码对话独立 Git Worktree 隔离开发，集成提交分支图、行级批注、跨分支冲突预警与安全合并/PR 闭环。',
      'Isolated Git worktree per chat with commit DAG, inline review annotations, cross-worktree conflict alerts, and human-gated merge/PR closure.',
      'devtools',
      'featured',
      'high_risk_human_gate',
      {
        icon: 'git-branch',
        accentColor: '#059669',
        overview: {
          zh: '在输入框上方极简分支条一键后台新建独立 Worktree，右侧统一工作台内置 SVG 分支提交图、行级批注回灌 Diff、跨分支同文件冲突预警与人工确认合并/PR 闭环。',
          en: 'Create isolated Git worktrees right above the composer while keeping your main checkout clean, inspect live commit DAGs and diffs with inline review feedback, catch cross-worktree file overlaps, and merge or open PRs safely.',
        },
        highlights: [
          {
            title: { zh: '每会话独立隔离工作区', en: 'Isolated Worktree Per Chat' },
            description: { zh: '每个会话拥有独立分支与工作目录，互不干扰，主分支始终干净', en: 'Each coding session runs in its own isolated branch and checkout without branch collisions' },
          },
          {
            title: { zh: '分支提交图与行级批注回灌', en: 'Commit DAG & Line Review Loop' },
            description: { zh: '可视化查看多分支提交拓扑，点击 Diff 行写批注一键发回 Agent 修复', en: 'Inspect multi-branch DAG history and send inline diff comments back to the agent' },
          },
        ],
        preview: {
          title: { zh: 'feat/worktree-demo · +12 / -3', en: 'feat/worktree-demo · +12 / -3' },
          lines: [{ zh: '+ export function resolveRoute(routes, path) {', en: '+ export function resolveRoute(routes, path) {' }],
        },
        recommendedDeps: ['anywhere.inbox', 'anywhere.daily'],
        contributes: {
          ui: {
            quickSettings: [{ id: 'worktree', title: { zh: 'Worktree', en: 'Worktree' }, kind: 'tile' }],
            workspaceViewers: [{ id: 'worktree-diff', title: { zh: 'Worktree Diff', en: 'Worktree Diff' } }],
            settingsWorkbench: {
              defaultPageId: 'worktree',
              pages: [
                {
                  id: 'worktree',
                  title: { zh: 'Worktree 与默认分支', en: 'Worktrees & Base Branch' },
                  icon: 'git-branch',
                  order: 10,
                  mode: 'schema-subset',
                  schemaKeys: ['autoWorktree', 'baseBranch'],
                },
                {
                  id: 'safety',
                  title: { zh: '未提交改动与安全策略', en: 'Uncommitted Edits & Safety' },
                  icon: 'shield-check',
                  order: 20,
                  mode: 'schema-subset',
                  schemaKeys: ['forkDirty'],
                },
              ],
            },
          },
          botTemplates: [{ key: 'reviewer', defaultName: { zh: '代码审查员', en: 'PR Reviewer' } }],
          tools: [
            { name: 'pr_context' },
            { name: 'post_review_comment' },
            { name: 'submit_pr_verdict' },
            { name: 'push_branch' },
          ],
        },
      },
    ),
    mk(
      'community.literature',
      'lit',
      '文献管理',
      'Literature Manager',
      '左侧栏轻量 Zotero 文献工作台：单击预览提问、双击阅读 PDF 标注，依托文档库多端同步。',
      'Lightweight Zotero sidebar workbench: click to inspect & ask AI, double-click to read PDFs, synced via Docs Vault.',
      'research',
      'featured',
      'high_risk_human_gate',
      {
        icon: 'book-open',
        accentColor: '#994124',
        overview: {
          zh: '在左侧边栏直接长出独立的文献管理模块：单击论文在右侧边栏查看要点、专属文档或跨文献库提问；双击进入 PDF 原文做高亮、下划线与段落批注，自动存入文档库多端同步。',
          en: 'Adds a first-class Literature module in your sidebar: click any paper to inspect or chat across your library, double-click to read & annotate PDFs, and create dedicated paper docs in Docs Vault.',
        },
        highlights: [
          {
            title: { zh: 'Zotero 三栏工作台与 PDF 标注', en: 'Zotero 3-Pane Library & PDF Annotations' },
            description: { zh: '单击看详情与跨库提问，双击进入 PDF 支持高亮、下划线与批注', en: 'Click to inspect or chat, double-click to read PDFs with highlights and notes' },
          },
          {
            title: { zh: '论文专属文档 · 文档库同步', en: 'Dedicated Paper Docs in Docs Vault' },
            description: { zh: '为论文创建专属 Markdown 文档，双向回链并多端自动同步', en: 'Create dedicated Markdown docs per paper synced across devices' },
          },
        ],
        preview: {
          title: { zh: 'On-Policy RL Meets Off-Policy Experts · arXiv:2508.11408', en: 'On-Policy RL Meets Off-Policy Experts · arXiv:2508.11408' },
          lines: [{ zh: '[黄色高亮 · p.2] CHORD-μ 与 CHORD-φ 动态加权 → [专属文档]', en: '[Highlight · p.2] CHORD-μ & CHORD-φ Dynamic Weighting → [Paper Doc]' }],
        },
        requiredDeps: ['anywhere.docs'],
        contributes: {
          ui: {
            navItems: [{ id: 'library', label: { zh: '文献', en: 'Literature' }, icon: 'book-open', route: 'p/lit/library', placement: 'primary', order: 50 }],
            quickSettings: [{ id: 'literature', title: { zh: '文献管理', en: 'Literature' }, kind: 'row' }],
            settingsWorkbench: {
              defaultPageId: 'reading',
              pages: [
                {
                  id: 'reading',
                  title: { zh: '阅读器与侧栏布局', en: 'Reader & Sidebar Layout' },
                  icon: 'book-open',
                  order: 10,
                  mode: 'schema-subset',
                  schemaKeys: ['switcherPosition', 'autoHighlight'],
                },
                {
                  id: 'citation',
                  title: { zh: '引文格式与导出', en: 'Citations & Export' },
                  icon: 'file-text',
                  order: 20,
                  mode: 'schema-subset',
                  schemaKeys: ['citationStyle'],
                },
              ],
            },
          },
          botTemplates: [{ key: 'analyst', defaultName: { zh: '文献分析助手', en: 'Literature Analyst' } }],
          tools: new Array(5).fill({ name: 'paper' }),
        },
      },
    ),
  ]
}

export function filterMarketplaceItems(
  items: readonly MarketplaceDiscoverItemView[],
  opts: { query: string; category: string; tier: string },
): MarketplaceDiscoverItemView[] {
  const q = opts.query.trim().toLowerCase()
  return items.filter((item) => {
    if (opts.category && opts.category !== 'all' && item.category !== opts.category) return false
    if (opts.tier && opts.tier !== 'all' && item.trustTier !== opts.tier) return false
    if (!q) return true
    const zhName = resolvePluginText(item.displayName, 'zh').toLowerCase()
    const enName = resolvePluginText(item.displayName, 'en').toLowerCase()
    const zhDesc = resolvePluginText(item.description, 'zh').toLowerCase()
    const enDesc = resolvePluginText(item.description, 'en').toLowerCase()
    const pres = resolvePluginPresentation(item)
    const zhTag = resolvePluginText(pres.tagline, 'zh').toLowerCase()
    const enTag = resolvePluginText(pres.tagline, 'en').toLowerCase()
    const tags = Array.isArray(item.tags) ? item.tags : []
    return (
      String(item.id ?? '').toLowerCase().includes(q)
      || String(item.slug ?? '').toLowerCase().includes(q)
      || zhName.includes(q)
      || enName.includes(q)
      || zhDesc.includes(q)
      || enDesc.includes(q)
      || zhTag.includes(q)
      || enTag.includes(q)
      || tags.some((tag) => typeof tag === 'string' && tag.toLowerCase().includes(q))
    )
  })
}

/** Whether the pre-install confirm button is allowed to proceed given current risk & local-exec checkbox states. */
export function canConfirmInstallPreview(
  preview: InstallImpactPreviewView | null,
  riskChecked: boolean,
  busy: boolean,
  localExecChecked = true,
): boolean {
  if (!preview || busy) return false
  if (preview.requiresRiskConfirmation && !riskChecked) return false
  if (preview.sidecar?.requiresLocalExecConfirmation && !localExecChecked) return false
  return true
}

/**
 * Determine which uninstalled plugins in a bundle selection (including transitive required dependencies)
 * require explicit user risk confirmation before calling `applyMarketplaceBundle(..., { confirmRisk: true })`.
 */
export function resolveBundleRiskyUninstalledItems(
  selectedIds: readonly string[],
  catalog: readonly MarketplaceDiscoverItemView[],
): MarketplaceDiscoverItemView[] {
  const byId = new Map(catalog.map((it) => [it.id, it]))
  const visited = new Set<string>()
  const risky: MarketplaceDiscoverItemView[] = []

  const visit = (id: string): void => {
    if (visited.has(id)) return
    visited.add(id)
    const item = byId.get(id)
    if (!item) return
    for (const reqId of item.dependencies?.required ?? []) {
      visit(reqId)
    }
    if (!item.installed && item.trustTier !== 'official') {
      const needsAck =
        item.trustTier === 'community_local'
        || item.capabilityTier === 'high_risk_human_gate'
        || !item.reviewed
        || item.sideloaded
      if (needsAck) risky.push(item)
    }
  }

  for (const id of selectedIds) visit(id)
  return risky
}

const REPO_SPEC_RE = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)\/([A-Za-z0-9._-]{1,100})(?:@([A-Za-z0-9._/+:-]{1,128}))?$/

/** Strictly validate `owner/repo[@tag]` matching backend `PluginRegistryService.parseGitHubRepoSpec()`. */
export function validateRepoSpecInput(raw: string): boolean {
  const trimmed = raw.trim()
  const m = REPO_SPEC_RE.exec(trimmed)
  if (!m || !m[1] || !m[2]) return false
  const repo = m[2]
  if (repo === '.' || repo === '..' || repo.includes('..')) return false
  const tag = m[3]
  if (tag !== undefined) {
    if (
      tag === '.'
      || tag === '..'
      || tag.includes('..')
      || tag.startsWith('/')
      || tag.endsWith('/')
      || tag.includes('//')
      || tag.includes(':')
      || tag.startsWith('-')
    ) {
      return false
    }
  }
  return true
}
