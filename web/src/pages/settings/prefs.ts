// Settings preferences: a tiny external store persisted to localStorage (web) or Electron userData (`window.aaPreferences`).
// Every change is applied immediately; `setPrefs(patch, flashId)` also lights the inline "saved" tick next to that control.
import { useSyncExternalStore } from 'react'
import { DEFAULT_PACK, PACK_IDS, type PackId } from '../../presets'
import type { AccentId, Lang, ThemePref } from '../../data/types'

export type Autonomy = 'ask' | 'auto' | 'notify'
export type TierPick = 'read' | 'act' | 'control'
export type FontSize = 'sm' | 'md' | 'lg'
export type SidebarStyle = 'cards' | 'rail'
export type MobileLayoutStyle = 'direct' | 'roster'
export type MobileInboxStyle = 'cards' | 'compact' | 'project' | 'focus'
export type DocType = 'project' | 'daily' | 'person' | 'paper' | 'note' | 'skip'
export type VoiceDownloadSource = 'auto' | 'huggingface' | 'hf-mirror'
export type VoiceLanguage = 'auto' | 'zh' | 'en' | 'yue' | 'ja' | 'ko'
export type VoiceServiceId = 'sensevoice-int8' | 'device-native'
export type DesktopPetScale = 'sm' | 'md' | 'lg'
export type TodayDesktopView = 'focus' | 'board' | 'calendar'
export type CalendarDeskView = 'month' | 'week' | 'day'

export interface DesktopPetPrefs {
  /** Whether the always-on-top Quiet Cat desktop companion is enabled (desktop Electron shell only). */
  enabled: boolean
  /** Visual scale of the edge-peeking Q-cat. */
  scale: DesktopPetScale
  /** Automatically curl into quiet sleep during quiet hours. */
  autoSleep: boolean
  /** Show 1-line proactive reminder / approval pill beside the cat when something needs attention. */
  showProactivePill: boolean
}

export interface VoiceInputPrefs {
  /** Opt-in master switch: OFF by default so zero models are downloaded or loaded until enabled. */
  enabled: boolean
  /** Recognition service: local/Hub SenseVoiceSmall INT8 or mobile strictly-on-device OS engine. */
  service: VoiceServiceId
  /** Recognition language hint. */
  language: VoiceLanguage
  /** Client microphone deviceId (empty string = system default). */
  inputDeviceId: string
  /** Last known human label for the chosen microphone (kept when disconnected). */
  inputDeviceLabel: string
  /** Preferred model download source: auto race, Hugging Face, or HF-Mirror. */
  downloadSource: VoiceDownloadSource
  /** Custom model install directory (empty string = app/hub default directory). */
  modelDir: string
  /** Whether to offer first-use model download guidance when clicking mic before model is ready. */
  autoPromptDownload: boolean
}

export const ACCENT_IDS: readonly AccentId[] = ['ink', 'terracotta', 'sage', 'cobalt', 'iris']
export const SIDEBAR_STYLES: readonly SidebarStyle[] = ['cards', 'rail']
export const MOBILE_LAYOUT_STYLES: readonly MobileLayoutStyle[] = ['roster', 'direct']
export const MOBILE_INBOX_STYLES: readonly MobileInboxStyle[] = ['cards', 'compact', 'project', 'focus']
export const VOICE_DOWNLOAD_SOURCES: readonly VoiceDownloadSource[] = ['auto', 'huggingface', 'hf-mirror']
export const VOICE_LANGUAGES: readonly VoiceLanguage[] = ['auto', 'zh', 'en', 'yue', 'ja', 'ko']
export const VOICE_SERVICES: readonly VoiceServiceId[] = ['sensevoice-int8', 'device-native']
export const DESKTOP_PET_SCALES: readonly DesktopPetScale[] = ['sm', 'md', 'lg']
export const TODAY_DESKTOP_VIEWS: readonly TodayDesktopView[] = ['focus', 'board', 'calendar']
export const CALENDAR_DESK_VIEWS: readonly CalendarDeskView[] = ['month', 'week', 'day']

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
  /** Desktop chat sidebar visual presentation: 1px threaded guide rail (default, flat de-noised tree) or soft card per open project. */
  sidebarStyle: SidebarStyle
  /** True once the user explicitly chooses a sidebar style in Appearance settings (distinguishes intentional 'cards' from legacy auto-saved default). */
  sidebarStyleExplicit?: boolean
  /** Mobile app primary navigation & keeper-chat style: chat-first direct switcher (Scheme A, default) or clean keeper roster (Scheme C). */
  mobileLayoutStyle: MobileLayoutStyle
  /** Mobile inbox first-screen layout & detail presentation: light cards + sheet (default), compact stream, project-grouped, or focus rail. */
  mobileInboxStyle: MobileInboxStyle
  /** Persisted interface look (also mirrors to localStorage so Electron random loopback origins keep preferences). */
  accent: AccentId
  theme?: ThemePref
  lang?: Lang
  docLang: 'zh' | 'en' | 'ui'
  agentLang: 'zh' | 'en' | 'ui'
  importMap: Record<string, DocType>
  archiveCleared: boolean
  onboardingDone: boolean
  /** Whether the post-setup starter checklist / guide has been completed or dismissed. */
  guideDone: boolean
  /** Whether the user has opened the bottom-left local ServerModeDock overlay once (collapses it into a 1-line strip). */
  serverDockSeen: boolean
  /** Lightweight progress flags for the non-blocking Chief starter checklist. */
  starterSteps: {
    chat?: boolean
    todo?: boolean
    dispatch?: boolean
    project?: boolean
    source?: boolean
  }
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
  /** Optional local voice input preferences (default disabled). */
  voiceInput: VoiceInputPrefs
  /** Always-on-top Quiet Cat desktop companion preferences (desktop Electron shell). */
  desktopPet: DesktopPetPrefs
  /** Last selected desktop Today tab ('focus' | 'calendar'), remembered across navigation & restarts. */
  todayDesktopView: TodayDesktopView
  /** Last selected desktop Calendar granularity ('month' | 'week' | 'day'). */
  calendarDeskView: CalendarDeskView
}

