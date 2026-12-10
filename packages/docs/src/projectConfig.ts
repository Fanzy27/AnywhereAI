// Pure Markdown render / parse / validate helpers for `type: project-config` documents.
// Bidirectional source of truth alongside the `projects` DB table: humans and the Project Bot
// can edit `projects/<slug>/config.md` (or `<projectDir>/config.md`) directly, and UI/API edits
// re-render the structured frontmatter + managed sections while preserving extra user sections.
import { projectDirOf } from './docTree.ts'

export type ProjectConfigIssueCode = 'E_PROJ_CFG_VALUE'

export interface ProjectConfigIssue {
  code: ProjectConfigIssueCode
  line: number
  params: Record<string, string | number>
  expected: string
  fix: string
}

export type ProjectConfigStatus = 'active' | 'paused'
export type ProjectConfigPermission = 'read' | 'write' | 'full'
export type ProjectConfigAutonomy = 'ask_all' | 'auto_low_risk' | 'auto_all'
export type ProjectCodeWritePolicy = 'vault_only' | 'repo_markdown' | 'project_code'

export const DEFAULT_PROJECT_CODE_WRITE_POLICY: ProjectCodeWritePolicy = 'project_code'

export interface ProjectConfigDocData {
  projectId: string
  slug: string
  name: string
  status: ProjectConfigStatus
  description: string | null
  deviceId: string
  rootPath: string
  defaultAgentId: string | null
  defaultModel: string | null
  defaultEffort: string | null
  defaultPermission: ProjectConfigPermission
  defaultModeId: string | null
  autonomyMode: ProjectConfigAutonomy
  codeWritePolicy?: ProjectCodeWritePolicy | undefined
  routingHint: string | null
  docPath: string | null
  createdAt?: string
  updatedAt?: string
}

export interface ParsedProjectConfigDoc {
  projectId?: string
  name?: string
  status?: ProjectConfigStatus
  deviceId?: string
  rootPath?: string
  defaultAgentId?: string | null
  defaultModel?: string | null
  defaultEffort?: string | null
  defaultPermission?: ProjectConfigPermission
  defaultModeId?: string | null
  autonomyMode?: ProjectConfigAutonomy
  codeWritePolicy?: ProjectCodeWritePolicy
  routingHint?: string | null
  description?: string | null
  hasRoutingSection: boolean
  hasDescriptionSection: boolean
}

const VALID_STATUS = new Set<string>(['active', 'paused'])
const VALID_PERMISSION = new Set<string>(['read', 'write', 'full'])
const VALID_AUTONOMY = new Set<string>(['ask_all', 'auto_low_risk', 'auto_all'])
const VALID_CODE_WRITE_POLICY = new Set<string>(['vault_only', 'repo_markdown', 'project_code'])

const ROUTING_HEADINGS = new Set(['路由指引', 'routing hint', 'routing', '路由规则'])
const DESCRIPTION_HEADINGS = new Set(['项目说明', 'description', 'project description', '说明'])

const PLACEHOLDER_ROUTING = '_（可选。填写后拥有最高优先级，例如：“需要深度思考或调研的任务一律派反重力高思考；简单脚本改动派 Codex。”）_'
const PLACEHOLDER_DESC = '_（可选。补充项目背景、技术栈或工作范围说明。）_'
const PLACEHOLDER_LINE_RE = /^_[（(].+[）)]_$/

/** Canonical vault doc path (no `.md`) for a project's Markdown config document. Strips `/config` and folder-project `/index`. */
export function projectConfigDocPath(docPath: string | null | undefined, slug: string): string {
  const norm = projectDirOf(
    (docPath ?? '')
      .trim()
      .replace(/\\/g, '/')
      .replace(/^\/+|\/+$/g, '')
      .replace(/\.md$/i, '')
      .replace(/\/config$/i, ''),
  )
  if (norm) return `${norm}/config`
  const safeSlug = slug.trim().replace(/^\/+|\/+$/g, '') || 'project'
  return `projects/${safeSlug}/config`
}

