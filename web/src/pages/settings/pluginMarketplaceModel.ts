/**
 * Pure domain/view-model helpers for the Plugin Marketplace (`#/settings/plugins`, `0.2.0` Phase 5).
 * Keeps filtering, offline/demo catalog fallback, URL/input sanitization, and risk-gate checks
 * React-free for deterministic unit tests.
 */
import {
  resolvePluginText,
  type InstallImpactPreviewView,
  type MarketplaceDiscoverItemView,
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
    }
  }

  return [
    mk(
      'anywhere.docs',
      'docs',
      '文档库与记忆图谱',
      'Knowledge Vault & Memory Atlas',
      'Markdown/HTML 文档库、五层校验提交管线、全文/向量检索、Obsidian 导入与夜间记忆蒸馏。',
      'Markdown/HTML vault, five-stage commit pipeline, FTS/vector search, Obsidian import, and nightly memory distillation.',
      'knowledge',
      'builtin',
      'low_risk_auto_index',
    ),
    mk(
      'anywhere.daily',
      'daily',
      '日常管理（待办 / 日程 / 提醒）',
      'Daily Manager (Todos, Calendar & Reminders)',
      '结构化 SQL 单源待办、日程视图、ICS/CalDAV/飞书双向日历同步与持久化提醒。',
      'SQL single-source todos, calendar views, bidirectional ICS/CalDAV/Feishu sync, and durable reminders.',
      'productivity',
      'builtin',
      'high_risk_human_gate',
    ),
    mk(
      'anywhere.inbox',
      'inbox',
      '统一收件箱与工单验收',
      'Unified Inbox & Acceptance Workflow',
      '跨插件批量分诊台、两段式工单提案与验收卡片流，与微内核 HITL 审批原语解耦协同。',
      'Cross-plugin triage inbox, two-stage proposals, and acceptance cards decoupled from microkernel HITL.',
      'productivity',
      'builtin',
      'low_risk_auto_index',
    ),
    mk(
      'anywhere.sources',
      'sources',
      '信息源与监控提取',
      'Information Sources & Monitor Bot',
      '云端 7×24 邮件/飞书/Slack/Discord/Telegram 连接器、开放摄入 API 与只读监控员 Bot。',
      '24/7 cloud email/Feishu/Slack/Discord/Telegram connectors, open ingest API, and sandboxed Monitor Bot.',
      'integration',
      'builtin',
      'high_risk_human_gate',
    ),
    mk(
      'anywhere.reports',
      'reports',
      '周期简报与日报 Bot',
      'Periodic Reports & Reporter Bot',
      '自动汇总晨报、日报、周报、月报与本周回顾，由只读报告员 Bot 定时交付。',
      'Automated morning, daily, weekly, and monthly briefings delivered by the read-only Reporter Bot.',
      'productivity',
      'builtin',
      'low_risk_auto_index',
    ),
    mk(
      'community.orca-git',
      'orcagit',
      'Orca Git & Worktree 工作流',
      'Orca Git & Worktree DevOps',
      '每会话独立 Git Worktree 分配、沙箱 Webview Diff 检查器、六层加固 Git 动词与每项目 PR 审查 Bot。',
      'Isolated per-session Git worktrees, sandboxed Webview Diff inspector, hardened Git verbs, and per-project PR Reviewer Bot.',
      'devtools',
      'featured',
      'high_risk_human_gate',
    ),
    mk(
      'community.literature',
      'lit',
      '文献伴读与引文库',
      'Literature Reader & Citations',
      '单点论文库、HTTP 206 流式 PDF 1:1 伴读分屏、paper:// 深链跳转与 Selection↔Reveal 双向批注。',
      'Hub-singleton paper library, HTTP 206 streaming PDF 1:1 companion viewer, paper:// deep links, and Selection↔Reveal highlights.',
      'research',
      'featured',
      'high_risk_human_gate',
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
    const tags = Array.isArray(item.tags) ? item.tags : []
    return (
      String(item.id ?? '').toLowerCase().includes(q)
      || String(item.slug ?? '').toLowerCase().includes(q)
      || zhName.includes(q)
      || enName.includes(q)
      || zhDesc.includes(q)
      || enDesc.includes(q)
      || tags.some((tag) => typeof tag === 'string' && tag.toLowerCase().includes(q))
    )
  })
}

/** Whether the pre-install confirm button is allowed to proceed given current risk checkbox state. */
export function canConfirmInstallPreview(
  preview: InstallImpactPreviewView | null,
  riskChecked: boolean,
  busy: boolean,
): boolean {
  if (!preview || busy) return false
  if (preview.requiresRiskConfirmation && !riskChecked) return false
  return true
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