export const DEFAULT_DESKTOP_PET_PREFS: DesktopPetPrefs = {
  enabled: true,
  scale: 'md',
  autoSleep: true,
  showProactivePill: true,
}

export const DEFAULT_VOICE_INPUT_PREFS: VoiceInputPrefs = {
  enabled: false,
  service: 'sensevoice-int8',
  language: 'auto',
  inputDeviceId: '',
  inputDeviceLabel: '',
  downloadSource: 'auto',
  modelDir: '',
  autoPromptDownload: true,
}

export const defaults: Prefs = {
  digests: 2,
  autonomy: { tidy: 'ask', nextstep: 'ask', event: 'auto', draft: 'ask', script: 'ask' },
  tiers: {},
  revokedDevices: [],
  models: {},
  budgets: {},
  providers: {
    deepseek: { url: 'https://api.deepseek.com/anthropic', keySet: false },
    anthropic: { url: 'https://api.anthropic.com', keySet: false },
    openai: { url: 'https://api.openai.com/v1', keySet: false },
    ccgw: { url: '', keySet: false },
  },
  screeningAll: true,
  screening: {},
  retention: 30,
  fontSize: 'md',
  sidebarStyle: 'rail',
  mobileLayoutStyle: 'roster',
  mobileInboxStyle: 'cards',
  accent: 'ink',
  docLang: 'ui',
  agentLang: 'ui',
  importMap: { Projects: 'project', Daily: 'daily', People: 'person', Papers: 'paper', Misc: 'note' },
  archiveCleared: false,
  onboardingDone: false,
  guideDone: false,
  serverDockSeen: false,
  starterSteps: {},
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
  voiceInput: DEFAULT_VOICE_INPUT_PREFS,
  desktopPet: DEFAULT_DESKTOP_PET_PREFS,
  todayDesktopView: 'focus',
  calendarDeskView: 'week',
}

export function migrateStarterSteps(rawStarter: unknown): Prefs['starterSteps'] {
  if (!rawStarter || typeof rawStarter !== 'object') return {}
  const src = rawStarter as Partial<Prefs['starterSteps']>
  return {
    ...(src.chat ? { chat: true } : {}),
    ...(src.todo ? { todo: true } : {}),
    ...(src.dispatch ? { dispatch: true } : {}),
    ...(src.project ? { project: true } : {}),
    ...(src.source ? { source: true } : {}),
  }
}

