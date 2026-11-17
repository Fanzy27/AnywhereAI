// Extra demo data for the calendar page: who added an agent-written event, and how long ago.
// Used as a fallback once the originating inbox proposal has been handled (and so is no longer in the store).
export const PROVENANCE: Record<string, { agentId: string; agoMin: number; note?: { zh: string; en: string } }> = {
  ev_3: { agentId: 'ag_extract', agoMin: 190, note: { zh: '来自「评测环境我已经配好了」这条消息', en: 'From the message “Eval env is ready”' } },
  ev_p1: { agentId: 'ag_extract', agoMin: 50, note: { zh: '来自张三的消息「周四下午两点对一下 rebuttal？」', en: 'From Alex’s message “Sync on the rebuttal Thursday 2pm?”' } },
  ev_dent: { agentId: 'ag_extract', agoMin: 298, note: { zh: '来自诊所短信', en: 'From the clinic’s SMS' } },
}
export const DEFAULT_AGENT = 'ag_chief'
