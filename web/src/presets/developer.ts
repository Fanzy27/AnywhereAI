import { defaultNavText } from '../lib/navDoc'
import { F3, md, type PackDef } from './types'
import { journalSeed, memorySeed, projectSeed } from './shared'

const jr = journalSeed()
const mem = memorySeed()
const pj = projectSeed('first-service', { zh: '我的第一个项目', en: 'My first project' }, { zh: '写清要交付什么、给谁用、什么时候算完成。', en: 'State what ships, for whom, and when it counts as done.' })

const homeZh = md(
  '---', 'type: workbench', 'created: 2026-11-18', 'density: compact', 'accent: default', 'cards: bordered', 'greeting: false', '---', '',
  '# 首页工作台', '',
  '> 开发者包：待办和 Agent 任务在前，常用命令随手可查。改之前先读 `system/AGENTS.md`。', '',
  '## main', '',
  '### 待办', '', F3 + 'widget', 'todos {limit: 10}', F3, '',
  '### 进行中的任务', '', F3 + 'widget', 'running', F3, '',
  '### 项目推进', '', F3 + 'widget', 'projects {limit: 6}', F3, '',
  '### 常用命令', '', '![[dev/runbook#常用命令]]', '',
  '### 最近文档', '', F3 + 'widget', 'recent_docs {limit: 5}', F3, '',
  '## side', '',
  '### Agent 状态', '', F3 + 'widget', 'agents', F3, '',
  '### 需要你', '', F3 + 'widget', 'inbox', F3, '',
  '### 今日日程', '', F3 + 'widget', 'schedule', F3, '',
)
const homeEn = md(
  '---', 'type: workbench', 'created: 2026-11-18', 'density: compact', 'accent: default', 'cards: bordered', 'greeting: false', '---', '',
  '# Home workbench', '',
  '> Developer pack: to-dos and agent tasks first, handy commands one glance away. Read `system/AGENTS.md` before changing it.', '',
  '## main', '',
  '### To-dos', '', F3 + 'widget', 'todos {limit: 10}', F3, '',
  '### Running tasks', '', F3 + 'widget', 'running', F3, '',
  '### Projects', '', F3 + 'widget', 'projects {limit: 6}', F3, '',
  '### Handy commands', '', '![[dev/runbook#Commands]]', '',
  '### Recent docs', '', F3 + 'widget', 'recent_docs {limit: 5}', F3, '',
  '## side', '',
  '### Agents', '', F3 + 'widget', 'agents', F3, '',
  '### Needs you', '', F3 + 'widget', 'inbox', F3, '',
  '### Today’s schedule', '', F3 + 'widget', 'schedule', F3, '',
)

const devGuideZh = md('---', 'type: guide', 'created: 2026-11-18', '---', '# dev/AGENTS.md · 开发笔记规则', '',
  '> 先读根 `AGENTS.md`。这里放开发待办、架构决策记录和运行手册；每篇建议带一句 `summary`。', '',
  '- 决策记录 `dev/decisions` 只追加不删改：写清 **日期 · 决定 · 背景与放弃的备选方案**（ADR 精简体）。',
  '- 运行手册 `dev/runbook` 里的命令必须是真的跑过的；保留 `## 常用命令` 标题（首页嵌入依赖它），改命令前先问用户，不要凭记忆写。',
  '- 不要把密钥、token、内网地址写进任何文档。')
const devGuideEn = md('---', 'type: guide', 'created: 2026-11-18', '---', '# dev/AGENTS.md · Dev notes rules', '',
  '> Read the root `AGENTS.md` first. Backlog, decision records and the runbook live here; prefer adding a one-line `summary`.', '',
  '- `dev/decisions` is append-only (ADR-lite): state **date · decision · context & rejected alternatives**; never delete old entries.',
  '- Commands in `dev/runbook` must have actually been run; keep the `## Commands` heading (home embed depends on it) and ask before changing one.',
  '- Never put secrets, tokens or internal addresses in any document.')