const KEY = 'aa.settings.v1'
declare global {
  interface Window {
    aaPreferences?: {
      get(): string | null
      set(v: string): boolean
      systemLocales?: () => string[]
    }
  }
}
const readPrefs = () => window.aaPreferences ? window.aaPreferences.get() : localStorage.getItem(KEY)
const load = (): Prefs => {
  try {
    const raw = JSON.parse(readPrefs() || '{}') as Partial<Prefs>
    const p = { ...defaults, ...raw } as Prefs
    p.guideDone = typeof raw.guideDone === 'boolean' ? raw.guideDone : Boolean(p.onboardingDone)
    p.serverDockSeen = typeof raw.serverDockSeen === 'boolean' ? raw.serverDockSeen : false
    p.starterSteps = migrateStarterSteps(raw.starterSteps)
    p.setup = { ...defaults.setup, ...p.setup }
    if (!Number.isInteger(p.setup.step) || p.setup.step < 1 || p.setup.step > 6) p.setup.step = 1
    if (!(PACK_IDS as readonly string[]).includes(p.pack)) p.pack = DEFAULT_PACK      // e.g. the retired 'minimal' pack
    if (!(ACCENT_IDS as readonly string[]).includes(p.accent)) p.accent = 'ink'
    if (!(SIDEBAR_STYLES as readonly string[]).includes(p.sidebarStyle)) p.sidebarStyle = 'rail'
    if (raw.sidebarStyle === 'cards' && !raw.sidebarStyleExplicit) p.sidebarStyle = 'rail'
    if (!(MOBILE_LAYOUT_STYLES as readonly string[]).includes(p.mobileLayoutStyle)) p.mobileLayoutStyle = 'roster'
    if (!(MOBILE_INBOX_STYLES as readonly string[]).includes(p.mobileInboxStyle)) p.mobileInboxStyle = 'cards'
    if (typeof p.setup.dailyTime !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(p.setup.dailyTime)) p.setup.dailyTime = '22:30'
    const rawVoice = (p.voiceInput && typeof p.voiceInput === 'object') ? p.voiceInput : {} as Partial<VoiceInputPrefs>
    p.voiceInput = {
      enabled: typeof rawVoice.enabled === 'boolean' ? rawVoice.enabled : DEFAULT_VOICE_INPUT_PREFS.enabled,
      service: (VOICE_SERVICES as readonly string[]).includes(String(rawVoice.service))
        ? (rawVoice.service as VoiceServiceId)
        : DEFAULT_VOICE_INPUT_PREFS.service,
      language: (VOICE_LANGUAGES as readonly string[]).includes(String(rawVoice.language))
        ? (rawVoice.language as VoiceLanguage)
        : DEFAULT_VOICE_INPUT_PREFS.language,
      inputDeviceId: typeof rawVoice.inputDeviceId === 'string' ? rawVoice.inputDeviceId.slice(0, 256) : '',
      inputDeviceLabel: typeof rawVoice.inputDeviceLabel === 'string' ? rawVoice.inputDeviceLabel.slice(0, 256) : '',
      downloadSource: (VOICE_DOWNLOAD_SOURCES as readonly string[]).includes(String(rawVoice.downloadSource))
        ? (rawVoice.downloadSource as VoiceDownloadSource)
        : DEFAULT_VOICE_INPUT_PREFS.downloadSource,
      modelDir: typeof rawVoice.modelDir === 'string' ? rawVoice.modelDir.slice(0, 4096) : '',
      autoPromptDownload: typeof rawVoice.autoPromptDownload === 'boolean'
        ? rawVoice.autoPromptDownload
        : DEFAULT_VOICE_INPUT_PREFS.autoPromptDownload,
    }
    const rawPet = (p.desktopPet && typeof p.desktopPet === 'object') ? p.desktopPet : {} as Partial<DesktopPetPrefs>
    p.desktopPet = {
      enabled: typeof rawPet.enabled === 'boolean' ? rawPet.enabled : DEFAULT_DESKTOP_PET_PREFS.enabled,
      scale: (DESKTOP_PET_SCALES as readonly string[]).includes(String(rawPet.scale))
        ? (rawPet.scale as DesktopPetScale)
        : DEFAULT_DESKTOP_PET_PREFS.scale,
      autoSleep: typeof rawPet.autoSleep === 'boolean' ? rawPet.autoSleep : DEFAULT_DESKTOP_PET_PREFS.autoSleep,
      showProactivePill: typeof rawPet.showProactivePill === 'boolean'
        ? rawPet.showProactivePill
        : DEFAULT_DESKTOP_PET_PREFS.showProactivePill,
    }
    if (!(TODAY_DESKTOP_VIEWS as readonly string[]).includes(p.todayDesktopView)) p.todayDesktopView = 'focus'
    if (!(CALENDAR_DESK_VIEWS as readonly string[]).includes(p.calendarDeskView)) p.calendarDeskView = 'week'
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
export const applyMobileLayoutStyle = (style: MobileLayoutStyle) => {
  if (typeof document === 'undefined') return
  document.documentElement.dataset.mobileLayoutStyle = style
}
export const applyMobileInboxStyle = (style: MobileInboxStyle) => {
  if (typeof document === 'undefined') return
  document.documentElement.dataset.mobileInboxStyle = style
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
/** Flash the inline `<Saved id="..." />` indicator for server-backed settings mutations. */
export const flashSaved = (id: string) => flash(id)
export const useSaved = (id: string) =>
  useSyncExternalStore((f) => { savedSubs.add(f); return () => { savedSubs.delete(f) } }, () => savedId === id, () => savedId === id)

export function setPrefs(patch: Partial<Prefs>, flashId?: string) {
  state = { ...state, ...patch }
  try { window.aaPreferences ? window.aaPreferences.set(JSON.stringify(state)) : localStorage.setItem(KEY, JSON.stringify(state)) } catch { /* private mode: keep in memory */ }
  emit()
  if (flashId) flash(flashId)
}
export const usePrefs = () => useSyncExternalStore(subscribe, () => state, () => state)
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
