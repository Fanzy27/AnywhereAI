import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { buildMock, localIso, NOW, type Mock } from '../data/mock'
import type { Lang, ThemePref, InboxItem } from '../data/types'
import { I18nProvider, translate } from './i18n'
import { setStatusBarDark } from './native'

export interface Toast { id: number; text: string; undo?: () => void; tone?: 'default' | 'ok' | 'danger' }

interface Store extends Mock {
  lang: Lang; setLang: (l: Lang) => void
  theme: ThemePref; setTheme: (t: ThemePref) => void
  // inbox
  inboxTotal: number                       // size of today's queue at start → progress "3 of 7"
  approve: (id: string, opts?: { edited?: boolean }) => void
  reject: (id: string) => void
  snooze: (id: string) => void
  answer: (id: string, option: string) => void
  handledIds: string[]
  // other mutations
  toggleTodo: (id: string) => void
  undoSettled: (id: string) => void
  stopAgent: (id: string) => void
  stopAll: () => void
  addCapture: (text: string) => void
  // prefs
  quietHours: { from: string; to: string }
  setQuietHours: (v: { from: string; to: string }) => void
  autoApprove: Record<string, boolean>
  setAutoApprove: (kind: string, v: boolean) => void
  // ui
  commandOpen: boolean; setCommandOpen: (v: boolean) => void
  captureOpen: boolean; setCaptureOpen: (v: boolean) => void
  toasts: Toast[]; toast: (text: string, o?: { undo?: () => void; tone?: Toast['tone'] }) => void; dismissToast: (id: number) => void
  online: boolean
}

const Ctx = createContext<Store | null>(null)
export const useStore = () => {
  const s = useContext(Ctx)
  if (!s) throw new Error('StoreProvider missing')
  return s
}

const initialLang = (): Lang => {
  const q = new URLSearchParams(window.location.search).get('lang')
  if (q === 'en' || q === 'zh') return q
  const saved = localStorage.getItem('aa.lang')
  if (saved === 'en' || saved === 'zh') return saved
  return navigator.language.startsWith('zh') ? 'zh' : 'en'
}
const initialTheme = (): ThemePref => {
  const q = new URLSearchParams(window.location.search).get('theme')
  if (q === 'light' || q === 'dark' || q === 'system') return q
  return (localStorage.getItem('aa.theme') as ThemePref) || 'system'
}