const backlogZh = md('---', 'type: tasks', 'created: 2026-11-18', 'summary: 工程待办与等待项清单。', '---', '# 开发待办', '',
  '## 待办', '在这里按 `- [ ] 内容` 写待办（可选 `@due(YYYY-MM-DD)`）。', '',
  '## 等待与搁置', '- 等待上游依赖、评审或暂缓的事项放这里。')
const backlogEn = md('---', 'type: tasks', 'created: 2026-11-18', 'summary: Engineering backlog and waiting items.', '---', '# Dev backlog', '',
  '## Tasks', 'Write to-dos here as `- [ ] text` (optional `@due(YYYY-MM-DD)`).', '',
  '## Waiting / someday', '- Blocked items or parked ideas go here.')
const decisionsZh = md('---', 'type: note', 'created: 2026-11-18', 'summary: 技术与架构决策日志（只追加，保留放弃方案的原因）。', '---', '# 决策记录', '',
  '## 记录', '- 格式：`日期 · 决定 · 原因（与放弃的备选）`。只追加，不删旧条目。')
const decisionsEn = md('---', 'type: note', 'created: 2026-11-18', 'summary: Append-only engineering decision log including rejected alternatives.', '---', '# Decision log', '',
  '## Entries', '- Format: `date · decision · rationale (and rejected alternatives)`. Append only.')
const runbookZh = md('---', 'type: note', 'created: 2026-11-18', 'summary: 验证过的构建、测试与部署常用命令，首页直接嵌入「常用命令」。', '---', '# 运行手册', '',
  '## 常用命令', '- 构建、测试、部署的命令写在这里，一行一条，附一句用途。', '',
  '## 环境与注意事项', '- 只记录脱敏后的操作前提与排障要点，不存密钥或 token。')
const runbookEn = md('---', 'type: note', 'created: 2026-11-18', 'summary: Verified build, test, and deploy commands; the Commands section is embedded on Home.', '---', '# Runbook', '',
  '## Commands', '- Build, test and deploy commands go here, one per line with a one-line purpose.', '',
  '## Environment & caveats', '- Note prerequisites and troubleshooting tips here; never store secrets or tokens.')

export const developer: PackDef = {
  id: 'developer',
  name: { zh: '开发者', en: 'Developer' },
  description: { zh: '待办与 Agent 任务优先，带决策记录和运行手册。', en: 'To-dos and agent tasks first, with a decision log and a runbook.' },
  persona: { zh: '写代码、跑脚本、让 Agent 跑任务的人：工程师、数据工程师、独立开发者。', en: 'People who write code and hand tasks to agents: engineers, data engineers, indie developers.' },
  // `system/nav`: this pack mounts its starter directories in the navigation (a directory not listed there stays out of it)
  nav: { zh: defaultNavText('zh', [{ dir: 'dev', label: '开发', label_en: 'Dev', icon: 'code', order: 110, area: 'knowledge' }]), en: defaultNavText('en', [{ dir: 'dev', label: '开发', label_en: 'Dev', icon: 'code', order: 110, area: 'knowledge' }]) },
  home: { zh: homeZh, en: homeEn },
  tree: [
    ...mem.tree,
    { path: 'dev', type: 'folder', title: { zh: '开发', en: 'Dev' } },
    { path: 'dev/AGENTS.md', type: 'guide', title: { zh: 'AGENTS.md', en: 'AGENTS.md' }, zone: 'system' },
    { path: 'dev/backlog', type: 'tasks', title: { zh: '开发待办', en: 'Dev backlog' } },
    { path: 'dev/decisions', type: 'note', title: { zh: '决策记录', en: 'Decision log' } },
    { path: 'dev/runbook', type: 'note', title: { zh: '运行手册', en: 'Runbook' } },
    ...jr.tree,
    ...pj.tree,
  ],
  docs: {
    ...mem.docs,
    'dev/AGENTS.md': { zh: devGuideZh, en: devGuideEn }, 'dev/backlog': { zh: backlogZh, en: backlogEn },
    'dev/decisions': { zh: decisionsZh, en: decisionsEn }, 'dev/runbook': { zh: runbookZh, en: runbookEn },
    ...jr.docs,
    ...pj.docs,
  },
}
