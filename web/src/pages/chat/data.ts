// Page-local demo data for the chat page (zh + en). Core demo data lives in src/data/mock.ts and is not modified.
import type { Agent, ChatMsg, Lang } from '../../data/types'
import { NOW, localIso } from '../../data/mock'

const ago = (min: number) => localIso(new Date(NOW.getTime() - min * 60000))

/** Extra messages merged into the Chief's thread (a doc write card, so the "write" card type is visible). */
export function extraChat(lang: Lang): ChatMsg[] {
  const L = (zh: string, en: string) => (lang === 'zh' ? zh : en)
  return [
    { id: 'x_w1', role: 'agent', agentId: 'ag_chief', at: ago(30), text: L('顺手把审稿人 2 的两条意见记进了项目日志。', 'I also logged reviewer 2’s two comments in the project log.'),
      card: { type: 'write', docTitle: L('论文项目A - 日志', 'Paper-A – Log'), docPath: 'projects/paper-a/log', summary: L('新增 2 条：审稿人 2 要求补交叉实验；回复截止周五', 'Added 2 entries: reviewer 2 wants a cross experiment; reply due Friday') } },
  ]
}

export function suggestions(lang: Lang, kind: Agent['kind']): string[] {
  const L = (zh: string[], en: string[]) => (lang === 'zh' ? zh : en)
  if (kind === 'super') return L(['今天有什么事？', '让 Mac 上的 Claude Code 跑个实验', '总结本周进展'], ['What’s on today?', 'Have Claude Code on the Mac run an experiment', 'Summarise this week’s progress'])
  if (kind === 'cli') return L(['现在进展到哪一步了？', '跑完后把结果整理成表格', '先暂停，等我确认'], ['Where are you up to?', 'Put the results in a table when done', 'Pause until I confirm'])
  return L(['你现在在做什么？', '把最近的结果总结一下', '下一步打算做什么？'], ['What are you working on?', 'Summarise your latest results', 'What will you do next?'])
}

export function reply(lang: Lang, kind: Agent['kind'], name: string): string {
  if (lang === 'zh') {
    if (kind === 'super') return '好的，我先看一下你今天的日程、待办和各个 Agent 的进展，再给你一份简短的清单。需要动设备或对外发送的事，我会先放进收件箱等你确认。'
    if (kind === 'cli') return `收到。我会先检查当前仓库状态，再按你的要求继续。需要运行脚本时我会先请你批准，不会擅自执行。`
    return `收到，${name}这就处理。完成后我会把结果写进对应文档，并在这里告诉你改了哪里。`
  }
  if (kind === 'super') return 'Sure — I’ll look at today’s calendar, your to-dos and what each agent is up to, then send you a short list. Anything that touches a device or goes outside will wait in your inbox for approval first.'
  if (kind === 'cli') return 'Got it. I’ll check the repo state first, then carry on as you asked. If I need to run a script I’ll ask you to approve it — I won’t run it on my own.'
  return `Got it — ${name} is on it. When it’s done I’ll write the result to the right doc and tell you here what changed.`
}
