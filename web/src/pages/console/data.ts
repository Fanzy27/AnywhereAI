// Page-local demo data for the console page (zh + en). Core demo data lives in src/data/mock.ts and is not modified.
import type { Lang, Task } from '../../data/types'
import { NOW, localIso } from '../../data/mock'

const ago = (min: number) => localIso(new Date(NOW.getTime() - min * 60000))

/** Extra tasks so the board shows queued + failed states (the core mock only has running / waiting / done). */
export function extraTasks(lang: Lang): Task[] {
  const L = (zh: string, en: string) => (lang === 'zh' ? zh : en)
  return [
    { id: 'tk_f1', title: L('把实验结果同步到办公室电脑的共享目录', 'Copy experiment results to the office PC’s shared folder'), goal: '', state: 'failed', agentId: 'ag_pc', deviceId: 'dv_pc', progress: 0.6, startedAt: ago(95),
      doneWhen: [L('结果文件已复制', 'Result files copied'), L('校验和一致', 'Checksums match')],
      result: L('连不上「办公室 Windows 台式机」（已离线 2 小时），重试 3 次均超时。', 'Couldn’t reach “Office Windows PC” (offline for 2 h); 3 retries timed out.') },
    { id: 'tk_q1', title: L('周五生成本周周报草稿', 'Draft this week’s report on Friday'), goal: '', state: 'queued', agentId: 'ag_research', startedAt: ago(-60 * 30),
      doneWhen: [L('周报草稿 1 份', '1 draft report'), L('引用本周日志', 'Cites this week’s log')] },
  ]
}

/** "Last 5 steps" shown in the agent drawer: [minutes ago, text]. */
export function activity(lang: Lang): Record<string, [number, string][]> {
  const L = (zh: string, en: string) => (lang === 'zh' ? zh : en)
  return {
    ag_chief: [[2, L('核对「实验对齐材料」的完成标准', 'Checked done-criteria of “Experiment sync pack”')], [12, L('把运行脚本的请求放进你的收件箱', 'Put the script-run request in your inbox')], [45, L('派发任务给 Mac·Claude Code', 'Assigned a task to Mac · Claude Code')], [46, L('创建任务并写完成标准', 'Created a task with done-criteria')], [47, L('读取项目计划与决策', 'Read project plan & decisions')]],
    ag_extract: [[35, L('把「评测环境已配好」记入项目日志', 'Logged “eval env is ready” in the project log')], [52, L('更新人物「张三」的上次联系时间', 'Updated Alex’s last-contact date')], [298, L('从短信提取「牙医复诊」并提议加入日程', 'Found “dentist follow-up” in an SMS and proposed an event')], [398, L('一条消息归属不明，向你提问', 'Couldn’t file a message; asked you')], [590, L('起草给房东的回复（未发送）', 'Drafted a reply to the landlord (not sent)')]],
    ag_research: [[1, L('汇总审稿人 2 的意见', 'Summarised reviewer 2’s comments')], [5, L('汇总审稿人 1 的意见', 'Summarised reviewer 1’s comments')], [9, L('开始任务「准备周四实验对齐材料」', 'Started “Prepare Thursday sync pack”')], [300, L('整理 3 份会议纪要并链接到项目日志', 'Tidied 3 meeting notes and linked them to the log')]],
    ag_cc: [[12, L('检查 run_cross.sh 与依赖', 'Checked run_cross.sh and dependencies')], [14, L('请求运行脚本，等待你批准', 'Asked to run the script; waiting for you')], [38, L('读取实验仓库结构', 'Read the experiment repo layout')], [41, L('接到任务「跑交叉实验小规模版本」', 'Received “Run small-scale cross experiment”')]],
    ag_pc: [[130, L('设备离线，连接中断', 'Device went offline; connection lost')], [150, L('读取本地仓库的提交记录', 'Read commit history of a local repo')]],
  }
}
