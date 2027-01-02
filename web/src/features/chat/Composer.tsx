/** Composer: draft that survives reload, attachments (picker / paste / drop), slash commands, per-session model/effort/permission, queue-while-busy. */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  Activity,
  Bot,
  Code2,
  Cpu,
  FileCode2,
  FileSearch,
  Gauge,
  LayoutList,
  MessageSquare,
  Minimize2,
  Paperclip,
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
import { Plus, ArrowUp, Check, ChevronDown, X, FileText, Mic } from '../../ui/icons'
import { useT } from '../../lib/i18n'
import { adaptShortcutText } from '../../lib/platform'
import { nativePlatform } from '../../lib/native'
import { useBreakpoint, useMedia } from '../../lib/router'
import { useStore } from '../../lib/store'
import { EFFORTS, PERMISSIONS, ENGINES, PLATFORM_ENGINE, type Effort, type PermissionMode } from '../../lib/agentAdapter'
import { effortOf, effortsOf, type AgentCatalog } from '../../lib/api/catalog'
import { formatEffortLabel } from './botUi'
import {
  compressImageIfNeeded,
  extractFilesFromDataTransfer,
  fetchAttachmentBlobUrl,
  inferAttachmentMediaType,
  isAttachmentBlobUrlCached,
  isImageAttachment,
  isImageFile,
  normalizeAttachmentName,
  uploadAttachment,
} from '../../lib/api/attachments'
import { ApiError, isApiError } from '../../lib/api/client'
import type { AgentModeDecl, MessageMentionRef, MessageQuoteRef, MessageReviewComment, SlashCommandDecl } from '../../lib/api/protocol'
import type { Agent, ProjectView, Session } from '../../data/types'
import { ATTACHMENT_LIMITS } from '../../../../packages/protocol/src/limits.ts'
import { errText, formatBytes } from '../live/errors'
import type { UserAttachment } from '../../lib/agentEvents'
import { Button, IconButton, Overlay, SelectField, cx } from '../../ui'
import { createImeGuard, isImeEvent, type ImeGuard } from '../../ui/ime'
import type { Draft, SessionPrefs } from './useChatRuns'
import { deleteDraftBlob, loadDraftBlob, saveDraftBlob } from './draftBlobStore'
import {
  buildSlashEntries,
  findMatchingSlashCommand,
  isCompactSlashCommand,
  parseSlashInvocation,
  resolveSlashTabCompletion,
  type SlashEntryDesc,
} from './slashCommands'
import {
  applyMentionPick,
  buildMentionMenu,
  reconcileMentionReferences,
  removeMentionReference,
  sessionRefChipMeta,
  type MentionCandidate,
} from './mentionRefs'
import { SKILLS } from '../../lib/skills'
import { ModelPopover, type EffortOption, type ModelOption } from './ModelPopover'
import { ModeIcon, ModePicker } from './ModePicker'
import { ComposerPlusMenu, type BotPlusMenuConfig } from './ComposerPlusMenu'
import { modeToneOf, resolveComposerModeState, resolveModeDesc, resolveModeLabel, type ModeTone } from './modeControl'
import { shouldEnterInsertNewline, shouldSubmitOnEnterKey } from './composerKeys'
import { useComposerHistory } from './useComposerHistory'
import { usePrefs } from '../../kernel/prefs'
import { VoiceBar } from './VoiceBar'
import { ComposerQuoteRefsTray, ComposerReviewCommentsBar } from './ComposerReviewBar'
import { useReviewAnnotationContext } from './reviewAnnotationContext'
import { normalizeQuoteRefs, normalizeReviewComments } from './reviewComments'
import {
  insertVoiceTranscript,
  prepareVoiceModel,
  startVoiceSession,
  voiceFailureKey,
  type VoiceFailure,
  type VoiceInsertionSpan,
  type VoicePhase,
  type VoicePrepareController,
  type VoicePrepareProgress,
  type VoiceSessionController,
} from './voiceInput'
import './chat-ext.css'

const MAX_FILE = 256 * 1024
const MAX_LIVE_IMAGE = ATTACHMENT_LIMITS.maxImageBytes
const MAX_PRECOMPRESS_IMAGE = 50 * 1024 * 1024
const MAX_LIVE_FILE = ATTACHMENT_LIMITS.maxBytes
const MAX_ATTACHMENTS = ATTACHMENT_LIMITS.maxCount
const PASTE_AS_ATTACHMENT = 2000
const EMPTY_MENTION_REFS: MessageMentionRef[] = []
const mentionRefsFingerprint = (refs: readonly MessageMentionRef[] | undefined): string =>
  refs && refs.length > 0 ? refs.map((r) => `${r.kind}:${r.id}:${r.label}`).join('\0') : ''
let seq = 0
const aid = () => `at_${Date.now().toString(36)}_${seq++}`