function formatYamlScalar(value: string | null | undefined): string {
  if (value === null || value === undefined) return ''
  const v = value.replace(/\r?\n/g, ' ').trim()
  if (!v) return ''
  if (
    /^\s|\s$/.test(v) ||
    /[:#[\]{}&*!|>'",`?@%]/.test(v) ||
    /^[-~]/.test(v) ||
    /^(true|false|yes|no|null)$/i.test(v)
  ) {
    return JSON.stringify(v)
  }
  return v
}

function parseYamlScalar(raw: string | undefined): string | null {
  if (raw === undefined) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed.length >= 2 && trimmed[0] === '"' && trimmed[trimmed.length - 1] === '"') {
    try {
      const parsed = JSON.parse(trimmed)
      if (typeof parsed === 'string') {
        const s = parsed.trim()
        return s ? s : null
      }
    } catch {
      const s = trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim()
      return s ? s : null
    }
  }
  if (trimmed.length >= 2 && trimmed[0] === "'" && trimmed[trimmed.length - 1] === "'") {
    const s = trimmed.slice(1, -1).replace(/''/g, "'").trim()
    return s ? s : null
  }
  const withoutComment = trimmed.replace(/\s+#.*$/, '').trim()
  if (!withoutComment || /^null$/i.test(withoutComment) || withoutComment === '~') return null
  return withoutComment
}

function parseRawFrontmatter(body: string): { fields: Record<string, string>; lineOf: Record<string, number>; end: number } | null {
  const lines = body.replace(/\r\n/g, '\n').split('\n')
  if (lines[0]?.trim() !== '---') return null
  const fields: Record<string, string> = {}
  const lineOf: Record<string, number> = {}
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') return { fields, lineOf, end: i }
    const m = lines[i].match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/)
    if (m) {
      fields[m[1]] = m[2]
      lineOf[m[1]] = i + 1
    }
  }
  return null
}

function splitSections(bodyAfterFm: string): Array<{ heading: string; rawHeadingLine: string; content: string }> {
  const lines = bodyAfterFm.replace(/\r\n/g, '\n').split('\n')
  const sections: Array<{ heading: string; rawHeadingLine: string; content: string }> = []
  let current: { heading: string; rawHeadingLine: string; lines: string[] } | null = null
  let inFence = false
  let fenceChar = ''
  let fenceLen = 0
  for (const line of lines) {
    const trimmed = line.trim()
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/)
    if (fenceMatch) {
      if (!inFence) {
        inFence = true
        fenceChar = fenceMatch[1][0]
        fenceLen = fenceMatch[1].length
      } else if (fenceMatch[1][0] === fenceChar && fenceMatch[1].length >= fenceLen && trimmed.slice(fenceMatch[1].length).trim() === '') {
        inFence = false
      }
    }
    if (!inFence) {
      const hm = line.match(/^##\s+(.+?)\s*$/)
      if (hm) {
        if (current) sections.push({ heading: current.heading, rawHeadingLine: current.rawHeadingLine, content: current.lines.join('\n') })
        current = { heading: hm[1].trim(), rawHeadingLine: line, lines: [] }
        continue
      }
    }
    if (current) current.lines.push(line)
  }
  if (current) sections.push({ heading: current.heading, rawHeadingLine: current.rawHeadingLine, content: current.lines.join('\n') })
  return sections
}

function cleanSectionContent(raw: string): string | null {
  const lines = raw.replace(/\r\n/g, '\n').split('\n')
  const filtered = lines.filter((l) => {
    const t = l.trim()
    if (!t) return true
    if (t === PLACEHOLDER_ROUTING || t === PLACEHOLDER_DESC) return false
    if (PLACEHOLDER_LINE_RE.test(t) && (t.includes('可选') || t.toLowerCase().includes('optional'))) return false
    return true
  })
  const joined = filtered.join('\n').trim()
  return joined ? joined : null
}

function todayYmd(): string {
  return new Date().toISOString().slice(0, 10)
}

function isYmd(s: string | undefined): s is string {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s)
}

/**
 * Render a deterministic `type: project-config` Markdown document.
 * Preserves existing `created` date and any extra user-authored `##` sections outside the two
 * managed sections (`## 路由指引` / `## 项目说明`).
 */
