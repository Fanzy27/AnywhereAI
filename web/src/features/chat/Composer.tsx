/** Composer: draft that survives reload, attachments (picker / paste / drop), slash commands, per-session model/effort/permission, queue-while-busy. */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Activity,
  AlertCircle,
  Code2,
  Cpu,
  FileCode2,
  FileSearch,
  Gauge,
  LayoutList,
  ListPlus,
  MessageSquare,
  Minimize2,
  Pencil,
  Plug,
  Puzzle,
  RotateCcw,
  RotateCw,
  ShieldCheck,
  Square,
  SquarePen,
  Stethoscope,
  Terminal,
  Zap,
} from 'lucide-react'
import { Plus, ArrowUp, X, FileText, Mic, SlidersHorizontal } from '../../ui/icons'
import { useT } from '../../lib/i18n'
import { useBreakpoint } from '../../lib/router'
import { useStore } from '../../lib/store'
import { EFFORTS, PERMISSIONS, ENGINES, PLATFORM_ENGINE, type Effort, type PermissionMode } from '../../lib/agentAdapter'
import { effortOf, effortsOf, type AgentCatalog } from '../../lib/api/catalog'
import {
  compressImageIfNeeded,
  extractFilesFromDataTransfer,
  fetchAttachmentBlobUrl,
  inferAttachmentMediaType,
  isImageAttachment,
  isImageFile,
  normalizeAttachmentName,
  uploadAttachment,
} from '../../lib/api/attachments'
import { isApiError } from '../../lib/api/client'
import type { AgentDeliveryCapabilities, AgentModeDecl, DeliveryMode, SlashCommandDecl } from '../../lib/api/protocol'
import { ATTACHMENT_LIMITS } from '../../../../packages/protocol/src/limits.ts'
import { errText, formatBytes } from '../live/errors'
import type { UserAttachment } from '../../lib/agentEvents'
import { Button, IconButton, Overlay, SelectField, cx } from '../../ui'
import type { Draft, SessionPrefs } from './useChatRuns'
import { deleteDraftBlob, loadDraftBlob, saveDraftBlob } from './draftBlobStore'
import { buildSlashEntries, parseSlashInvocation, type SlashEntryDesc } from './slashCommands'
import { SKILLS } from '../../lib/skills'
import { ModelPopover, type EffortOption, type ModelOption } from './ModelPopover'
import { ModePicker } from './ModePicker'
import { resolveComposerModeState, resolveModeLabel } from './modeControl'
import './chat-ext.css'

const MAX_FILE = 256 * 1024
const MAX_LIVE_IMAGE = 10 * 1024 * 1024
const MAX_LIVE_FILE = 20 * 1024 * 1024
const MAX_ATTACHMENTS = 20
const PASTE_AS_ATTACHMENT = 2000
let seq = 0
const aid = () => `at_${Date.now().toString(36)}_${seq++}`

