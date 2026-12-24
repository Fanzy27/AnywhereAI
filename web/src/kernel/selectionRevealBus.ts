/**
 * Bidirectional `Selection <-> Reveal` Bus & 1:1 Split-Screen Companion Viewer Store (`0.2.0` Phase 3).
 *
 * Strictly lower-layer (`web/src/kernel/`): ZERO imports from `pages/*`.
 * Coordinates:
 *  - Viewer -> Chat (`emitSelection`, `requestChatInsertRef`): text selections, PDF page + bbox rect,
 *    or code file line ranges injected into the Chat Composer as structured citation references.
 *  - Chat -> Viewer (`emitReveal`, `openWorkspaceViewer`): clicking a citation or safe `ui.linkSchemes`
 *    link opens the matching `ui.workspaceViewers` companion in 1:1 split mode and highlights the target
 *    page/rect/line range.
 *  - Enforces `session.privacy === 'sensitive'` hard gate (strictly fail-closed when `pluginId` is
 *    omitted or `trustTier !== 'official'`).
 */
import { useSyncExternalStore } from 'react'

export interface SelectionLocator {
  page?: number
  rect?: { x: number; y: number; width: number; height: number }
  lineStart?: number
  lineEnd?: number
  filePath?: string
  annotationId?: string
}

export interface PluginSelectionRef {
  kind: string
  pluginId?: string
  trustTier?: 'official' | 'verified' | 'community_local'
  viewerId?: string
  scheme?: string
  resourceId: string
  label: string
  quote?: string
  locator?: SelectionLocator
  attachmentId?: string
  sessionId?: string
}

export interface PluginRevealRequest {
  pluginId?: string
  trustTier?: 'official' | 'verified' | 'community_local'
  viewerId?: string
  scheme?: string
  resourceId: string
  locator?: SelectionLocator
  sessionId?: string
  openSplit?: boolean
  /** Monotonic sequence assigned by the bus so repeated reveals to the same locator still re-trigger scroll/highlight. */
  seq?: number
}

export interface PluginSendPromptRequest {
  pluginId?: string
  trustTier?: 'official' | 'verified' | 'community_local'
  text: string
  targetBotTemplate?: string
  sessionId?: string
}

export interface WorkspaceViewerCompanionState {
  open: boolean
  side: 'left' | 'right'
  splitRatio: number
  pluginId: string | null
  trustTier: 'official' | 'verified' | 'community_local' | null
  viewerId: string | null
  scheme: string | null
  resourceId: string | null
  sessionId: string | null
  lastReveal: PluginRevealRequest | null
  activeSelection: PluginSelectionRef | null
  privacyBlockedReason: string | null
}

type InsertRefHandler = (ref: PluginSelectionRef) => void
type RevealHandler = (req: PluginRevealRequest) => void
type SendPromptHandler = (req: PluginSendPromptRequest) => void

let revealSeq = 0
let state: WorkspaceViewerCompanionState = {
  open: false,
  side: 'right',
  splitRatio: 0.5,
  pluginId: null,
  trustTier: null,
  viewerId: null,
  scheme: null,
  resourceId: null,
  sessionId: null,
  lastReveal: null,
  activeSelection: null,
  privacyBlockedReason: null,
}

const stateListeners = new Set<() => void>()
const insertRefListeners = new Set<InsertRefHandler>()
const revealListeners = new Set<RevealHandler>()
const sendPromptListeners = new Set<SendPromptHandler>()

function emitState(): void {
  for (const fn of stateListeners) {
    try { fn() } catch { /* isolated */ }
  }
}

function clampSplitRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return 0.5
  return Math.min(0.75, Math.max(0.25, ratio))
}

/** Strictly fail-closed check: in a `sensitive` session, ONLY `kernel` or explicit `trustTier === 'official'` is allowed. */
function isBlockedBySensitivePrivacy(
  sessionPrivacy: 'normal' | 'private' | 'sensitive' | undefined,
  pluginId: string | null | undefined,
  trustTier: 'official' | 'verified' | 'community_local' | null | undefined,
): boolean {
  if (sessionPrivacy !== 'sensitive') return false
  if (pluginId === 'kernel') return false
  return trustTier !== 'official'
}

