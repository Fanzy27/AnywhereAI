// Pieces several packs share: the sharded journal seed, memory atlas seed, and a pure folder-based project skeleton
// (`projects/<id>/index.md` + `log.md`, `decisions.md`, `docs/`, `tasks/`).
// Layout rules: docs/custom-modules.md §5 and §6 (shards). The per-directory rules live in the resident
// guides `journal/AGENTS.md` and `projects/AGENTS.md` (guideSeeds.ts), which every pack already owns — packs do not repeat them.
import { journalPathOf, newJournalDoc } from '../shard.ts'
import { MEMORY_PATH, renderMemorySeedDoc } from '../docSchemas.ts'
import { F3, md, type L10n, type PackNode } from './types.ts'

const SEED_DATE = '2026-11-18'
const folder = (path: string, zh: string, en: string): PackNode => ({ path, type: 'folder', title: { zh, en } })
type Part = { tree: PackNode[]; docs: Record<string, L10n> }

/** Canonical `system/nav` mounted entry for the shared `life/` category across all starter packs. */
export const LIFE_NAV_ENTRY = {
  dir: 'life',
  label: '生活',
  label_en: 'Life',
  icon: 'heart',
  order: 70,
  area: 'life',
} as const

/** `life/`: shared personal life category (guide + overview + health + routines). Included in every starter pack. */
export function lifeSeed(): Part {
  const guideZh = md(
    '---', 'type: guide', 'created: 2026-11-18', '---',
    '# life/AGENTS.md · 生活目录规则', '',
    '> 先读根 `AGENTS.md`。这里放工作与学习之外的长期生活板块与日常安排（健康、作息、居家、财务、出行、兴趣与清单）。', '',
    '- 按主题一篇一档，文件名用小写英文（如 `life/health`、`life/finance`、`life/travel`、`life/routines`）；持续维护的长期领域用 `type: area`，一次性计划或清单用 `type: note`，frontmatter 必须带 `type` 与 `created`，建议带一句 `summary`。',
    '- 健康、财务等偏私密记录建议在 frontmatter 标注 `zone: personal`（高度敏感内容放 `sealed/`）；严禁在文档中存放密码、银行卡号、证件号等凭据。',
    '- 只在用户明确要求时写入真实待办（`- [ ]`）或同步日程，不要把生活备忘自动写成日程事件。',
  )
  const guideEn = md(
    '---', 'type: guide', 'created: 2026-11-18', '---',
    '# life/AGENTS.md · Life rules', '',
    '> Read the root `AGENTS.md` first. Ongoing personal life areas and everyday plans outside work or study live here (health, routines, home, finance, travel, hobbies, wishlists).', '',
    '- One topic per document using lowercase English names (e.g. `life/health`, `life/finance`, `life/travel`, `life/routines`); use `type: area` for ongoing life domains and `type: note` for plans or checklists. Frontmatter requires `type` and `created` (plus an optional `summary`).',
    '- Mark sensitive health or finance notes with `zone: personal` (or keep strictly private records in `sealed/`); never store passwords, card numbers, or ID numbers.',
    '- Add real to-dos (`- [ ]`) or calendar events only when the user explicitly asks; keep everyday notes separate from the calendar.',
  )
  const overviewZh = md(
    '---', 'type: area', 'created: 2026-11-18', 'summary: 个人生活总览：健康作息、日常计划与各类长期生活板块的入口。', '---',
    '# 生活总览', '',
    '## 长期标准',
    '- 把工作/学习之外的重要生活事务收进 `life/`，保持轻维护、可随时查阅。',
    '- 按需扩展子文档，例如财务预算（`life/finance`）、出行攻略（`life/travel`）、居家事务（`life/home`）或兴趣清单。', '',
    '## 生活板块',
    '- [[life/health|健康与作息]]：睡眠、运动节奏、体检与饮食偏好。',
    '- [[life/routines|日常与计划]]：周期性生活事项、出行准备与心愿清单。', '',
    '## 关联',
    '- [[memory|记忆与文档地图]]',
    '- [[life/health|健康与作息]]',
    '- [[life/routines|日常与计划]]',
  )
  const overviewEn = md(
    '---', 'type: area', 'created: 2026-11-18', 'summary: Overview of personal life areas: health, routines, and ongoing home/personal docs.', '---',
    '# Life overview', '',
    '## Standards',
    '- Keep personal life domains outside work and study in `life/`, light to maintain and easy to revisit.',
    '- Add focused notes whenever needed: finance (`life/finance`), travel (`life/travel`), home (`life/home`), or hobbies.', '',
    '## Life areas',
    '- [[life/health|Health & wellness]]: sleep, exercise rhythm, checkups, and diet notes.',
    '- [[life/routines|Routines & plans]]: recurring household rhythms, travel packing, and personal lists.', '',
    '## Links',
    '- [[memory|Memory & vault atlas]]',
    '- [[life/health|Health & wellness]]',
    '- [[life/routines|Routines & plans]]',
  )
  const healthZh = md(
    '---', 'type: area', 'created: 2026-11-18', 'zone: personal', 'summary: 健康、睡眠、运动与年度体检等长期关注项。', '---',
    '# 健康与作息', '',
    '## 长期标准',
    '- 睡眠与作息：记录适合自己的作息目标与恢复习惯。',
    '- 运动节奏：记录偏好的运动方式与每周频率。',
    '- 体检与健康提醒：记录体检周期、过敏项或需留意的指标。', '',
    '## 近期记录',
    '> 按日期追加体检摘要、运动里程碑或身体状态变化（无需事无巨细）。', '',
    '## 关联',
    '- [[life/overview|生活总览]]',
  )
  const healthEn = md(
    '---', 'type: area', 'created: 2026-11-18', 'zone: personal', 'summary: Standing goals and notes for sleep, exercise, and health checkups.', '---',
    '# Health & wellness', '',
    '## Standards',
    '- Sleep & energy: note your preferred schedule and recovery habits.',
    '- Exercise rhythm: record activities you enjoy and a sustainable weekly cadence.',
    '- Checkups & care: track annual checkup windows, allergies, or key reminders.', '',
    '## Recent notes',
    '> Append brief dated entries for checkups, workouts, or notable changes.', '',
    '## Links',
    '- [[life/overview|Life overview]]',
  )
  const routinesZh = md(
    '---', 'type: note', 'created: 2026-11-18', 'summary: 日常周期事项、居家杂务、出行清单与生活心愿。', '---',
    '# 日常与计划', '',
    '## 核心结论',
    '集中记录需要定期照顾或反复复用的生活清单，让琐事不占脑容量。', '',
    '## 展开',
    '- 周期事项：房租/水电、订阅续费、证件有效期与家庭纪念日备忘。',
    '- 出行与采购：常备行李清单、常买居家物品或待体验餐厅/书影音。',
    '- 近期想法：周末安排、短途旅行或想培养的新习惯。', '',
    '## 关联',
    '- [[life/overview|生活总览]]',
    '- [[life/health|健康与作息]]',
  )
  const routinesEn = md(
    '---', 'type: note', 'created: 2026-11-18', 'summary: Recurring household rhythms, checklists, travel prep, and personal ideas.', '---',
    '# Routines & plans', '',
    '## Key takeaway',
    'Keep recurring errands and reusable personal checklists in one place so daily details stay out of working memory.', '',
    '## Details',
    '- Recurring upkeep: utilities, subscriptions, document renewals, and family dates.',
    '- Travel & essentials: reusable packing lists, household staples, and books/places to try.',
    '- Upcoming ideas: weekend plans, trips, or habits worth experimenting with.', '',
    '## Links',
    '- [[life/overview|Life overview]]',
    '- [[life/health|Health & wellness]]',
  )
  return {
    tree: [
      folder('life', '生活', 'Life'),
      { path: 'life/AGENTS.md', type: 'guide', title: { zh: 'AGENTS.md', en: 'AGENTS.md' }, zone: 'system' },
      { path: 'life/overview', type: 'area', title: { zh: '生活总览', en: 'Life overview' } },
      { path: 'life/health', type: 'area', title: { zh: '健康与作息', en: 'Health & wellness' }, zone: 'personal' },
      { path: 'life/routines', type: 'note', title: { zh: '日常与计划', en: 'Routines & plans' } },
    ],
    docs: {
      'life/AGENTS.md': { zh: guideZh, en: guideEn },
      'life/overview': { zh: overviewZh, en: overviewEn },
      'life/health': { zh: healthZh, en: healthEn },
      'life/routines': { zh: routinesZh, en: routinesEn },
    },
  }
}