export function StoreProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<Lang>(initialLang)
  const [theme, setThemeState] = useState<ThemePref>(initialTheme)
  const [data, setData] = useState<Mock>(() => buildMock(initialLang()))
  const [handledIds, setHandled] = useState<string[]>([])
  const [inboxTotal] = useState(() => buildMock(initialLang()).inbox.length)
  const [quietHours, setQuietHours] = useState({ from: '22:00', to: '08:00' })
  const [autoApprove, setAuto] = useState<Record<string, boolean>>({ suggestion: false, proposal: false })
  const [commandOpen, setCommandOpen] = useState(false)
  const [captureOpen, setCaptureOpen] = useState(false)
  const [toasts, setToasts] = useState<Toast[]>([])
  const nextToast = useRef(1)
  const snoozed = useRef<InboxItem[]>([])

  // switching language re-builds demo data in that language but keeps user's handled state
  const setLang = useCallback((l: Lang) => {
    localStorage.setItem('aa.lang', l); setLangState(l)
    setData((prev) => {
      const fresh = buildMock(l)
      return { ...fresh, inbox: fresh.inbox.filter((i) => prev.inbox.some((p) => p.id === i.id)), todos: fresh.todos.map((t) => ({ ...t, done: prev.todos.find((p) => p.id === t.id)?.done ?? t.done })) }
    })
  }, [])
  const setTheme = useCallback((t: ThemePref) => { localStorage.setItem('aa.theme', t); setThemeState(t) }, [])

  useEffect(() => {
    const apply = () => {
      const dark = theme === 'dark' || (theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches)
      document.documentElement.dataset.theme = dark ? 'dark' : 'light'
      setStatusBarDark(dark)
      document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en'
    }
    apply()
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    mq.addEventListener('change', apply)
    return () => mq.removeEventListener('change', apply)
  }, [theme, lang])

  const dismissToast = useCallback((id: number) => setToasts((t) => t.filter((x) => x.id !== id)), [])
  const toast = useCallback((text: string, o?: { undo?: () => void; tone?: Toast['tone'] }) => {
    const id = nextToast.current++
    setToasts((t) => [...t.slice(-2), { id, text, undo: o?.undo, tone: o?.tone }])
    window.setTimeout(() => dismissToast(id), o?.undo ? 6000 : 3500)
  }, [dismissToast])

  const tr = useCallback((k: string, p?: Record<string, string | number>) => translate(lang, k, p), [lang])

  const removeInbox = useCallback((id: string) => {
    let removed: InboxItem | undefined
    setData((d) => { removed = d.inbox.find((i) => i.id === id); return { ...d, inbox: d.inbox.filter((i) => i.id !== id) } })
    setHandled((h) => [...h, id])
    return () => { if (removed) { const r = removed; setData((d) => ({ ...d, inbox: [r, ...d.inbox] })); setHandled((h) => h.filter((x) => x !== id)) } }
  }, [])

  const approve = useCallback((id: string, opts?: { edited?: boolean }) => {
    const item = data.inbox.find((i) => i.id === id)
    if (item?.attachedEvents?.length) setData((d) => ({ ...d, events: d.events.map((e) => (item.attachedEvents!.includes(e.id) ? { ...e, status: 'confirmed' as const } : e)) }))
    const restore = removeInbox(id)
    toast(tr(opts?.edited ? 'toast.approvedEdited' : 'toast.approved'), { tone: 'ok', undo: () => { restore(); if (item?.attachedEvents?.length) setData((d) => ({ ...d, events: d.events.map((e) => (item.attachedEvents!.includes(e.id) ? { ...e, status: 'pending' as const } : e)) })) } })
  }, [data.inbox, removeInbox, toast, tr])
  const reject = useCallback((id: string) => { const restore = removeInbox(id); toast(tr('toast.rejected'), { undo: restore }) }, [removeInbox, toast, tr])
  const snooze = useCallback((id: string) => {
    const item = data.inbox.find((i) => i.id === id); if (item) snoozed.current.push(item)
    const restore = removeInbox(id); toast(tr('toast.snoozed'), { undo: restore })
  }, [data.inbox, removeInbox, toast, tr])
  const answer = useCallback((id: string, option: string) => { const restore = removeInbox(id); toast(tr('toast.answered', { option }), { tone: 'ok', undo: restore }) }, [removeInbox, toast, tr])

  const toggleTodo = useCallback((id: string) => setData((d) => ({ ...d, todos: d.todos.map((t) => (t.id === id ? { ...t, done: !t.done } : t)) })), [])
  const undoSettled = useCallback((id: string) => { setData((d) => ({ ...d, settled: d.settled.map((s) => (s.id === id ? { ...s, undone: true } : s)) })); toast(tr('toast.undone')) }, [toast, tr])
  const stopAgent = useCallback((id: string) => { setData((d) => ({ ...d, agents: d.agents.map((a) => (a.id === id ? { ...a, state: 'idle', doing: undefined } : a)) })); toast(tr('toast.stopped')) }, [toast, tr])
  const stopAll = useCallback(() => { setData((d) => ({ ...d, agents: d.agents.map((a) => (a.state === 'offline' ? a : { ...a, state: 'idle', doing: undefined })) })); toast(tr('toast.stoppedAll')) }, [toast, tr])
  const addCapture = useCallback((text: string) => {
    const s = { id: `s_${Date.now()}`, text, docTitle: tr('capture.inboxDoc'), docPath: 'inbox/tasks', at: localIso(NOW), by: tr('common.you') }
    setData((d) => ({ ...d, settled: [s, ...d.settled] }))
    toast(tr('toast.captured'), { tone: 'ok' })
  }, [toast, tr])

  const value: Store = useMemo(() => ({
    ...data, lang, setLang, theme, setTheme, inboxTotal, approve, reject, snooze, answer, handledIds,
    toggleTodo, undoSettled, stopAgent, stopAll, addCapture, quietHours, setQuietHours,
    autoApprove, setAutoApprove: (k, v) => setAuto((a) => ({ ...a, [k]: v })),
    commandOpen, setCommandOpen, captureOpen, setCaptureOpen, toasts, toast, dismissToast, online: true,
  }), [data, lang, setLang, theme, setTheme, inboxTotal, approve, reject, snooze, answer, handledIds, toggleTodo, undoSettled, stopAgent, stopAll, addCapture, quietHours, autoApprove, commandOpen, captureOpen, toasts, toast, dismissToast])

  return <Ctx.Provider value={value}><I18nProvider lang={lang}>{children}</I18nProvider></Ctx.Provider>
}
