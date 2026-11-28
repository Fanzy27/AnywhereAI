/** Composer: draft that survives reload, attachments (picker / paste / drop), slash commands, per-session model/effort/permission, queue-while-busy. */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ListPlus, RotateCw, Square } from 'lucide-react'
import { Plus, ArrowUp, X, FileText, Mic, SlidersHorizontal } from '../../ui/icons'
import { useT } from '../../lib/i18n'
import { useBreakpoint } from '../../lib/router'
import { useStore } from '../../lib/store'
import { EFFORTS, PERMISSIONS, ENGINES, PLATFORM_ENGINE, type Effort, type PermissionMode } from '../../lib/agentAdapter'
import { effortOf, effortsOf, type AgentCatalog } from '../../lib/api/catalog'
import { compressImageIfNeeded, uploadAttachment } from '../../lib/api/attachments'
import { isApiError } from '../../lib/api/client'
import { ATTACHMENT_LIMITS } from '../../../../packages/protocol/src/limits.ts'
import { errText } from '../live/errors'
import type { UserAttachment } from '../../lib/agentEvents'
import { Button, IconButton, Overlay, cx } from '../../ui'
import type { Draft, SessionPrefs } from './useChatRuns'
import { SKILLS } from '../../lib/skills'
import { ModelPopover, type EffortOption, type ModelOption } from './ModelPopover'
import './chat-ext.css'

const MAX_FILE = 256 * 1024
const MAX_LIVE_IMAGE = 10 * 1024 * 1024
const MAX_LIVE_FILE = 20 * 1024 * 1024
const MAX_ATTACHMENTS = 20
const PASTE_AS_ATTACHMENT = 2000
let seq = 0
const aid = () => `at_${Date.now().toString(36)}_${seq++}`