export function getWorkspaceViewerState(): WorkspaceViewerCompanionState {
  return state
}

export function subscribeWorkspaceViewerState(fn: () => void): () => void {
  stateListeners.add(fn)
  return () => { stateListeners.delete(fn) }
}

export function useWorkspaceViewerState(): WorkspaceViewerCompanionState {
  return useSyncExternalStore(subscribeWorkspaceViewerState, getWorkspaceViewerState, getWorkspaceViewerState)
}

export function emitViewerSelection(
  selection: PluginSelectionRef | null,
  opts: { sessionPrivacy?: 'normal' | 'private' | 'sensitive' } = {},
): boolean {
  if (selection && isBlockedBySensitivePrivacy(opts.sessionPrivacy, selection.pluginId, selection.trustTier)) {
    state = { ...state, activeSelection: null, privacyBlockedReason: 'sensitive_session_privacy_gate' }
    emitState()
    return false
  }
  state = { ...state, activeSelection: selection, privacyBlockedReason: null }
  emitState()
  return true
}

export function requestChatInsertRef(
  ref: PluginSelectionRef,
  opts: { sessionPrivacy?: 'normal' | 'private' | 'sensitive' } = {},
): { ok: boolean; blockedByPrivacy?: boolean } {
  if (isBlockedBySensitivePrivacy(opts.sessionPrivacy, ref.pluginId, ref.trustTier)) {
    state = { ...state, privacyBlockedReason: 'sensitive_session_privacy_gate' }
    emitState()
    return { ok: false, blockedByPrivacy: true }
  }
  state = { ...state, activeSelection: ref, privacyBlockedReason: null }
  emitState()
  for (const fn of insertRefListeners) {
    try { fn(ref) } catch { /* isolated */ }
  }
  return { ok: true }
}

export function subscribeChatInsertRef(fn: InsertRefHandler): () => void {
  insertRefListeners.add(fn)
  return () => { insertRefListeners.delete(fn) }
}

export function requestChatSendPrompt(
  req: PluginSendPromptRequest,
  opts: { sessionPrivacy?: 'normal' | 'private' | 'sensitive' } = {},
): { ok: boolean; blockedByPrivacy?: boolean } {
  if (isBlockedBySensitivePrivacy(opts.sessionPrivacy, req.pluginId, req.trustTier)) {
    state = { ...state, privacyBlockedReason: 'sensitive_session_privacy_gate' }
    emitState()
    return { ok: false, blockedByPrivacy: true }
  }
  const cleanText = req.text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').trim().slice(0, 8_000)
  if (!cleanText) return { ok: false }
  const normalized: PluginSendPromptRequest = {
    ...req,
    text: cleanText,
  }
  for (const fn of sendPromptListeners) {
    try { fn(normalized) } catch { /* isolated */ }
  }
  return { ok: true }
}

export function subscribeChatSendPrompt(fn: SendPromptHandler): () => void {
  sendPromptListeners.add(fn)
  return () => { sendPromptListeners.delete(fn) }
}

export function emitViewerReveal(
  req: PluginRevealRequest,
  opts: { sessionPrivacy?: 'normal' | 'private' | 'sensitive'; defaultSplitRatio?: number } = {},
): { ok: boolean; blockedByPrivacy?: boolean; request?: PluginRevealRequest } {
  if (isBlockedBySensitivePrivacy(opts.sessionPrivacy, req.pluginId, req.trustTier)) {
    state = {
      ...state,
      privacyBlockedReason: 'sensitive_session_privacy_gate',
    }
    emitState()
    return { ok: false, blockedByPrivacy: true }
  }
  revealSeq += 1
  const stamped: PluginRevealRequest = { ...req, seq: revealSeq }
  const switchingTarget =
    (req.pluginId && req.pluginId !== state.pluginId)
    || (req.viewerId && req.viewerId !== state.viewerId)
    || (req.sessionId && state.sessionId && req.sessionId !== state.sessionId)
  state = {
    ...state,
    open: req.openSplit !== false,
    splitRatio: opts.defaultSplitRatio !== undefined ? clampSplitRatio(opts.defaultSplitRatio) : state.splitRatio,
    pluginId: req.pluginId ?? state.pluginId,
    trustTier: req.trustTier ?? state.trustTier,
    viewerId: req.viewerId ?? state.viewerId,
    scheme: req.scheme ?? state.scheme,
    resourceId: req.resourceId,
    sessionId: req.sessionId ?? state.sessionId,
    lastReveal: stamped,
    ...(switchingTarget ? { activeSelection: null } : {}),
    privacyBlockedReason: null,
  }
  emitState()
  for (const fn of revealListeners) {
    try { fn(stamped) } catch { /* isolated */ }
  }
  return { ok: true, request: stamped }
}

