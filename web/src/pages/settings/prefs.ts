// Settings preferences: a tiny external store persisted to localStorage (web) or Electron userData (`window.aaPreferences`).
// Every change is applied immediately; `setPrefs(patch, flashId)` also lights the inline "saved" tick next to that control.
import { useSyncExternalStore } from 'react'
import { DEFAULT_PACK, PACK_IDS, type PackId } from '../../presets'
import type { AccentId, Lang, ThemePref } from '../../data/types'

export type Autonomy = 'ask' | 'auto' | 'notify'
export type TierPick = 'read' | 'act' | 'control'
export type FontSize = 'sm' | 'md' | 'lg'
export type SidebarStyle = 'cards' | 'rail'
export type DocType = 'project' | 'daily' | 'person' | 'paper' | 'note' | 'skip'

export const ACCENT_IDS: readonly AccentId[] = ['ink', 'terracotta', 'sage', 'cobalt', 'iris']
export const SIDEBAR_STYLES: readonly SidebarStyle[] = ['cards', 'rail']

export interface Prefs {
  digests: 1 | 2 | 3
  autonomy: Record<string, Autonomy>
  tiers: Record<string, TierPick>            // `${deviceId}:${agentId}`
  revokedDevices: string[]
  models: Record<string, string>              // agentId -> model id
  budgets: Record<string, number>             // agentId -> tokens / day
  providers: Record<string, { url: string; keySet: boolean }>
  screeningAll: boolean
  screening: Record<string, boolean>
  retention: 7 | 30 | 90
  fontSize: FontSize
  /** Desktop chat sidebar visual presentation: soft project cards (default) or 1px threaded guide rail. */
  sidebarStyle: SidebarStyle
  /** Persisted interface look (also mirrors to localStorage so Electron random loopback origins keep preferences). */
  accent: AccentId
  theme?: ThemePref
  lang?: Lang
  docLang: 'zh' | 'en' | 'ui'
  agentLang: 'zh' | 'en' | 'ui'
  importMap: Record<string, DocType>
  archiveCleared: boolean
  onboardingDone: boolean
  /** Non-secret draft; an interrupted installation resumes at this step. */
  setup: {
    version: number
    step: number
    mode: 'local' | 'remote'
    serverUrl: string
    selectedAgents: string[]
    modelDeferred: boolean
    agentsDeferred: boolean
    documentTypes: string[]
    dailyEnabled: boolean
    dailyTime: string
  }
  /** chosen starter pack (src/presets); the pack is the source of truth for "reset to defaults" */
  pack: PackId
  /** the pack's documents were written once (first run / skip). Switching later goes through Settings → Home. */
  packApplied: boolean
}

export const defaults: Prefs = {
  digests: 2,
  autonomy: { tidy: 'ask', nextstep: 'ask', event: 'auto', draft: 'ask', script: 'ask' },
  tiers: {},
  revokedDevices: [],
  models: {},
  budgets: {},
  providers: {
    deepseek: { url: 'https://api.deepseek.com', keySet: false },
    anthropic: { url: 'https://api.anthropic.com', keySet: false },
    openai: { url: 'https://api.openai.com/v1', keySet: false },
    ccgw: { url: '', keySet: false },
  },
  screeningAll: true,
  screening: {},
  retention: 30,
  fontSize: 'md',
  sidebarStyle: 'cards',
  accent: 'ink',
  docLang: 'ui',
  agentLang: 'ui',
  importMap: { Projects: 'project', Daily: 'daily', People: 'person', Papers: 'paper', Misc: 'note' },
  archiveCleared: false,
  onboardingDone: false,
  setup: {
    version: 4,
    step: 1,
    mode: 'remote',
    serverUrl: '',
    selectedAgents: [],
    modelDeferred: false,
    agentsDeferred: false,
    documentTypes: ['project', 'daily', 'note', 'tasks', 'paper', 'person'],
    dailyEnabled: true,
    dailyTime: '22:30',
  },
  pack: DEFAULT_PACK,
  packApplied: false,
}

