/**
 * Document templates for the create dialog (frontend-only).
 *
 * Every template follows the platform's Markdown conventions: YAML-ish frontmatter with `type`/`created`, plain
 * `##` sections, `- [ ]` tasks with optional `@due(...)`, `[[wikilinks]]` and a `query` fence where a live list helps.
 * The create dialog shows these as cards; `body()` is what gets written.
 */

import { renderMemorySeedDoc } from '../../../../packages/docs/src/docSchemas.ts'

export type TemplateId = 'note' | 'project' | 'project-log' | 'project-decisions' | 'daily' | 'person' | 'area' | 'paper' | 'memory' | 'guide' | 'html' | 'blank'

export interface DocTemplate {
  id: TemplateId
  /** `DocNode.type` written into the tree + frontmatter. */
  type: string
  labelKey: string
  descKey: string
  body: (title: string, date: string) => string
}

const frontmatter = (type: string, date: string, extra: string[] = []): string => ['---', `type: ${type}`, `created: ${date}`, ...extra, '---', ''].join('\n')

export const DOC_TEMPLATES: readonly DocTemplate[] = [
  {
    id: 'note',
    type: 'note',
    labelKey: 'docs.tpl.note',
    descKey: 'docs.tpl.note.desc',
    body: (title, date) => `${frontmatter('note', date, ['summary: '])}# ${title}\n\n## 核心结论\n\n（3 行内写清核心观点或解决什么问题。）\n\n## 展开\n\n\n\n## 关联\n\n- [[]]\n`,
  },
  {
    id: 'project',
    type: 'project',
    labelKey: 'docs.tpl.project',
    descKey: 'docs.tpl.project.desc',
    body: (title, date) => `${frontmatter('project', date, ['status: 进行中', 'summary: '])}# ${title}\n\n## 目标\n\n（1–3 句话说明场景、核心问题与成功标准。）\n\n## 关键思路与难点\n\n- 核心难点：\n- 关键方案 / 相对优势：\n\n## 下一步\n\n1. 当下最具体的第一步（≤ 3 条）\n\n## 待办\n\n- [ ] 第一项具体任务 @prio(high)\n\n\`\`\`query\ntasks project=self\n\`\`\`\n\n## 近期日志\n\n- ${date}：立项。\n`,
  },
  {
    id: 'project-log',
    type: 'project-log',
    labelKey: 'docs.tpl.projectLog',
    descKey: 'docs.tpl.projectLog.desc',
    body: (title, date) => `${frontmatter('project-log', date, ['summary: '])}# ${title}\n\n## 日志\n\n### ${date}\n- **结论**：\n- **细节与数据**：\n`,
  },
  {
    id: 'project-decisions',
    type: 'project-decisions',
    labelKey: 'docs.tpl.projectDecisions',
    descKey: 'docs.tpl.projectDecisions.desc',
    body: (title, date) => `${frontmatter('project-decisions', date, ['summary: '])}# ${title}\n\n## 决策\n\n### ${date} · 决策主题\n- **背景**：\n- **结论**：\n- **放弃的备选与理由**：\n`,
  },
  {
    id: 'daily',
    type: 'daily',
    labelKey: 'docs.tpl.daily',
    descKey: 'docs.tpl.daily.desc',
    body: (title, date) => `${frontmatter('daily', date)}# ${date} ${title}\n\n## 今日重点\n\n- 1. 今天最核心的一件事（严格 ≤ 3 条）\n\n## 记录\n\n- \n\n## 收尾与明日\n\n- 今日收获 / 卡点：\n- 明日第一步：\n`,
  },
  {
    id: 'person',
    type: 'person',
    labelKey: 'docs.tpl.person',
    descKey: 'docs.tpl.person.desc',
    body: (title, date) => `${frontmatter('person', date, ['summary: '])}# ${title}\n\n## 基本信息\n\n- 身份 / 关系：\n- 联系方式：\n- 沟通偏好：\n\n## 最近互动\n\n- ${date}：\n\n## 关注与协作\n\n- \n\n## 待跟进\n\n- [ ] 下次沟通要跟进的事\n`,
  },
  {
    id: 'area',
    type: 'area',
    labelKey: 'docs.tpl.area',
    descKey: 'docs.tpl.area.desc',
    body: (title, date) => `${frontmatter('area', date, ['summary: '])}# ${title}\n\n## 长期标准\n\n- 核心目标与底线标准：\n\n## 近期记录\n\n- ${date}：\n\n## 关联\n\n- [[life/overview|生活总览]]\n`,
  },
  {
    id: 'paper',
    type: 'paper',
    labelKey: 'docs.tpl.paper',
    descKey: 'docs.tpl.paper.desc',
    body: (title, date) => `${frontmatter('paper', date, ['status: reading', 'summary: '])}# ${title}\n\n## 一句话摘要\n\n（一句话说清核心问题、方法与关键结果。）\n\n## 元数据\n\n- 作者 / 机构：\n- 会议 / 年份：\n- 链接 / 代码：\n\n## 笔记\n\n- 核心洞见：\n- 关键方法：\n- 实验证据与局限：\n\n## 与我相关\n\n- 可借鉴 / 对比方向（关联 [[projects/]]）：\n`,
  },
  {
    id: 'memory',
    type: 'memory',
    labelKey: 'docs.tpl.memory',
    descKey: 'docs.tpl.memory.desc',
    body: (title, date) => {
      const seed = renderMemorySeedDoc('zh', date)
      const trimmed = title.trim()
      return trimmed ? seed.replace(/^# .+$/m, `# ${trimmed}`) : seed
    },
  },
  {
    id: 'guide',
    type: 'guide',
    labelKey: 'docs.tpl.guide',
    descKey: 'docs.tpl.guide.desc',
    body: (title, date) => `${frontmatter('guide', date)}# ${title}\n\n> 这份文档是某类文档的规则：**读或写这个目录下的文档前先读完它**。\n\n## 规则\n\n1. \n\n## 不要做\n\n- \n`,
  },
  {
    id: 'html',
    type: 'html',
    labelKey: 'docs.tpl.html',
    descKey: 'docs.tpl.html.desc',
    body: (title, date) => `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${title.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</title>
  <style>
    :root { color-scheme: light dark; }
    body {
      max-width: 920px;
      margin: 0 auto;
      padding: 40px 28px 64px;
      font: 15px/1.7 -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
      color: #1f2328;
      background: #ffffff;
    }
    @media (prefers-color-scheme: dark) {
      body { color: #e6edf3; background: #141413; }
      .meta { color: #8b949e; border-color: #2d3139; }
      .card { background: #1c1d1b; border-color: #2d3139; }
    }
    h1 { font-size: 28px; line-height: 1.3; margin: 0 0 8px; }
    h2 { font-size: 19px; margin: 28px 0 10px; }
    .meta { font-size: 13px; color: #656d76; padding-bottom: 16px; border-bottom: 1px solid #e5e7eb; margin-bottom: 24px; }
    .card { padding: 16px 18px; border: 1px solid #e5e7eb; border-radius: 12px; background: #fafaf8; }
  </style>
</head>
<body>
  <h1>${title.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</h1>
  <p class="meta">创建于 ${date}</p>
  <section class="card">
    <h2>概览</h2>
    <p>在这里编写富排版 HTML 文档，支持内联样式、SVG 图表与 Vault 图片。</p>
  </section>
</body>
</html>
`,
  },
  {
    id: 'blank',
    type: 'note',
    labelKey: 'docs.tpl.blank',
    descKey: 'docs.tpl.blank.desc',
    body: (title, date) => `${frontmatter('note', date)}# ${title}\n\n`,
  },
]

export const templateById = (id: TemplateId): DocTemplate => DOC_TEMPLATES.find((t) => t.id === id) ?? DOC_TEMPLATES[0]!

/** Context-smart ordering of quick in-place templates for a given document path (never moves the file). */
export function suggestedTemplatesFor(docPath: string): readonly DocTemplate[] {
  const parts = docPath.split('/')
  const top = parts[0] ?? ''
  let order: TemplateId[]
  if (top === 'projects' && parts.length >= 3) {
    order = ['project', 'project-log', 'project-decisions', 'note', 'paper']
  } else if (top === 'projects') {
    order = ['project', 'note', 'project-log', 'project-decisions']
  } else if (docPath.includes('/papers/') || top === 'papers' || top === 'research') {
    order = ['paper', 'note', 'project']
  } else if (top === 'people') {
    order = ['person', 'note']
  } else if (top === 'life' || top === 'areas') {
    order = ['area', 'note', 'daily']
  } else {
    order = ['note', 'project', 'area', 'paper', 'person', 'project-log', 'project-decisions']
  }
  return order.map((id) => templateById(id))
}