export interface SlashCmd { id: 'plan' | 'compact' | 'stop' | 'new'; labelKey: string }
interface Entry extends SlashEntryDesc { run: () => void }
type SR = { lang: string; interimResults: boolean; continuous: boolean; onresult: ((e: any) => void) | null; onend: (() => void) | null; onerror: (() => void) | null; start(): void; stop(): void }
const speechCtor = (): (new () => SR) | undefined => (typeof window === 'undefined' ? undefined : (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition)

function slashEntryIcon(c: SlashEntryDesc) {
  const k = c.key.toLowerCase()
  if (c.actionKind === 'plan' || k === 'plan') return LayoutList
  if (c.actionKind === 'compact' || k === 'compact') return Minimize2
  if (c.actionKind === 'stop' || k === 'stop') return Square
  if (c.actionKind === 'new' || k === 'new') return SquarePen
  if (k === 'clear' || k === 'reset') return RotateCcw
  if (k === 'review' || k === 'code-review') return FileSearch
  if (k === 'security-review') return ShieldCheck
  if (k === 'model' || k.startsWith('model ')) return Cpu
  if (k === 'effort' || k.startsWith('effort ')) return Gauge
  if (k === 'mcp') return Plug
  if (k === 'context' || k === 'usage' || k === 'status' || k === 'cost' || k === 'stats') return Activity
  if (k === 'rename') return Pencil
  if (k === 'doctor') return Stethoscope
  if (k === 'init') return FileCode2
  if (c.badgeKind === 'plugin') return Puzzle
  if (c.isSkill || c.actionKind === 'skill' || c.actionKind === 'docs_skill') return Code2
  return Terminal
}

function slashBadgeText(
  c: SlashEntryDesc,
  agentLabel: string | undefined,
  t: (k: string, p?: Record<string, string | number>) => string,
): string {
  switch (c.badgeKind) {
    case 'plugin':
      return t('cx.cmd.src.plugin')
    case 'project':
      return t('cx.cmd.src.project')
    case 'skill':
      return t('cx.cmd.src.skill')
    case 'docs_skill':
      return t('cx.cmd.src.docs')
    case 'custom':
      return t('cx.cmd.src.custom')
    case 'platform':
      return t('cx.cmd.src.platform')
    case 'agent':
      return agentLabel?.trim() || t('cx.cmd.src.native')
    default:
      return ''
  }
}

function DraftAttachmentChip({ att, onRetry, onRemove }: {
  att: UserAttachment
  onRetry: () => void
  onRemove: () => void
}) {
  const t = useT()
  const isImg = isImageAttachment(att)
  const [fallbackUrl, setFallbackUrl] = useState<string | null>(null)
  const [imgFailed, setImgFailed] = useState(false)

  useEffect(() => {
    setImgFailed(false)
  }, [att.id, att.ref, att.preview])

  useEffect(() => {
    if (!isImg || att.preview) {
      setFallbackUrl(null)
      return
    }
    let dead = false
    let localCreated: string | null = null
    if (att.ref) {
      void fetchAttachmentBlobUrl(att.id, att.ref)
        .then((u) => { if (!dead) setFallbackUrl(u) })
        .catch(() => { if (!dead) setImgFailed(true) })
    } else {
      void loadDraftBlob(att.id).then((rec) => {
        if (dead || !rec || typeof URL.createObjectURL !== 'function') return
        localCreated = URL.createObjectURL(rec.blob)
        setFallbackUrl(localCreated)
      })
    }
    return () => {
      dead = true
      if (localCreated && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(localCreated)
    }
  }, [att.id, isImg, att.preview, att.ref])

  const src = !imgFailed ? (att.preview || fallbackUrl) : null
  return (
    <span className={cx('cx-att-chip', att.status === 'uploading' && 'is-uploading', att.status === 'error' && 'is-error')} title={att.error || att.name}>
      {src ? <img src={src} alt="" onError={() => setImgFailed(true)} /> : <FileText size={13} aria-hidden />}
      <span className="clamp-1">{att.name}</span>
      {att.status === 'uploading' && <span className="cx-att-pct">{att.progress ?? 0}%</span>}
      {att.status === 'error' && (
        <button type="button" className="cx-att-retry" aria-label={t('cx.att.retry')} title={att.error || t('cx.att.retry')} onClick={onRetry}>
          <RotateCw size={12} aria-hidden />
        </button>
      )}
      <button type="button" aria-label={t('cx.att.remove', { name: att.name })} onClick={onRemove}>
        <X size={12} aria-hidden />
      </button>
    </span>
  )
}

export function Composer({ name, agentLabel, cli, engineId, sessionId, liveUpload, draft, onDraft, prefs, onPrefs, busy, canSteer, deliveryCaps, canCompact, disabled, notes, onSend, onAsk, askBusy, interruptBlockedNotice, onDismissInterruptNotice, onStop, onCommand, usage, attachDisabled, runtime, workspace, footerControls, permissionControl, catalog, catalogNote, onConfigure, allowNew = true, quote, commands, modes, planMode, modeId, permissionTier, permissionEngine, supportsPlan, includeDocsSkills, onTogglePlan, onExecuteCommand }: {
  name: string; agentLabel?: string; cli: boolean; engineId?: string; sessionId?: string; liveUpload?: boolean; draft: Draft; onDraft: (d: Draft) => void
  prefs: SessionPrefs; onPrefs: (p: Partial<SessionPrefs>) => void
  busy: boolean; canSteer: boolean; deliveryCaps?: AgentDeliveryCapabilities; canCompact?: boolean; disabled: boolean; notes: string[]
  onSend: (text: string, attachments: UserAttachment[], when?: 'now' | 'after_turn' | 'interrupt', opts?: { mode?: 'interrupt' | 'queue'; stopAndSend?: boolean }) => void
  onAsk?: (question: string) => void
  askBusy?: boolean
  interruptBlockedNotice?: { text: string; attachments: UserAttachment[]; message?: string } | null
  onDismissInterruptNotice?: () => void
  onStop: () => void; onCommand: (c: SlashCmd['id']) => void
  usage?: { used: number; window: number; real?: boolean }
  /** When set, the attachment button, drag-drop, paste-of-files, and long text paste (>2000 chars → card) are disabled with this string as the tooltip/reason. */
  attachDisabled?: string
  /** Live session: the facts the hub reports (current model + permission). Never a source of selectable options. */
  runtime?: { model: string; permission: string; hint: string }
  /** Live session: the device model catalogue. `models: []` = unreadable → degrade to a read-only label, never fake options. */
  catalog?: AgentCatalog & { loading?: boolean }
  /** Shown next to the seats when the engine cannot switch now (e.g. `canSwitch: false` → "next session"). */
  catalogNote?: string
  onConfigure?: (patch: { model?: string; effort?: string; modeId?: string }) => void
  /** Native DSH-style directory controls supplied by the session owner, seated below the input. */
  workspace?: ReactNode
  /** Alias accepted by the session page while moving its existing controls into the composer. */
  footerControls?: ReactNode
  permissionControl?: ReactNode
  allowNew?: boolean
  /** Quoted message currently being replied to; rendered inside the input box and removable with Backspace. */
  quote?: { text: string; id?: string; onClear: () => void }
  /** Adaptive commands & modes discovered for the active agent/session. */
  commands?: readonly SlashCommandDecl[]
  modes?: readonly AgentModeDecl[]
  planMode?: boolean
  modeId?: string
  permissionTier?: 'read' | 'write' | 'full'
  permissionEngine?: string
  supportsPlan?: boolean
  includeDocsSkills?: boolean
  onTogglePlan?: (next: boolean) => void
  onExecuteCommand?: (command: string, args: string, attachments: UserAttachment[]) => void | Promise<void>
}) {
  const t = useT()
  const { toast, agents, sessions, lang } = useStore()
  const [recording, setRecording] = useState(false)
  const rec = useRef<SR | null>(null)
  const [mentionIdx, setMentionIdx] = useState(0)
  const ta = useRef<HTMLTextAreaElement>(null)
  const file = useRef<HTMLInputElement>(null)
  const composerRef = useRef<HTMLDivElement>(null)
  const slashListRef = useRef<HTMLUListElement>(null)
  const [drag, setDrag] = useState(false)
  const [slashIdx, setSlashIdx] = useState(0)
  const [confirmFull, setConfirmFull] = useState(false)
  const phone = useBreakpoint() === 'phone'
  const [optsOpen, setOptsOpen] = useState(false)
  const { text, attachments } = draft
  const draftRef = useRef(draft)
  draftRef.current = draft
  const sessionIdRef = useRef(sessionId)
  sessionIdRef.current = sessionId
  const sessionKey = sessionId ?? '__draft__'
  const [deliveryMode, setDeliveryMode] = useState<DeliveryMode>(() => (canSteer ? 'interrupt' : 'queue'))
  const [showInterruptNotice, setShowInterruptNotice] = useState(false)
  const prevBusyRef = useRef(busy)
  useEffect(() => {
    if (busy && !prevBusyRef.current) {
      setDeliveryMode(canSteer ? 'interrupt' : 'queue')
      setShowInterruptNotice(false)
    } else if (!busy && prevBusyRef.current) {
      setShowInterruptNotice(false)
    }
    prevBusyRef.current = busy
  }, [busy, canSteer])
  useEffect(() => {
    setDeliveryMode(canSteer ? 'interrupt' : 'queue')
    setShowInterruptNotice(false)
  }, [sessionKey, canSteer])
  const sessionDraftsRef = useRef(new Map<string, { draft: Draft; onDraft: (d: Draft) => void }>())
  sessionDraftsRef.current.set(sessionKey, { draft, onDraft })
  const rawBlobs = useRef(new Map<string, { blob: Blob; kind: 'image' | 'file' | 'paste'; name: string; mediaType?: string; isFile?: File }>())
  const ownedBlobUrls = useRef(new Set<string>())
  const uploadControllers = useRef(new Map<string, AbortController>())
  const isLiveUpload = liveUpload ?? Boolean(runtime)
  const engine = engineId === PLATFORM_ENGINE.id ? PLATFORM_ENGINE : ENGINES.find((e) => e.id === engineId) ?? ENGINES[0]
  const commitDraft = (nextDraft: Draft) => {
    draftRef.current = nextDraft
    sessionDraftsRef.current.set(sessionKey, { draft: nextDraft, onDraft })
    onDraft(nextDraft)
  }
  const set = (p: Partial<Draft>) => commitDraft({ ...draftRef.current, ...p })
  const planActive = runtime ? (planMode !== undefined ? planMode : modeId === 'plan') : prefs.plan
  const showPlanControl = runtime ? Boolean(supportsPlan || planActive) : cli
  const attachUnavailable = disabled || !!attachDisabled
  const attachReason = attachDisabled || (disabled ? t('cx.att.unavailableOffline') : undefined)

  const fit = () => { const el = ta.current; if (!el) return; el.style.height = 'auto'; el.style.height = `${Math.min(el.scrollHeight, 152)}px` }
  useEffect(fit, [text])
  // Selecting “reply” puts the caret straight back in the composer; Backspace can then drop the quote immediately.
  useEffect(() => { if (quote) ta.current?.focus() }, [quote?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  const allowCompact = canCompact ?? !runtime
  const slash = useMemo<Entry[]>(() => {
    const descs = buildSlashEntries({
      text,
      runtime: Boolean(runtime),
      cli,
      commands,
      includeDocsSkills: includeDocsSkills ?? !runtime,
      lang,
      allowCompact,
      allowNew,
      showPlanToggle: showPlanControl,
      engineModels: engine.models,
      engineEfforts: Boolean(engine.efforts),
    })
    return descs.map((d): Entry => ({
      ...d,
      run: () => {
        switch (d.actionKind) {
          case 'skill':
          case 'docs_skill':
            set({ text: `/${d.key} ` })
            ta.current?.focus()
            break
          case 'plan':
            set({ text: '' })
            if (runtime) {
              if (onExecuteCommand) void onExecuteCommand(d.key, '', [])
              else onTogglePlan?.(!planActive)
            } else {
              onPrefs({ plan: !prefs.plan })
            }
            break
          case 'compact':
            set({ text: '' })
            if (runtime && onExecuteCommand) void onExecuteCommand(d.key, '', [])
            else onCommand('compact')
            break
          case 'stop':
            set({ text: '' })
            onCommand('stop')
            break
          case 'new':
            set({ text: '' })
            onCommand('new')
            break
          case 'runtime':
            if (d.requiresArg) {
              set({ text: `/${d.key} ` })
              ta.current?.focus()
              break
            }
            set({ text: '' })
            if (onExecuteCommand) void onExecuteCommand(d.key, '', [])
            break
          case 'demo_model':
            set({ text: '' })
            if (d.payload) onPrefs({ model: d.payload })
            break
          case 'demo_effort':
            set({ text: '' })
            if (d.payload) onPrefs({ effort: d.payload as Effort })
            break
          case 'demo_perm':
            set({ text: '' })
            if (d.payload === 'full' && prefs.permission !== 'full') setConfirmFull(true)
            else if (d.payload) onPrefs({ permission: d.payload as PermissionMode })
            break
        }
      },
    }))
  }, [text, runtime, cli, commands, includeDocsSkills, lang, allowCompact, allowNew, showPlanControl, engine, planActive, prefs.plan, prefs.permission]) // eslint-disable-line react-hooks/exhaustive-deps

  // @ menu: agents and recent sessions; inserts a plain "@name " reference.
  const mention = useMemo(() => {
    const m = /(?:^|\s)@([^\s@]*)$/.exec(text)
    if (!m) return null
    const q = m[1].toLowerCase()
    const items = [
      ...agents.map((a) => ({ id: a.id, label: a.name, hint: 'agent' as const })),
      ...sessions.filter((x) => x.state !== 'archived').slice(0, 12).map((x) => ({ id: x.id, label: x.title, hint: 'session' as const })),
    ].filter((i) => i.label.toLowerCase().includes(q)).slice(0, 8)
    return items.length ? { start: text.length - m[1].length - 1, items } : null
  }, [text, agents, sessions])
  useEffect(() => setMentionIdx(0), [mention?.items.length])
  const pickMention = (label: string) => { if (!mention) return; set({ text: `${text.slice(0, mention.start)}@${label} ` }); ta.current?.focus() }

  const SR = speechCtor()
  const toggleVoice = () => {
    if (recording) { rec.current?.stop(); return }
    if (!SR) return
    const r = new SR(); r.lang = lang === 'zh' ? 'zh-CN' : 'en-US'; r.interimResults = false; r.continuous = true
    const base = text
    r.onresult = (e: any) => { const said = Array.from(e.results as ArrayLike<any>).map((x) => x[0].transcript).join(''); onDraft({ text: base + (base && !/\s$/.test(base) ? ' ' : '') + said, attachments }) }
    r.onend = () => { setRecording(false); rec.current = null }
    r.onerror = () => { toast(t('cx.voice.fail')) }
    rec.current = r; setRecording(true)
    try { r.start() } catch { setRecording(false) }
  }
  useEffect(() => () => rec.current?.stop(), [])
  useEffect(() => {
    const activeSessionId = sessionId
    const activeKey = activeSessionId ?? '__draft__'
    return () => {
      const abortedIds: string[] = []
      for (const [id, ac] of uploadControllers.current.entries()) {
        ac.abort()
        abortedIds.push(id)
      }
      uploadControllers.current.clear()
      if (abortedIds.length > 0 && activeSessionId) {
        const snap = sessionDraftsRef.current.get(activeKey)
        if (snap) {
          const abortedSet = new Set(abortedIds)
          let changed = false
          const nextAtts = snap.draft.attachments.map((a) => {
            if (abortedSet.has(a.id) && a.status === 'uploading' && !a.ref) {
              changed = true
              return { ...a, status: 'error' as const, progress: undefined, error: t('cx.att.uploadFailed') }
            }
            return a
          })
          if (changed) {
            const nextDraft = { ...snap.draft, attachments: nextAtts }
            sessionDraftsRef.current.set(activeKey, { draft: nextDraft, onDraft: snap.onDraft })
            snap.onDraft(nextDraft)
          }
        }
      }
      sessionDraftsRef.current.delete(activeKey)
      if (!activeSessionId && typeof URL.revokeObjectURL === 'function') {
        for (const u of ownedBlobUrls.current) URL.revokeObjectURL(u)
      }
      ownedBlobUrls.current.clear()
    }
  }, [sessionId]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => setSlashIdx(0), [text])
  useEffect(() => {
    const el = slashListRef.current?.querySelector<HTMLElement>('li[aria-selected="true"]')
    el?.scrollIntoView?.({ block: 'nearest' })
  }, [slashIdx, slash.length])

  const patchAttachment = (targetId: string, patch: Partial<UserAttachment>) => {
    const cur = draftRef.current
    if (!cur.attachments.some((x) => x.id === targetId)) return
    const next = cur.attachments.map((x) => (x.id === targetId ? { ...x, ...patch } : x))
    commitDraft({ ...cur, attachments: next })
  }

  const runLiveUpload = async (localId: string) => {
    const runSessionId = sessionId
    uploadControllers.current.get(localId)?.abort()
    const ac = new AbortController()
    uploadControllers.current.set(localId, ac)
    patchAttachment(localId, { status: 'uploading', progress: 0, error: undefined })
    try {
      let entry = rawBlobs.current.get(localId)
      if (!entry) {
        const saved = await loadDraftBlob(localId)
        if (ac.signal.aborted || sessionIdRef.current !== runSessionId) return
        if (!saved) {
          patchAttachment(localId, { status: 'error', progress: undefined, error: t('cx.att.retryUnavailable') })
          toast(t('cx.att.retryUnavailable'), { tone: 'danger' })
          return
        }
        const isFile = saved.kind === 'image'
          ? (saved.blob instanceof File
            ? saved.blob
            : (typeof File !== 'undefined' ? new File([saved.blob], saved.name, { type: saved.mediaType || saved.blob.type || 'image/png' }) : undefined))
          : undefined
        entry = { blob: saved.blob, kind: saved.kind, name: saved.name, mediaType: saved.mediaType, isFile }
        rawBlobs.current.set(localId, entry)
      }
      let blob = entry.blob
      let mediaType = entry.mediaType
      let uploadName = entry.name
      if (entry.kind === 'image' && entry.isFile) {
        const compressed = await compressImageIfNeeded(entry.isFile)
        if (ac.signal.aborted || sessionIdRef.current !== runSessionId) return
        blob = compressed.blob
        mediaType = compressed.mediaType
        uploadName = compressed.name
        rawBlobs.current.set(localId, { blob, kind: entry.kind, name: uploadName, mediaType })
      }
      const uploaded = await uploadAttachment(blob, {
        name: uploadName,
        kind: entry.kind,
        mediaType,
        sessionId: runSessionId,
        signal: ac.signal,
        onProgress: (pct) => {
          if (ac.signal.aborted || sessionIdRef.current !== runSessionId) return
          patchAttachment(localId, { progress: pct })
        },
      })
      if (ac.signal.aborted || sessionIdRef.current !== runSessionId || !draftRef.current.attachments.some((x) => x.id === localId)) return
      rawBlobs.current.delete(localId)
      void deleteDraftBlob(localId)
      patchAttachment(localId, {
        id: uploaded.id,
        name: uploaded.name,
        kind: uploaded.kind,
        mediaType: uploaded.mediaType,
        size: uploaded.size,
        ref: uploaded.ref,
        status: 'ready',
        progress: 100,
        error: undefined,
      })
    } catch (e) {
      if (ac.signal.aborted || sessionIdRef.current !== runSessionId || (isApiError(e) && e.code === 'E_ABORTED')) return
      if (!draftRef.current.attachments.some((x) => x.id === localId)) return
      const msg = isApiError(e) ? errText(t, e.code, e.details, e.message) : t('cx.att.uploadFailed')
      patchAttachment(localId, { status: 'error', progress: undefined, error: msg })
      toast(msg, { tone: 'danger' })
    } finally {
      if (uploadControllers.current.get(localId) === ac) uploadControllers.current.delete(localId)
    }
  }

  const addFiles = async (files: FileList | File[]) => {
    const cur = draftRef.current
    const remaining = Math.max(0, MAX_ATTACHMENTS - cur.attachments.length)
    if (remaining === 0) { toast(t('cx.att.tooMany', { max: MAX_ATTACHMENTS }), { tone: 'danger' }); return }
    const list = Array.from(files).slice(0, remaining)

    if (isLiveUpload) {
      const staged: UserAttachment[] = []
      const toUpload: string[] = []
      for (const f of list) {
        const mediaType = inferAttachmentMediaType(f)
        const isImg = isImageFile(f)
        const limit = isImg ? MAX_LIVE_IMAGE : MAX_LIVE_FILE
        const kind = isImg ? 'image' : 'file'
        const name = normalizeAttachmentName(f.name, mediaType, kind)
        if (f.size > limit) { toast(t('cx.att.tooBig', { name, max: formatBytes(limit) }), { tone: 'danger' }); continue }
        const id = aid()
        rawBlobs.current.set(id, { blob: f, kind, name, mediaType, isFile: isImg ? f : undefined })
        void saveDraftBlob(id, { blob: f, kind, name, mediaType })
        let preview: string | undefined
        if (isImg && mediaType !== 'image/svg+xml' && typeof URL.createObjectURL === 'function') {
          preview = URL.createObjectURL(f)
          ownedBlobUrls.current.add(preview)
        }
        staged.push({
          id,
          name,
          kind,
          mediaType,
          size: f.size,
          ...(preview ? { preview } : {}),
          status: 'uploading',
          progress: 0,
        })
        toUpload.push(id)
      }
      if (staged.length) {
        commitDraft({ ...cur, attachments: [...cur.attachments, ...staged] })
        for (const id of toUpload) void runLiveUpload(id)
      }
      return
    }

    const next: UserAttachment[] = []
    for (const f of list) {
      const mediaType = inferAttachmentMediaType(f)
      const isImg = isImageFile(f)
      const kind = isImg ? 'image' : 'file'
      const name = normalizeAttachmentName(f.name, mediaType, kind)
      if (mediaType === 'image/svg+xml') {
        toast(t('live.err.attachment.blockedMime', { mime: mediaType }), { tone: 'danger' })
        continue
      }
      if (isImg) {
        if (f.size > MAX_LIVE_IMAGE) { toast(t('cx.att.tooBig', { name, max: formatBytes(MAX_LIVE_IMAGE) }), { tone: 'danger' }); continue }
        const id = aid()
        void saveDraftBlob(id, { blob: f, kind: 'image', name, mediaType })
        const preview = typeof URL.createObjectURL === 'function' ? URL.createObjectURL(f) : undefined
        if (preview) ownedBlobUrls.current.add(preview)
        next.push({ id, name, kind: 'image', mediaType, size: f.size, ...(preview ? { preview } : {}) })
        continue
      }
      if (f.size > MAX_FILE) { toast(t('cx.att.tooBig', { name, max: formatBytes(MAX_FILE) }), { tone: 'danger' }); continue }
      next.push({ id: aid(), name, kind: 'file', mediaType, size: f.size, content: await f.text().catch(() => '') })
    }
    if (next.length) {
      const latest = draftRef.current
      commitDraft({ ...latest, attachments: [...latest.attachments, ...next] })
    }
  }

  const addLivePaste = (s: string) => {
    const cur = draftRef.current
    if (cur.attachments.length >= MAX_ATTACHMENTS) { toast(t('cx.att.tooMany', { max: MAX_ATTACHMENTS }), { tone: 'danger' }); return }
    const id = aid()
    const name = t('cx.att.pasted', { n: s.length })
    const blob = new Blob([s], { type: 'text/plain;charset=utf-8' })
    if (blob.size > ATTACHMENT_LIMITS.maxPasteBytes) {
      toast(t('cx.att.tooBig', { name, max: formatBytes(ATTACHMENT_LIMITS.maxPasteBytes) }), { tone: 'danger' })
      return
    }
    if (!isLiveUpload) {
      commitDraft({ ...cur, attachments: [...cur.attachments, { id, name, kind: 'paste', size: s.length, content: s }] })
      return
    }
    rawBlobs.current.set(id, { blob, kind: 'paste', name, mediaType: 'text/plain' })
    void saveDraftBlob(id, { blob, kind: 'paste', name, mediaType: 'text/plain' })
    commitDraft({
      ...cur,
      attachments: [...cur.attachments, { id, name, kind: 'paste', mediaType: 'text/plain', size: blob.size, content: s, status: 'uploading', progress: 0 }],
    })
    void runLiveUpload(id)
  }

  const removeAttachment = (att: UserAttachment) => {
    uploadControllers.current.get(att.id)?.abort()
    uploadControllers.current.delete(att.id)
    rawBlobs.current.delete(att.id)
    void deleteDraftBlob(att.id)
    if (att.preview && att.preview.startsWith('blob:') && typeof URL.revokeObjectURL === 'function') {
      ownedBlobUrls.current.delete(att.preview)
      URL.revokeObjectURL(att.preview)
    }
    const cur = draftRef.current
    commitDraft({ ...cur, attachments: cur.attachments.filter((x) => x.id !== att.id) })
  }

  const releaseSentAttachments = (sent: UserAttachment[]) => {
    for (const a of sent) {
      if (a.preview) ownedBlobUrls.current.delete(a.preview)
      if (isLiveUpload) void deleteDraftBlob(a.id)
    }
    rawBlobs.current.clear()
  }

  const dropStateRef = useRef({ addFiles, attachUnavailable, attachReason })
  dropStateRef.current = { addFiles, attachUnavailable, attachReason }
  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    const types = e.dataTransfer?.types
    if (!types || !Array.from(types).includes('Files')) return
    e.preventDefault()
    if (!attachUnavailable) setDrag(true)
  }
  const handleDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return
    setDrag(false)
  }
  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    const files = extractFilesFromDataTransfer(e.dataTransfer)
    if (!files.length) return
    e.preventDefault()
    setDrag(false)
    if (attachUnavailable) { toast(attachReason ?? t('cx.att.unavailableOffline'), { tone: 'danger' }); return }
    void addFiles(files)
  }
  // Allow dropping images/files anywhere over the active conversation or draft pane (not just the compact input strip).
  useEffect(() => {
    const pane = composerRef.current?.closest('.chat-conv, .chat-draft') as HTMLElement | null
    if (!pane) return
    const ignoreTarget = (target: EventTarget | null) =>
      target instanceof Element && Boolean(target.closest('.chat-composer, [role="dialog"], .modal, .sheet'))
    const onOver = (e: DragEvent) => {
      if (ignoreTarget(e.target)) return
      const types = e.dataTransfer?.types
      if (!types || !Array.from(types).includes('Files')) return
      e.preventDefault()
      if (!dropStateRef.current.attachUnavailable) setDrag(true)
    }
    const onLeave = (e: DragEvent) => {
      if (pane.contains(e.relatedTarget as Node | null)) return
      setDrag(false)
    }
    const onPaneDrop = (e: DragEvent) => {
      if (ignoreTarget(e.target)) return
      const files = extractFilesFromDataTransfer(e.dataTransfer)
      if (!files.length) return
      e.preventDefault()
      setDrag(false)
      const st = dropStateRef.current
      if (st.attachUnavailable) { toast(st.attachReason ?? t('cx.att.unavailableOffline'), { tone: 'danger' }); return }
      void st.addFiles(files)
    }
    pane.addEventListener('dragover', onOver)
    pane.addEventListener('dragleave', onLeave)
    pane.addEventListener('drop', onPaneDrop)
    return () => {
      pane.removeEventListener('dragover', onOver)
      pane.removeEventListener('dragleave', onLeave)
      pane.removeEventListener('drop', onPaneDrop)
    }
  }, [phone, sessionKey]) // eslint-disable-line react-hooks/exhaustive-deps

  const run = (e: Entry) => { e.run() }
  const isLiteralCompact = (s: string) => /^\/compact$/i.test(s.trim())
  const hasUploading = attachments.some((a) => a.status === 'uploading')
  const hasUploadError = attachments.some((a) => a.status === 'error')
  const effectiveAgentLabel = agentLabel || name
  const askModesText = (deliveryCaps?.askModes?.length ? deliveryCaps.askModes : ['digest']).join(' / ')
  const supportsInterrupt = deliveryCaps ? deliveryCaps.interrupt : canSteer
  const canUseAsk = Boolean(onAsk)
  const effectiveBusyMode: DeliveryMode = deliveryMode === 'ask' && !canUseAsk
    ? (supportsInterrupt ? 'interrupt' : 'queue')
    : deliveryMode

  const dismissInterruptNotice = () => {
    setShowInterruptNotice(false)
    onDismissInterruptNotice?.()
  }

  const submitStopAndSend = () => {
    const pendingText = text.trim() || interruptBlockedNotice?.text || ''
    const pendingAtts = attachments.length ? attachments : (interruptBlockedNotice?.attachments ?? [])
    if ((!pendingText && !pendingAtts.length) || disabled || hasUploading || hasUploadError) return
    releaseSentAttachments(pendingAtts)
    dismissInterruptNotice()
    onSend(pendingText, pendingAtts, 'interrupt', { mode: 'interrupt', stopAndSend: true })
    commitDraft({ text: '', attachments: [] })
  }

  const submit = (when?: 'now' | 'after_turn' | 'interrupt') => {
    const v = text.trim()
    if (isLiteralCompact(v) && !disabled) {
      if (!allowCompact) {
        toast(t(busy ? 'cx.compact.busyUnavailable' : 'cx.compact.unavailable'), { tone: 'danger' })
        return
      }
      set({ text: '' })
      if (runtime && onExecuteCommand) void onExecuteCommand('compact', '', [])
      else onCommand('compact')
      return
    }
    if (slash.length && !disabled) {
      const chosen = slash[slashIdx] ?? slash[0]!
      if (!(chosen.isSkill && v.slice(1).toLowerCase() === chosen.key.toLowerCase())) {
        run(chosen)
        return
      }
    }
    if (v.startsWith('/') && !disabled) {
      const inv = parseSlashInvocation(v)
      if (inv) {
        const lower = inv.command.toLowerCase()
        const matched = commands?.find((c) => c.name.toLowerCase() === lower || c.aliases?.some((a) => a.toLowerCase() === lower))
        const isSkillCmd = matched?.source === 'skill' || ((includeDocsSkills ?? !runtime) && SKILLS.some((s) => s.id === lower))
        if (lower === 'stop') { set({ text: '' }); onCommand('stop'); return }
        if (lower === 'new' && allowNew) { set({ text: '' }); onCommand('new'); return }
        if (lower === 'compact' || matched?.modeAction === 'compact') {
          if (!allowCompact) {
            toast(t(busy ? 'cx.compact.busyUnavailable' : 'cx.compact.unavailable'), { tone: 'danger' })
            return
          }
          set({ text: '' })
          if (runtime && onExecuteCommand) void onExecuteCommand(matched?.name ?? inv.command, inv.args, [])
          else onCommand('compact')
          return
        }
        if (!isSkillCmd) {
          if (onExecuteCommand) {
            const canAttach = matched?.acceptsAttachments === true && attachments.length > 0
            if (canAttach && (hasUploading || hasUploadError)) return
            const passed = canAttach ? attachments : []
            if (canAttach) {
              releaseSentAttachments(passed)
              commitDraft({ text: '', attachments: [] })
            } else {
              set({ text: '' })
            }
            void onExecuteCommand(matched?.name ?? inv.command, inv.args, passed)
            return
          }
          if (!runtime && lower === 'plan') {
            set({ text: '' })
            onPrefs({ plan: !prefs.plan })
            return
          }
        }
      }
    }
    // Side-channel read-only ask while busy: never enters the main turn, never interrupts, never queues.
    if (busy && when === undefined && effectiveBusyMode === 'ask' && onAsk) {
      if (!v || disabled || askBusy) return
      dismissInterruptNotice()
      onAsk(v)
      set({ text: '' })
      return
    }
    if ((!v && !attachments.length) || disabled || hasUploading || hasUploadError) return
    if (busy) {
      const requestedWhen = when ?? (effectiveBusyMode === 'interrupt' ? 'interrupt' : 'after_turn')
      if (requestedWhen === 'interrupt' && !supportsInterrupt) {
        // Explicit feedback: never silently queue when the user asks to interrupt a steer=false agent.
        setShowInterruptNotice(true)
        return
      }
      releaseSentAttachments(attachments)
      dismissInterruptNotice()
      if (requestedWhen === 'interrupt') {
        onSend(v, attachments, 'interrupt', { mode: 'interrupt' })
      } else {
        onSend(v, attachments, 'after_turn', { mode: 'queue' })
      }
      commitDraft({ text: '', attachments: [] })
      return
    }
    releaseSentAttachments(attachments)
    dismissInterruptNotice()
    onSend(v, attachments, when)
    commitDraft({ text: '', attachments: [] })
  }
  const canSend = !disabled && !hasUploading && !hasUploadError && (
    busy && effectiveBusyMode === 'ask'
      ? (!!text.trim() && !askBusy)
      : (!!text.trim() || attachments.length > 0)
  )

  /* Live model / reasoning-effort seats. The catalogue is the only source of options (contract §5.1): when the device reports
     none, the seat degrades to a read-only label instead of inventing models; `runtime` only reports the current value. */
  const rawLiveModel = catalog?.model ?? runtime?.model
  const isRuntimePlaceholder = Boolean(rawLiveModel && /^acp(?::|$)/i.test(rawLiveModel))
  const liveModel = isRuntimePlaceholder && !catalog?.models.some((m) => m.id === rawLiveModel)
    ? catalog?.models[0]?.id
    : rawLiveModel
  const efforts = effortsOf(catalog, liveModel).filter((x) => !!x.id)
  const effortValue = effortOf(catalog, liveModel)
  const canSwitch = catalog?.canSwitch ?? true
  const effortLabel = (x: { id: string; name?: string }) => x.name ?? ((EFFORTS as string[]).includes(x.id) ? t(`cx.effort.${x.id}`) : x.id)
  const modelSelect = runtime && catalog && catalog.models.length > 0 ? (
    <SelectField
      variant="inline"
      ariaLabel={t('cx.pref.model')}
      sheetTitle={t('cx.pref.model')}
      title={canSwitch ? t('cx.pref.model') : t('cx.model.nextSession')}
      value={liveModel ?? ''}
      disabled={disabled || !canSwitch}
      options={[
        ...(liveModel && !catalog.models.some((m) => m.id === liveModel) ? [{ value: liveModel, label: liveModel }] : []),
        ...catalog.models.map((m) => ({ value: m.id, label: m.name ?? m.id })),
      ]}
      onChange={(v) => onConfigure?.({ model: v })}
    />
  ) : null
  const effortSelect = runtime && catalog && catalog.models.length > 0 && efforts.length > 0 ? (
    <SelectField
      variant="inline"
      ariaLabel={t('cx.pref.effort')}
      sheetTitle={t('cx.pref.effort')}
      title={canSwitch ? t('cx.pref.effort') : t('cx.model.nextSession')}
      value={effortValue ?? ''}
      disabled={disabled || !canSwitch}
      options={[
        ...(catalog.effort && !efforts.some((x) => x.id === catalog.effort) ? [{ value: catalog.effort, label: catalog.effort }] : []),
        ...efforts.map((x) => ({ value: x.id, label: effortLabel(x) })),
      ]}
      onChange={(v) => onConfigure?.({ effort: v })}
    />
  ) : null
  // Demo (no hub) seats: the engine's static model / effort / permission choices.
  const demoModel = (
    <SelectField
      variant="inline"
      ariaLabel={t('cx.pref.model')}
      sheetTitle={t('cx.pref.model')}
      value={prefs.model ?? engine.models[0].id}
      options={engine.models.map((m) => ({ value: m.id, label: m.name }))}
      onChange={(v) => onPrefs({ model: v })}
    />
  )
  const demoEffort = engine.efforts ? (
    <SelectField
      variant="inline"
      ariaLabel={t('cx.pref.effort')}
      sheetTitle={t('cx.pref.effort')}
      value={prefs.effort}
      options={EFFORTS.map((x) => ({ value: x, label: t(`cx.effort.${x}`) }))}
      onChange={(v) => onPrefs({ effort: v as Effort })}
    />
  ) : null
  const demoPermission = (
    <SelectField
      variant={phone ? 'inline' : 'compact'}
      ariaLabel={t('cx.pref.permission')}
      sheetTitle={t('cx.pref.permission')}
      value={prefs.permission}
      options={PERMISSIONS.map((x) => ({ value: x, label: t(`cx.perm.${x}`) }))}
      onChange={(v) => {
        const next = v as PermissionMode
        if (next === 'full' && prefs.permission !== 'full') setConfirmFull(true)
        else onPrefs({ permission: next })
      }}
    />
  )
  const demoPlan = <button type="button" className={cx('cx-toggle', prefs.plan && 'is-on')} aria-pressed={prefs.plan} onClick={() => onPrefs({ plan: !prefs.plan })}>{t('cx.pref.plan')}</button>
  const planToggle = (
    <button
      type="button"
      className={cx('cx-toggle cx-plan-badge', planActive && 'is-on is-active')}
      aria-pressed={planActive}
      data-plan-mode={planActive ? 'true' : undefined}
      disabled={disabled}
      onClick={() => {
        if (runtime) onTogglePlan?.(!planActive)
        else onPrefs({ plan: !prefs.plan })
      }}
    >
      {t('cx.pref.plan')}
    </button>
  )
  const modeView = resolveComposerModeState({
    hasRuntime: Boolean(runtime),
    modes,
    modeId,
    planActive,
    showPlanControl,
    permissionTier,
    engine: permissionEngine,
  })
  const modePicker = modeView.hasModes ? (
    <ModePicker
      modes={modes!}
      activeModeId={modeView.activeModeId}
      disabled={disabled}
      onSelect={(nextMode) => onConfigure?.({ modeId: nextMode })}
    />
  ) : null

  /* Desktop bottom-right Cursor-style model / effort / context pill popover data. */
  const desktopModelId = runtime ? (liveModel ?? '') : (prefs.model ?? engine.models[0].id)
  const desktopModels: ModelOption[] = runtime
    ? [
        ...(liveModel && catalog && catalog.models.length > 0 && !catalog.models.some((m) => m.id === liveModel) ? [{ id: liveModel, name: liveModel }] : []),
        ...(catalog?.models ?? []).map((m) => ({ id: m.id, name: m.name ?? m.id })),
      ]
    : engine.models.map((m) => ({ id: m.id, name: m.name }))
  const desktopModelName = runtime
    ? (catalog?.models.find((m) => m.id === liveModel)?.name ?? liveModel ?? '')
    : (engine.models.find((m) => m.id === desktopModelId)?.name ?? engine.models[0].name)
  const desktopEfforts: EffortOption[] = runtime
    ? (catalog && catalog.models.length > 0 ? efforts.map((x) => ({ id: x.id, name: effortLabel(x) })) : [])
    : (engine.efforts ? EFFORTS.map((x) => ({ id: x, name: t(`cx.effort.${x}`) })) : [])
  const desktopEffortId = runtime ? effortValue : (engine.efforts ? prefs.effort : undefined)
  const desktopEffortName = runtime
    ? (efforts.find((x) => x.id === effortValue) ? effortLabel(efforts.find((x) => x.id === effortValue)!) : '')
    : (engine.efforts ? t(`cx.effort.${prefs.effort}`) : '')
  const desktopUsage = usage && usage.window > 0
    ? { used: usage.used, window: usage.window, ...(runtime && usage.real === false ? { estimated: true } : {}) }
    : undefined
  const desktopPopover = (
    <ModelPopover
      modelId={desktopModelId}
      modelName={desktopModelName}
      models={desktopModels}
      effortId={desktopEffortId}
      effortName={desktopEffortName}
      efforts={desktopEfforts}
      canSwitch={runtime ? canSwitch : true}
      disabled={disabled}
      note={runtime ? (catalogNote ?? (!catalog?.models.length ? runtime.hint : undefined)) : undefined}
      usage={desktopUsage}
      onSelectModel={runtime ? (id) => onConfigure?.({ model: id }) : (id) => onPrefs({ model: id })}
      onSelectEffort={runtime ? (id) => onConfigure?.({ effort: id }) : (id) => onPrefs({ effort: id as Effort })}
      onCompact={allowCompact ? () => onCommand('compact') : undefined}
    />
  )

  const lists = (<>
      {notes.map((n) => <div key={n} className="chat-note" role="status">{n}</div>)}
      {slash.length > 0 && (
        <ul ref={slashListRef} className="cx-slash" role="listbox" aria-label={t('cx.cmd.label')}>
          {slash.map((c, i) => {
            const Icon = slashEntryIcon(c)
            const desc = c.label ?? t(c.labelKey)
            const badge = slashBadgeText(c, agentLabel, t)
            const fullTitle = c.hint
              ? `/${c.key} ${c.hint}${desc ? ` — ${desc}` : ''}`
              : (desc ? `/${c.key} — ${desc}` : `/${c.key}`)
            return (
              <li key={c.key} role="option" aria-selected={i === slashIdx}>
                <button
                  type="button"
                  className={cx('cx-slash-item', i === slashIdx && 'is-on')}
                  title={fullTitle}
                  onMouseMove={() => { if (slashIdx !== i) setSlashIdx(i) }}
                  onMouseDown={(e) => { e.preventDefault(); run(c) }}
                >
                  <Icon size={15} strokeWidth={1.75} className={cx('cx-slash-ic', c.isSkill && 'is-skill', c.badgeKind === 'plugin' && 'is-plugin')} aria-hidden />
                  <code className="cx-slash-cmd">/{c.key}</code>
                  <span className="cx-slash-desc">
                    {desc}
                    {c.hint ? <em className="cx-slash-hint">{c.hint}</em> : null}
                  </span>
                  {badge ? <span className="faint cx-slash-src">{badge}</span> : null}
                </button>
              </li>
            )
          })}
        </ul>
      )}
      {mention && !slash.length && <ul className="cx-slash cx-mention-list" role="listbox" aria-label={t('cx.mention.label')}>{mention.items.map((m, i) => <li key={m.id} role="option" aria-selected={i === mentionIdx}><button type="button" className={cx('cx-slash-item', i === mentionIdx && 'is-on')} onMouseMove={() => { if (mentionIdx !== i) setMentionIdx(i) }} onMouseDown={(e) => { e.preventDefault(); pickMention(m.label) }}><code className="cx-slash-cmd">@</code><span className="cx-slash-desc">{m.label}</span><span className="faint cx-slash-src">{t(`cx.mention.${m.hint}`)}</span></button></li>)}</ul>}
  </>)
  const firstAttError = attachments.find((a) => a.status === 'error')
  const quoteAndFiles = (<>
        {quote && (
          <div className="cx-reply-quote" role="note">
            <div className="cx-reply-quote-main"><span className="cx-reply-quote-label">{t('cx.reply.title')}</span><span className="cx-reply-quote-text">{quote.text.replace(/\s+/g, ' ').trim().slice(0, 180)}</span></div>
            <button type="button" className="cx-reply-quote-x" onClick={quote.onClear} aria-label={t('cx.reply.cancel')} title={t('cx.reply.cancel')}><X size={14} aria-hidden /></button>
          </div>
        )}
        {attachments.length > 0 && (
          <div className="cx-att-row cx-att-draft">
            {attachments.map((a) => (
              <DraftAttachmentChip
                key={a.id}
                att={a}
                onRetry={() => void runLiveUpload(a.id)}
                onRemove={() => removeAttachment(a)}
              />
            ))}
          </div>
        )}
        {firstAttError && (
          <div className="cx-att-error-bar" role="alert">
            {t('cx.att.errorBanner', { reason: firstAttError.error || t('cx.att.uploadFailed') })}
          </div>
        )}
  </>)
  const deliveryNoticeVisible = Boolean(interruptBlockedNotice) || (busy && !supportsInterrupt && showInterruptNotice)
  const pendingNoticeText = text.trim() || interruptBlockedNotice?.text || ''
  const pendingNoticeAtts = attachments.length ? attachments : (interruptBlockedNotice?.attachments ?? [])
  const canStopAndSendNow = !disabled && !hasUploading && !hasUploadError && (Boolean(pendingNoticeText) || pendingNoticeAtts.length > 0)

  const deliveryBar = busy ? (
    <div
      className="cx-delivery-bar"
      role="group"
      aria-label={t('cx.delivery.aria')}
      data-delivery-bar="true"
      data-delivery-caps={supportsInterrupt ? 'interrupt,queue,ask' : 'queue,ask'}
      data-active-mode={effectiveBusyMode}
    >
      <div className="cx-delivery-pills">
        <button
          type="button"
          className={cx(
            'cx-delivery-pill',
            supportsInterrupt && effectiveBusyMode === 'interrupt' && 'is-active',
            !supportsInterrupt && 'is-unsupported',
          )}
          aria-pressed={supportsInterrupt && effectiveBusyMode === 'interrupt'}
          data-delivery-mode="interrupt"
          data-supported={supportsInterrupt ? 'true' : 'false'}
          title={supportsInterrupt ? t('cx.delivery.interruptHint') : t('cx.delivery.interruptUnsupportedHint', { name: effectiveAgentLabel })}
          onClick={() => {
            if (supportsInterrupt) {
              setDeliveryMode('interrupt')
              dismissInterruptNotice()
            } else {
              setShowInterruptNotice(true)
            }
          }}
        >
          <Zap size={12} strokeWidth={2} aria-hidden />
          <span>{t('cx.delivery.interrupt')}</span>
        </button>
        <button
          type="button"
          className={cx('cx-delivery-pill', effectiveBusyMode === 'queue' && 'is-active')}
          aria-pressed={effectiveBusyMode === 'queue'}
          data-delivery-mode="queue"
          data-supported="true"
          title={t('cx.delivery.queueHint')}
          onClick={() => {
            setDeliveryMode('queue')
            dismissInterruptNotice()
          }}
        >
          <ListPlus size={12} strokeWidth={2} aria-hidden />
          <span>{t('cx.delivery.queue')}</span>
        </button>
        {canUseAsk && (
          <button
            type="button"
            className={cx('cx-delivery-pill', effectiveBusyMode === 'ask' && 'is-active')}
            aria-pressed={effectiveBusyMode === 'ask'}
            data-delivery-mode="ask"
            data-supported="true"
            title={t('cx.delivery.askHint', { modes: askModesText })}
            onClick={() => {
              setDeliveryMode('ask')
              dismissInterruptNotice()
            }}
          >
            <MessageSquare size={12} strokeWidth={2} aria-hidden />
            <span>{t('cx.delivery.ask')}</span>
          </button>
        )}
      </div>
      <span className="cx-delivery-cap-note" title={supportsInterrupt ? t('cx.delivery.caps.all') : t('cx.delivery.caps.noInterrupt')}>
        {supportsInterrupt ? t('cx.delivery.caps.all') : t('cx.delivery.caps.noInterrupt')}
      </span>
    </div>
  ) : null

  const deliveryNotice = deliveryNoticeVisible ? (
    <div className="cx-delivery-notice" role="status" data-interrupt-unsupported="true">
      <div className="cx-delivery-notice-head">
        <AlertCircle size={14} aria-hidden className="cx-delivery-notice-ic" />
        <span className="cx-delivery-notice-title">{t('cx.delivery.unsupportedTitle', { name: effectiveAgentLabel })}</span>
        <button type="button" className="cx-icon" aria-label={t('cx.delivery.askDismiss')} onClick={dismissInterruptNotice}>
          <X size={13} aria-hidden />
        </button>
      </div>
      <p className="cx-delivery-notice-body">{interruptBlockedNotice?.message || t('cx.delivery.unsupportedBody')}</p>
      <div className="cx-delivery-notice-actions">
        <button
          type="button"
          className="cx-delivery-act is-primary"
          data-action="stop-and-send"
          disabled={!canStopAndSendNow}
          onClick={submitStopAndSend}
        >
          {t('cx.delivery.stopAndSend')}
        </button>
        <button
          type="button"
          className="cx-delivery-act"
          data-action="use-queue"
          onClick={() => {
            setDeliveryMode('queue')
            const blocked = interruptBlockedNotice
            dismissInterruptNotice()
            if (blocked && (blocked.text.trim() || blocked.attachments.length)) {
              releaseSentAttachments(blocked.attachments)
              onSend(blocked.text, blocked.attachments, 'after_turn', { mode: 'queue' })
              commitDraft({ text: '', attachments: [] })
            }
          }}
        >
          {t('cx.delivery.useQueue')}
        </button>
        {canUseAsk && (
          <button
            type="button"
            className="cx-delivery-act"
            data-action="use-ask"
            onClick={() => {
              setDeliveryMode('ask')
              const blocked = interruptBlockedNotice
              dismissInterruptNotice()
              if (blocked?.text.trim() && onAsk) {
                onAsk(blocked.text.trim())
                set({ text: '' })
              }
            }}
          >
            {t('cx.delivery.useAsk')}
          </button>
        )}
      </div>
    </div>
  ) : null

  const busySubmitLabel = effectiveBusyMode === 'ask'
    ? (askBusy ? t('cx.delivery.askLoading') : t('cx.delivery.askSend'))
    : effectiveBusyMode === 'interrupt' && supportsInterrupt
      ? t('cx.queue.steerLabel')
      : t('cx.queue.add')
  const busySubmitTitle = effectiveBusyMode === 'ask'
    ? t('cx.delivery.askHint', { modes: askModesText })
    : effectiveBusyMode === 'interrupt' && supportsInterrupt
      ? t('cx.delivery.interruptHint')
      : t('cx.delivery.queueHint')

  const input = (
<textarea ref={ta} className="chat-input" rows={1} value={text} disabled={disabled} aria-label={t('chat.input.label', { name })} placeholder={busy && effectiveBusyMode === 'ask' ? t('cx.delivery.askPlaceholder', { name: effectiveAgentLabel }) : t('chat.workspace.placeholder')}
          onChange={(e) => set({ text: e.target.value })}
          onPaste={(e) => {
            const files = extractFilesFromDataTransfer(e.clipboardData)
            if (files.length) {
              e.preventDefault()
              if (attachUnavailable) { toast(attachReason ?? t('cx.att.unavailableOffline'), { tone: 'danger' }); return }
              void addFiles(files)
              return
            }
            const s = e.clipboardData.getData('text')
            if (s.length > PASTE_AS_ATTACHMENT) {
              e.preventDefault()
              if (attachUnavailable) { toast(attachReason ?? t('cx.att.unavailableOffline'), { tone: 'danger' }); return }
              addLivePaste(s)
            }
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (slash.length) {
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setSlashIdx((i) => (i + (e.key === 'ArrowDown' ? 1 : slash.length - 1)) % slash.length); return }
              if (e.key === 'Tab') {
                e.preventDefault()
                const chosen = slash[slashIdx] ?? slash[0]!
                if (chosen.isSkill || chosen.hint) {
                  set({ text: `/${chosen.key} ` })
                  ta.current?.focus()
                } else {
                  run(chosen)
                }
                return
              }
            }
            if (mention && !slash.length) {
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setMentionIdx((i) => (i + (e.key === 'ArrowDown' ? 1 : mention.items.length - 1)) % mention.items.length); return }
              if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); pickMention((mention.items[mentionIdx] ?? mention.items[0]).label); return }
              if (e.key === 'Escape') { e.preventDefault(); set({ text: text.slice(0, mention.start) }); return }
            }
            if (e.key === 'Backspace' && quote && text === '' && e.currentTarget.selectionStart === 0 && e.currentTarget.selectionEnd === 0) { e.preventDefault(); quote.onClear(); return }
            if (e.key === 'Escape' && slash.length) { set({ text: '' }); return }
            if (e.key === 'Enter' && e.altKey && !e.shiftKey && busy && canSteer) { e.preventDefault(); submit('after_turn'); return }
            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit() }
          }} />
  )
  const confirm = (
<Overlay open={confirmFull} onClose={() => setConfirmFull(false)} title={t('cx.perm.confirm.title')}>
        <div className="stack gap-4">
          <p style={{ margin: 0 }}>{t('cx.perm.confirm.body')}</p>
          <div className="cx-confirm-actions"><Button variant="ghost" data-autofocus onClick={() => setConfirmFull(false)}>{t('common.cancel')}</Button><Button variant="primary" onClick={() => { onPrefs({ permission: 'full' }); setConfirmFull(false) }}>{t('cx.perm.confirm.ok')}</Button></div>
        </div>
      </Overlay>
  )

  /* Phone (iOS): a pill input with +, a settings button (opens the settings sheet) and send/voice. */
  if (phone) {
    const modelName = runtime
      ? (catalog?.models.find((m) => m.id === liveModel)?.name ?? liveModel ?? '')
      : (engine.models.find((m) => m.id === (prefs.model ?? engine.models[0].id))?.name ?? '')
    const effortName = runtime
      ? (efforts.find((x) => x.id === effortValue) ? effortLabel(efforts.find((x) => x.id === effortValue)!) : '')
      : engine.efforts ? t(`cx.effort.${prefs.effort}`) : ''
    const activeModeObj = modeView.hasModes ? modes!.find((m) => m.id === modeView.activeModeId) : undefined
    const activeModeText = activeModeObj ? resolveModeLabel(activeModeObj, t) : (planActive ? t('cx.pref.plan') : '')
    const permName = runtime ? (!modeView.hasModes ? runtime.permission : '') : cli ? t(`cx.perm.${prefs.permission}`) : ''
    const summary = [modelName, effortName, permName, activeModeText].filter(Boolean).join(' · ')
    const optRow = (label: string, control: ReactNode, stack = false) => (
      <div className={cx('ph-opt-row', stack && 'is-stack')}>
        <span className="ph-opt-label">{label}</span>
        <span className="ph-opt-control">{control}</span>
      </div>
    )
    const phoneModeGroup = modeView.hasModes ? (
      <div className="ph-mode-group" role="group" aria-label={t('cx.ph.mode')}>
        {modes!.map((m) => {
          const active = m.id === modeView.activeModeId
          const label = resolveModeLabel(m, t)
          return (
            <button
              key={m.id}
              type="button"
              className={cx(
                'cx-toggle ph-mode-pill',
                active && 'is-on',
                m.id === 'plan' && 'cx-plan-badge',
                m.id === 'plan' && active && 'is-active',
              )}
              aria-pressed={active}
              data-mode={m.id}
              data-plan-mode={m.id === 'plan' && active ? 'true' : undefined}
              disabled={disabled}
              onClick={() => {
                if (m.id === 'plan' && active) onTogglePlan?.(false)
                else onConfigure?.({ modeId: m.id })
              }}
            >
              {label}
            </button>
          )
        })}
      </div>
    ) : null
    return (
      <div
        ref={composerRef}
        className="chat-composer cx-composer ph-composer"
        data-plan-mode={planActive ? 'true' : undefined}
        data-mode={modeView.activeModeId ?? (planActive ? 'plan' : undefined)}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        {lists}
        {deliveryNotice}
        {deliveryBar}
        <div className="ph-input-row">
          <input
            ref={file}
            type="file"
            multiple
            className="sr-only"
            tabIndex={-1}
            aria-hidden="true"
            onChange={(e) => {
              const picked = e.target.files ? Array.from(e.target.files) : []
              e.target.value = ''
              if (picked.length) void addFiles(picked)
            }}
          />
          <button
            type="button"
            className="ph-round"
            aria-label={attachReason ? (attachReason + ' — ' + t('cx.att.add')) : t('cx.ph.attach')}
            title={attachReason || t('cx.att.addHint')}
            aria-disabled={attachUnavailable || undefined}
            onClick={() => {
              if (attachUnavailable) { toast(attachReason ?? t('cx.att.unavailableOffline'), { tone: 'danger' }); return }
              file.current?.click()
            }}
          >
            <Plus size={22} strokeWidth={2} aria-hidden />
          </button>
          <div className={cx('ph-field chat-box', text && 'has-text', drag && 'cx-drop')}>
            {planActive && <span className="cx-plan-pill" data-plan-mode="true">{t('cx.pref.plan')}</span>}
            {quoteAndFiles}
            <div className="ph-field-row">
              {input}
              {/* session settings (model · effort · mode) live in the field, next to the mic: no extra 44pt row */}
              <button type="button" className="ph-opts-btn" onClick={() => setOptsOpen(true)} aria-label={t('cx.ph.options') + (summary ? ': ' + summary : '')} title={summary || undefined} disabled={disabled && !runtime}>
                <SlidersHorizontal size={19} strokeWidth={2} aria-hidden />
              </button>
              {busy && canSteer && canSend && !slash.length && (
                <button type="button" className="ph-queue-btn" aria-label={t('cx.queue.add')} title={t('cx.queue.addHint')} onClick={() => submit('after_turn')}>
                  <span><ListPlus size={18} strokeWidth={2} aria-hidden /></span>
                </button>
              )}
              {busy && !canSend && !hasUploading && !hasUploadError && !slash.length ? <button type="button" className="ph-send is-stop" aria-label={t('chat.stop')} onClick={onStop}><span><Square size={14} fill="currentColor" aria-hidden /></span></button>
                : canSend || slash.length ? <button type="button" className="ph-send" aria-label={busy ? busySubmitLabel : t('chat.send')} title={busy ? busySubmitTitle : t('chat.send')} onClick={() => submit()}><span><ArrowUp size={19} strokeWidth={2.4} aria-hidden /></span></button>
                : !runtime && SR ? <button type="button" className={cx('ph-send is-voice', recording && 'is-recording')} aria-label={recording ? t('cx.voice.stop') : t('cx.voice.start')} onClick={toggleVoice} disabled={disabled}><span><Mic size={20} strokeWidth={2} aria-hidden /></span></button>
                : <button type="button" className="ph-send" aria-label={t('chat.send')} disabled><span><ArrowUp size={19} strokeWidth={2.4} aria-hidden /></span></button>}
            </div>
          </div>
        </div>
        <Overlay open={optsOpen} onClose={() => setOptsOpen(false)} title={t('cx.ph.options')}>
          <div className="ph-opts">
            {runtime ? <>
              {desktopUsage && optRow(
                t('cx.pref.context'),
                <span className="ph-opt-static">
                  {desktopUsage.used > 0
                    ? `${desktopUsage.estimated ? '~' : ''}${desktopUsage.used >= 1_000_000 ? `${(desktopUsage.used / 1_000_000).toFixed(1)}M` : desktopUsage.used >= 1_000 ? `${(desktopUsage.used / 1_000).toFixed(desktopUsage.used >= 100_000 ? 0 : 1)}K` : desktopUsage.used} / ${desktopUsage.window >= 1_000_000 ? `${(desktopUsage.window / 1_000_000).toFixed(1)}M` : `${Math.round(desktopUsage.window / 1_000)}K`} (${Math.min(100, Math.round((desktopUsage.used / desktopUsage.window) * 100))}%)`
                    : (desktopUsage.window >= 1_000_000 ? `${(desktopUsage.window / 1_000_000).toFixed(1)}M` : `${Math.round(desktopUsage.window / 1_000)}K`)}
                </span>,
              )}
              {optRow(t('cx.ph.model'), modelSelect ?? <span className="ph-opt-static">{liveModel ?? '—'}</span>)}
              {effortSelect && optRow(t('cx.ph.effort'), effortSelect)}
              {!modeView.hasModes && (permissionControl ? optRow(t('cx.ph.permission'), permissionControl) : runtime.permission ? optRow(t('cx.ph.permission'), <span className="ph-opt-static">{runtime.permission}</span>) : null)}
              {phoneModeGroup && optRow(t('cx.ph.mode'), phoneModeGroup, true)}
              {modeView.showStandalonePlanToggle && optRow(t('cx.ph.plan'), planToggle)}
            </> : <>
              {optRow(t('cx.ph.model'), demoModel)}
              {demoEffort && optRow(t('cx.ph.effort'), demoEffort)}
              {cli && optRow(t('cx.ph.permission'), demoPermission)}
              {cli && optRow(t('cx.ph.plan'), demoPlan)}
            </>}
            {(workspace ?? footerControls) && optRow(t('cx.ph.workspace'), workspace ?? footerControls)}
            {catalogNote && <p className="ph-opt-note">{catalogNote}</p>}
          </div>
        </Overlay>
        {confirm}
      </div>
    )
  }

  return (
    <div
      ref={composerRef}
      className="chat-composer cx-composer"
      data-plan-mode={planActive ? 'true' : undefined}
      data-mode={modeView.activeModeId ?? (planActive ? 'plan' : undefined)}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {lists}
      {deliveryNotice}
      <div className={cx('chat-box', text && 'has-text', drag && 'cx-drop')}>
        {deliveryBar}
        {quoteAndFiles}
        {input}
        <div className="chat-box-row cx-box-row">
          <input
            ref={file}
            type="file"
            multiple
            className="sr-only"
            tabIndex={-1}
            aria-hidden="true"
            onChange={(e) => {
              const picked = e.target.files ? Array.from(e.target.files) : []
              e.target.value = ''
              if (picked.length) void addFiles(picked)
            }}
          />
          <IconButton
            icon={Plus}
            label={attachReason ? (attachReason + ' — ' + t('cx.att.add')) : t('cx.att.add')}
            title={attachReason || t('cx.att.addHint')}
            aria-disabled={attachUnavailable || undefined}
            onClick={() => {
              if (attachUnavailable) { toast(attachReason ?? t('cx.att.unavailableOffline'), { tone: 'danger' }); return }
              file.current?.click()
            }}
          />
          {(workspace ?? footerControls) && <div className="aa-composer-context">{workspace ?? footerControls}</div>}
          {runtime ? (
            <>
              {!modeView.hasModes && (permissionControl ?? (runtime.permission ? <span className="aa-permission-label">{runtime.permission}</span> : null))}
              {modePicker}
              {modeView.showStandalonePlanToggle && planToggle}
            </>
          ) : cli ? (
            <>
              {demoPermission}
              {demoPlan}
            </>
          ) : null}
          <span className="grow" />
          {!runtime && SR && <IconButton icon={Mic} label={recording ? t('cx.voice.stop') : t('cx.voice.start')} className={cx(recording && 'is-recording')} onClick={toggleVoice} disabled={disabled} />}
          {desktopPopover}
          {busy && <IconButton className="chat-submit" icon={Square} label={t('chat.stop')} onClick={onStop} />}
          {busy && canSteer && effectiveBusyMode === 'interrupt' && !slash.length && (
            <button type="button" className={cx('cx-queue-submit', canSend && 'is-ready')} aria-label={t('cx.queue.add')} title={t('cx.queue.addHint')} disabled={!canSend} onClick={() => submit('after_turn')}>
              <ListPlus size={13} strokeWidth={2} aria-hidden />
              <span>{t('cx.queue.short')}</span>
            </button>
          )}
          {(!busy || canSend || canSteer) && <IconButton className={cx('chat-submit', canSend && 'is-ready')} icon={ArrowUp} label={busy ? busySubmitLabel : t('chat.send')} disabled={!canSend && !slash.length} onClick={() => submit()} title={busy ? busySubmitTitle : t('chat.enterHint')} />}
        </div>
      </div>
      {confirm}
    </div>
  )
}