const KEY = 'aa.settings.v1'
declare global {interface Window {aaPreferences?: {get(): string|null;set(v:string):boolean}}}
const readPrefs = () => window.aaPreferences ? window.aaPreferences.get() : localStorage.getItem(KEY)
const load = (): Prefs => {
  try {
    const p = { ...defaults, ...JSON.parse(readPrefs() || '{}') } as Prefs
    p.setup = { ...defaults.setup, ...p.setup }
    if (!Number.isInteger(p.setup.step) || p.setup.step < 1 || p.setup.step > 6) p.setup.step = 1
    if (!(PACK_IDS as readonly string[]).includes(p.pack)) p.pack = DEFAULT_PACK      // e.g. the retired 'minimal' pack
    if (!(ACCENT_IDS as readonly string[]).includes(p.accent)) p.accent = 'ink'
    if (!(SIDEBAR_STYLES as readonly string[]).includes(p.sidebarStyle)) p.sidebarStyle = 'cards'
    if (typeof p.setup.dailyTime !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(p.setup.dailyTime)) p.setup.dailyTime = '22:30'
    return p
  } catch { return defaults }
}
let state: Prefs = load()
const subs = new Set<() => void>()
const emit = () => subs.forEach((f) => f())
const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f) } }

export const FONT_PX: Record<FontSize, string> = { sm: '14px', md: '16px', lg: '18px' }
export const applyFontSize = (s: FontSize) => {
  document.documentElement.style.fontSize = FONT_PX[s]
  if (s === 'md') delete document.documentElement.dataset.fontSize
  else document.documentElement.dataset.fontSize = s
}
export const applyAccent = (accent: AccentId) => {
  if (accent === 'ink') delete document.documentElement.dataset.accent
  else document.documentElement.dataset.accent = accent
}
export const applySidebarStyle = (style: SidebarStyle) => {
  if (typeof document === 'undefined') return
  document.documentElement.dataset.sidebarStyle = style
}

/* ---- "saved" tick ---- */
let savedId: string | null = null
let savedTimer = 0
const savedSubs = new Set<() => void>()
const flash = (id: string) => {
  savedId = id
  savedSubs.forEach((f) => f())
  window.clearTimeout(savedTimer)
  savedTimer = window.setTimeout(() => { savedId = null; savedSubs.forEach((f) => f()) }, 1600)
}
export const useSaved = (id: string) =>
  useSyncExternalStore((f) => { savedSubs.add(f); return () => { savedSubs.delete(f) } }, () => savedId === id)

export function setPrefs(patch: Partial<Prefs>, flashId?: string) {
  state = { ...state, ...patch }
  try { window.aaPreferences ? window.aaPreferences.set(JSON.stringify(state)) : localStorage.setItem(KEY, JSON.stringify(state)) } catch { /* private mode: keep in memory */ }
  emit()
  if (flashId) flash(flashId)
}
export const usePrefs = () => useSyncExternalStore(subscribe, () => state)
export const getPrefs = () => state

/* ---- demo maths ---- */
const toMin = (hm: string) => { const [h, m] = hm.split(':').map(Number); return (h || 0) * 60 + (m || 0) }
/** Hours of "do not disturb" per day (handles ranges that wrap midnight). */
export function quietHoursLen(from: string, to: string): number {
  const a = toMin(from), b = toMin(to)
  const d = b >= a ? b - a : 24 * 60 - a + b
  return Math.round((d / 60) * 10) / 10
}
/**
 * Demo estimate of how many times a day you'd be interrupted:
 * blocking items (≈4/day) push immediately but only while you are not in quiet hours;
 * pending items are merged into `digests` pushes. Known items are never pushed.
 */
export function estimateInterruptions(from: string, to: string, digests: number) {
  const awake = 1 - quietHoursLen(from, to) / 24
  const blocking = Math.round(4 * awake)
  return { blocking, digests, total: blocking + digests, quiet: quietHoursLen(from, to) }
}