/** `memory.md`: long-term user memory + auto-maintained Vault Atlas. Included in every starter pack. */
export function memorySeed(): Part {
  const date = SEED_DATE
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

/** `journal/YYYY/MM/YYYY-MM-DD` for the canonical seed date: folders + the first daily note. */
export function journalSeed(): Part {
  const date = SEED_DATE, path = journalPathOf(date)
  const [, y, m] = path.split('/')
  const body = (lang: 'zh' | 'en'): string => {
    const base = newJournalDoc(date, lang)
    const note = lang === 'zh'
      ? '> 这是启动包放进来的第一篇日记。一天一篇，路径按年/月分片（`journal/YYYY/MM/YYYY-MM-DD`），规则见 `journal/AGENTS.md`。'
      : '> The first daily note from the starter pack. One note per day, sharded by year/month (`journal/YYYY/MM/YYYY-MM-DD`); rules in `journal/AGENTS.md`.'
    const anchor = lang === 'zh' ? '## 记录\n' : '## Notes\n'
    return base.includes(anchor) ? base.replace(anchor, `${anchor}${note}\n`) : `${base.replace(/\n$/, '')}\n${note}\n`
  }
  return {
    tree: [folder('journal', '日记', 'Journal'), folder(`journal/${y}`, y, y), folder(`journal/${y}/${m}`, m, m), { path, type: 'daily', title: { zh: date, en: date } }],
    docs: { [path]: { zh: body('zh'), en: body('en') } },
  }
}

/** Pure folder-based project skeleton: `projects/<id>/index.md` (`type: project`) plus `log`, `decisions`, `docs/`, `tasks/`, and optional domain subfolders. */
export function projectSeed(
  id: string,
  title: L10n,
  goal: L10n,
  opts: { extraFolders?: ReadonlyArray<{ slug: string; zh: string; en: string }> } = {},
): Part {
  const base = `projects/${id}`
  const indexPath = `${base}/index`
  const proj = (lang: 'zh' | 'en') => {
    const zh = lang === 'zh'
    return md('---', 'type: project', `created: ${SEED_DATE}`, 'status: active', 'summary: ', '---', `# ${title[lang]}`, '',
      `## ${zh ? '目标' : 'Goal'}`, `> ${goal[lang]}`, '',
      `## ${zh ? '关键思路与难点' : 'Key ideas & challenges'}`, zh ? '> 核心假设与主要难点写在这里。' : '> Core hypotheses and key challenges live here.', '',
      `## ${zh ? '下一步' : 'Next steps'}`, zh ? '> 写下当下最具体的 1–3 步动作。' : '> Write down 1–3 concrete next steps here.', '',
      `## ${zh ? '待办' : 'Open tasks'}`, F3 + 'query', 'tasks project=self', F3, '',
      `## ${zh ? '近期日志' : 'Recent log'}`, `- [[${base}/log]]`, `- [[${base}/decisions]]`, '')
  }
  const log = (lang: 'zh' | 'en') => md(
    '---', 'type: project-log', `created: ${SEED_DATE}`,
    `summary: ${lang === 'zh' ? `${title.zh} 进展流水` : `Progress log for ${title.en}`}`,
    '---',
    `# ${title[lang]} ${lang === 'zh' ? '- 日志' : '– Log'}`, '',
    `## ${lang === 'zh' ? '日志' : 'Log'}`,
    lang === 'zh'
      ? '> 按日期倒序追加，一天一个 `### YYYY-MM-DD` 小节，先写结论再写细节与链接。'
      : '> Append newest first (one `### YYYY-MM-DD` section per day), conclusion before details and links.',
    '',
  )
  const dec = (lang: 'zh' | 'en') => md(
    '---', 'type: project-decisions', `created: ${SEED_DATE}`,
    `summary: ${lang === 'zh' ? `${title.zh} 关键决策与理由` : `Key decisions and rationale for ${title.en}`}`,
    '---',
    `# ${title[lang]} ${lang === 'zh' ? '- 决策' : '– Decisions'}`, '',
    `## ${lang === 'zh' ? '决策' : 'Decisions'}`,
    lang === 'zh'
      ? '> 只追加不删改，每条写清：**日期 · 决定 · 原因（以及放弃了什么备选）**。'
      : '> Append only; for each entry state: **date · decision · rationale (and rejected alternatives)**.',
    '',
  )
  const L = (f: (l: 'zh' | 'en') => string): L10n => ({ zh: f('zh'), en: f('en') })
  return {
    tree: [
      folder('projects', '项目', 'Projects'),
      folder(base, title.zh, title.en),
      { path: indexPath, type: 'project', title },
      { path: `${base}/log`, type: 'project-log', title: { zh: `${title.zh} - 日志`, en: `${title.en} – Log` } },
      { path: `${base}/decisions`, type: 'project-decisions', title: { zh: `${title.zh} - 决策`, en: `${title.en} – Decisions` } },
      folder(`${base}/docs`, '项目文档', 'Docs'),
      folder(`${base}/tasks`, '待办详情', 'Task details'),
      ...(opts.extraFolders ?? []).map((f) => folder(`${base}/${f.slug}`, f.zh, f.en)),
    ],
    docs: { [indexPath]: L(proj), [`${base}/log`]: L(log), [`${base}/decisions`]: L(dec) },
  }
}