export function renderProjectConfigDoc(data: ProjectConfigDocData, existingBody?: string): string {
  const existingFm = existingBody ? parseRawFrontmatter(existingBody) : null
  const existingCreated = parseYamlScalar(existingFm?.fields.created)
  const created = isYmd(existingCreated ?? undefined)
    ? existingCreated!
    : isYmd(data.createdAt)
      ? data.createdAt
      : todayYmd()
  const updated = isYmd(data.updatedAt) ? data.updatedAt : todayYmd()

  const extraSections: string[] = []
  if (existingBody) {
    const afterFm = existingFm
      ? existingBody.replace(/\r\n/g, '\n').split('\n').slice(existingFm.end + 1).join('\n')
      : existingBody
    for (const sec of splitSections(afterFm)) {
      const key = sec.heading.toLowerCase()
      if (ROUTING_HEADINGS.has(key) || DESCRIPTION_HEADINGS.has(key)) continue
      extraSections.push(`${sec.rawHeadingLine}\n${sec.content.replace(/^\n+|\n+$/g, '')}`)
    }
  }

  const safeName = data.name.replace(/\r?\n/g, ' ').trim() || data.slug
  const codeWritePolicy: ProjectCodeWritePolicy =
    data.codeWritePolicy && VALID_CODE_WRITE_POLICY.has(data.codeWritePolicy)
      ? data.codeWritePolicy
      : DEFAULT_PROJECT_CODE_WRITE_POLICY
  const fmLines = [
    '---',
    'type: project-config',
    `created: ${created}`,
    `updated: ${updated}`,
    `project_id: ${formatYamlScalar(data.projectId)}`,
    `project: ${formatYamlScalar(data.slug)}`,
    `summary: ${formatYamlScalar(`${safeName} 项目配置（与项目管家工具默认参数双向同步）`)}`,
    `name: ${formatYamlScalar(safeName)}`,
    `status: ${data.status}`,
    `device_id: ${formatYamlScalar(data.deviceId)}`,
    `root_path: ${formatYamlScalar(data.rootPath)}`,
    `default_agent: ${formatYamlScalar(data.defaultAgentId)}`,
    `default_model: ${formatYamlScalar(data.defaultModel)}`,
    `default_effort: ${formatYamlScalar(data.defaultEffort)}`,
    `default_permission: ${data.defaultPermission}`,
    `default_mode: ${formatYamlScalar(data.defaultModeId)}`,
    `autonomy_mode: ${data.autonomyMode}`,
    `code_write_policy: ${codeWritePolicy}`,
    '---',
  ]

  const routingBody = data.routingHint?.trim() ? data.routingHint.trim() : PLACEHOLDER_ROUTING
  const descBody = data.description?.trim() ? data.description.trim() : PLACEHOLDER_DESC

  const bodyLines = [
    `# ${safeName} · 项目配置`,
    '',
    '> 此文档与项目设置及项目管家 MCP 工具默认参数**双向同步**。你可以直接编辑本文件，或直接告诉项目管家修改某项配置。',
    '> `## 路由指引` 拥有**最高优先级**，优先于默认 Agent / 模型 / 思考档位 / 权限配置。',
    '',
    '## 路由指引',
    routingBody,
    '',
    '## 项目说明',
    descBody,
  ]

  if (extraSections.length > 0) {
    bodyLines.push('', ...extraSections.flatMap((s) => [s, '']))
  }

  return `${fmLines.join('\n')}\n${bodyLines.join('\n').replace(/\n+$/, '')}\n`
}

/**
 * Parse a `type: project-config` Markdown document back into structured project config fields.
 * Returns `null` if the document does not have valid frontmatter with `type: project-config`.
 */
export function parseProjectConfigDoc(body: string): ParsedProjectConfigDoc | null {
  const fm = parseRawFrontmatter(body)
  if (!fm) return null
  if (parseYamlScalar(fm.fields.type) !== 'project-config') return null

  const out: ParsedProjectConfigDoc = {
    hasRoutingSection: false,
    hasDescriptionSection: false,
  }

  const projectId = parseYamlScalar(fm.fields.project_id)
  if (projectId) out.projectId = projectId

  if ('name' in fm.fields) {
    const name = parseYamlScalar(fm.fields.name)
    if (name) out.name = name
  }
  if ('status' in fm.fields) {
    const status = parseYamlScalar(fm.fields.status)
    if (status && VALID_STATUS.has(status)) out.status = status as ProjectConfigStatus
  }
  if ('device_id' in fm.fields) {
    const deviceId = parseYamlScalar(fm.fields.device_id)
    if (deviceId) out.deviceId = deviceId
  }
  if ('root_path' in fm.fields) {
    const rootPath = parseYamlScalar(fm.fields.root_path)
    if (rootPath) out.rootPath = rootPath
  }
  if ('default_agent' in fm.fields) {
    out.defaultAgentId = parseYamlScalar(fm.fields.default_agent)
  }
  if ('default_model' in fm.fields) {
    out.defaultModel = parseYamlScalar(fm.fields.default_model)
  }
  if ('default_effort' in fm.fields) {
    out.defaultEffort = parseYamlScalar(fm.fields.default_effort)
  }
  if ('default_permission' in fm.fields) {
    const perm = parseYamlScalar(fm.fields.default_permission)
    if (perm && VALID_PERMISSION.has(perm)) out.defaultPermission = perm as ProjectConfigPermission
  }
  if ('default_mode' in fm.fields) {
    out.defaultModeId = parseYamlScalar(fm.fields.default_mode)
  }
  if ('autonomy_mode' in fm.fields) {
    const auto = parseYamlScalar(fm.fields.autonomy_mode)
    if (auto && VALID_AUTONOMY.has(auto)) out.autonomyMode = auto as ProjectConfigAutonomy
  }
  if ('code_write_policy' in fm.fields) {
    const policy = parseYamlScalar(fm.fields.code_write_policy)
    if (policy && VALID_CODE_WRITE_POLICY.has(policy)) out.codeWritePolicy = policy as ProjectCodeWritePolicy
  }

  const afterFm = body.replace(/\r\n/g, '\n').split('\n').slice(fm.end + 1).join('\n')
  for (const sec of splitSections(afterFm)) {
    const key = sec.heading.toLowerCase()
    if (ROUTING_HEADINGS.has(key)) {
      out.hasRoutingSection = true
      out.routingHint = cleanSectionContent(sec.content)
    } else if (DESCRIPTION_HEADINGS.has(key)) {
      out.hasDescriptionSection = true
      out.description = cleanSectionContent(sec.content)
    }
  }

  return out
}

