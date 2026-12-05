import { defaultNavText } from '../navDoc.ts'
import { F3, md, type PackDef } from './types.ts'
import { LIFE_NAV_ENTRY, journalSeed, lifeSeed, memorySeed, projectSeed } from './shared.ts'

const jr = journalSeed()
const lf = lifeSeed()
const mem = memorySeed()
const pj = projectSeed('first-service', { zh: '我的第一个项目', en: 'My first project' }, { zh: '写清要交付什么、给谁用、什么时候算完成。', en: 'State what ships, for whom, and when it counts as done.' })

const homeZh = md(
  '---', 'type: workbench', 'created: 2026-11-18', 'density: compact', 'accent: default', 'cards: bordered', 'greeting: false', '---', '',
  '# 首页工作台', '',
  '> 开发者包：今日日程与待办在前，项目推进与常用命令一键切换；各项目待办与决策直接归入 `projects/`。改之前先读 `system/AGENTS.md`。', '',
  '## main', '',
  '### 今日日程', '', F3 + 'widget', 'schedule', F3, '',
  '### 待办', '', F3 + 'widget', 'todos {limit: 5}', F3, '',
  '### 项目推进', '', F3 + 'widget', 'projects {limit: 3}', F3, '',
  '### 常用命令', '', '![[knowledge/runbook#常用命令]]', '',
  '### 最近文档', '', F3 + 'widget', 'recent_docs {limit: 3}', F3, '',
  '## side', '',
  '### 需要你', '', F3 + 'widget', 'inbox', F3, '',
)
const homeEn = md(
  '---', 'type: workbench', 'created: 2026-11-18', 'density: compact', 'accent: default', 'cards: bordered', 'greeting: false', '---', '',
  '# Home workbench', '',
  '> Developer pack: schedule and to-dos first, with projects and handy commands one tab away; project-specific tasks and decisions live under `projects/`. Read `system/AGENTS.md` before changing it.', '',
  '## main', '',
  '### Today’s schedule', '', F3 + 'widget', 'schedule', F3, '',
  '### To-dos', '', F3 + 'widget', 'todos {limit: 5}', F3, '',
  '### Projects', '', F3 + 'widget', 'projects {limit: 3}', F3, '',
  '### Handy commands', '', '![[knowledge/runbook#Commands]]', '',
  '### Recent docs', '', F3 + 'widget', 'recent_docs {limit: 3}', F3, '',
  '## side', '',
  '### Needs you', '', F3 + 'widget', 'inbox', F3, '',
)

const knowledgeGuideZh = md('---', 'type: guide', 'created: 2026-11-18', '---', '# knowledge/AGENTS.md · 工程知识库规则', '',
  '> 先读根 `AGENTS.md`。这里放跨项目复用的运行手册（`knowledge/runbook`）、架构笔记（`knowledge/architecture/`）与技术沉淀（`knowledge/notes/`）；单个项目的文档、待办详情和决策请放 `projects/<项目>/{index,docs/,tasks/,log,decisions}`。', '',
  '- 运行手册 `knowledge/runbook` 里的命令必须是真的跑过的；保留 `## 常用命令` 标题（首页嵌入依赖它），改命令前先问用户，不要凭记忆写。',
  '- 不要把密钥、token、内网地址写进任何文档。')
const knowledgeGuideEn = md('---', 'type: guide', 'created: 2026-11-18', '---', '# knowledge/AGENTS.md · Engineering knowledge rules', '',
  '> Read the root `AGENTS.md` first. Cross-project runbooks (`knowledge/runbook`), architecture notes (`knowledge/architecture/`), and tech notes (`knowledge/notes/`) live here; project-specific specs, task details, and decisions live under `projects/<project>/{index,docs/,tasks/,log,decisions}`.', '',
  '- Commands in `knowledge/runbook` must have actually been run; keep the `## Commands` heading (home embed depends on it) and ask before changing one.',
  '- Never put secrets, tokens or internal addresses in any document.')
const runbookZh = md('---', 'type: note', 'created: 2026-11-18', 'summary: 验证过的构建、测试与部署常用命令，首页直接嵌入「常用命令」。', '---', '# 运行手册', '',
  '## 常用命令', '> 构建、测试、部署的命令写在这里，一行一条，附一句用途。', '',
  '## 环境与注意事项', '> 只记录脱敏后的操作前提与排障要点，不存密钥或 token。')
const runbookEn = md('---', 'type: note', 'created: 2026-11-18', 'summary: Verified build, test, and deploy commands; the Commands section is embedded on Home.', '---', '# Runbook', '',
  '## Commands', '> Build, test and deploy commands go here, one per line with a one-line purpose.', '',
  '## Environment & caveats', '> Note prerequisites and troubleshooting tips here; never store secrets or tokens.')

export const developer: PackDef = {
  id: 'developer',
  name: { zh: '开发者', en: 'Developer' },
  description: { zh: '待办与 Agent 任务优先，项目内聚决策与日志，知识库沉淀运行手册。', en: 'To-dos and agent tasks first; decisions & logs inside projects, shared runbooks in Knowledge.' },
  persona: { zh: '写代码、跑脚本、让 Agent 跑任务的人：工程师、数据工程师、独立开发者。', en: 'People who write code and hand tasks to agents: engineers, data engineers, indie developers.' },
  nav: {
    zh: defaultNavText('zh', [{ dir: 'knowledge', label: '知识库', label_en: 'Knowledge', icon: 'book-open', order: 50, area: 'knowledge' }, LIFE_NAV_ENTRY]),
    en: defaultNavText('en', [{ dir: 'knowledge', label: '知识库', label_en: 'Knowledge', icon: 'book-open', order: 50, area: 'knowledge' }, LIFE_NAV_ENTRY]),
  },
  home: { zh: homeZh, en: homeEn },
  tree: [
    ...mem.tree,
    { path: 'knowledge', type: 'folder', title: { zh: '知识库', en: 'Knowledge' } },
    { path: 'knowledge/AGENTS.md', type: 'guide', title: { zh: 'AGENTS.md', en: 'AGENTS.md' }, zone: 'system' },
    { path: 'knowledge/runbook', type: 'note', title: { zh: '运行手册', en: 'Runbook' } },
    { path: 'knowledge/architecture', type: 'folder', title: { zh: '架构笔记', en: 'Architecture' } },
    { path: 'knowledge/notes', type: 'folder', title: { zh: '技术沉淀', en: 'Tech Notes' } },
    ...lf.tree,
    ...jr.tree,
    ...pj.tree,
  ],
  docs: {
    ...mem.docs,
    'knowledge/AGENTS.md': { zh: knowledgeGuideZh, en: knowledgeGuideEn },
    'knowledge/runbook': { zh: runbookZh, en: runbookEn },
    ...lf.docs,
    ...jr.docs,
    ...pj.docs,
  },
}