export interface SlashCmd { id: 'plan' | 'compact' | 'stop' | 'new'; labelKey: string }
interface Entry { key: string; labelKey: string; label?: string; run: () => void }
type SR = { lang: string; interimResults: boolean; continuous: boolean; onresult: ((e: any) => void) | null; onend: (() => void) | null; onerror: (() => void) | null; start(): void; stop(): void }
const speechCtor = (): (new () => SR) | undefined => (typeof window === 'undefined' ? undefined : (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition)


export function Composer({ name, cli, engineId, sessionId, liveUpload, draft, onDraft, prefs, onPrefs, busy, canSteer, canCompact, disabled, notes, onSend, onStop, onCommand, usage, attachDisabled, runtime, workspace, footerControls, permissionControl, catalog, catalogNote, onConfigure, allowNew = true, quote }: {
  name: string; cli: boolean; engineId?: string; sessionId?: string; liveUpload?: boolean; draft: Draft; onDraft: (d: Draft) => void
  prefs: SessionPrefs; onPrefs: (p: Partial<SessionPrefs>) => void
  busy: boolean; canSteer: boolean; canCompact?: boolean; disabled: boolean; notes: string[]
  onSend: (text: string, attachments: UserAttachment[], when?: 'now' | 'after_turn') => void; onStop: () => void; onCommand: (c: SlashCmd['id']) => void
  usage?: { used: number; window: number; real?: boolean }
  /** When set, the attachment button, drag-drop and paste-of-files are disabled with this string as the tooltip/reason. Long paste→card is not affected. */
  attachDisabled?: string
  /** Live session: the facts the hub reports (current model + permission). Never a source of selectable options. */
  runtime?: { model: string; permission: string; hint: string }
  /** Live session: the device model catalogue. `models: []` = unreadable → degrade to a read-only label, never fake options. */
  catalog?: AgentCatalog & { loading?: boolean }
  /** Shown next to the seats when the engine cannot switch now (e.g. `canSwitch: false` → "next session"). */
  catalogNote?: string
  onConfigure?: (patch: { model?: string; effort?: string }) => void
  /** Native DSH-style directory controls supplied by the session owner, seated below the input. */
  workspace?: ReactNode
  /** Alias accepted by the session page while moving its existing controls into the composer. */
  footerControls?: ReactNode
  permissionControl?: ReactNode
  allowNew?: boolean
  /** Quoted message currently being replied to; rendered inside the input box and removable with Backspace. */
  quote?: { text: string; id?: string; onClear: () => void }
}) {
  const t = useT()
  const { toast, agents, sessions, lang } = useStore()
  const [recording, setRecording] = useState(false)
  const rec = useRef<SR | null>(null)
  const [mentionIdx, setMentionIdx] = useState(0)
  const ta = useRef<HTMLTextAreaElement>(null)
  const file = useRef<HTMLInputElement>(null)
  const [drag, setDrag] = useState(false)
  const [slashIdx, setSlashIdx] = useState(0)
  const [confirmFull, setConfirmFull] = useState(false)
  const phone = useBreakpoint() === 'phone'
  const [optsOpen, setOptsOpen] = useState(false)
  const { text, attachments } = draft
  const draftRef = useRef(draft)
  draftRef.current = draft
  const rawBlobs = useRef(new Map<string, { blob: Blob; kind: 'image' | 'file' | 'paste'; name: string; mediaType?: string; isFile?: File }>())
  const uploadControllers = useRef(new Map<string, AbortController>())
  const isLiveUpload = liveUpload ?? Boolean(runtime)
  const engine = engineId === PLATFORM_ENGINE.id ? PLATFORM_ENGINE : ENGINES.find((e) => e.id === engineId) ?? ENGINES[0]
  const set = (p: Partial<Draft>) => onDraft({ ...draftRef.current, ...p })

  const fit = () => { const el = ta.current; if (!el) return; el.style.height = 'auto'; el.style.height = `${Math.min(el.scrollHeight, 152)}px` }
  useEffect(fit, [text])
  // Selecting “reply” puts the caret straight back in the composer; Backspace can then drop the quote immediately.
  useEffect(() => { if (quote) ta.current?.focus() }, [quote?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  const allowCompact = canCompact ?? !runtime
  const slash = useMemo<Entry[]>(() => {
    if (!text.startsWith('/')) return []
    const q = text.slice(1).toLowerCase()
    const all: Entry[] = [
      ...(!runtime ? [{ key: 'plan', labelKey: 'cx.cmd.plan', run: () => onPrefs({ plan: !prefs.plan }) }] : []),
      ...(allowCompact ? [{ key: 'compact', labelKey: 'cx.cmd.compact', run: () => onCommand('compact') }] : []),
      { key: 'stop', labelKey: 'cx.cmd.stop', run: () => onCommand('stop') },
      ...(allowNew ? [{ key: 'new', labelKey: 'cx.cmd.new', run: () => onCommand('new') }] : []),
    ]
    // skills: `/customize-docs …` — picking one puts the invocation prefix in the draft; the message is sent as `/<id> <your text>`
    for (const sk of SKILLS) all.push({ key: sk.id, labelKey: '', label: sk.label[lang as 'zh' | 'en'] ?? sk.label.en, run: () => set({ text: `/${sk.id} ` }) })
    if (!runtime) {
      for (const m of engine.models) all.push({ key: `model ${m.id}`, labelKey: 'cx.cmd.model', run: () => onPrefs({ model: m.id }) })
      if (engine.efforts) for (const x of EFFORTS) all.push({ key: `effort ${x}`, labelKey: 'cx.cmd.effort', run: () => onPrefs({ effort: x }) })
      if (cli) for (const x of PERMISSIONS) all.push({ key: `permission ${x}`, labelKey: 'cx.cmd.permission', run: () => { if (x === 'full' && prefs.permission !== 'full') setConfirmFull(true); else onPrefs({ permission: x }) } })
    }
    return all.filter((c) => c.key.startsWith(q))
  }, [text, cli, engine, prefs.plan, prefs.permission, lang, runtime, allowCompact, allowNew]) // eslint-disable-line react-hooks/exhaustive-deps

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
  useEffect(() => () => {
    for (const ac of uploadControllers.current.values()) ac.abort()
    uploadControllers.current.clear()
  }, [])
  useEffect(() => setSlashIdx(0), [text])

  const patchAttachment = (targetId: string, patch: Partial<UserAttachment>) => {
    const cur = draftRef.current
    if (!cur.attachments.some((x) => x.id === targetId)) return
    const next = cur.attachments.map((x) => (x.id === targetId ? { ...x, ...patch } : x))
    const nextDraft = { ...cur, attachments: next }
    draftRef.current = nextDraft
    onDraft(nextDraft)
  }

  const runLiveUpload = async (localId: string) => {
    const entry = rawBlobs.current.get(localId)
    if (!entry) return
    uploadControllers.current.get(localId)?.abort()
    const ac = new AbortController()
    uploadControllers.current.set(localId, ac)
    patchAttachment(localId, { status: 'uploading', progress: 0, error: undefined })
    try {
      let blob = entry.blob
      let mediaType = entry.mediaType
      let uploadName = entry.name
      if (entry.kind === 'image' && entry.isFile) {
        const compressed = await compressImageIfNeeded(entry.isFile)
        if (ac.signal.aborted) return
        blob = compressed.blob
        mediaType = compressed.mediaType
        uploadName = compressed.name
        rawBlobs.current.set(localId, { blob, kind: entry.kind, name: uploadName, mediaType })
      }
      const uploaded = await uploadAttachment(blob, {
        name: uploadName,
        kind: entry.kind,
        mediaType,
        sessionId,
        signal: ac.signal,
        onProgress: (pct) => patchAttachment(localId, { progress: pct }),
      })
      if (ac.signal.aborted || !draftRef.current.attachments.some((x) => x.id === localId)) return
      rawBlobs.current.delete(localId)
      patchAttachment(localId, {
        id: uploaded.id,
        name: uploaded.name,
        mediaType: uploaded.mediaType,
        size: uploaded.size,
        ref: uploaded.ref,
        status: 'ready',
        progress: 100,
        error: undefined,
      })
    } catch (e) {
      if (ac.signal.aborted || (isApiError(e) && e.code === 'E_ABORTED')) return
      if (!draftRef.current.attachments.some((x) => x.id === localId)) return
      const msg = isApiError(e) ? errText(t, e.code) : t('cx.att.uploadFailed')
      patchAttachment(localId, { status: 'error', error: msg })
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
        const isImg = f.type.startsWith('image/')
        const limit = isImg ? MAX_LIVE_IMAGE : MAX_LIVE_FILE
        if (f.size > limit) { toast(t('cx.att.tooBig', { name: f.name })); continue }
        const id = aid()
        const name = f.name || (isImg ? 'image' : 'file')
        const kind = isImg ? 'image' : 'file'
        rawBlobs.current.set(id, { blob: f, kind, name, mediaType: f.type || 'application/octet-stream', isFile: isImg ? f : undefined })
        staged.push({
          id,
          name,
          kind,
          mediaType: f.type || 'application/octet-stream',
          size: f.size,
          ...(isImg ? { preview: URL.createObjectURL(f) } : {}),
          status: 'uploading',
          progress: 0,
        })
        toUpload.push(id)
      }
      if (staged.length) {
        const nextDraft = { ...cur, attachments: [...cur.attachments, ...staged] }
        draftRef.current = nextDraft
        onDraft(nextDraft)
        for (const id of toUpload) void runLiveUpload(id)
      }
      return
    }

    const next: UserAttachment[] = []
    for (const f of list) {
      const isImg = f.type.startsWith('image/')
      if (isImg) { next.push({ id: aid(), name: f.name || 'image', kind: 'image', size: f.size, preview: URL.createObjectURL(f) }); continue }
      if (f.size > MAX_FILE) { toast(t('cx.att.tooBig', { name: f.name })); continue }
      next.push({ id: aid(), name: f.name, kind: 'file', size: f.size, content: await f.text().catch(() => '') })
    }
    if (next.length) onDraft({ text, attachments: [...attachments, ...next] })
  }

  const addLivePaste = (s: string) => {
    const cur = draftRef.current
    if (cur.attachments.length >= MAX_ATTACHMENTS) { toast(t('cx.att.tooMany', { max: MAX_ATTACHMENTS }), { tone: 'danger' }); return }
    const id = aid()
    const name = t('cx.att.pasted', { n: s.length })
    const blob = new Blob([s], { type: 'text/plain;charset=utf-8' })
    if (blob.size > ATTACHMENT_LIMITS.maxPasteBytes) {
      toast(t('cx.att.tooBig', { name }), { tone: 'danger' })
      return
    }
    if (!isLiveUpload) {
      onDraft({ ...cur, attachments: [...cur.attachments, { id, name, kind: 'paste', size: s.length, content: s }] })
      return
    }
    rawBlobs.current.set(id, { blob, kind: 'paste', name, mediaType: 'text/plain' })
    const nextDraft: Draft = {
      ...cur,
      attachments: [...cur.attachments, { id, name, kind: 'paste', mediaType: 'text/plain', size: blob.size, content: s, status: 'uploading', progress: 0 }],
    }
    draftRef.current = nextDraft
    onDraft(nextDraft)
    void runLiveUpload(id)
  }

  const removeAttachment = (att: UserAttachment) => {
    uploadControllers.current.get(att.id)?.abort()
    uploadControllers.current.delete(att.id)
    rawBlobs.current.delete(att.id)
    if (att.preview && att.preview.startsWith('blob:') && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(att.preview)
    }
    const cur = draftRef.current
    const nextDraft = { ...cur, attachments: cur.attachments.filter((x) => x.id !== att.id) }
    draftRef.current = nextDraft
    onDraft(nextDraft)
  }

  const run = (e: Entry) => { set({ text: '' }); e.run() }
  const isLiteralCompact = (s: string) => /^\/compact$/i.test(s.trim())
  const hasUploading = attachments.some((a) => a.status === 'uploading')
  const hasUploadError = attachments.some((a) => a.status === 'error')
  const submit = (when?: 'now' | 'after_turn') => {
    const v = text.trim()
    if (isLiteralCompact(v) && !disabled) {
      if (!allowCompact) {
        toast(t(busy ? 'cx.compact.busyUnavailable' : 'cx.compact.unavailable'))
        return
      }
      set({ text: '' })
      onCommand('compact')
      return
    }
    if (slash.length && !disabled) { run(slash[slashIdx] ?? slash[0]); return }
    if ((!v && !attachments.length) || disabled || hasUploading || hasUploadError) return
    onSend(v, attachments, when ?? (busy && !canSteer ? 'after_turn' : undefined))
    rawBlobs.current.clear()
    onDraft({ text: '', attachments: [] })
  }
  const canSend = !disabled && !hasUploading && !hasUploadError && (!!text.trim() || attachments.length > 0)

  /* Live model / reasoning-effort seats. The catalogue is the only source of options (contract §5.1): when the device reports
     none, the seat degrades to a read-only label instead of inventing models; `runtime` only reports the current value. */
  const liveModel = catalog?.model ?? runtime?.model
  const efforts = effortsOf(catalog, liveModel).filter((x) => !!x.id)
  const effortValue = effortOf(catalog, liveModel)
  const canSwitch = catalog?.canSwitch ?? true
  const effortLabel = (x: { id: string; name?: string }) => x.name ?? ((EFFORTS as string[]).includes(x.id) ? t(`cx.effort.${x.id}`) : x.id)
  const modelSelect = runtime && catalog && catalog.models.length > 0 ? (
    <select className="cx-select cx-select-model" aria-label={t('cx.pref.model')} value={liveModel ?? ''} disabled={disabled || !canSwitch}
      title={canSwitch ? t('cx.pref.model') : t('cx.model.nextSession')} onChange={(e) => onConfigure?.({ model: e.target.value })}>
      {liveModel && !catalog.models.some((m) => m.id === liveModel) ? <option value={liveModel}>{liveModel}</option> : null}
      {catalog.models.map((m) => <option key={m.id} value={m.id}>{m.name ?? m.id}</option>)}
    </select>
  ) : null
  const effortSelect = runtime && catalog && catalog.models.length > 0 && efforts.length > 0 ? (
    <select className="cx-select" aria-label={t('cx.pref.effort')} value={effortValue ?? ''} disabled={disabled || !canSwitch}
      title={canSwitch ? t('cx.pref.effort') : t('cx.model.nextSession')} onChange={(e) => onConfigure?.({ effort: e.target.value })}>
      {catalog.effort && !efforts.some((x) => x.id === catalog.effort) ? <option value={catalog.effort}>{catalog.effort}</option> : null}
      {efforts.map((x) => <option key={x.id} value={x.id}>{effortLabel(x)}</option>)}
    </select>
  ) : null
  // Demo (no hub) seats: the engine's static model / effort / permission choices.
  const demoModel = <select className="cx-select cx-select-model" aria-label={t('cx.pref.model')} value={prefs.model ?? engine.models[0].id} onChange={(e) => onPrefs({ model: e.target.value })}>{engine.models.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</select>
  const demoEffort = engine.efforts ? <select className="cx-select" aria-label={t('cx.pref.effort')} value={prefs.effort} onChange={(e) => onPrefs({ effort: e.target.value as Effort })}>{EFFORTS.map((x) => <option key={x} value={x}>{t(`cx.effort.${x}`)}</option>)}</select> : null
  const demoPermission = <select className="cx-select" aria-label={t('cx.pref.permission')} value={prefs.permission} onChange={(e) => { const v = e.target.value as PermissionMode; if (v === 'full' && prefs.permission !== 'full') setConfirmFull(true); else onPrefs({ permission: v }) }}>{PERMISSIONS.map((x) => <option key={x} value={x}>{t(`cx.perm.${x}`)}</option>)}</select>
  const demoPlan = <button type="button" className={cx('cx-toggle', prefs.plan && 'is-on')} aria-pressed={prefs.plan} onClick={() => onPrefs({ plan: !prefs.plan })}>{t('cx.pref.plan')}</button>

  /* Desktop bottom-right Cursor-style model / effort / context pill popover data. */
  const desktopModelId = runtime ? (liveModel ?? '') : (prefs.model ?? engine.models[0].id)
  const desktopModels: ModelOption[] = runtime
    ? [
        ...(liveModel && catalog && !catalog.models.some((m) => m.id === liveModel) ? [{ id: liveModel, name: liveModel }] : []),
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
  const desktopUsage = usage && usage.window > 0 && (!runtime || usage.real === true)
    ? { used: usage.used, window: usage.window }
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
      {slash.length > 0 && <ul className="cx-slash" role="listbox" aria-label={t('cx.cmd.label')}>{slash.map((c, i) => <li key={c.key} role="option" aria-selected={i === slashIdx}><button type="button" className={cx(i === slashIdx && 'is-on')} onMouseDown={(e) => { e.preventDefault(); run(c) }}><code>/{c.key}</code><span>{c.label ?? t(c.labelKey)}</span></button></li>)}</ul>}
      {mention && !slash.length && <ul className="cx-slash" role="listbox" aria-label={t('cx.mention.label')}>{mention.items.map((m, i) => <li key={m.id} role="option" aria-selected={i === mentionIdx}><button type="button" className={cx(i === mentionIdx && 'is-on')} onMouseDown={(e) => { e.preventDefault(); pickMention(m.label) }}><code>@</code><span className="clamp-1">{m.label}</span><span className="faint">{t(`cx.mention.${m.hint}`)}</span></button></li>)}</ul>}
  </>)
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
              <span key={a.id} className={cx('cx-att-chip', a.status === 'uploading' && 'is-uploading', a.status === 'error' && 'is-error')} title={a.error || a.name}>
                {a.preview ? <img src={a.preview} alt="" /> : <FileText size={13} aria-hidden />}
                <span className="clamp-1">{a.name}</span>
                {a.status === 'uploading' && <span className="cx-att-pct">{a.progress ?? 0}%</span>}
                {a.status === 'error' && (
                  <button type="button" className="cx-att-retry" aria-label={t('cx.att.retry')} title={a.error || t('cx.att.retry')} onClick={() => void runLiveUpload(a.id)}>
                    <RotateCw size={12} aria-hidden />
                  </button>
                )}
                <button type="button" aria-label={t('cx.att.remove', { name: a.name })} onClick={() => removeAttachment(a)}>
                  <X size={12} aria-hidden />
                </button>
              </span>
            ))}
          </div>
        )}
  </>)
  const input = (
<textarea ref={ta} className="chat-input" rows={1} value={text} disabled={disabled} aria-label={t('chat.input.label', { name })} placeholder={t('chat.workspace.placeholder')}
          onChange={(e) => set({ text: e.target.value })}
          onPaste={(e) => {
            const files = Array.from(e.clipboardData.files); if (files.length) { if (attachDisabled) { e.preventDefault(); return }; e.preventDefault(); void addFiles(files); return }
            const s = e.clipboardData.getData('text'); if (s.length > PASTE_AS_ATTACHMENT) { e.preventDefault(); addLivePaste(s) }
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (slash.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) { e.preventDefault(); setSlashIdx((i) => (i + (e.key === 'ArrowDown' ? 1 : slash.length - 1)) % slash.length); return }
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
    const permName = runtime ? runtime.permission : cli ? t(`cx.perm.${prefs.permission}`) : ''
    const summary = [modelName, effortName, permName, !runtime && cli && prefs.plan ? t('cx.pref.plan') : ''].filter(Boolean).join(' · ')
    const optRow = (label: string, control: ReactNode) => <div className="ph-opt-row"><span className="ph-opt-label">{label}</span><span className="ph-opt-control">{control}</span></div>
    return (
      <div className="chat-composer cx-composer ph-composer">
        {lists}
        <div className="ph-input-row">
          <input ref={file} type="file" multiple hidden onChange={(e) => { if (e.target.files) void addFiles(e.target.files); e.target.value = '' }} />
          <button type="button" className="ph-round" aria-label={attachDisabled ? (attachDisabled + ' — ' + t('cx.att.add')) : t('cx.ph.attach')} onClick={() => { if (!attachDisabled) file.current?.click() }} disabled={disabled || !!attachDisabled}><Plus size={22} strokeWidth={2} aria-hidden /></button>
          <div className={cx('ph-field chat-box', text && 'has-text', drag && 'cx-drop')}>
            {quoteAndFiles}
            <div className="ph-field-row">
              {input}
              {/* session settings (model · effort · permission) live in the field, next to the mic: no extra 44pt row */}
              <button type="button" className="ph-opts-btn" onClick={() => setOptsOpen(true)} aria-label={t('cx.ph.options') + (summary ? ': ' + summary : '')} title={summary || undefined} disabled={disabled && !runtime}>
                <SlidersHorizontal size={19} strokeWidth={2} aria-hidden />
              </button>
              {busy && canSteer && canSend && !slash.length && (
                <button type="button" className="ph-queue-btn" aria-label={t('cx.queue.add')} title={t('cx.queue.addHint')} onClick={() => submit('after_turn')}>
                  <span><ListPlus size={18} strokeWidth={2} aria-hidden /></span>
                </button>
              )}
              {busy && !canSend && !hasUploading && !hasUploadError && !slash.length ? <button type="button" className="ph-send is-stop" aria-label={t('chat.stop')} onClick={onStop}><span><Square size={14} fill="currentColor" aria-hidden /></span></button>
                : canSend || slash.length ? <button type="button" className="ph-send" aria-label={busy ? (canSteer ? t('cx.queue.steerLabel') : t('cx.queue.add')) : t('chat.send')} title={busy ? (canSteer ? t('cx.queue.steerLabel') : t('cx.queue.addHint')) : t('chat.send')} onClick={() => submit()}><span><ArrowUp size={19} strokeWidth={2.4} aria-hidden /></span></button>
                : !runtime && SR ? <button type="button" className={cx('ph-send is-voice', recording && 'is-recording')} aria-label={recording ? t('cx.voice.stop') : t('cx.voice.start')} onClick={toggleVoice} disabled={disabled}><span><Mic size={20} strokeWidth={2} aria-hidden /></span></button>
                : <button type="button" className="ph-send" aria-label={t('chat.send')} disabled><span><ArrowUp size={19} strokeWidth={2.4} aria-hidden /></span></button>}
            </div>
          </div>
        </div>
        <Overlay open={optsOpen} onClose={() => setOptsOpen(false)} title={t('cx.ph.options')}>
          <div className="ph-opts">
            {runtime ? <>
              {optRow(t('cx.ph.model'), modelSelect ?? <span className="ph-opt-static">{liveModel ?? '—'}</span>)}
              {effortSelect && optRow(t('cx.ph.effort'), effortSelect)}
              {permissionControl ? optRow(t('cx.ph.permission'), permissionControl) : runtime.permission ? optRow(t('cx.ph.permission'), <span className="ph-opt-static">{runtime.permission}</span>) : null}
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
    <div className="chat-composer cx-composer" onDragOver={(e) => { if (attachDisabled) return; if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDrag(true) } }} onDragLeave={() => setDrag(false)}
      onDrop={(e) => { e.preventDefault(); setDrag(false); if (!attachDisabled && e.dataTransfer.files.length) void addFiles(e.dataTransfer.files) }}>
      {lists}
      <div className={cx('chat-box', text && 'has-text', drag && 'cx-drop')}>
        {quoteAndFiles}
        {input}
        <div className="chat-box-row cx-box-row">
          <input ref={file} type="file" multiple hidden onChange={(e) => { if (e.target.files) void addFiles(e.target.files); e.target.value = '' }} />
          <IconButton icon={Plus} label={attachDisabled ? (attachDisabled + ' — ' + t('cx.att.add')) : t('cx.att.add')} title={attachDisabled || t('cx.att.add')} onClick={() => { if (!attachDisabled) file.current?.click() }} disabled={disabled || !!attachDisabled} />
          {(workspace ?? footerControls) && <div className="aa-composer-context">{workspace ?? footerControls}</div>}
          {runtime ? (
            permissionControl ?? (runtime.permission ? <span className="aa-permission-label">{runtime.permission}</span> : null)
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
          {busy && canSteer && !slash.length && (
            <button type="button" className={cx('cx-queue-submit', canSend && 'is-ready')} aria-label={t('cx.queue.add')} title={t('cx.queue.addHint')} disabled={!canSend} onClick={() => submit('after_turn')}>
              <ListPlus size={13} strokeWidth={2} aria-hidden />
              <span>{t('cx.queue.short')}</span>
            </button>
          )}
          {(!busy || canSend || canSteer) && <IconButton className={cx('chat-submit', canSend && 'is-ready')} icon={ArrowUp} label={busy ? (canSteer ? t('cx.queue.steerLabel') : t('cx.queue.add')) : t('chat.send')} disabled={!canSend && !slash.length} onClick={() => submit()} title={busy ? (canSteer ? t('cx.queue.steerLabel') : t('cx.queue.addHint')) : t('chat.enterHint')} />}
        </div>
      </div>
      {confirm}
    </div>
  )
}
