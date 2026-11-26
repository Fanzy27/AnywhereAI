import { currentTime } from './clock'
import type { Lang } from '../data/types'

/** Relative time in the owner's language ("15 分钟前" / "15 min ago"). Uses the fixed demo NOW. */
export function relTime(iso: string, lang: Lang, now: Date = currentTime()): string {
  const diff = (now.getTime() - new Date(iso).getTime()) / 1000
  const abs = Math.abs(diff)
  const future = diff < 0
  const zh = lang === 'zh'
  const m = Math.round(abs / 60), h = Math.round(abs / 3600), d = Math.round(abs / 86400)
  if (abs < 45) return zh ? '刚刚' : 'just now'
  if (m < 60) return zh ? (future ? `${m} 分钟后` : `${m} 分钟前`) : future ? `in ${m} min` : `${m} min ago`
  if (h < 24) return zh ? (future ? `${h} 小时后` : `${h} 小时前`) : future ? `in ${h} h` : `${h} h ago`
  return zh ? (future ? `${d} 天后` : `${d} 天前`) : future ? `in ${d} d` : `${d} d ago`
}

export function clock(iso: string): string {
  const d = new Date(iso)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

export function dayLabel(iso: string, lang: Lang, now: Date = currentTime()): string {
  const a = new Date(iso); a.setHours(0, 0, 0, 0)
  const b = new Date(now); b.setHours(0, 0, 0, 0)
  const diff = Math.round((a.getTime() - b.getTime()) / 86400000)
  const zh = lang === 'zh'
  if (diff === 0) return zh ? '今天' : 'Today'
  if (diff === 1) return zh ? '明天' : 'Tomorrow'
  if (diff === -1) return zh ? '昨天' : 'Yesterday'
  const w = a.toLocaleDateString(zh ? 'zh-CN' : 'en-US', { weekday: 'short' })
  return `${a.getMonth() + 1}${zh ? '月' : '/'}${a.getDate()}${zh ? '日' : ''} ${w}`
}

export function fullDate(iso: string, lang: Lang): string {
  return new Date(iso).toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US', { month: 'short', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit' })
}

/** Centered chat-history stamp: clock today, "昨天/Yesterday" , weekday within a week, otherwise the date. */
export function chatBreakTime(at: number, lang: Lang, now: Date = currentTime()): string {
  const d = new Date(at)
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  const start = new Date(d); start.setHours(0, 0, 0, 0)
  const today = new Date(now); today.setHours(0, 0, 0, 0)
  const diff = Math.round((start.getTime() - today.getTime()) / 86400000)
  const zh = lang === 'zh'
  if (diff === 0) return hm
  if (diff === -1) return zh ? `昨天 ${hm}` : `Yesterday ${hm}`
  if (diff > -7 && diff < 0) {
    const w = d.toLocaleDateString(zh ? 'zh-CN' : 'en-US', { weekday: 'short' })
    return `${w} ${hm}`
  }
  if (d.getFullYear() === now.getFullYear()) {
    return zh ? `${d.getMonth() + 1}月${d.getDate()}日 ${hm}` : `${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} ${hm}`
  }
  return zh
    ? `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${hm}`
    : `${d.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' })} ${hm}`
}

export const fmtTokens = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(n))