export interface SlashCmd { id: 'plan' | 'compact' | 'stop' | 'new'; labelKey: string }
interface Entry extends SlashEntryDesc { run: () => void }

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
  const [previewBroken, setPreviewBroken] = useState(false)
  const [imgFailed, setImgFailed] = useState(false)

  useEffect(() => {
    setPreviewBroken(false)
    setImgFailed(false)
  }, [att.id, att.ref, att.preview])

  useEffect(() => {
    if (!isImg || (att.preview && !previewBroken)) {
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
        if (dead) return
        if (!rec || typeof URL.createObjectURL !== 'function') { setImgFailed(true); return }
        localCreated = URL.createObjectURL(rec.blob)
        setFallbackUrl(localCreated)
      }).catch(() => { if (!dead) setImgFailed(true) })
    }
    return () => {
      dead = true
      if (localCreated && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(localCreated)
    }
  }, [att.id, isImg, att.preview, att.ref, previewBroken])

  const usePreview = Boolean(att.preview && !previewBroken)
  const src = !imgFailed ? (usePreview ? att.preview : fallbackUrl) : null
  return (
    <span className={cx('cx-att-chip', att.status === 'uploading' && 'is-uploading', att.status === 'error' && 'is-error')} title={att.error || att.name}>
      {src ? <img src={src} alt="" onError={() => { if (usePreview) setPreviewBroken(true); else setImgFailed(true) }} /> : <FileText size={13} aria-hidden />}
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

/**
 * Pure draft-sync reconciler for Composer: prevents an in-flight debounced flush from rolling back
 * newer keystrokes / IME composition when a parent or store re-render arrives before `onDraft` commits.
 */
export function reconcileComposerDraft(input: {
  sessionChanged: boolean
  propText: string
  prevPropText: string
  localText: string
  pendingFlushed: string[]
}): { nextText: string; nextPrevPropText: string; nextPendingFlushed: string[]; externalSync: boolean } {
  const { sessionChanged, propText, prevPropText, localText, pendingFlushed } = input
  if (sessionChanged) {
    return { nextText: propText, nextPrevPropText: propText, nextPendingFlushed: [], externalSync: true }
  }
  if (propText === prevPropText) {
    return { nextText: localText, nextPrevPropText: prevPropText, nextPendingFlushed: pendingFlushed, externalSync: false }
  }
  const echoIdx = pendingFlushed.indexOf(propText)
  if (echoIdx >= 0) {
    return {
      nextText: localText,
      nextPrevPropText: propText,
      nextPendingFlushed: pendingFlushed.slice(echoIdx + 1),
      externalSync: false,
    }
  }
  return { nextText: propText, nextPrevPropText: propText, nextPendingFlushed: [], externalSync: true }
}

/**
 * Auto-size a composer `<textarea>` without collapsing its ancestor dock height during shrink measurement.
 * Setting `el.style.height = 'auto'` directly on a multi-line textarea before reading `el.scrollHeight`
 * forces a synchronous reflow that momentarily expands `.chat-scroll` (`flex: 1`) and causes the browser
 * to clamp `.chat-scroll.scrollTop` downward on every Backspace / Chinese IME commit. Temporarily locking
 * `lockEl.style.minHeight` around the `'auto'` measurement keeps `.chat-bottom-dock` and `.chat-scroll`
 * completely invariant until the final height is written.
 */
export interface TextareaFitState {
  lastHeight: string
  prevTextLen: number
  prevValue?: string
  prevWidth?: number
  prevMaxHeight?: number
}

export interface ComposerPopupLayout {
  placement: 'above' | 'below'
  maxHeight: number
}

/**
 * Compute bounded vertical placement and `max-height` for the floating `/` & `@` composer popups so they
 * never clip above the top edge of short desktop windows, centered draft pages, or mobile soft-keyboard
 * visual viewports (`--ph-vvh` / `visualViewport`), and never cover top navigation/context bars.
 */
export function computeComposerPopupLayout(input: {
  composerTop: number
  composerBottom: number
  ceilingTop: number
  floorBottom: number
  desiredMaxHeight: number
  gap?: number
  minHeight?: number
}): ComposerPopupLayout {
  const gap = input.gap ?? 4
  const minHeight = input.minHeight ?? 72
  const availableAbove = Math.floor(input.composerTop - gap - input.ceilingTop)
  const availableBelow = Math.floor(input.floorBottom - input.composerBottom - gap)
  // Prefer opening above the composer (standard chat UX). Only flip below when space above is
  // severely cramped (< 140px) AND space below offers meaningfully more room (e.g. centered draft page
  // with tall banners above the composer).
  if (availableAbove < 140 && availableBelow > availableAbove + 40) {
    const boundedBelow = Math.max(0, availableBelow)
    return {
      placement: 'below',
      maxHeight: Math.max(Math.min(minHeight, Math.max(48, boundedBelow)), Math.min(input.desiredMaxHeight, boundedBelow)),
    }
  }
  const boundedAbove = Math.max(0, availableAbove)
  return {
    placement: 'above',
    maxHeight: Math.max(Math.min(minHeight, Math.max(48, boundedAbove)), Math.min(input.desiredMaxHeight, boundedAbove)),
  }
}

/** Scroll the active popup option into view within its own listbox without ever scrolling ancestor containers. */
function scrollOptionIntoView(list: HTMLElement | null, item: HTMLElement | null): void {
  if (!list || !item) return
  const listRect = list.getBoundingClientRect()
  const itemRect = item.getBoundingClientRect()
  if (listRect.height <= 0 || itemRect.height <= 0) return
  const pad = 6
  if (itemRect.top < listRect.top + pad) {
    list.scrollTop -= (listRect.top + pad - itemRect.top)
  } else if (itemRect.bottom > listRect.bottom - pad) {
    list.scrollTop += (itemRect.bottom - (listRect.bottom - pad))
  }
}

export function fitTextareaWithoutLayoutCollapse(
  el: Pick<HTMLTextAreaElement, 'value' | 'style' | 'scrollHeight' | 'clientHeight' | 'scrollTop'> & { clientWidth?: number },
  lockEl: { style: Pick<CSSStyleDeclaration, 'minHeight'>; getBoundingClientRect: () => { height: number } } | null,
  state: TextareaFitState,
  maxHeight: number,
): void {
  const width = typeof el.clientWidth === 'number' ? el.clientWidth : undefined
  // Skip measurement when hidden/unlaid-out (e.g. keep-alive tab) so we never wipe inline height with scrollHeight=0.
  if (width === 0 && el.clientHeight === 0) return

  // Re-sync if React remounted a fresh <textarea> (e.g. across desktop <-> phone layout switch).
  if (state.lastHeight !== '' && el.style.height === '') {
    state.lastHeight = ''
  }

  if (!el.value) {
    if (state.lastHeight !== '' || el.style.height !== '') {
      el.style.height = ''
      state.lastHeight = ''
    }
    state.prevTextLen = 0
    state.prevValue = ''
    state.prevWidth = width
    state.prevMaxHeight = maxHeight
    return
  }

  const val = el.value
  const len = val.length
  const prevVal = state.prevValue
  const widthChanged = width !== undefined && state.prevWidth !== undefined && Math.abs(width - state.prevWidth) > 0.5
  const maxHeightChanged = state.prevMaxHeight !== undefined && state.prevMaxHeight !== maxHeight
  // Pure append at the end of the draft at unchanged width/maxHeight cannot decrease wrapped line count;
  // any replacement (paste over selection, IME commit, undo/cut, mid-text edit, or width/maxHeight change)
  // enters the locked shrink-check path so multi-line -> fewer-line replacements never stay stuck tall.
  const isPureAppend = prevVal !== undefined
    ? (len > prevVal.length && val.startsWith(prevVal))
    : (len > state.prevTextLen)
  const mayShrink = !isPureAppend || widthChanged || maxHeightChanged
  state.prevTextLen = len
  state.prevValue = val
  state.prevWidth = width
  state.prevMaxHeight = maxHeight

  // Fast path: single-line textarea with no inline override that still fits CSS min-height.
  if (state.lastHeight === '') {
    if (el.scrollHeight <= el.clientHeight + 1) return
    const nextH = `${Math.min(el.scrollHeight, maxHeight)}px`
    el.style.height = nextH
    state.lastHeight = nextH
    return
  }

  // Pure append while already multi-line at same width & maxHeight: only grow if content overflowed.
  if (!mayShrink) {
    if (el.scrollHeight > el.clientHeight + 1) {
      const nextH = `${Math.min(el.scrollHeight, maxHeight)}px`
      if (nextH !== state.lastHeight) {
        el.style.height = nextH
        state.lastHeight = nextH
      }
    }
    return
  }

  // Fast path for tall scrollable drafts that still overflow `maxHeight` at unchanged width & cap:
  // height MUST remain `maxHeight` without forcing a temporary `'auto'` reflow.
  if (!widthChanged && !maxHeightChanged && state.lastHeight === `${maxHeight}px` && el.scrollHeight > maxHeight + 1) {
    return
  }

  // Shrink-check path (Backspace / Delete / IME commit / paste-over-selection / undo / width resize):
  // lock the composer container height so the temporary `'auto'` reflow never changes `.chat-scroll.clientHeight`.
  const savedScrollTop = el.scrollTop
  const prevLockMinH = lockEl ? lockEl.style.minHeight : ''
  let locked = false
  if (lockEl) {
    const rectH = lockEl.getBoundingClientRect().height
    if (rectH > 0) {
      lockEl.style.minHeight = `${rectH}px`
      locked = true
    }
  }
  try {
    el.style.height = 'auto'
    if (el.scrollHeight <= el.clientHeight + 1) {
      el.style.height = ''
      state.lastHeight = ''
    } else {
      const nextH = `${Math.min(el.scrollHeight, maxHeight)}px`
      el.style.height = nextH
      state.lastHeight = nextH
    }
    if (savedScrollTop > 0) el.scrollTop = savedScrollTop
  } finally {
    if (locked && lockEl) {
      lockEl.style.minHeight = prevLockMinH
    }
  }
}

export interface ComposerDraftHandle {
  read: () => Draft
  replace: (next: Draft) => void
}

export function Composer({ name, agentLabel, cli, engineId, sessionId, liveUpload, draft, onDraft, onDraftTextFlush, liveDraftRef, prefs, onPrefs, busy, monitoring = false, canSteer = false, canCompact, disabled, disabledReason, notes, onSend, onStop, onCommand, usage, attachDisabled, runtime, workspace, footerControls, permissionControl, catalog, catalogNote, onConfigure, allowNew = true, quote, rewindEdit, commands, modes, planMode, modeId, permissionTier, permissionEngine, supportsPlan, includeDocsSkills, onTogglePlan, onExecuteCommand, hidePhoneOptions = false, openOptionsSeq = 0, botMinimal = false, botMinimalHint, botPlusMenu, mentionAgents, mentionSessions, mentionProjects, sentHistory }: {
  name: string; agentLabel?: string; cli: boolean; engineId?: string; sessionId?: string; liveUpload?: boolean; draft: Draft; onDraft: (d: Draft) => void
  /** Optional atomic text-only flush callback so debounced typing never clobbers concurrently added reviewComments/quoteRefs. */
  onDraftTextFlush?: (text: string, references?: MessageMentionRef[]) => void
  /** Optional imperative handle to read live (unflushed) draft text or atomically replace draft without debounce races. */
  liveDraftRef?: MutableRefObject<ComposerDraftHandle | null>
  prefs: SessionPrefs; onPrefs: (p: Partial<SessionPrefs>) => void
  busy: boolean; monitoring?: boolean; canSteer?: boolean; canCompact?: boolean; disabled: boolean; disabledReason?: string; notes: string[]
  onSend: (text: string, attachments: UserAttachment[], when?: 'now' | 'after_turn' | 'interrupt', opts?: { mode?: 'interrupt' | 'queue'; stopAndSend?: boolean; references?: MessageMentionRef[]; reviewComments?: MessageReviewComment[]; quoteRefs?: MessageQuoteRef[] }) => void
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
  quote?: { text: string; id?: string; kind?: 'message' | 'acceptance_rework'; label?: string; onClear: () => void }
  /** Active in-place rewind & edit mode for the latest sent user message. */
  rewindEdit?: { busy?: boolean; submitting?: boolean; onCancel: () => void }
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
  onExecuteCommand?: (command: string, args: string, attachments: UserAttachment[], rawText?: string) => void | Promise<void>
  /** Phone keeper chats hide the model/context/permission gear button from the input pill (still accessible via Keeper Profile Sheet). */
  hidePhoneOptions?: boolean
  /** Incrementing trigger from the Keeper Profile Sheet to open the low-frequency session options sheet on demand. */
  openOptionsSeq?: number
  /** Desktop minimal Bot composer: hides low-level CLI controls (cwd, permission, plan, model/effort) while keeping attachments, voice, send, and a subtle status hint. */
  botMinimal?: boolean
  /** Optional subtle status hint displayed inside the desktop minimal Bot composer. */
  botMinimalHint?: string
  /** Optional Bot "+" menu (Attachments + MCP) replacing the direct attachment picker on the bottom-left "+" button. */
  botPlusMenu?: BotPlusMenuConfig
  /** Optional override lists for `@` mentions (e.g. visible agents, full cross-project sessions, and project directory metadata). */
  mentionAgents?: readonly Agent[]
  mentionSessions?: readonly Session[]
  mentionProjects?: readonly ProjectView[]
  /** Chronological (oldest -> newest) user-sent message texts for ArrowUp / ArrowDown history browsing. */
  sentHistory?: readonly string[]
}) {
  const t = useT()
  const { toast, agents: storeAgents, sessions: storeSessions, lang } = useStore()
  const reviewCtx = useReviewAnnotationContext()
  const agents = mentionAgents ?? storeAgents
  const sessions = mentionSessions ?? storeSessions
  const { voiceInput } = usePrefs()
  const [voicePhase, setVoicePhase] = useState<VoicePhase>('idle')
  const [voiceInterim, setVoiceInterim] = useState('')
  const [voiceMessage, setVoiceMessage] = useState('')
  const [voiceTone, setVoiceTone] = useState<'error' | 'warn' | 'info'>('info')
  const [voicePending, setVoicePending] = useState('')
  const [voiceRetryable, setVoiceRetryable] = useState(false)
  const [voiceStartedAt, setVoiceStartedAt] = useState<number | null>(null)
  const [voiceCtrl, setVoiceCtrl] = useState<VoiceSessionController | undefined>(undefined)
  const [voicePrepareProgress, setVoicePrepareProgress] = useState<VoicePrepareProgress | null>(null)
  const [voicePrepareAction, setVoicePrepareAction] = useState<{ readonly target: 'electron' | 'hub'; readonly modelSizeMb?: number } | null>(null)
  const [voiceOpenSettings, setVoiceOpenSettings] = useState(false)
  const voiceCtrlRef = useRef<VoiceSessionController | null>(null)
  const voicePrepareCtrlRef = useRef<VoicePrepareController | null>(null)
  const voiceGenRef = useRef(0)
  const voiceSpanRef = useRef<VoiceInsertionSpan>({ baseText: '', start: 0, end: 0 })
  const voicePhaseRef = useRef<VoicePhase>('idle')
  voicePhaseRef.current = voicePhase
  const [mentionIdx, setMentionIdx] = useState(0)
  const [mentionCaret, setMentionCaret] = useState<number | undefined>(undefined)
  const [expandMentionAgents, setExpandMentionAgents] = useState(false)
  const [dismissedMentionKey, setDismissedMentionKey] = useState<string | null>(null)
  const ta = useRef<HTMLTextAreaElement>(null)
  const imeRef = useRef<ImeGuard>(createImeGuard())
  const file = useRef<HTMLInputElement>(null)
  const composerRef = useRef<HTMLDivElement>(null)
  const slashListRef = useRef<HTMLUListElement>(null)
  const mentionListRef = useRef<HTMLUListElement>(null)
  const [drag, setDrag] = useState(false)
  const [slashIdx, setSlashIdx] = useState(0)
  const [confirmFull, setConfirmFull] = useState(false)
  const phone = useBreakpoint() === 'phone'
  const coarseTouchOnly = useMedia('(hover: none) and (pointer: coarse)')
  const nativeMobile = nativePlatform() === 'ios' || nativePlatform() === 'android'
  const newlineOnEnter = shouldEnterInsertNewline({ phoneBreakpoint: phone, nativeMobile, coarseTouchOnly })
  const [optsOpen, setOptsOpen] = useState(false)
  const [phoneModeOpen, setPhoneModeOpen] = useState(false)
  const lastOpenOptionsSeqRef = useRef(openOptionsSeq)
  useEffect(() => {
    if (openOptionsSeq > lastOpenOptionsSeqRef.current) {
      lastOpenOptionsSeqRef.current = openOptionsSeq
      setOptsOpen(true)
    }
  }, [openOptionsSeq])
  useEffect(() => {
    if ((disabled || !phone) && phoneModeOpen) setPhoneModeOpen(false)
  }, [disabled, phone, phoneModeOpen])
  const { attachments } = draft
  const propRefs = draft.references ?? EMPTY_MENTION_REFS
  const sessionKey = sessionId ?? '__draft__'
  const [localText, setLocalText] = useState(draft.text)
  const [localRefs, setLocalRefs] = useState<MessageMentionRef[]>(propRefs)
  const prevPropTextRef = useRef(draft.text)
  const prevPropRefsRef = useRef(propRefs)
  const pendingFlushedTextsRef = useRef<string[]>([])
  const pendingFlushedRefsRef = useRef<string[]>([])
  const prevSessionKeyRef = useRef(sessionKey)
  const draftFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const dirtyTextRef = useRef(false)
  const onDraftRef = useRef(onDraft)
  onDraftRef.current = onDraft
  const sessionIdRef = useRef(sessionId)
  sessionIdRef.current = sessionId
  const savedHistoryDraftRefsRef = useRef<MessageMentionRef[]>(EMPTY_MENTION_REFS)
  const sessionDraftsRef = useRef(new Map<string, { draft: Draft; onDraft: (d: Draft) => void }>())

  const cancelPendingDraftFlush = () => {
    if (draftFlushTimerRef.current !== null) {
      clearTimeout(draftFlushTimerRef.current)
      draftFlushTimerRef.current = null
    }
  }

  // Keep localText isolated during typing so every keystroke doesn't re-render the entire ChatPage / Transcript / Sidebar.
  // Flush any dirty text for the previous session immediately on session switch, and accept genuine external draft resets/prefills
  // WITHOUT ever rolling back active typing/IME when a stale parent prop re-renders before a local flush commits.
  const sessionChanged = prevSessionKeyRef.current !== sessionKey
  const reconciled = reconcileComposerDraft({
    sessionChanged,
    propText: draft.text,
    prevPropText: prevPropTextRef.current,
    localText,
    pendingFlushed: pendingFlushedTextsRef.current,
  })
  let activeRefs = localRefs
  if (sessionChanged) {
    if (dirtyTextRef.current) {
      const prevSnap = sessionDraftsRef.current.get(prevSessionKeyRef.current)
      if (prevSnap) prevSnap.onDraft(prevSnap.draft)
      dirtyTextRef.current = false
    }
    cancelPendingDraftFlush()
    prevSessionKeyRef.current = sessionKey
    prevPropTextRef.current = reconciled.nextPrevPropText
    prevPropRefsRef.current = propRefs
    pendingFlushedTextsRef.current = reconciled.nextPendingFlushed
    pendingFlushedRefsRef.current = []
    if (localText !== reconciled.nextText) setLocalText(reconciled.nextText)
    if (localRefs !== propRefs) setLocalRefs(propRefs)
    activeRefs = propRefs
    if (mentionCaret !== undefined) setMentionCaret(undefined)
    if (expandMentionAgents) setExpandMentionAgents(false)
    if (dismissedMentionKey !== null) setDismissedMentionKey(null)
    savedHistoryDraftRefsRef.current = EMPTY_MENTION_REFS
  } else {
    prevPropTextRef.current = reconciled.nextPrevPropText
    pendingFlushedTextsRef.current = reconciled.nextPendingFlushed
    if (reconciled.externalSync) {
      cancelPendingDraftFlush()
      dirtyTextRef.current = false
      savedHistoryDraftRefsRef.current = EMPTY_MENTION_REFS
      if (localText !== reconciled.nextText) setLocalText(reconciled.nextText)
      if (mentionCaret !== undefined) setMentionCaret(undefined)
    }
    if (propRefs !== prevPropRefsRef.current) {
      prevPropRefsRef.current = propRefs
      const fp = mentionRefsFingerprint(propRefs)
      const echoIdx = pendingFlushedRefsRef.current.indexOf(fp)
      if (echoIdx >= 0 && !reconciled.externalSync) {
        pendingFlushedRefsRef.current = pendingFlushedRefsRef.current.slice(echoIdx + 1)
      } else {
        pendingFlushedRefsRef.current = []
        if (localRefs !== propRefs) setLocalRefs(propRefs)
        activeRefs = propRefs
      }
    }
  }

  const text = reconciled.nextText
  const references = reconcileMentionReferences(text, activeRefs)
  const sessionRefs = useMemo(() => references.filter((r) => r.kind === 'session'), [references])
  const reviewComments = useMemo(() => normalizeReviewComments(draft.reviewComments), [draft.reviewComments])
  const quoteRefs = useMemo(() => normalizeQuoteRefs(draft.quoteRefs), [draft.quoteRefs])
  const draftRef = useRef<Draft>({
    text,
    attachments,
    ...(references.length ? { references } : {}),
    ...(reviewComments.length ? { reviewComments } : {}),
    ...(quoteRefs.length ? { quoteRefs } : {}),
  })
  draftRef.current = {
    text,
    attachments,
    ...(references.length ? { references } : {}),
    ...(reviewComments.length ? { reviewComments } : {}),
    ...(quoteRefs.length ? { quoteRefs } : {}),
  }
  sessionDraftsRef.current.set(sessionKey, { draft: draftRef.current, onDraft })
  const rawBlobs = useRef(new Map<string, { blob: Blob; kind: 'image' | 'file' | 'paste'; name: string; mediaType?: string; isFile?: File }>())
  const ownedBlobUrls = useRef(new Set<string>())
  const uploadControllers = useRef(new Map<string, AbortController>())
  const isLiveUpload = liveUpload ?? Boolean(runtime)
  const engine = engineId === PLATFORM_ENGINE.id ? PLATFORM_ENGINE : ENGINES.find((e) => e.id === engineId) ?? ENGINES[0]
  const recordPendingFlush = (val: string, replace = false) => {
    if (replace) {
      pendingFlushedTextsRef.current = [val]
      return
    }
    const list = pendingFlushedTextsRef.current
    list.push(val)
    if (list.length > 8) list.splice(0, list.length - 8)
  }
  const recordPendingRefFlush = (refs: readonly MessageMentionRef[] | undefined) => {
    const list = pendingFlushedRefsRef.current
    list.push(mentionRefsFingerprint(refs))
    if (list.length > 8) list.splice(0, list.length - 8)
  }
  const onDraftTextFlushRef = useRef(onDraftTextFlush)
  onDraftTextFlushRef.current = onDraftTextFlush
  const flushDraftNow = () => {
    cancelPendingDraftFlush()
    if (!dirtyTextRef.current) return
    dirtyTextRef.current = false
    const snap = draftRef.current
    recordPendingFlush(snap.text, false)
    recordPendingRefFlush(snap.references)
    sessionDraftsRef.current.set(sessionKey, { draft: snap, onDraft: onDraftRef.current })
    if (onDraftTextFlushRef.current) {
      onDraftTextFlushRef.current(snap.text, snap.references)
    } else {
      onDraftRef.current(snap)
    }
  }
  const commitDraft = (nextDraft: Draft) => {
    cancelPendingDraftFlush()
    dirtyTextRef.current = false
    const nextRefs = reconcileMentionReferences(nextDraft.text, nextDraft.references)
    const nextReviewComments = normalizeReviewComments(nextDraft.reviewComments)
    const nextQuoteRefs = normalizeQuoteRefs(nextDraft.quoteRefs)
    const cleanDraft: Draft = {
      text: nextDraft.text,
      attachments: nextDraft.attachments,
      ...(nextRefs.length ? { references: nextRefs } : {}),
      ...(nextReviewComments.length ? { reviewComments: nextReviewComments } : {}),
      ...(nextQuoteRefs.length ? { quoteRefs: nextQuoteRefs } : {}),
    }
    draftRef.current = cleanDraft
    recordPendingFlush(cleanDraft.text, false)
    recordPendingRefFlush(cleanDraft.references)
    setLocalText(cleanDraft.text)
    setLocalRefs(nextRefs.length ? nextRefs : EMPTY_MENTION_REFS)
    sessionDraftsRef.current.set(sessionKey, { draft: cleanDraft, onDraft: onDraftRef.current })
    onDraftRef.current(cleanDraft)
  }
  if (liveDraftRef) {
    liveDraftRef.current = {
      read: () => draftRef.current,
      replace: (next) => { commitDraft(next) },
    }
  }
  useEffect(() => () => {
    if (liveDraftRef) liveDraftRef.current = null
  }, [liveDraftRef])
  const setTextLocal = (nextText: string, nextCaret?: number) => {
    setMentionCaret(nextCaret)
    const prevRefs = draftRef.current.references ?? EMPTY_MENTION_REFS
    const nextRefs = reconcileMentionReferences(nextText, prevRefs)
    if (nextRefs !== prevRefs) {
      commitDraft({ ...draftRef.current, text: nextText, references: nextRefs })
      return
    }
    const nextDraft: Draft = { ...draftRef.current, text: nextText }
    draftRef.current = nextDraft
    dirtyTextRef.current = true
    setLocalText(nextText)
    sessionDraftsRef.current.set(sessionKey, { draft: nextDraft, onDraft: onDraftRef.current })
    cancelPendingDraftFlush()
    draftFlushTimerRef.current = setTimeout(flushDraftNow, 300)
  }
  const set = (p: Partial<Draft>) => commitDraft({ ...draftRef.current, ...p })
  const history = useComposerHistory({
    sessionKey,
    externalHistory: sentHistory,
    value: text,
    textareaRef: ta,
    imeGuard: imeRef.current,
    onApplyText: (nextText, meta) => {
      if (meta.enteringHistory) {
        savedHistoryDraftRefsRef.current = draftRef.current.references ?? EMPTY_MENTION_REFS
      }
      if (meta.exitingToDraft) {
        const restoredRefs = savedHistoryDraftRefsRef.current
        savedHistoryDraftRefsRef.current = EMPTY_MENTION_REFS
        if (restoredRefs.length > 0) {
          setMentionCaret(meta.caret)
          commitDraft({ ...draftRef.current, text: nextText, references: restoredRefs })
          return
        }
      }
      setTextLocal(nextText, meta.caret)
    },
  })
  const markUserEdited = () => {
    savedHistoryDraftRefsRef.current = EMPTY_MENTION_REFS
    history.onUserEdit()
  }
  useEffect(() => {
    if (reconciled.externalSync && !sessionChanged) {
      history.resetBrowse()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reconciled.externalSync, sessionChanged, draft.text])
  useEffect(() => {
    const onPageHide = () => flushDraftNow()
    window.addEventListener('pagehide', onPageHide)
    return () => {
      window.removeEventListener('pagehide', onPageHide)
      flushDraftNow()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionKey])
  const planActive = runtime ? (planMode !== undefined ? planMode : modeId === 'plan') : prefs.plan
  const showPlanControl = runtime ? Boolean(supportsPlan || planActive) : cli
  const attachUnavailable = disabled || !!attachDisabled
  const attachReason = attachDisabled || (disabled ? t('cx.att.unavailableOffline') : undefined)

  const fitStateRef = useRef<TextareaFitState>({ lastHeight: '', prevTextLen: text.length, prevValue: text })
  const fit = () => {
    const el = ta.current
    if (!el) return
    const lockEl = composerRef.current ?? el.parentElement
    fitTextareaWithoutLayoutCollapse(el, lockEl, fitStateRef.current, phone ? 132 : 152)
  }
  const fitRef = useRef(fit)
  fitRef.current = fit
  useLayoutEffect(fit, [text])
  useLayoutEffect(() => { fit() }, [phone, sessionKey]) // eslint-disable-line react-hooks/exhaustive-deps
  // Re-fit textarea when its horizontal width changes (window resize, Inspector/sidebar drag, browser zoom,
  // orientation change, or hidden -> visible tab return) without looping on vertical height changes.
  useEffect(() => {
    const el = ta.current
    if (!el || typeof ResizeObserver === 'undefined') return
    let lastW = el.clientWidth
    const ro = new ResizeObserver(() => {
      const cur = ta.current
      if (!cur) return
      const w = cur.clientWidth
      if (w <= 0) { lastW = 0; return }
      if (Math.abs(w - lastW) > 0.5) {
        lastW = w
        fitRef.current()
      }
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [phone])
  // Selecting “reply” puts the caret straight back in the composer; Backspace can then drop the quote immediately.
  useEffect(() => { if (quote) ta.current?.focus() }, [quote?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  const allowCompact = canCompact ?? !runtime
  const isAcceptanceRework = quote?.kind === 'acceptance_rework'
  const slash = useMemo<Entry[]>(() => {
    if (isAcceptanceRework || history.isFreshNav) return []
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
  }, [isAcceptanceRework, history.isFreshNav, text, runtime, cli, commands, includeDocsSkills, lang, allowCompact, allowNew, showPlanControl, engine, planActive, prefs.plan, prefs.permission]) // eslint-disable-line react-hooks/exhaustive-deps

  // @ menu: grouped agents & ALL non-archived sessions (filtered before slicing, independent quotas, structured sessionId refs).
  const untitledSessionLabel = t('chat.new.untitled')
  const rawMention = useMemo(() => (history.isFreshNav ? null : buildMentionMenu({
    text,
    caret: mentionCaret,
    agents,
    sessions,
    projects: mentionProjects,
    untitledLabel: untitledSessionLabel,
    currentSessionId: sessionId,
    expandAgents: expandMentionAgents,
  })), [history.isFreshNav, text, mentionCaret, agents, sessions, mentionProjects, untitledSessionLabel, sessionId, expandMentionAgents])
  const mentionKey = rawMention ? `${rawMention.start}:${rawMention.query}` : null
  const mention = rawMention && mentionKey !== dismissedMentionKey ? rawMention : null
  const activeMentionIdx = mention ? Math.min(mentionIdx, Math.max(0, mention.items.length - 1)) : 0
  useEffect(() => {
    setMentionIdx(0)
  }, [mention?.query, mention?.items.length])
  useEffect(() => {
    if (!rawMention) {
      if (expandMentionAgents) setExpandMentionAgents(false)
      if (dismissedMentionKey !== null) setDismissedMentionKey(null)
    } else if (dismissedMentionKey !== null && mentionKey !== dismissedMentionKey) {
      setDismissedMentionKey(null)
    }
  }, [rawMention, mentionKey, expandMentionAgents, dismissedMentionKey])
  useEffect(() => {
    const list = mentionListRef.current
    const el = list?.querySelector<HTMLElement>('li[aria-selected="true"]') ?? null
    scrollOptionIntoView(list, el)
  }, [activeMentionIdx, mention?.items.length])
  const pickMention = (candidate: MentionCandidate) => {
    if (!mention) return
    markUserEdited()
    const res = applyMentionPick(draftRef.current.text, mention, candidate, draftRef.current.references)
    setDismissedMentionKey(null)
    setExpandMentionAgents(false)
    setMentionCaret(res.caret)
    commitDraft({ ...draftRef.current, text: res.text, references: res.references })
    requestAnimationFrame(() => {
      const el = ta.current
      if (!el) return
      el.focus()
      try { el.setSelectionRange(res.caret, res.caret) } catch { /* ignore */ }
    })
  }
  const removeMentionRef = (target: MessageMentionRef) => {
    markUserEdited()
    const res = removeMentionReference(draftRef.current.text, draftRef.current.references, target)
    setMentionCaret(undefined)
    commitDraft({ ...draftRef.current, text: res.text, references: res.references })
    ta.current?.focus()
  }

  const captureVoiceSpan = (): VoiceInsertionSpan => {
    const curText = draftRef.current.text
    const el = ta.current
    if (el && typeof document !== 'undefined' && document.activeElement === el) {
      const start = typeof el.selectionStart === 'number' ? el.selectionStart : curText.length
      const end = typeof el.selectionEnd === 'number' ? el.selectionEnd : start
      return { baseText: curText, start, end }
    }
    return { baseText: curText, start: curText.length, end: curText.length }
  }

  const resetVoiceUi = () => {
    voicePhaseRef.current = 'idle'
    setVoicePhase('idle')
    setVoiceInterim('')
    setVoiceMessage('')
    setVoicePending('')
    setVoiceRetryable(false)
    setVoiceStartedAt(null)
    setVoiceCtrl(undefined)
    setVoicePrepareProgress(null)
    setVoicePrepareAction(null)
    setVoiceOpenSettings(false)
  }

  const cancelVoice = () => {
    voiceGenRef.current += 1
    const prep = voicePrepareCtrlRef.current
    voicePrepareCtrlRef.current = null
    prep?.cancel()
    const ctrl = voiceCtrlRef.current
    voiceCtrlRef.current = null
    ctrl?.cancel()
    resetVoiceUi()
  }

  const stopVoice = () => {
    const ctrl = voiceCtrlRef.current
    if (!ctrl) { resetVoiceUi(); return }
    ctrl.stop()
  }

  const applyVoiceText = (transcript: string, span: VoiceInsertionSpan, forceInsert = false) => {
    const res = insertVoiceTranscript(draftRef.current.text, span, transcript, forceInsert)
    if (res.ok) {
      markUserEdited()
      set({ text: res.text })
      resetVoiceUi()
      requestAnimationFrame(() => {
        const el = ta.current
        if (!el) return
        el.focus()
        try { el.setSelectionRange(res.caret, res.caret) } catch { /* ignore */ }
        fit()
      })
      return
    }
    if (res.pending) {
      voicePhaseRef.current = 'feedback'
      setVoicePending(res.pending)
      setVoiceMessage(t('cx.voice.conflict'))
      setVoiceTone('info')
      setVoiceRetryable(false)
      setVoicePrepareProgress(null)
      setVoicePrepareAction(null)
      setVoicePhase('feedback')
      setVoiceStartedAt(null)
      setVoiceCtrl(undefined)
      return
    }
    voicePhaseRef.current = 'feedback'
    setVoicePending('')
    setVoiceMessage(t('cx.voice.err.silent'))
    setVoiceTone('warn')
    setVoiceRetryable(true)
    setVoicePrepareProgress(null)
    setVoicePrepareAction(null)
    setVoicePhase('feedback')
    setVoiceStartedAt(null)
    setVoiceCtrl(undefined)
  }

  const openVoiceSettings = () => {
    cancelVoice()
    if (typeof window !== 'undefined') {
      window.location.hash = '#/settings/voice'
    }
  }

  const showVoiceFailure = (failure: VoiceFailure) => {
    voiceCtrlRef.current = null
    voicePrepareCtrlRef.current = null
    voicePhaseRef.current = 'feedback'
    setVoiceCtrl(undefined)
    setVoiceStartedAt(null)
    setVoiceInterim('')
    setVoicePending('')
    setVoicePrepareProgress(null)
    if (failure.kind === 'disabled') {
      setVoiceRetryable(false)
      setVoiceTone('info')
      setVoicePrepareAction(null)
      setVoiceOpenSettings(true)
      setVoiceMessage(t('cx.voice.err.disabled'))
      setVoicePhase('feedback')
      return
    }
    if (failure.kind === 'model_unprepared' && failure.prepareTarget) {
      setVoiceRetryable(false)
      setVoiceTone('info')
      setVoiceOpenSettings(true)
      const allowQuickPrepare = failure.autoPromptDownload !== false && voiceInput.autoPromptDownload
      setVoicePrepareAction(allowQuickPrepare ? { target: failure.prepareTarget, modelSizeMb: failure.modelSizeMb } : null)
      setVoiceMessage(
        t(
          failure.prepareTarget === 'hub' ? 'cx.voice.err.hubModelUnprepared' : 'cx.voice.err.modelUnprepared',
          { mb: failure.modelSizeMb ?? 241 },
        ),
      )
      setVoicePhase('feedback')
      return
    }
    setVoicePrepareAction(null)
    setVoiceOpenSettings(failure.kind === 'on_device_unavailable' || failure.kind === 'device_missing')
    setVoiceRetryable(failure.retryable)
    setVoiceTone(failure.kind === 'silent' ? 'warn' : 'error')
    setVoiceMessage(t(voiceFailureKey(failure.kind)))
    setVoicePhase('feedback')
  }

  const startVoice = () => {
    if (disabled) return
    const run = ++voiceGenRef.current
    voicePrepareCtrlRef.current?.cancel()
    voicePrepareCtrlRef.current = null
    voiceCtrlRef.current?.cancel()
    voiceCtrlRef.current = null
    voiceSpanRef.current = captureVoiceSpan()
    setVoiceInterim('')
    setVoiceMessage('')
    setVoicePending('')
    setVoiceRetryable(false)
    setVoiceStartedAt(null)
    setVoicePrepareProgress(null)
    setVoicePrepareAction(null)
    setVoiceOpenSettings(false)
    let syncSettled = false
    const ctrl = startVoiceSession({
      lang: lang === 'en' ? 'en' : 'zh',
      mobile: phone,
      enabled: voiceInput.enabled,
      service: voiceInput.service,
      speechLanguage: voiceInput.language,
      inputDeviceId: voiceInput.inputDeviceId,
      strictLocalOnly: true,
      callbacks: {
        onPhase: (next) => {
          if (run !== voiceGenRef.current) return
          voicePhaseRef.current = next
          setVoicePhase(next)
          if (next === 'recording') setVoiceStartedAt((prev) => prev ?? Date.now())
          else if (next !== 'transcribing') setVoiceStartedAt(null)
          if (next !== 'preparing') setVoicePrepareProgress(null)
        },
        onPrepareProgress: (prog) => {
          if (run !== voiceGenRef.current) return
          setVoicePrepareProgress(prog)
        },
        onInterim: (interim) => {
          if (run !== voiceGenRef.current) return
          setVoiceInterim(interim)
        },
        onComplete: (transcript) => {
          if (run !== voiceGenRef.current) return
          syncSettled = true
          voiceCtrlRef.current = null
          setVoiceCtrl(undefined)
          applyVoiceText(transcript, voiceSpanRef.current, false)
        },
        onFailure: (failure) => {
          if (run !== voiceGenRef.current) return
          syncSettled = true
          showVoiceFailure(failure)
        },
      },
    })
    if (run === voiceGenRef.current && !syncSettled) {
      voiceCtrlRef.current = ctrl
      setVoiceCtrl(ctrl)
    }
  }

  const startPrepareVoice = () => {
    const action = voicePrepareAction
    if (!action || disabled) return
    const run = ++voiceGenRef.current
    voicePrepareCtrlRef.current?.cancel()
    voicePrepareCtrlRef.current = null
    voiceCtrlRef.current?.cancel()
    voiceCtrlRef.current = null
    setVoiceCtrl(undefined)
    setVoicePrepareAction(null)
    setVoiceMessage('')
    setVoicePending('')
    setVoiceRetryable(false)
    setVoicePrepareProgress({ target: action.target, phase: 'checking' })
    voicePhaseRef.current = 'preparing'
    setVoicePhase('preparing')
    const prep = prepareVoiceModel({
      target: action.target,
      onProgress: (prog) => {
        if (run !== voiceGenRef.current) return
        setVoicePrepareProgress(prog)
      },
      onReady: () => {
        if (run !== voiceGenRef.current) return
        voicePrepareCtrlRef.current = null
        setVoicePrepareProgress(null)
        startVoice()
      },
      onFailure: (failure) => {
        if (run !== voiceGenRef.current) return
        voicePrepareCtrlRef.current = null
        showVoiceFailure(failure)
      },
    })
    if (run === voiceGenRef.current) {
      voicePrepareCtrlRef.current = prep
    }
  }

  const toggleVoice = () => {
    if (disabled) return
    if (voicePhase === 'recording') { stopVoice(); return }
    if (voicePhase === 'preparing' || voicePhase === 'requesting' || voicePhase === 'transcribing') { cancelVoice(); return }
    startVoice()
  }

  const insertPendingVoice = () => {
    if (!voicePending) { resetVoiceUi(); return }
    applyVoiceText(voicePending, captureVoiceSpan(), true)
  }

  // Cancel any active voice session on session switch or unmount so transcripts never leak across sessions.
  useEffect(() => () => {
    voiceGenRef.current += 1
    voicePrepareCtrlRef.current?.cancel()
    voicePrepareCtrlRef.current = null
    voiceCtrlRef.current?.cancel()
    voiceCtrlRef.current = null
  }, [sessionKey])
  useEffect(() => {
    resetVoiceUi()
  }, [sessionKey])
  // Release microphone immediately if the tab/app goes into the background while requesting/recording,
  // or when the user presses Escape.
  useEffect(() => {
    if (voicePhase === 'idle') return
    const onVisibility = () => {
      if (document.hidden && (voicePhaseRef.current === 'recording' || voicePhaseRef.current === 'requesting')) {
        cancelVoice()
      }
    }
    const onEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && voicePhaseRef.current !== 'idle') {
        e.preventDefault()
        cancelVoice()
      }
    }
    document.addEventListener('visibilitychange', onVisibility)
    document.addEventListener('keydown', onEscape)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      document.removeEventListener('keydown', onEscape)
    }
  }, [voicePhase]) // eslint-disable-line react-hooks/exhaustive-deps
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
      if (typeof URL.revokeObjectURL === 'function') {
        for (const u of ownedBlobUrls.current) {
          if (!isAttachmentBlobUrlCached(u)) URL.revokeObjectURL(u)
        }
      }
      ownedBlobUrls.current.clear()
    }
  }, [sessionId]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => setSlashIdx(0), [text])
  useEffect(() => {
    const list = slashListRef.current
    const el = list?.querySelector<HTMLElement>('li[aria-selected="true"]') ?? null
    scrollOptionIntoView(list, el)
  }, [slashIdx, slash.length])

  // Dynamically bound floating `/` & `@` popup max-height (and rare downward flip on cramped draft pages)
  // against the real enclosing chat container, top header bar, and mobile visualViewport / soft keyboard.
  const popupKind: 'slash' | 'mention' | null = slash.length > 0 ? 'slash' : mention ? 'mention' : null
  const [popupLayout, setPopupLayout] = useState<ComposerPopupLayout | null>(null)
  useLayoutEffect(() => {
    if (!popupKind) {
      setPopupLayout((cur) => (cur === null ? cur : null))
      return
    }
    const measure = () => {
      const el = composerRef.current
      if (!el || typeof window === 'undefined') return
      const rect = el.getBoundingClientRect()
      if (rect.width <= 0 && rect.height <= 0) return
      const pane = el.closest('.chat-conv, .chat-draft') as HTMLElement | null
      const shell = el.closest('.ph-push, .ph-direct-shell') as HTMLElement | null
      const paneRect = pane?.getBoundingClientRect() ?? null
      const shellRect = shell?.getBoundingClientRect() ?? null
      const paneHeader = pane?.querySelector(':scope > .chat-ctx-bar') as HTMLElement | null
      const shellHeader = shell?.querySelector(':scope > .ph-conv-bar, :scope > .ph-direct-head') as HTMLElement | null
      const headerBottom = Math.max(
        paneHeader ? paneHeader.getBoundingClientRect().bottom : 0,
        shellHeader ? shellHeader.getBoundingClientRect().bottom : 0,
      )
      const vv = window.visualViewport
      const vvTop = vv ? vv.offsetTop : 0
      const vvBottom = vv ? (vv.offsetTop + vv.height) : window.innerHeight
      const ceilingTop = Math.max(
        vvTop,
        paneRect ? paneRect.top : 0,
        shellRect ? shellRect.top : 0,
        headerBottom,
      ) + 8
      const floorBottom = Math.min(
        vvBottom,
        paneRect ? paneRect.bottom : vvBottom,
        shellRect ? shellRect.bottom : vvBottom,
      ) - 8
      const desiredMaxHeight = popupKind === 'mention' ? (phone ? 300 : 336) : (phone ? 260 : 296)
      const next = computeComposerPopupLayout({
        composerTop: rect.top,
        composerBottom: rect.bottom,
        ceilingTop,
        floorBottom,
        desiredMaxHeight,
      })
      setPopupLayout((cur) => (cur && cur.placement === next.placement && cur.maxHeight === next.maxHeight ? cur : next))
    }
    measure()
    const el = composerRef.current
    const container = el?.closest('.chat-conv, .chat-draft, .ph-push, .ph-direct-shell') as HTMLElement | null
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null
    if (ro && el) ro.observe(el)
    if (ro && container && container !== el) ro.observe(container)
    window.addEventListener('resize', measure)
    const vv = window.visualViewport
    vv?.addEventListener('resize', measure)
    vv?.addEventListener('scroll', measure)
    return () => {
      ro?.disconnect()
      window.removeEventListener('resize', measure)
      vv?.removeEventListener('resize', measure)
      vv?.removeEventListener('scroll', measure)
    }
  }, [popupKind, phone, text, attachments.length, reviewComments.length, quoteRefs.length, notes.length, voicePhase])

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
        const compressed = await compressImageIfNeeded(entry.isFile, { rasterizeSvg: true })
        if (ac.signal.aborted || sessionIdRef.current !== runSessionId) return
        blob = compressed.blob
        mediaType = compressed.mediaType
        uploadName = compressed.name
        if (blob.size > MAX_LIVE_IMAGE) {
          throw new ApiError('E_PAYLOAD_TOO_LARGE', 'image exceeds limit', 413, {
            maxBytes: MAX_LIVE_IMAGE,
            sizeBytes: blob.size,
            fileName: uploadName,
            reason: 'exceeds_max_bytes',
          })
        }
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
        const limit = isImg ? MAX_PRECOMPRESS_IMAGE : MAX_LIVE_FILE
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
      if (!isAttachmentBlobUrlCached(att.preview)) URL.revokeObjectURL(att.preview)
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
  const [dropPaneEl, setDropPaneEl] = useState<HTMLElement | null>(null)
  // Allow dropping images/files anywhere over the active conversation or draft pane (not just the compact input strip).
  useEffect(() => {
    const pane = composerRef.current?.closest('.chat-conv, .chat-draft') as HTMLElement | null
    setDropPaneEl(pane)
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

  const handleUpdateReviewComment = (id: string, nextComment: string) => {
    if (reviewCtx) { reviewCtx.updateReviewComment(id, nextComment); return }
    const cur = draftRef.current
    const next = normalizeReviewComments(cur.reviewComments).map((c) => (c.id === id ? { ...c, comment: nextComment } : c))
    commitDraft({ ...cur, reviewComments: next.length ? next : undefined })
  }
  const handleDeleteReviewComment = (id: string) => {
    if (reviewCtx) { reviewCtx.removeReviewComment(id); return }
    const cur = draftRef.current
    const next = normalizeReviewComments(cur.reviewComments).filter((c) => c.id !== id)
    commitDraft({ ...cur, reviewComments: next.length ? next : undefined })
  }
  const handleRemoveQuoteRef = (id: string) => {
    if (reviewCtx) { reviewCtx.removeQuoteRef(id); return }
    const cur = draftRef.current
    const next = normalizeQuoteRefs(cur.quoteRefs).filter((q) => q.id !== id)
    commitDraft({ ...cur, quoteRefs: next.length ? next : undefined })
  }

  const run = (e: Entry) => { e.run() }
  const isLiteralCompact = (s: string) => /^\/compact$/i.test(s.trim())
  const hasUploading = attachments.some((a) => a.status === 'uploading')
  const hasUploadError = attachments.some((a) => a.status === 'error')
  const hasUnreadyAttachment = isLiveUpload && attachments.some((a) => !a.ref)

  const isRewindEdit = Boolean(rewindEdit)
  const rewindSubmitting = Boolean(rewindEdit?.submitting)
  useEffect(() => {
    if (!isRewindEdit) return
    const el = ta.current
    if (!el) return
    el.focus()
    const end = el.value.length
    try { el.setSelectionRange(end, end) } catch { /* ignore unsupported inputs */ }
  }, [isRewindEdit])

  const submit = (when?: 'now' | 'after_turn' | 'interrupt') => {
    if (rewindSubmitting) return
    const v = text.trim()
    if (isAcceptanceRework && !v) {
      toast(t('wb.chatAcc.reworkQuoteEmpty'), { tone: 'danger' })
      return
    }
    if (!isAcceptanceRework && !isRewindEdit && isLiteralCompact(v) && !disabled) {
      if (!allowCompact) {
        toast(t(busy ? 'cx.compact.busyUnavailable' : 'cx.compact.unavailable'), { tone: 'danger' })
        return
      }
      set({ text: '' })
      if (runtime && onExecuteCommand) void onExecuteCommand('compact', '', [])
      else onCommand('compact')
      return
    }
    if (!isAcceptanceRework && !isRewindEdit && slash.length && !disabled) {
      const chosen = slash[slashIdx] ?? slash[0]!
      if (!(chosen.isSkill && v.slice(1).toLowerCase() === chosen.key.toLowerCase())) {
        run(chosen)
        return
      }
    }
    if (!isAcceptanceRework && !isRewindEdit && v.startsWith('/') && !disabled) {
      const inv = parseSlashInvocation(v)
      if (inv) {
        const lower = inv.command.toLowerCase()
        const matched = findMatchingSlashCommand(commands, inv.command)
        const isSkillCmd = matched?.source === 'skill' || ((includeDocsSkills ?? !runtime) && SKILLS.some((s) => s.id === lower))
        const isBuiltinCmd = lower === 'stop' || (lower === 'new' && allowNew) || lower === 'compact' || lower === 'plan'
        if (lower === 'stop') { set({ text: '' }); onCommand('stop'); return }
        if (lower === 'new' && allowNew) { set({ text: '' }); onCommand('new'); return }
        if (isCompactSlashCommand(inv.command, matched)) {
          if (!allowCompact) {
            toast(t(busy ? 'cx.compact.busyUnavailable' : 'cx.compact.unavailable'), { tone: 'danger' })
            return
          }
          set({ text: '' })
          if (runtime && onExecuteCommand) void onExecuteCommand(matched?.name.replace(/^\/+/, '') ?? inv.command, inv.args, [], v)
          else onCommand('compact')
          return
        }
        // Unrecognized multi-line prompts (e.g. a pasted single-segment path `/tmp\n...`) or unrecognized
        // `/word` messages carrying attachments are sent as normal user messages instead of slash commands.
        const treatAsPlainMessage = !matched && !isBuiltinCmd && (/[\r\n]/.test(v) || attachments.length > 0 || reviewComments.length > 0 || quoteRefs.length > 0)
        if (!isSkillCmd && !treatAsPlainMessage) {
          if (onExecuteCommand) {
            const canAttach = matched?.acceptsAttachments === true && attachments.length > 0
            if (canAttach && (hasUploading || hasUploadError || hasUnreadyAttachment)) return
            const passed = canAttach ? attachments : []
            if (canAttach) {
              releaseSentAttachments(passed)
              commitDraft({
                text: '',
                attachments: [],
                ...(reviewComments.length ? { reviewComments } : {}),
                ...(quoteRefs.length ? { quoteRefs } : {}),
              })
            } else {
              set({ text: '' })
            }
            void onExecuteCommand(matched?.name.replace(/^\/+/, '') ?? inv.command, inv.args, passed, v)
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
    const sentReviewComments = normalizeReviewComments(draftRef.current.reviewComments)
    const sentQuoteRefs = normalizeQuoteRefs(draftRef.current.quoteRefs)
    if (!v && !attachments.length && !sentReviewComments.length && !sentQuoteRefs.length) return
    if (disabled) {
      toast(disabledReason || notes[0] || t('live.conn.offline.hint'))
      return
    }
    if (hasUploading || hasUploadError || hasUnreadyAttachment) {
      toast(hasUploadError ? t('cx.att.uploadFailed') : t('common.loading'))
      return
    }
    if (!isRewindEdit) {
      releaseSentAttachments(attachments)
    }
    const sentRefs = reconcileMentionReferences(v, draftRef.current.references)
    savedHistoryDraftRefsRef.current = EMPTY_MENTION_REFS
    if (v) history.recordSent(v)
    else history.resetBrowse()
    const extraOpts = {
      ...(sentRefs.length ? { references: sentRefs } : {}),
      ...(sentReviewComments.length ? { reviewComments: sentReviewComments } : {}),
      ...(sentQuoteRefs.length ? { quoteRefs: sentQuoteRefs } : {}),
    }
    if (isRewindEdit) {
      onSend(v, attachments, 'now', Object.keys(extraOpts).length ? extraOpts : undefined)
      setMentionCaret(undefined)
      setExpandMentionAgents(false)
      setDismissedMentionKey(null)
      return
    }
    if (busy) {
      if (when === 'interrupt' && canSteer) {
        onSend(v, attachments, 'interrupt', { mode: 'interrupt', ...extraOpts })
      } else {
        onSend(v, attachments, 'after_turn', { mode: 'queue', ...extraOpts })
      }
    } else {
      onSend(v, attachments, when, Object.keys(extraOpts).length ? extraOpts : undefined)
    }
    setMentionCaret(undefined)
    setExpandMentionAgents(false)
    setDismissedMentionKey(null)
    commitDraft({ text: '', attachments: [] })
  }
  const canSend = !disabled && !rewindSubmitting && !hasUploading && !hasUploadError && !hasUnreadyAttachment && (isAcceptanceRework ? !!text.trim() : (!!text.trim() || attachments.length > 0 || reviewComments.length > 0 || quoteRefs.length > 0))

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
  const effortLabel = (x: { id: string; name?: string }) => formatEffortLabel(x, t)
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
  const demoPlan = (
    <button
      type="button"
      className={cx('cx-toggle cx-plan-badge', prefs.plan && 'is-on is-active')}
      aria-pressed={prefs.plan}
      title={t('cx.pref.plan')}
      aria-label={t('cx.pref.plan')}
      onClick={() => onPrefs({ plan: !prefs.plan })}
    >
      <LayoutList size={13.5} strokeWidth={1.8} className="cx-plan-ic" aria-hidden />
      <span className="cx-plan-label">{t('cx.pref.plan')}</span>
    </button>
  )
  const planToggle = (
    <button
      type="button"
      className={cx('cx-toggle cx-plan-badge', planActive && 'is-on is-active')}
      aria-pressed={planActive}
      title={t('cx.pref.plan')}
      aria-label={t('cx.pref.plan')}
      data-plan-mode={planActive ? 'true' : undefined}
      disabled={disabled}
      onClick={() => {
        if (runtime) onTogglePlan?.(!planActive)
        else onPrefs({ plan: !prefs.plan })
      }}
    >
      <LayoutList size={13.5} strokeWidth={1.8} className="cx-plan-ic" aria-hidden />
      <span className="cx-plan-label">{t('cx.pref.plan')}</span>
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

  const popupStyle = popupLayout ? { maxHeight: `${popupLayout.maxHeight}px` } : undefined
  const popupBelow = popupLayout?.placement === 'below'
  const lists = (<>
      {notes.map((n) => <div key={n} className="chat-note" role="status">{n}</div>)}
      {slash.length > 0 && (
        <ul ref={slashListRef} className={cx('cx-slash', popupBelow && 'is-below')} style={popupStyle} role="listbox" aria-label={t('cx.cmd.label')}>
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
      {mention && !slash.length && (
        <ul ref={mentionListRef} className={cx('cx-slash cx-mention-list', popupBelow && 'is-below')} style={popupStyle} role="listbox" aria-label={t('cx.mention.label')}>
          {(() => {
            let flatIdx = 0
            return mention.groups.map((group) => (
              <li key={`grp:${group.kind}`} role="presentation">
                <div className="cx-mention-group-head" data-mention-group={group.kind}>
                  <span className="cx-mention-group-title">
                    <span>{t(`cx.mention.group.${group.kind}`)}</span>
                    <span className="cx-mention-group-count">
                      {group.truncated ? `${group.items.length}/${group.totalMatching}` : group.totalMatching}
                    </span>
                  </span>
                  {group.kind === 'agent' && group.truncated && mention.query === '' && (
                    <button
                      type="button"
                      className="cx-mention-expand-btn"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => setExpandMentionAgents(true)}
                    >
                      {t('cx.mention.showAll', { n: group.totalMatching })}
                    </button>
                  )}
                </div>
                <ul className="cx-mention-group-items" role="group" aria-label={t(`cx.mention.group.${group.kind}`)} style={{ listStyle: 'none', margin: 0, padding: 0 }}>
                  {group.items.map((m) => {
                    const idx = flatIdx++
                    const selected = idx === activeMentionIdx
                    const Icon = m.kind === 'agent' ? Bot : MessageSquare
                    return (
                      <li key={`${m.kind}:${m.id}`} role="option" aria-selected={selected} data-mention-kind={m.kind} data-mention-id={m.id}>
                        <button
                          type="button"
                          className={cx('cx-slash-item', selected && 'is-on')}
                          title={m.titleAttr}
                          onMouseMove={() => { if (activeMentionIdx !== idx) setMentionIdx(idx) }}
                          onMouseDown={(e) => { e.preventDefault(); pickMention(m) }}
                        >
                          <Icon size={14} strokeWidth={1.75} className="cx-slash-ic" aria-hidden />
                          <span className="cx-mention-title">{m.label}</span>
                          {m.subtitle ? <span className="cx-mention-meta">{m.subtitle}</span> : null}
                          {m.showShortId && m.shortId ? <span className="cx-mention-id">#{m.shortId}</span> : null}
                          {!m.subtitle && <span className="faint cx-slash-src">{t(`cx.mention.${m.kind}`)}</span>}
                        </button>
                      </li>
                    )
                  })}
                </ul>
              </li>
            ))
          })()}
        </ul>
      )}
  </>)
  const firstAttError = attachments.find((a) => a.status === 'error')
  const quoteAndFiles = (<>
        {rewindEdit && (
          <div className="cx-rewind-bar" role="status" data-testid="composer-rewind-bar">
            <div className="cx-rewind-bar-main">
              <span className="cx-rewind-bar-head">
                <RotateCcw size={13} strokeWidth={2} className="cx-rewind-bar-ic" aria-hidden />
                <span className="cx-rewind-bar-title">
                  {rewindEdit.submitting ? t('cx.rewind.submitting') : t('cx.rewind.title')}
                </span>
              </span>
              <span className="cx-rewind-bar-hint">
                {rewindEdit.busy ? t('cx.rewind.runningHint') : t('cx.rewind.fileHint')}
              </span>
            </div>
            <button
              type="button"
              className="cx-rewind-bar-cancel"
              data-testid="composer-rewind-cancel"
              disabled={rewindEdit.submitting}
              onClick={rewindEdit.onCancel}
              aria-label={t('cx.rewind.cancel')}
              title={t('cx.rewind.cancel')}
            >
              <span>{t('common.cancel')}</span>
              <X size={13} aria-hidden />
            </button>
          </div>
        )}
        {quote && (
          <div
            className={cx('cx-reply-quote', quote.kind === 'acceptance_rework' && 'is-rework-quote')}
            role="note"
            data-testid={quote.kind === 'acceptance_rework' ? 'composer-rework-quote' : 'composer-reply-quote'}
          >
            <div className="cx-reply-quote-main">
              {quote.kind === 'acceptance_rework' ? (
                <span className="cx-reply-quote-text is-rework">
                  {quote.label ?? t('wb.chatAcc.reworkQuoteLabel', { title: quote.text.replace(/\s+/g, ' ').trim().slice(0, 80) })}
                </span>
              ) : (
                <>
                  <span className="cx-reply-quote-label">{t('cx.reply.title')}</span>
                  <span className="cx-reply-quote-text">{quote.text.replace(/\s+/g, ' ').trim().slice(0, 180)}</span>
                </>
              )}
            </div>
            <button type="button" className="cx-reply-quote-x" onClick={quote.onClear} aria-label={t('cx.reply.cancel')} title={t('cx.reply.cancel')}><X size={14} aria-hidden /></button>
          </div>
        )}
        {sessionRefs.length > 0 && (
          <div className="cx-ref-row" role="list" aria-label={t('cx.mention.refsLabel')} data-testid="composer-mention-refs">
            {sessionRefs.map((ref) => {
              const meta = sessionRefChipMeta(ref, sessionRefs)
              return (
                <span key={`${ref.kind}:${ref.id}`} className="cx-ref-chip" role="listitem" title={meta.titleAttr} data-ref-session-id={ref.id}>
                  <MessageSquare size={12} strokeWidth={1.8} className="cx-ref-chip-ic" aria-hidden />
                  <span className="cx-ref-chip-title">@{meta.label}</span>
                  {meta.context && <span className="cx-ref-chip-ctx">{meta.context}</span>}
                  {meta.shortId && <span className="cx-ref-chip-id">#{meta.shortId}</span>}
                  <button
                    type="button"
                    aria-label={t('cx.mention.refRemove', { label: meta.label })}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => removeMentionRef(ref)}
                  >
                    <X size={11} aria-hidden />
                  </button>
                </span>
              )
            })}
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

  const input = (
<textarea ref={ta} className="chat-input" rows={1} value={text} enterKeyHint={newlineOnEnter ? 'enter' : 'send'} aria-label={t('chat.input.label', { name })} placeholder={isAcceptanceRework && quote ? t('wb.chatAcc.reworkQuotePlaceholder', { title: quote.text.replace(/\s+/g, ' ').trim().slice(0, 60) }) : t('chat.workspace.placeholder')}
          onChange={(e) => {
            markUserEdited()
            setTextLocal(e.target.value, typeof e.target.selectionStart === 'number' ? e.target.selectionStart : undefined)
          }}
          onMouseDown={() => history.onPointerInteract()}
          onSelect={(e) => {
            const pos = e.currentTarget.selectionStart
            if (typeof pos === 'number' && pos !== mentionCaret) setMentionCaret(pos)
          }}
          onClick={(e) => {
            const pos = e.currentTarget.selectionStart
            if (typeof pos === 'number' && pos !== mentionCaret) setMentionCaret(pos)
          }}
          onKeyUp={(e) => {
            const pos = e.currentTarget.selectionStart
            if (typeof pos === 'number' && pos !== mentionCaret) setMentionCaret(pos)
          }}
          onCompositionStart={(e) => imeRef.current.onCompositionStart(e.currentTarget)}
          onCompositionEnd={(e) => {
            imeRef.current.onCompositionEnd()
            const pos = typeof e.currentTarget.selectionStart === 'number' ? e.currentTarget.selectionStart : undefined
            if (e.currentTarget.value !== draftRef.current.text) {
              markUserEdited()
              setTextLocal(e.currentTarget.value, pos)
            } else if (pos !== undefined && pos !== mentionCaret) {
              setMentionCaret(pos)
            }
          }}
          onBlur={() => { imeRef.current.reset(); flushDraftNow() }}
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
            if (isImeEvent(e) || imeRef.current.shouldIgnore(e)) return
            if (slash.length) {
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setSlashIdx((i) => (i + (e.key === 'ArrowDown' ? 1 : slash.length - 1)) % slash.length); return }
              if (e.key === 'Tab') {
                e.preventDefault()
                const chosen = slash[slashIdx] ?? slash[0]!
                const completed = resolveSlashTabCompletion(chosen)
                set({ text: completed.text })
                ta.current?.focus()
                return
              }
            }
            if (mention && !slash.length) {
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault()
                const len = mention.items.length
                setMentionIdx((i) => {
                  const cur = Math.min(Math.max(0, i), len - 1)
                  return (cur + (e.key === 'ArrowDown' ? 1 : len - 1)) % len
                })
                return
              }
              if (
                (!newlineOnEnter && e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey)
                || (e.key === 'Tab' && !e.shiftKey)
              ) { e.preventDefault(); pickMention(mention.items[activeMentionIdx] ?? mention.items[0]!); return }
              if (e.key === 'Escape') { e.preventDefault(); if (mentionKey) setDismissedMentionKey(mentionKey); return }
            }
            if (history.onKeyDown(e, { popupOpen: slash.length > 0 || Boolean(mention) })) return
            if (e.key === 'Backspace' && quote && text === '' && e.currentTarget.selectionStart === 0 && e.currentTarget.selectionEnd === 0) { e.preventDefault(); quote.onClear(); return }
            if (e.key === 'Escape' && slash.length) { set({ text: '' }); return }
            if (e.key === 'Escape' && rewindEdit && !rewindEdit.submitting) { e.preventDefault(); rewindEdit.onCancel(); return }
            // CHAT-08: When running and agent supports steer, Alt+Enter (or Cmd/Ctrl+Enter in single-Enter mode) steers immediately.
            if (busy && canSteer && e.key === 'Enter' && !e.shiftKey && (e.altKey || (!newlineOnEnter && (e.metaKey || e.ctrlKey)))) {
              e.preventDefault()
              submit('interrupt')
              return
            }
            if (shouldSubmitOnEnterKey({
              key: e.key,
              shiftKey: e.shiftKey,
              ctrlKey: e.ctrlKey,
              metaKey: e.metaKey,
              altKey: e.altKey,
              isComposing: e.nativeEvent.isComposing,
              keyCode: e.keyCode,
              nativeEvent: e.nativeEvent,
              imeActive: isImeEvent(e) || imeRef.current.isActive(),
            }, newlineOnEnter, imeRef.current)) {
              e.preventDefault()
              submit()
            }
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

  const voiceBar = voicePhase !== 'idle' ? (
    <VoiceBar
      phase={voicePhase}
      controller={voiceCtrl}
      interimText={voiceInterim}
      feedbackMessage={voiceMessage}
      feedbackTone={voiceTone}
      pendingText={voicePending}
      retryable={voiceRetryable}
      startedAt={voiceStartedAt}
      compact={phone}
      prepareProgress={voicePrepareProgress}
      prepareAction={voicePrepareAction}
      showOpenSettings={voiceOpenSettings}
      onStop={stopVoice}
      onCancel={cancelVoice}
      onRetry={startVoice}
      onInsertPending={insertPendingVoice}
      onPrepare={startPrepareVoice}
      onOpenSettings={openVoiceSettings}
    />
  ) : null

  /* Phone (iOS/Android): clean 2-row card — full-width input on top, single crisp non-wrapping toolbar below (+, model pill, mode shield, mic, send/stop). */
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
    const phoneModeTone: ModeTone = modeView.hasModes
      ? modeToneOf(modeView.activeModeId)
      : planActive
        ? 'plan'
        : (runtime ? permissionTier : prefs.permission) === 'full'
          ? 'danger'
          : (runtime ? permissionTier : prefs.permission) === 'read'
            ? 'readonly'
            : 'default'
    const showPhoneModeBtn = !hidePhoneOptions && (
      modeView.hasModes
      || Boolean(runtime?.permission)
      || Boolean(permissionControl)
      || modeView.showStandalonePlanToggle
      || cli
    )
    const fmtPhoneTok = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1_000 ? `${Math.round(n / 1_000)}K` : String(n))
    const phoneModelLabel = modelName || (desktopUsage ? (desktopUsage.used > 0 ? `${desktopUsage.estimated ? '~' : ''}${fmtPhoneTok(desktopUsage.used)}` : fmtPhoneTok(desktopUsage.window)) : t('cx.ph.options'))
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
    const showPhoneStopOnly = (busy || monitoring) && !canSend && !hasUploading && !hasUploadError && !slash.length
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
        <div className={cx('ph-field chat-box', text && 'has-text', drag && 'cx-drop', voicePhase !== 'idle' && 'has-voice', hidePhoneOptions && 'is-calm', isRewindEdit && 'is-rewind-edit')}>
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
          {planActive && hidePhoneOptions && <span className="cx-plan-pill" data-plan-mode="true">{t('cx.pref.plan')}</span>}
          <ComposerReviewCommentsBar
            comments={reviewComments}
            openTick={reviewCtx?.popoverOpenTick ?? 0}
            onUpdate={handleUpdateReviewComment}
            onDelete={handleDeleteReviewComment}
            onJump={reviewCtx?.jumpToAnnotation}
          />
          <ComposerQuoteRefsTray
            quotes={quoteRefs}
            onRemove={handleRemoveQuoteRef}
            onJump={reviewCtx?.jumpToAnnotation}
            onJumpAgentReply={reviewCtx?.jumpToAgentReply}
          />
          {quoteAndFiles}
          {input}
          {voiceBar}
          <div className="ph-toolbar">
            {botPlusMenu ? (
              <ComposerPlusMenu
                config={botPlusMenu}
                phone
                attachUnavailable={attachUnavailable}
                attachReason={attachReason}
                onPickFiles={() => file.current?.click()}
                onAttachUnavailable={() => toast(attachReason ?? t('cx.att.unavailableOffline'), { tone: 'danger' })}
              />
            ) : (
              <button
                type="button"
                className="ph-tool-btn ph-attach-btn"
                aria-label={attachReason ? (attachReason + ' — ' + t('cx.att.add')) : t('cx.ph.attach')}
                title={attachReason || t('cx.att.addHint')}
                aria-disabled={attachUnavailable || undefined}
                onClick={() => {
                  if (attachUnavailable) { toast(attachReason ?? t('cx.att.unavailableOffline'), { tone: 'danger' }); return }
                  file.current?.click()
                }}
              >
                <Plus size={20} strokeWidth={1.9} aria-hidden />
              </button>
            )}
            {/* session settings (model · effort · mode · workspace): hidden in calm phone keeper chats, reachable via Keeper Profile sheet */}
            {!hidePhoneOptions && (
              <button
                type="button"
                className="ph-model-btn ph-opts-btn"
                onClick={() => setOptsOpen(true)}
                aria-label={t('cx.ph.options') + (summary ? ': ' + summary : '')}
                title={summary || undefined}
                disabled={disabled && !runtime}
              >
                <span className="ph-model-label">{phoneModelLabel}</span>
                <ChevronDown size={14} strokeWidth={1.9} className="ph-model-chev" aria-hidden />
              </button>
            )}
            <span className="grow" />
            {showPhoneModeBtn && (
              <button
                type="button"
                className={cx(
                  'ph-tool-btn ph-mode-btn',
                  phoneModeTone === 'plan' && 'is-plan',
                  phoneModeTone === 'danger' && 'is-danger',
                  phoneModeTone === 'readonly' && 'is-readonly',
                )}
                aria-label={`${t('cx.ph.mode')}: ${activeModeText || permName || t('cx.pref.mode')}`}
                title={activeModeText || permName || t('cx.pref.mode')}
                disabled={disabled && !runtime}
                onClick={() => {
                  if (modeView.hasModes) setPhoneModeOpen(true)
                  else setOptsOpen(true)
                }}
              >
                <ModeIcon tone={phoneModeTone} size={18} />
              </button>
            )}
            <button
              type="button"
              className={cx('ph-tool-btn ph-voice-btn', voicePhase === 'recording' && 'is-recording', (voicePhase === 'requesting' || voicePhase === 'preparing') && 'is-requesting')}
              aria-label={voicePhase === 'recording' ? t('cx.voice.stop') : (voiceInput.enabled ? t('cx.voice.start') : t('cx.voice.startDisabled'))}
              title={voicePhase === 'recording' ? t('cx.voice.stop') : (voiceInput.enabled ? t('cx.voice.start') : t('cx.voice.startDisabled'))}
              aria-pressed={voicePhase === 'recording' || voicePhase === 'requesting' || voicePhase === 'preparing'}
              data-voice-trigger="phone"
              data-voice-enabled={voiceInput.enabled ? 'true' : 'false'}
              onMouseDown={(e) => e.preventDefault()}
              onClick={toggleVoice}
              disabled={disabled}
            >
              <Mic size={18} strokeWidth={1.9} aria-hidden />
            </button>
            {showPhoneStopOnly ? (
              <button type="button" className="ph-send is-stop" aria-label={t('chat.stop')} onClick={onStop}>
                <span><Square size={13} fill="currentColor" aria-hidden /></span>
              </button>
            ) : (
              <>
                {(busy || monitoring) && (
                  <button type="button" className="ph-send is-stop" aria-label={t('chat.stop')} onClick={onStop}>
                    <span><Square size={13} fill="currentColor" aria-hidden /></span>
                  </button>
                )}
                {busy && canSteer && canSend && (
                  <button type="button" className="ph-send is-steer" data-testid="composer-steer-btn" aria-label={t('cx.steer.now')} title={t('cx.steer.nowHint')} onClick={() => submit('interrupt')}>
                    <span><Zap size={15} strokeWidth={2.2} aria-hidden /></span>
                  </button>
                )}
                <button type="button" className="ph-send" data-testid="composer-send-btn" aria-label={isRewindEdit ? t('cx.rewind.send') : (busy ? t('cx.queue.add') : t('chat.send'))} title={isRewindEdit ? t('cx.rewind.send') : (busy ? t('cx.queue.addHint') : t('chat.send'))} disabled={!canSend && !slash.length} onClick={() => submit()}>
                  <span><ArrowUp size={18} strokeWidth={2.4} aria-hidden /></span>
                </button>
              </>
            )}
          </div>
        </div>
        {modeView.hasModes && (
          <Overlay open={phoneModeOpen} onClose={() => setPhoneModeOpen(false)} title={t('cx.ph.mode')}>
            <div className="ph-mode-sheet-list" role="listbox" aria-label={t('cx.ph.mode')}>
              {modes!.map((m) => {
                const selected = m.id === modeView.activeModeId
                const itemTone = modeToneOf(m.id)
                const label = resolveModeLabel(m, t)
                const desc = resolveModeDesc(m, t)
                return (
                  <button
                    key={m.id}
                    type="button"
                    role="option"
                    data-mode-opt={m.id}
                    aria-selected={selected}
                    className={cx('cx-mode-opt ph-mode-sheet-opt', selected && 'is-selected', itemTone === 'danger' && 'is-danger')}
                    onClick={() => {
                      setPhoneModeOpen(false)
                      if (m.id === 'plan' && selected) onTogglePlan?.(false)
                      else if (m.id !== modeView.activeModeId) onConfigure?.({ modeId: m.id })
                    }}
                  >
                    <ModeIcon tone={itemTone} size={17} />
                    <span className="cx-mode-opt-copy">
                      <span className="cx-mode-opt-label">{label}</span>
                      {desc && <span className="cx-mode-opt-desc">{desc}</span>}
                    </span>
                    {selected && <Check size={17} strokeWidth={2.2} className="cx-mode-opt-check" aria-hidden />}
                  </button>
                )
              })}
            </div>
          </Overlay>
        )}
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

  const minimalStatusText = botMinimalHint ?? (busy ? t('cx.bot.minimalBusy') : '')
  const minimalStatusTitle = [desktopModelName, desktopEffortName].filter(Boolean).join(' ') || minimalStatusText

  return (
    <div
      ref={composerRef}
      className={cx('chat-composer cx-composer', botMinimal && 'is-bot-minimal')}
      data-bot-minimal={botMinimal ? 'true' : undefined}
      data-plan-mode={!botMinimal && planActive ? 'true' : undefined}
      data-mode={!botMinimal ? (modeView.activeModeId ?? (planActive ? 'plan' : undefined)) : undefined}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {lists}
      <div className={cx('chat-box', text && 'has-text', drag && 'cx-drop', voicePhase !== 'idle' && 'has-voice', botMinimal && 'is-bot-minimal', isRewindEdit && 'is-rewind-edit')}>
        <ComposerReviewCommentsBar
          comments={reviewComments}
          openTick={reviewCtx?.popoverOpenTick ?? 0}
          onUpdate={handleUpdateReviewComment}
          onDelete={handleDeleteReviewComment}
          onJump={reviewCtx?.jumpToAnnotation}
        />
        <ComposerQuoteRefsTray
          quotes={quoteRefs}
          onRemove={handleRemoveQuoteRef}
          onJump={reviewCtx?.jumpToAnnotation}
          onJumpAgentReply={reviewCtx?.jumpToAgentReply}
        />
        {quoteAndFiles}
        {input}
        {voiceBar}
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
          {botPlusMenu ? (
            <ComposerPlusMenu
              config={botPlusMenu}
              attachUnavailable={attachUnavailable}
              attachReason={attachReason}
              onPickFiles={() => file.current?.click()}
              onAttachUnavailable={() => toast(attachReason ?? t('cx.att.unavailableOffline'), { tone: 'danger' })}
            />
          ) : (
            <IconButton
              icon={Plus}
              className="cx-attach-btn"
              label={attachReason ? (attachReason + ' — ' + t('cx.att.add')) : t('cx.att.add')}
              title={attachReason || t('cx.att.addHint')}
              aria-disabled={attachUnavailable || undefined}
              onClick={() => {
                if (attachUnavailable) { toast(attachReason ?? t('cx.att.unavailableOffline'), { tone: 'danger' }); return }
                file.current?.click()
              }}
            />
          )}
          {botMinimal ? (
            minimalStatusText ? (
              <span className="cx-bot-minimal-hint" title={minimalStatusTitle}>
                {minimalStatusText}
              </span>
            ) : null
          ) : (
            desktopPopover
          )}
          <span className="grow" />
          {!botMinimal && (workspace ?? footerControls) && <div className="aa-composer-context">{workspace ?? footerControls}</div>}
          {!botMinimal && (runtime ? (
            <>
              {!modeView.hasModes && (permissionControl ?? (runtime.permission ? <span className="aa-permission-label" title={runtime.permission}>{runtime.permission}</span> : null))}
              {modePicker}
              {modeView.showStandalonePlanToggle && planToggle}
            </>
          ) : cli ? (
            <>
              {demoPermission}
              {demoPlan}
            </>
          ) : null)}
          <IconButton
            icon={Mic}
            label={voicePhase === 'recording' ? t('cx.voice.stop') : (voiceInput.enabled ? t('cx.voice.start') : t('cx.voice.startDisabled'))}
            title={voicePhase === 'recording' ? t('cx.voice.stop') : (voiceInput.enabled ? t('cx.voice.start') : t('cx.voice.startDisabled'))}
            className={cx('cx-voice-trigger', voicePhase === 'recording' && 'is-recording', (voicePhase === 'requesting' || voicePhase === 'preparing') && 'is-requesting')}
            aria-pressed={voicePhase === 'recording' || voicePhase === 'requesting' || voicePhase === 'preparing'}
            data-voice-trigger="desktop"
            data-voice-enabled={voiceInput.enabled ? 'true' : 'false'}
            onMouseDown={(e) => e.preventDefault()}
            onClick={toggleVoice}
            disabled={disabled}
          />
          {(busy || monitoring) && <IconButton className="chat-submit is-stop" icon={Square} label={t('chat.stop')} onClick={onStop} />}
          {busy && canSteer && canSend && (
            <button
              type="button"
              className="cx-steer-now-btn"
              data-testid="composer-steer-btn"
              title={adaptShortcutText(t('cx.steer.nowHint'))}
              aria-label={t('cx.steer.now')}
              onClick={() => submit('interrupt')}
            >
              <Zap size={12} strokeWidth={2.1} aria-hidden />
              <span>{t('cx.steer.now')}</span>
            </button>
          )}
          {(!busy || canSend || slash.length > 0) && <IconButton className={cx('chat-submit', canSend && 'is-ready')} data-testid="composer-send-btn" icon={ArrowUp} label={isRewindEdit ? t('cx.rewind.send') : (busy ? t('cx.queue.add') : t('chat.send'))} disabled={!canSend && !slash.length} onClick={() => submit()} title={isRewindEdit ? t('cx.rewind.send') : (busy ? t('cx.queue.addHint') : t('chat.enterHint'))} />}
        </div>
      </div>
      {confirm}
      {drag && !attachUnavailable && dropPaneEl && createPortal(
        <div className="chat-pane-drop-overlay" data-testid="chat-pane-drop-overlay" aria-hidden="true">
          <div className="chat-pane-drop-card">
            <Paperclip size={26} strokeWidth={1.75} aria-hidden />
            <strong>{t('chat.drop.title')}</strong>
            <span>{t('chat.drop.sub')}</span>
          </div>
        </div>,
        dropPaneEl,
      )}
    </div>
  )
}