/** Validate structured frontmatter values for `type: project-config` documents. */
export function validateProjectConfigDoc(body: string): ProjectConfigIssue[] {
  const fm = parseRawFrontmatter(body)
  if (!fm) return []
  if (parseYamlScalar(fm.fields.type) !== 'project-config') return []

  const issues: ProjectConfigIssue[] = []

  if ('status' in fm.fields) {
    const v = parseYamlScalar(fm.fields.status)
    if (!v || !VALID_STATUS.has(v)) {
      issues.push({
        code: 'E_PROJ_CFG_VALUE',
        line: fm.lineOf.status ?? 1,
        params: { key: 'status', value: v ?? '∅', allowed: 'active, paused' },
        expected: 'status: active | paused',
        fix: 'set `status: active` or `status: paused`',
      })
    }
  }

  if ('default_permission' in fm.fields) {
    const v = parseYamlScalar(fm.fields.default_permission)
    if (!v || !VALID_PERMISSION.has(v)) {
      issues.push({
        code: 'E_PROJ_CFG_VALUE',
        line: fm.lineOf.default_permission ?? 1,
        params: { key: 'default_permission', value: v ?? '∅', allowed: 'read, write, full' },
        expected: 'default_permission: read | write | full',
        fix: 'set `default_permission: full` (or `write` / `read`)',
      })
    }
  }

  if ('autonomy_mode' in fm.fields) {
    const v = parseYamlScalar(fm.fields.autonomy_mode)
    if (!v || !VALID_AUTONOMY.has(v)) {
      issues.push({
        code: 'E_PROJ_CFG_VALUE',
        line: fm.lineOf.autonomy_mode ?? 1,
        params: { key: 'autonomy_mode', value: v ?? '∅', allowed: 'ask_all, auto_low_risk, auto_all' },
        expected: 'autonomy_mode: ask_all | auto_low_risk | auto_all',
        fix: 'set `autonomy_mode: auto_low_risk` (or `ask_all` / `auto_all`)',
      })
    }
  }

  if ('code_write_policy' in fm.fields) {
    const v = parseYamlScalar(fm.fields.code_write_policy)
    if (!v || !VALID_CODE_WRITE_POLICY.has(v)) {
      issues.push({
        code: 'E_PROJ_CFG_VALUE',
        line: fm.lineOf.code_write_policy ?? 1,
        params: { key: 'code_write_policy', value: v ?? '∅', allowed: 'vault_only, repo_markdown, project_code' },
        expected: 'code_write_policy: vault_only | repo_markdown | project_code',
        fix: 'set `code_write_policy: vault_only` (or `repo_markdown` / `project_code`)',
      })
    }
  }

  for (const key of ['name', 'root_path', 'device_id'] as const) {
    if (key in fm.fields) {
      const v = parseYamlScalar(fm.fields[key])
      if (!v) {
        issues.push({
          code: 'E_PROJ_CFG_VALUE',
          line: fm.lineOf[key] ?? 1,
          params: { key, value: '∅', allowed: 'non-empty string' },
          expected: `${key}: non-empty string`,
          fix: `provide a non-empty value for \`${key}\``,
        })
      }
    }
  }

  return issues
}
