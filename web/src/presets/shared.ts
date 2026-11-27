// Pieces several packs share: the sharded journal seed and a nested project skeleton (owner `projects/<id>.md` + `projects/<id>/…`).
// Layout rules: platform/docs/custom-modules.md §5 (owner/children) and §6 (shards). The per-directory rules live in the resident
// guides `journal/AGENTS.md` and `projects/AGENTS.md` (pages/docs/guides.ts), which every pack already owns — packs do not repeat them.
import { NOW, localIso } from '../data/mock'
import { journalPathOf, newJournalDoc } from '../lib/shard'
import { MEMORY_PATH, renderMemorySeedDoc } from '../../../packages/docs/src/docSchemas.ts'
import { F3, md, type L10n, type PackNode } from './types'

const folder = (path: string, zh: string, en: string): PackNode => ({ path, type: 'folder', title: { zh, en } })
type Part = { tree: PackNode[]; docs: Record<string, L10n> }

/** `memory.md`: long-term user memory + auto-maintained Vault Atlas. Included in every starter pack. */
export function memorySeed(): Part {
  const date = localIso(NOW).slice(0, 10)
  return {
    tree: [{ path: MEMORY_PATH, type: 'memory', title: { zh: '记忆与文档地图', en: 'Memory & vault atlas' } }],
    docs: {
      [MEMORY_PATH]: {
        zh: renderMemorySeedDoc('zh', date),
        en: renderMemorySeedDoc('en', date),
      },
    },
  }
}

/** `journal/YYYY/MM/YYYY-MM-DD` for the app's "today" (the demo clock `NOW`): folders + the first daily note. */
export function journalSeed(): Part {
  const date = localIso(NOW).slice(0, 10), path = journalPathOf(date)
  const [, y, m] = path.split('/')
  const body = (lang: 'zh' | 'en'): string => {
    const base = newJournalDoc(date, lang)
    const note = lang === 'zh'
      ? '这是启动包放进来的第一篇日记。一天一篇，路径按年/月分片（`journal/YYYY/MM/YYYY-MM-DD`），规则见 `journal/AGENTS.md`。'
      : 'The first daily note from the starter pack. One note per day, sharded by year/month (`journal/YYYY/MM/YYYY-MM-DD`); rules in `journal/AGENTS.md`.'
    const anchor = lang === 'zh' ? '## 记录\n' : '## Notes\n'
    return base.includes(anchor) ? base.replace(anchor, `${anchor}${note}\n`) : `${base.replace(/\n$/, '')}\n${note}\n`
  }
  return {
    tree: [folder('journal', '日记', 'Journal'), folder(`journal/${y}`, y, y), folder(`journal/${y}/${m}`, m, m), { path, type: 'daily', title: { zh: date, en: date } }],
    docs: { [path]: { zh: body('zh'), en: body('en') } },
  }
}

/** A project that owns a directory: `projects/<id>.md` (type project) with `log` and `decisions` below `projects/<id>/`. */
export function projectSeed(id: string, title: L10n, goal: L10n): Part {
  const base = `projects/${id}`
  const proj = (lang: 'zh' | 'en') => {
    const zh = lang === 'zh'
    return md('---', 'type: project', 'created: 2026-11-18', 'status: active', `summary: ${goal[lang]}`, '---', `# ${title[lang]}`, '',
      `## ${zh ? '目标' : 'Goal'}`, goal[lang], '',
      `## ${zh ? '关键思路与难点' : 'Key ideas & challenges'}`, zh ? '- 核心假设与主要难点写在这里。' : '- Core hypotheses and key challenges live here.', '',
      `## ${zh ? '下一步' : 'Next steps'}`, zh ? '1. 写下最具体的第一步（≤ 3 条）。' : '1. Write down the first concrete next step (<= 3 items).', '',
      `## ${zh ? '待办' : 'Open tasks'}`, F3 + 'query', `tasks project=${title[lang]}`, F3, '',
      `## ${zh ? '近期日志' : 'Recent log'}`, `- [[${base}/log]]`, `- [[${base}/decisions]]`, '')
  }
  const log = (lang: 'zh' | 'en') => md(
    '---', 'type: project-log', 'created: 2026-11-18',
    `summary: ${lang === 'zh' ? `${title.zh} 进展流水` : `Progress log for ${title.en}`}`,
    '---',
    `# ${title[lang]} ${lang === 'zh' ? '- 日志' : '– Log'}`, '',
    `## ${lang === 'zh' ? '日志' : 'Log'}`,
    `### 2026-11-18`,
    lang === 'zh'
      ? '- **结论**：项目已建立。按日期倒序追加，一天一个 `###` 小节，先写结论再写细节与链接。'
      : '- **Takeaway**: Project initialized. Append newest first (one `###` per day), conclusion before details and links.',
    '',
  )
  const dec = (lang: 'zh' | 'en') => md(
    '---', 'type: project-decisions', 'created: 2026-11-18',
    `summary: ${lang === 'zh' ? `${title.zh} 关键决策与理由` : `Key decisions and rationale for ${title.en}`}`,
    '---',
    `# ${title[lang]} ${lang === 'zh' ? '- 决策' : '– Decisions'}`, '',
    `## ${lang === 'zh' ? '决策' : 'Decisions'}`,
    lang === 'zh'
      ? '- 只追加不删改，每条写清：**日期 · 决定 · 原因（以及放弃了什么备选）**。'
      : '- Append only; for each entry state: **date · decision · rationale (and rejected alternatives)**.',
    '',
  )
  const L = (f: (l: 'zh' | 'en') => string): L10n => ({ zh: f('zh'), en: f('en') })
  return {
    tree: [folder('projects', '项目', 'Projects'),
      { path: base, type: 'project', title },
      { path: `${base}/log`, type: 'project-log', title: { zh: `${title.zh} - 日志`, en: `${title.en} – Log` } },
      { path: `${base}/decisions`, type: 'project-decisions', title: { zh: `${title.zh} - 决策`, en: `${title.en} – Decisions` } }],
    docs: { [base]: L(proj), [`${base}/log`]: L(log), [`${base}/decisions`]: L(dec) },
  }
}
