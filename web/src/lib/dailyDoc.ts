/** One journal-entry rule shared by the home calendar, the calendar page and the docs reader. */
import type { DocNode } from '../data/types'

const pad = (n: number) => String(n).padStart(2, '0')
const isoOf = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`

/** Physical sharded journal path: journal/YYYY/MM/YYYY-MM-DD. */
export const dailyDocPath = (d: Date): string => `journal/${d.getFullYear()}/${pad(d.getMonth() + 1)}/${isoOf(d)}`

/** Valid `daily` Markdown (required sections 今日重点 / 记录 + cognitive evening closure 收尾与明日). */
export function dailyDocBody(d: Date, lang: 'zh' | 'en'): string {
  const iso = isoOf(d)
  const weekday = d.toLocaleDateString(lang === 'zh' ? 'zh-CN' : 'en-US', { weekday: 'long' })
  return lang === 'zh'
    ? `---\ntype: daily\ncreated: ${iso}\n---\n\n# ${iso} ${weekday}\n\n## 今日重点\n\n- 1. 今天最核心的一件事\n\n## 记录\n\n- \n\n## 收尾与明日\n\n- 今日收获 / 卡点：\n- 明日第一步：\n`
    : `---\ntype: daily\ncreated: ${iso}\n---\n\n# ${iso} ${weekday}\n\n## Focus\n\n- 1. Highest-leverage outcome today\n\n## Notes\n\n- \n\n## Wrap-up & tomorrow\n\n- Wins / lessons:\n- First step tomorrow:\n`
}

export function hasDocPath(nodes: DocNode[], path: string): boolean {
  for (const n of nodes) if (n.path === path || (n.children ? hasDocPath(n.children, path) : false)) return true
  return false
}

/** Open that day's journal; create the daily note first when it does not exist yet. */
export function openDailyDoc(d: Date, deps: { docs: DocNode[]; putDocumentBody: (path: string, body: string) => void; go: (page: 'docs', param: string) => void; lang: 'zh' | 'en' }): string {
  const path = dailyDocPath(d)
  if (!hasDocPath(deps.docs, path)) deps.putDocumentBody(path, dailyDocBody(d, deps.lang))
  deps.go('docs', path)
  return path
}
