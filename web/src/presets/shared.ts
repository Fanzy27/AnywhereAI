// Pieces several packs share: the sharded journal seed and a nested project skeleton (owner `projects/<id>.md` + `projects/<id>/…`).
// Layout rules: platform/docs/custom-modules.md §5 (owner/children) and §6 (shards). The per-directory rules live in the resident
// guides `journal/AGENTS.md` and `projects/AGENTS.md` (pages/docs/guides.ts), which every pack already owns — packs do not repeat them.
import { NOW, localIso } from '../data/mock'
import { journalPathOf, newJournalDoc } from '../lib/shard'
import { F3, md, type L10n, type PackNode } from './types'

const folder = (path: string, zh: string, en: string): PackNode => ({ path, type: 'folder', title: { zh, en } })
type Part = { tree: PackNode[]; docs: Record<string, L10n> }

/** `journal/YYYY/MM/YYYY-MM-DD` for the app's "today" (the demo clock `NOW`): folders + the first daily note. */
export function journalSeed(): Part {
  const date = localIso(NOW).slice(0, 10), path = journalPathOf(date)
  const [, y, m] = path.split('/')
  const body = (lang: 'zh' | 'en'): string => newJournalDoc(date, lang).replace(/\n$/, '') + '\n' + (lang === 'zh'
    ? '这是启动包放进来的第一篇日记。一天一篇，路径按年/月分片（`journal/YYYY/MM/YYYY-MM-DD`），规则见 `journal/AGENTS.md`。\n'
    : 'The first daily note from the starter pack. One note per day, sharded by year/month (`journal/YYYY/MM/YYYY-MM-DD`); rules in `journal/AGENTS.md`.\n')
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
    return md('---', 'type: project', 'created: 2026-11-18', 'status: active', '---', `# ${title[lang]}`, '',
      `## ${zh ? '目标' : 'Goal'}`, goal[lang], '',
      `## ${zh ? '下一步' : 'Next steps'}`, zh ? '- 写下第一个具体的下一步。' : '- Write down the first concrete next step.', '',
      `## ${zh ? '待办' : 'Open tasks'}`, F3 + 'query', `tasks project=${title[lang]}`, F3, '',
      `## ${zh ? '近期日志' : 'Recent log'}`, `- [[${base}/log]]`, `- [[${base}/decisions]]`, '')
  }
  const log = (lang: 'zh' | 'en') => md('---', 'type: project-log', 'created: 2026-11-18', '---', `# ${title[lang]} ${lang === 'zh' ? '- 日志' : '– Log'}`, '', `## ${lang === 'zh' ? '日志' : 'Log'}`, lang === 'zh' ? '按日期倒序追加，一天一个 `###` 小节。' : 'Append by date, newest first, one `###` section per day.', '')
  const dec = (lang: 'zh' | 'en') => md('---', 'type: project-decisions', 'created: 2026-11-18', '---', `# ${title[lang]} ${lang === 'zh' ? '- 决策' : '– Decisions'}`, '', `## ${lang === 'zh' ? '决策' : 'Decisions'}`, lang === 'zh' ? '只追加：日期、决定、原因。' : 'Append only: date, decision, reason.', '')
  const L = (f: (l: 'zh' | 'en') => string): L10n => ({ zh: f('zh'), en: f('en') })
  return {
    tree: [folder('projects', '项目', 'Projects'),
      { path: base, type: 'project', title },
      { path: `${base}/log`, type: 'project-log', title: { zh: `${title.zh} - 日志`, en: `${title.en} – Log` } },
      { path: `${base}/decisions`, type: 'project-decisions', title: { zh: `${title.zh} - 决策`, en: `${title.en} – Decisions` } }],
    docs: { [base]: L(proj), [`${base}/log`]: L(log), [`${base}/decisions`]: L(dec) },
  }
}