export function subscribeViewerReveal(fn: RevealHandler): () => void {
  revealListeners.add(fn)
  return () => { revealListeners.delete(fn) }
}

export function openWorkspaceViewer(opts: {
  pluginId: string
  viewerId: string
  scheme?: string
  resourceId?: string
  sessionId?: string
  splitRatio?: number
  side?: 'left' | 'right'
  trustTier?: 'official' | 'verified' | 'community_local'
  sessionPrivacy?: 'normal' | 'private' | 'sensitive'
}): { ok: boolean; blockedByPrivacy?: boolean } {
  if (isBlockedBySensitivePrivacy(opts.sessionPrivacy, opts.pluginId, opts.trustTier)) {
    state = { ...state, privacyBlockedReason: 'sensitive_session_privacy_gate' }
    emitState()
    return { ok: false, blockedByPrivacy: true }
  }
  const switchingTarget = opts.pluginId !== state.pluginId || opts.viewerId !== state.viewerId
  state = {
    ...state,
    open: true,
    pluginId: opts.pluginId,
    trustTier: opts.trustTier ?? null,
    viewerId: opts.viewerId,
    scheme: opts.scheme ?? null,
    resourceId: opts.resourceId ?? (switchingTarget ? null : state.resourceId),
    sessionId: opts.sessionId ?? state.sessionId,
    ...(switchingTarget ? { activeSelection: null, lastReveal: null } : {}),
    splitRatio: opts.splitRatio !== undefined ? clampSplitRatio(opts.splitRatio) : state.splitRatio,
    side: opts.side ?? state.side,
    privacyBlockedReason: null,
  }
  emitState()
  return { ok: true }
}

/** Synchronize companion viewer state on session switch or privacy upgrade so zero stale sensitive context bleeds across sessions. */
export function syncWorkspaceViewerSessionContext(
  sessionId: string | null,
  sessionPrivacy: 'normal' | 'private' | 'sensitive' = 'normal',
): void {
  const switchedSession = Boolean(state.sessionId && sessionId && state.sessionId !== sessionId)
  const blockedNow = state.open && isBlockedBySensitivePrivacy(sessionPrivacy, state.pluginId, state.trustTier)
  if (!switchedSession && !blockedNow) return
  state = {
    ...state,
    ...(blockedNow ? { open: false, privacyBlockedReason: 'sensitive_session_privacy_gate' } : {}),
    sessionId,
    activeSelection: null,
    lastReveal: null,
    ...(switchedSession ? { resourceId: null } : {}),
  }
  emitState()
}

export function closeWorkspaceViewer(): void {
  state = { ...state, open: false, activeSelection: null, lastReveal: null }
  emitState()
}

export function setWorkspaceViewerSplitRatio(ratio: number): void {
  state = { ...state, splitRatio: clampSplitRatio(ratio) }
  emitState()
}

export function setWorkspaceViewerSide(side: 'left' | 'right'): void {
  state = { ...state, side }
  emitState()
}

export function resetSelectionRevealBusForTest(): void {
  revealSeq = 0
  state = {
    open: false,
    side: 'right',
    splitRatio: 0.5,
    pluginId: null,
    trustTier: null,
    viewerId: null,
    scheme: null,
    resourceId: null,
    sessionId: null,
    lastReveal: null,
    activeSelection: null,
    privacyBlockedReason: null,
  }
  stateListeners.clear()
  insertRefListeners.clear()
  revealListeners.clear()
  sendPromptListeners.clear()
}
