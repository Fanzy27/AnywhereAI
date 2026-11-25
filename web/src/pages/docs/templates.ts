/**
 * Document templates for the create dialog (frontend-only).
 *
 * Every template follows the platform's Markdown conventions: YAML-ish frontmatter with `type`/`created`, plain
 * `##` sections, `- [ ]` tasks with optional `@due(...)`, `[[wikilinks]]` and a `query` fence where a live list helps.
 * The create dialog shows these as cards; `body()` is what gets written.
 */

export type TemplateId = 'note' | 'project' | 'daily' | 'person' | 'paper' | 'guide' | 'blank'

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
    body: (title, date) => `${frontmatter('note', date)}# ${title}\n\n## 摘要\n\n（一句话说明这篇笔记解决什么问题。）\n\n## 正文\n\n\n\n## 关联\n\n- \n`,
  },
  {
    id: 'project',
    type: 'project',
    labelKey: 'docs.tpl.project',
    descKey: 'docs.tpl.project.desc',
    body: (title, date) => `${frontmatter('project', date, ['status: active'])}# ${title}\n\n## 目标\n\n（要达成什么，什么时候算完成。）\n\n## 下一步\n\n- [ ] 第一步（改成你要做的事）\n\n## 待办\n\n\`\`\`query\ntasks project=${title}\n\`\`\`\n\n## 近期日志\n\n- \n`,
  },
  {
    id: 'daily',
    type: 'daily',
    labelKey: 'docs.tpl.daily',
    descKey: 'docs.tpl.daily.desc',
    body: (title, date) => `${frontmatter('daily', date)}# ${date} ${title}\n\n## 今日重点\n\n- [ ] 今天最重要的一件事\n\n## 记录\n\n\n\n## 明日\n\n- \n`,
  },
  {
    id: 'person',
    type: 'person',
    labelKey: 'docs.tpl.person',
    descKey: 'docs.tpl.person.desc',
    body: (title, date) => `${frontmatter('person', date)}# ${title}\n\n## 基本信息\n\n- 关系：\n- 联系方式：\n\n## 最近互动\n\n- ${date} \n\n## 待跟进\n\n- [ ] 下次聊到要跟进的事\n`,
  },
  {
    id: 'paper',
    type: 'paper',
    labelKey: 'docs.tpl.paper',
    descKey: 'docs.tpl.paper.desc',
    body: (title, date) => `${frontmatter('paper', date, ['status: reading'])}# ${title}\n\n## 一句话摘要\n\n（用一句话说清这篇论文做了什么。）\n\n## 元数据\n\n- 作者：\n- 年份：\n- 链接：\n\n## 笔记\n\n- 要点：\n\n## 与我相关\n\n- \n`,
  },
  {
    id: 'guide',
    type: 'guide',
    labelKey: 'docs.tpl.guide',
    descKey: 'docs.tpl.guide.desc',
    body: (title, date) => `${frontmatter('guide', date)}# ${title}\n\n> 这份文档是某类文档的规则：**读或写这个目录下的文档前先读完它**。\n\n## 规则\n\n1. \n\n## 不要做\n\n- \n`,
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
