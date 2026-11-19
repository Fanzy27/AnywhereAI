// Demo data (fictional). Language-aware so screenshots are stable in zh and en.
import type { Agent, CalEvent, ChatMsg, DocNode, Device, InboxItem, Lang, Session, Settled, Source, Task, TodoItem } from './types'

// Fixed "now" so every screenshot is deterministic (Wednesday).
export const NOW = new Date('2026-11-18T09:20:00')
// NOTE: format in LOCAL time (not toISOString, which is UTC and shifts every time by the TZ offset, e.g. 09:30 → 01:30 in UTC+8).
const p2 = (n: number) => String(n).padStart(2, '0')
export const localIso = (d: Date) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}T${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`
export const iso = (day: number, hm: string) => {
  const d = new Date(NOW); d.setDate(d.getDate() + day)
  const [h, m] = hm.split(':').map(Number); d.setHours(h, m, 0, 0)
  return localIso(d)
}
const ago = (min: number) => localIso(new Date(NOW.getTime() - min * 60000))
export const ymd = (day: number) => { const d = new Date(NOW); d.setDate(d.getDate() + day); return localIso(d).slice(0, 10) }

export function buildMock(lang: Lang) {
  const L = (zh: string, en: string) => (lang === 'zh' ? zh : en)

  const devices: Device[] = [
    { id: 'dv_mac', name: L('我的 MacBook Pro', 'My MacBook Pro'), platform: 'macos', state: 'online', active: true, battery: 0.82, lastSeen: ago(0), focusApp: 'VS Code',
      tools: [{ name: 'notify', tier: 'act' }, { name: 'fs.read', tier: 'read' }, { name: 'fs.write', tier: 'act' }, { name: 'calendar.write', tier: 'act' }, { name: 'computer.use', tier: 'control' }, { name: 'shortcut.run', tier: 'act' }] },
    { id: 'dv_pc', name: L('办公室 Windows 台式机', 'Office Windows PC'), platform: 'windows', state: 'offline', active: false, lastSeen: ago(130),
      tools: [{ name: 'notify', tier: 'act' }, { name: 'fs.read', tier: 'read' }, { name: 'powershell.run', tier: 'act' }] },
    { id: 'dv_and', name: L('小米 14', 'Pixel 9'), platform: 'android', state: 'online', active: false, battery: 0.56, lastSeen: ago(1),
      tools: [{ name: 'notify', tier: 'act' }, { name: 'alarm.set', tier: 'act' }, { name: 'calendar.write', tier: 'act' }, { name: 'location.get', tier: 'read' }] },
    { id: 'dv_ios', name: 'iPhone 16', platform: 'ios', state: 'intermittent', active: false, battery: 0.71, lastSeen: ago(34),
      tools: [{ name: 'notify', tier: 'act' }, { name: 'reminders.write', tier: 'act' }, { name: 'calendar.write', tier: 'act' }] },
  ]

  const agents: Agent[] = [
    { id: 'ag_chief', name: L('总管', 'Chief'), role: L('统筹与调度', 'Orchestrator'), kind: 'super', deviceId: null, state: 'working', doing: L('正在核对「实验对齐材料」的完成标准', 'Checking the done-criteria of "Experiment sync pack"'), model: 'deepseek-v4', tokensToday: 48200, docScope: { read: '**', write: L('项目/**、日记/**', 'Projects/**, Journal/**') } },
    { id: 'ag_extract', name: L('提取员', 'Extractor'), role: L('从信息源提取待办与记录', 'Turns incoming messages into tasks & notes'), kind: 'server-bot', deviceId: null, state: 'idle', model: 'deepseek-v4-flash', tokensToday: 31800, docScope: { read: '**', write: L('收件箱/**', 'Inbox/**') } },
    { id: 'ag_research', name: L('研究助理', 'Research Aide'), role: L('资料整理、写提纲', 'Reading notes, outlines, drafts'), kind: 'server-bot', deviceId: null, state: 'working', taskId: 'tk_1', doing: L('汇总三位审稿人的意见（2/3）', 'Summarising reviewer comments (2 of 3)'), model: 'deepseek-v4', tokensToday: 12400, docScope: { read: L('项目/**、研究/**', 'Projects/**, Research/**'), write: L('项目/论文项目A/**', 'Projects/Paper-A/**') } },
    { id: 'ag_cc', name: L('Mac·Claude Code', 'Mac · Claude Code'), role: L('写代码、跑实验脚本', 'Code & experiment scripts'), kind: 'cli', deviceId: 'dv_mac', state: 'waiting_user', taskId: 'tk_2', doing: L('等你批准运行训练脚本', 'Waiting for you to approve a training run'), model: 'claude-code', tokensToday: 90300, docScope: { read: L('项目/**', 'Projects/**'), write: L('项目/论文项目A/**', 'Projects/Paper-A/**') } },
    { id: 'ag_pc', name: L('办公室·Codex', 'Office · Codex'), role: L('读本地仓库', 'Reads local repos'), kind: 'cli', deviceId: 'dv_pc', state: 'offline', model: 'codex-cli', tokensToday: 0, docScope: { read: L('项目/**', 'Projects/**'), write: '—' } },
  ]

  const tasks: Task[] = [
    { id: 'tk_1', title: L('准备周四实验对齐材料', 'Prepare Thursday experiment sync pack'), goal: L('汇总审稿意见与进度，生成一页对齐提纲', 'Summarise reviews and progress; produce a one-page outline'), state: 'running', agentId: 'ag_research', proposalId: 'in_1', progress: 0.66, startedAt: ago(9), doneWhen: [L('提纲文档 1 份', '1 outline document'), L('每条意见有状态', 'Every comment has a status'), L('附缺失实验清单', 'Missing experiments listed')] },
    { id: 'tk_2', title: L('跑交叉实验小规模版本', 'Run small-scale cross experiment'), goal: L('在 Mac 上跑脚本，结果写进项目日志', 'Run the script on the Mac; log results to the project'), state: 'waiting_user', agentId: 'ag_cc', deviceId: 'dv_mac', progress: 0.3, startedAt: ago(41), doneWhen: [L('脚本可运行', 'Script runs'), L('小规模结果表', 'Small result table'), L('日志一条', 'One log entry')] },
    { id: 'tk_3', title: L('整理上周会议纪要', 'Tidy last week’s meeting notes'), goal: '', state: 'done', agentId: 'ag_research', startedAt: ago(300), doneWhen: [], result: L('已整理 3 份纪要并链接到项目日志', '3 notes tidied and linked to the project log') },
  ]

  const inbox: InboxItem[] = [
    { id: 'in_1', kind: 'proposal', urgency: 'pending',
      title: L('准备周四 rebuttal 对齐材料', 'Prepare Thursday sync materials'),
      why: L('张三问「周四下午两点对一下 rebuttal？」', 'Alex asked “Sync on the rebuttal Thursday 2pm?”'),
      impact: [L('执行者：研究助理（服务器）', 'Runs on: Research Aide (server)'), L('只读项目文档，写入「项目/论文项目A」', 'Reads project docs, writes to Projects/Paper-A'), L('不对外发送任何内容', 'Sends nothing outside'), L('可撤销', 'Undoable')],
      external: false, reversible: true, confidence: 'sure',
      source: { source: L('微信 · 张三', 'Chat · Alex'), at: ago(52), quote: L('周四下午两点对一下 rebuttal？', 'Sync on the rebuttal Thursday 2pm?') },
      createdAt: ago(50), agentId: 'ag_extract',
      plan: [L('读取三位审稿人的意见与当前回复进度', 'Read the three reviewers’ comments and reply progress'), L('标出每条意见的状态', 'Mark the status of each comment'), L('列出缺失的实验', 'List missing experiments'), L('生成一页对齐提纲', 'Generate a one-page outline')],
      tokenEstimate: L('约 15k token · 10 分钟', '≈15k tokens · 10 min'), attachedEvents: ['ev_p1'] },
    { id: 'in_2', kind: 'confirm', urgency: 'blocking',
      title: L('在 MacBook 上运行训练脚本 run_cross.sh', 'Run training script run_cross.sh on your MacBook'),
      why: L('Mac·Claude Code 需要运行脚本才能完成「交叉实验」', 'Mac · Claude Code needs to run it to finish the cross experiment'),
      impact: [L('在「我的 MacBook Pro」上执行', 'Runs on “My MacBook Pro”'), L('预计占用 GPU 约 40 分钟', 'Uses the GPU for ~40 min'), L('只写入 ~/experiments', 'Writes only to ~/experiments'), L('不可撤销，但可随时停止', 'Not undoable, but can be stopped any time')],
      external: false, reversible: false, confidence: 'sure',
      source: { source: L('任务 · 跑交叉实验小规模版本', 'Task · Small-scale cross experiment'), at: ago(12), quote: '' },
      createdAt: ago(12), agentId: 'ag_cc' },
    { id: 'in_3', kind: 'suggestion', urgency: 'pending',
      title: L('更新项目「论文项目A」的下一步', 'Update next action of “Paper-A”'),
      why: L('今天的对话里确定了先补交叉实验', 'Today’s chat settled on running the cross experiment first'),
      impact: [L('改动 1 处（项目主页 · next_action）', '1 change (project page · next_action)'), L('可撤销', 'Undoable')],
      external: false, reversible: true, confidence: 'likely',
      source: { source: L('和总管的对话', 'Chat with Chief'), at: ago(180), quote: L('先把交叉实验跑一个小规模版本', 'Run a small version of the cross experiment first') },
      createdAt: ago(175), agentId: 'ag_chief',
      diff: { doc: L('项目/论文项目A', 'Projects/Paper-A'), before: 'next_action: ""', after: L('next_action: "补交叉实验（小规模）"', 'next_action: "Run cross experiment (small scale)"') } },
    { id: 'in_4', kind: 'confirm', urgency: 'pending',
      title: L('周五 10:00 牙医复诊', 'Dentist follow-up Fri 10:00'),
      why: L('短信：「请于 11-20 10:00 复诊」', 'SMS: “Please come in on 11-20 at 10:00”'),
      impact: [L('新增日程（待确认）', 'Adds a calendar event (pending)'), L('与已有日程不冲突', 'No conflicts'), L('可撤销', 'Undoable')],
      external: false, reversible: true, confidence: 'sure',
      source: { source: L('短信 · 诊所', 'SMS · Clinic'), at: ago(300), quote: L('请于11月20日10:00复诊', 'Please come in on Nov 20 at 10:00') },
      createdAt: ago(298), agentId: 'ag_extract', attachedEvents: ['ev_dent'] },
    { id: 'in_5', kind: 'conflict', urgency: 'pending',
      title: L('周四 14:00 的两个安排冲突', 'Two Thursday 14:00 plans overlap'),
      why: L('「对齐会」与「实验室例会」时间重叠', '“Sync meeting” overlaps “Lab meeting”'),
      impact: [L('保留其中一个，另一个改期或取消', 'Keep one; move or cancel the other')],
      external: false, reversible: true, confidence: 'sure',
      source: { source: L('日程', 'Calendar'), at: ago(48), quote: '' }, createdAt: ago(48), agentId: 'ag_chief' },
    { id: 'in_6', kind: 'question', urgency: 'pending',
      title: L('这条信息放到哪个项目？', 'Which project does this belong to?'),
      why: L('一条关于「评测环境」的消息，无法判断归属', 'A message about the “eval environment” — can’t tell where it goes'),
      impact: [L('只影响归档位置', 'Only affects where it is filed')],
      external: false, reversible: true, confidence: 'unsure',
      source: { source: L('微信 · 李四', 'Chat · Sam'), at: ago(400), quote: L('评测环境我已经配好了，路径发你', 'Eval env is ready, sending you the path') },
      createdAt: ago(398), agentId: 'ag_extract', options: [L('论文项目A', 'Paper-A'), L('评测基础设施', 'Eval infra'), L('放进收件箱', 'Leave in Inbox')] },
    { id: 'in_7', kind: 'proposal', urgency: 'pending',
      title: L('回复房东：确认下月续租意向', 'Reply to landlord about renewal'),
      why: L('房东邮件询问下月是否续租', 'Landlord emailed asking about next month’s renewal'),
      impact: [L('起草邮件，不会自动发送', 'Drafts an email — will not send by itself'), L('发送前需要你确认', 'You confirm before it is sent'), L('对外发送', 'External: sends an email')],
      external: true, reversible: false, confidence: 'likely',
      source: { source: L('邮件 · 房东', 'Email · Landlord'), at: ago(600), quote: L('下月合同到期，是否续租请告知', 'Contract ends next month — please tell me if you renew') },
      createdAt: ago(590), agentId: 'ag_extract', plan: [L('起草回复', 'Draft the reply'), L('放进草稿等你确认', 'Leave it as a draft for you')], tokenEstimate: L('约 3k token', '≈3k tokens') },
  ]

  const events: CalEvent[] = [
    { id: 'ev_1', title: L('组会', 'Group meeting'), start: iso(0, '09:30'), end: iso(0, '10:30'), status: 'confirmed', project: L('论文项目A', 'Paper-A'), people: [L('张三', 'Alex'), L('李四', 'Sam')], location: L('腾讯会议', 'Video call'), by: 'human', syncedTo: 'Feishu' },
    { id: 'ev_2', title: L('午饭', 'Lunch'), start: iso(0, '12:00'), end: iso(0, '13:00'), status: 'confirmed', by: 'human' },
    { id: 'ev_3', title: L('评测环境检查', 'Eval environment check'), start: iso(0, '15:00'), end: iso(0, '16:00'), status: 'confirmed', project: L('评测基础设施', 'Eval infra'), by: 'agent' },
    { id: 'ev_4', title: L('健身', 'Gym'), start: iso(0, '19:00'), end: iso(0, '20:00'), status: 'confirmed', by: 'human' },
    { id: 'ev_5', title: L('实验室例会', 'Lab meeting'), start: iso(1, '14:00'), end: iso(1, '15:30'), status: 'confirmed', by: 'human', conflictWith: 'ev_p1' },
    { id: 'ev_p1', title: L('rebuttal 对齐', 'Rebuttal sync'), start: iso(1, '14:00'), end: iso(1, '15:00'), status: 'pending', project: L('论文项目A', 'Paper-A'), by: 'agent', conflictWith: 'ev_5' },
    { id: 'ev_dent', title: L('牙医复诊', 'Dentist follow-up'), start: iso(2, '10:00'), end: iso(2, '11:00'), status: 'pending', by: 'agent' },
    { id: 'ev_6', title: L('讨论期截止', 'Discussion period ends'), start: iso(2, '00:00'), end: iso(2, '23:59'), allDay: true, status: 'confirmed', project: L('论文项目A', 'Paper-A'), by: 'human' },
    { id: 'ev_7', title: L('周会', 'Weekly review'), start: iso(4, '16:00'), end: iso(4, '17:00'), status: 'confirmed', by: 'human' },
    { id: 'ev_8', title: L('房租到期', 'Rent due'), start: iso(6, '00:00'), end: iso(6, '23:59'), allDay: true, status: 'confirmed', by: 'human' },
  ]

  const todos: TodoItem[] = [
    { id: 't1', text: L('补交叉实验（小规模）', 'Run cross experiment (small)'), due: ymd(0), priority: 'high', project: L('论文项目A', 'Paper-A'), done: false, by: 'human',
      state: 'waiting_user', sessionIds: ['se_cc1'], activeSessionId: 'se_cc1', taskId: 'tk_2',
      notes: L('审稿人 2 要求；先跑每组 200 条的小规模版本。', 'Requested by reviewer 2; start with the 200-per-group small version.'),
      acceptance: [L('脚本可运行', 'Script runs'), L('小规模结果表', 'Small result table'), L('日志一条', 'One log entry')],
      source: { source: L('审稿意见 · 审稿人 2', 'Review · Reviewer 2'), at: ago(2000), quote: L('请补充交叉实验', 'Please add the cross experiment') },
      launch: { agentId: 'ag_cc', deviceId: 'dv_mac', cwd: '~/code/experiments', writes: true, approval: 'ask', budget: { minutes: 60, tokensK: 300 } } },
    { id: 't2', text: L('回复审稿人 2 的两个问题', 'Answer reviewer 2’s two questions'), due: ymd(1), priority: 'high', project: L('论文项目A', 'Paper-A'), done: false, by: 'human',
      state: 'ready', notes: L('两个问题：数据划分是否泄漏；为什么不用 baseline B。', 'Two questions: possible split leakage; why not baseline B.'),
      acceptance: [L('每个问题一段回复草稿', 'One draft reply per question'), L('引用对应实验', 'Cite the matching experiments')],
      links: ['projects/paper-a', 'projects/paper-a/decisions'], launch: { agentId: 'ag_research', approval: 'edits' } },
    { id: 't3', text: L('整理评测环境路径', 'Write down eval environment paths'), due: ymd(0), priority: 'medium', project: L('评测基础设施', 'Eval infra'), done: false, by: 'agent', state: 'ready', launch: { agentId: 'ag_cc', deviceId: 'dv_mac', cwd: '~/code/eval-infra', writes: false, auto: true } },
    { id: 't4', text: L('预约体检', 'Book a health check'), due: ymd(5), priority: 'low', done: false, by: 'human' },
    { id: 't5', text: L('续订域名', 'Renew the domain'), due: ymd(9), priority: 'medium', done: false, by: 'agent' },
    { id: 't6', text: L('读完两篇待读论文', 'Read two queued papers'), done: true, state: 'done', by: 'human' },
  ]

  const settled: Settled[] = [
    { id: 's1', text: L('把「评测环境已配好」记入项目日志', 'Logged “eval env is ready” in the project log'), docTitle: L('论文项目A - 日志', 'Paper-A – Log'), docPath: 'projects/paper-a/log', at: ago(35), by: L('提取员', 'Extractor') },
    { id: 's2', text: L('更新人物「张三」的上次联系时间', 'Updated Alex’s last-contact date'), docTitle: L('张三', 'Alex'), docPath: 'people/alex', at: ago(52), by: L('提取员', 'Extractor') },
    { id: 's3', text: L('记录灵感：用任务族相似度筛选轨迹', 'Captured idea: filter trajectories by task-family similarity'), docTitle: L('灵感池', 'Idea pool'), docPath: 'ideas/pool', at: ago(130), by: L('提取员', 'Extractor') },
  ]

  const docs: DocNode[] = [
    { id: 'd_inbox', title: L('收件箱', 'Inbox'), path: 'inbox', type: 'folder', zone: 'open', children: [
      { id: 'd_tasks', title: L('杂事待办', 'Loose tasks'), path: 'inbox/tasks', type: 'tasks', zone: 'open', updatedAt: ago(20), by: 'agent' } ] },
    { id: 'd_journal', title: L('日记', 'Journal'), path: 'journal', type: 'folder', zone: 'open', children: [
      { id: 'd_journal_guide', title: 'AGENTS.md', path: 'journal/AGENTS.md', type: 'guide', zone: 'system', updatedAt: ago(9000), by: 'human' },
      { id: 'd_today', title: '2026-11-18', path: 'journal/2026/11/2026-11-18', type: 'daily', zone: 'open', updatedAt: ago(6), by: 'agent' },
      { id: 'd_yday', title: '2026-11-17', path: 'journal/2026/11/2026-11-17', type: 'daily', zone: 'open', updatedAt: ago(700), by: 'human' } ] },
    { id: 'd_calendar', title: L('日历', 'Calendar'), path: 'calendar', type: 'folder', zone: 'open', children: [
      { id: 'd_cal_guide', title: 'AGENTS.md', path: 'calendar/AGENTS.md', type: 'guide', zone: 'system', updatedAt: ago(9000), by: 'human' },
      { id: 'd_cal_2026_11', title: L('2026-11 日历', '2026-11 calendar'), path: 'calendar/2026-11', type: 'calendar', zone: 'open', updatedAt: ago(50), by: 'agent' } ] },
    { id: 'd_projects', title: L('项目', 'Projects'), path: 'projects', type: 'folder', zone: 'open', children: [
      { id: 'd_projects_guide', title: 'AGENTS.md', path: 'projects/AGENTS.md', type: 'guide', zone: 'system', updatedAt: ago(9000), by: 'human' },
      { id: 'd_pa', title: L('论文项目A', 'Paper-A'), path: 'projects/paper-a', type: 'project', zone: 'open', updatedAt: ago(35), by: 'agent', children: [
        { id: 'd_pa_log', title: L('论文项目A - 日志', 'Paper-A – Log'), path: 'projects/paper-a/log', type: 'project-log', zone: 'open', updatedAt: ago(35), by: 'agent' },
        { id: 'd_pa_dec', title: L('论文项目A - 决策', 'Paper-A – Decisions'), path: 'projects/paper-a/decisions', type: 'project-decisions', zone: 'open', updatedAt: ago(2000), by: 'human' } ] },
      { id: 'd_ei', title: L('评测基础设施', 'Eval infra'), path: 'projects/eval-infra', type: 'project', zone: 'open', updatedAt: ago(500), by: 'human' } ] },
    { id: 'd_research', title: L('研究', 'Research'), path: 'research', type: 'folder', zone: 'open', children: [
      { id: 'd_paper', title: '@smith2025trajectory', path: 'research/papers/smith2025trajectory', type: 'paper', zone: 'open', updatedAt: ago(3000), by: 'human' } ] },
    { id: 'd_areas', title: L('领域', 'Areas'), path: 'areas', type: 'folder', zone: 'open', children: [
      { id: 'd_health', title: L('健康', 'Health'), path: 'areas/health', type: 'area', zone: 'personal', updatedAt: ago(4000), by: 'human' } ] },
    { id: 'd_people', title: L('人物', 'People'), path: 'people', type: 'folder', zone: 'open', children: [
      { id: 'd_alex', title: L('张三', 'Alex'), path: 'people/alex', type: 'person', zone: 'open', updatedAt: ago(52), by: 'agent' } ] },
    { id: 'd_system', title: L('系统', 'System'), path: 'system', type: 'folder', zone: 'system', children: [
      { id: 'd_sys_guide', title: 'AGENTS.md', path: 'system/AGENTS.md', type: 'guide', zone: 'system', updatedAt: ago(9000), by: 'human' },
      { id: 'd_rules', title: L('Agent 写作规则', 'Agent writing rules'), path: 'system/rules', type: 'system', zone: 'system', updatedAt: ago(9000), by: 'human' },
      { id: 'd_home', title: L('首页工作台', 'Home workbench'), path: 'system/home', type: 'workbench', zone: 'system' },
      { id: 'd_home_m', title: L('首页工作台（手机）', 'Home workbench (phone)'), path: 'system/home.mobile', type: 'workbench', zone: 'system' },
      { id: 'd_nav', title: L('导航', 'Navigation'), path: 'system/nav', type: 'nav', zone: 'system' } ] },
    { id: 'd_root_guide', title: 'AGENTS.md', path: 'AGENTS.md', type: 'guide', zone: 'system', updatedAt: ago(9000), by: 'human' },
  ]

  const sources: Source[] = [
    { id: 'so_sms', name: L('Android 短信与通知（SmsForwarder）', 'Android SMS & notifications (SmsForwarder)'), kind: 'bridge', state: 'ok', last: ago(6), perDay: 42, screening: true },
    { id: 'so_chat', name: L('聊天导出文件', 'Chat export files'), kind: 'manual', state: 'quiet', last: ago(60 * 30), perDay: 0, note: L('30 小时没有新数据', 'No new data in 30 hours'), screening: true },
    { id: 'so_mail', name: L('邮箱（IMAP 只读）', 'Email (IMAP, read-only)'), kind: 'protocol', state: 'ok', last: ago(3), perDay: 28, screening: false },
    { id: 'so_cal', name: L('飞书日历', 'Feishu calendar'), kind: 'official', state: 'ok', last: ago(5), perDay: 3, screening: false },
    { id: 'so_rss', name: L('论文 RSS（arXiv）', 'Paper RSS (arXiv)'), kind: 'protocol', state: 'error', last: ago(60 * 5), perDay: 0, note: L('连接超时，已重试 3 次', 'Timed out; retried 3 times'), screening: true },
  ]

  const sessions: Session[] = [
    { id: 'se_chief', agentId: 'ag_chief', title: L('总管', 'Chief'), state: 'running', startedBy: 'you', writes: false, lastAt: ago(12) },
    { id: 'se_cc1', agentId: 'ag_cc', title: L('交叉实验（小规模）', 'Cross experiment (small)'), cwd: '~/code/experiments', engineRef: '7f3c2a', state: 'waiting_user', startedBy: 'chief', writes: true, taskId: 'tk_2', lastAt: ago(12), todoIds: ['t1'] },
    { id: 'se_cc2', agentId: 'ag_cc', title: L('评测脚本加 seed 参数', 'Add a seed flag to eval script'), cwd: '~/code/eval-infra', engineRef: 'a91e04', state: 'idle', startedBy: 'you', writes: true, lastAt: ago(200) },
    { id: 'se_cc3', agentId: 'ag_cc', title: L('读一下 trainer.py 的 loss 实现', 'Explain the loss in trainer.py'), cwd: '~/code/experiments', engineRef: '0bd77e', state: 'idle', startedBy: 'device', writes: false, lastAt: ago(60 * 26) },
    { id: 'se_cc4', agentId: 'ag_cc', title: L('整理依赖版本', 'Pin dependency versions'), cwd: '~/code/experiments', engineRef: '55aa10', state: 'archived', startedBy: 'you', writes: false, lastAt: ago(60 * 24 * 4) },
    { id: 'se_rs1', agentId: 'ag_research', title: L('周四对齐材料', 'Thursday sync pack'), state: 'running', startedBy: 'chief', writes: true, taskId: 'tk_1', lastAt: ago(3), queued: 1 },
    { id: 'se_rs2', agentId: 'ag_research', title: L('上周会议纪要', 'Last week’s meeting notes'), state: 'idle', startedBy: 'chief', writes: false, taskId: 'tk_3', lastAt: ago(300) },
    { id: 'se_ex1', agentId: 'ag_extract', title: L('信息源提取（常驻）', 'Source extraction (always on)'), state: 'idle', startedBy: 'chief', writes: false, lastAt: ago(35) },
    { id: 'se_pc1', agentId: 'ag_pc', title: L('同步数据集索引', 'Sync dataset index'), cwd: 'D:\\data\\index', engineRef: 'c0d3x', state: 'queued', startedBy: 'chief', writes: true, lastAt: ago(140), queued: 1 },
  ]

  const chat: ChatMsg[] = [
    // Chief's own session
    { id: 'm1', sessionId: 'se_chief', role: 'user', from: 'you', text: L('审稿人 2 要交叉实验，让 Mac 上的 Claude Code 先跑个小规模版本，结果整理进项目日志。', 'Reviewer 2 wants a cross experiment. Have Claude Code on the Mac run a small version and log the result in the project.'), at: ago(46) },
    { id: 'm2', sessionId: 'se_chief', role: 'agent', agentId: 'ag_chief', text: L('收到。我读了「论文项目A」的 rebuttal 计划和决策，在 Mac 上的 Claude Code 里新开了一个会话（工作目录 ~/code/experiments），把任务和完成标准发过去了。', 'On it. I read the Paper-A rebuttal plan and decisions, opened a new Claude Code session on your Mac (in ~/code/experiments) and sent it the task with done-criteria.'), at: ago(45),
      card: { type: 'steps', steps: [{ label: L('读取项目计划与决策', 'Read project plan & decisions'), state: 'done' }, { label: L('创建任务并写完成标准', 'Create task with done-criteria'), state: 'done' }, { label: L('在 Mac·Claude Code 新开会话并发送任务', 'Open a session in Mac · Claude Code and send the task'), state: 'done' }, { label: L('等待运行脚本的批准', 'Waiting for approval to run the script'), state: 'running' }, { label: L('结果写入项目日志', 'Log the result to the project'), state: 'pending' }] } },
    { id: 'm2b', sessionId: 'se_chief', role: 'agent', agentId: 'ag_chief', text: L('Claude Code 已准备好脚本，运行需要你批准（会占用 GPU 约 40 分钟）。', 'Claude Code has the script ready and needs your approval to run it (GPU for ~40 min).'), at: ago(12), card: { type: 'proposal', inboxId: 'in_2' } },
    // Claude Code session started by Chief
    { id: 'c1', sessionId: 'se_cc1', role: 'user', from: 'chief', text: L('在 ~/code/experiments 跑交叉实验的小规模版本（每组 200 条）。完成标准：脚本可运行；输出小规模结果表；不要改 main 分支以外的东西。', 'In ~/code/experiments run a small version of the cross experiment (200 per group). Done when: the script runs; a small result table exists; touch nothing outside the main branch.'), at: ago(45) },
    { id: 'c2', sessionId: 'se_cc1', role: 'agent', agentId: 'ag_cc', text: L('看了 run_cross.sh 和依赖，改了两处参数（样本数 200、关掉 wandb）。脚本已就绪，运行需要占用 GPU 约 40 分钟。', 'Checked run_cross.sh and its dependencies; changed two parameters (200 samples, wandb off). The script is ready; running it uses the GPU for ~40 minutes.'), at: ago(12), executedOn: { deviceId: 'dv_mac', summary: L('修改 2 个文件', 'Edited 2 files') }, card: { type: 'proposal', inboxId: 'in_2' } },
    // A session you opened yourself
    { id: 'c3', sessionId: 'se_cc2', role: 'user', from: 'you', text: L('给 eval.py 加一个 --seed 参数，默认 42。', 'Add a --seed flag to eval.py, default 42.'), at: ago(210) },
    { id: 'c4', sessionId: 'se_cc2', role: 'agent', agentId: 'ag_cc', text: L('已加上，并在 README 里补了一行用法。改动在 eval.py 和 README.md。', 'Done, and added a usage line to the README. Changes are in eval.py and README.md.'), at: ago(200), executedOn: { deviceId: 'dv_mac', summary: L('修改 2 个文件', 'Edited 2 files') } },
    // A session opened directly on the device (discovered)
    { id: 'c5', sessionId: 'se_cc3', role: 'user', from: 'you', text: L('trainer.py 里的 loss 是怎么算的？', 'How is the loss computed in trainer.py?'), at: ago(60 * 26 + 5) },
    { id: 'c6', sessionId: 'se_cc3', role: 'agent', agentId: 'ag_cc', text: L('loss 由两部分组成：token 级交叉熵，加上 verify 步骤上的加权项（权重 0.3）。具体在 trainer.py 第 212–240 行。', 'The loss has two parts: token-level cross-entropy plus a weighted term on verify steps (weight 0.3). See trainer.py lines 212–240.'), at: ago(60 * 26) },
    // Research aide session (started by Chief), with a queued message
    { id: 'r1', sessionId: 'se_rs1', role: 'user', from: 'chief', text: L('汇总三位审稿人的意见和当前回复进度，生成一页对齐提纲，写到「论文项目A」下。', 'Summarise the three reviewers’ comments and reply progress into a one-page outline under Paper-A.'), at: ago(9) },
    { id: 'r2', sessionId: 'se_rs1', role: 'agent', agentId: 'ag_research', text: L('审稿人 1、2 已整理完，正在看审稿人 3。', 'Reviewers 1 and 2 done; working on reviewer 3.'), at: ago(3) },
    { id: 'r3', sessionId: 'se_rs1', role: 'user', from: 'chief', text: L('补充：提纲里单独列出需要新实验的条目。', 'Also: list the items that need new experiments separately.'), at: ago(1) },
  ]

  return { devices, agents, tasks, inbox, events, todos, settled, docs, sources, chat, sessions }
}

export type Mock = ReturnType<typeof buildMock>
