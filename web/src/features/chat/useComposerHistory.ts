/**
 * Up/Down arrow history navigation for chat composers (terminal / Claude Code / Codex / Slack style).
 *
 * Pure core + lightweight React hook:
 * - Extracts human-sent messages from session transcript/queue/optimistic sends, stripping
 *   `[Anywhere Pre-Turn Context]` envelopes, filtering automated/dispatch/scheduled/receipt system
 *   injections and empty strings, and collapsing consecutive duplicates.
 * - Tracks locally sent messages immediately (reconciled against external history on echo) so
 *   pressing `ArrowUp` right after sending recalls the message without waiting for server round-trip.
 * - Strict anti-hijack keyboard guards: skips IME composition (`isComposing`, `keyCode === 229`,
 *   `key === 'Process'`, Safari grace window), active completion popups (`/` slash, `@` mention),
 *   modifier combinations (`Shift`/`Alt`/`Ctrl`/`Meta`), and non-collapsed text selections.
 * - Smooth multi-line UX: preserves natural cursor movement inside multi-line drafts and edited
 *   messages, while allowing uninterrupted consecutive `ArrowUp`/`ArrowDown` paging across
 *   multi-line history entries right after a history jump (`freshNav`).
 * - Lossless draft round-trip: captures current draft before entering history and restores it
 *   verbatim when paging past the newest history item.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import { stripPreTurnContext, type TNode } from '../../lib/agentEvents'
import { isDirectImeEvent, isImeEvent, type ImeGuard } from '../../ui/ime'

const MAX_HISTORY_ENTRIES = 200
const MAX_LOCAL_PENDING_PER_SESSION = 100
const MAX_TRACKED_SESSIONS = 32

/** Known platform-generated system/automation/dispatch/scheduled/receipt prompt prefixes. */
const AUTOMATED_ENVELOPE_PATTERNS: readonly RegExp[] = [
  /^\[Anywhere hub events?(?: x\d+)?\]/i,
  /^\[Anywhere 转发任务(?:\s|·|\]|$)/,
  /^\[Anywhere daily digest\]/i,
  /^\[Anywhere 文档校验反馈/,
  /^\[Anywhere Unified Bot Contract\b/i,
  /^\[Anywhere 统一行为约定\]/,
  /^\[后台协作汇总/,
  /^\[项目管家上抛/,
  /^\[用户直接会话(?:汇总)?汇报/,
  /^\[Reply from [^\]]+\]/i,
  /^\[(?:Scheduled(?:\s+(?:task|wake|job))?\b|System Receipt\b|定时任务|定时唤醒|自动派发|系统回执)[^\]]*\]/i,
]

export function isAutomatedSystemMessage(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  return AUTOMATED_ENVELOPE_PATTERNS.some((re) => re.test(trimmed))
}

/**
 * Strip Hub pre-turn context prefixes, trim surrounding whitespace, and drop empty or
 * automated/dispatched/scheduled/receipt system envelopes.
 */
export function normalizeHistoryEntry(raw: string): string | null {
  if (typeof raw !== 'string') return null
  const cleaned = stripPreTurnContext(raw).trim()
  if (!cleaned) return null
  if (isAutomatedSystemMessage(cleaned)) return null
  return cleaned
}

export interface HistoryQueueLike {
  readonly text: string
  readonly fullText?: string
  readonly textTruncated?: boolean
  readonly origin?: { readonly kind?: string; readonly source?: string }
}

/**
 * Extract clean chronological (oldest -> newest) user-sent text entries from transcript nodes,
 * optional un-echoed optimistic send text, and optional user-origin queued items.
 * Consecutive duplicates are collapsed.
 */
export function extractSentHistoryFromNodes(
  nodes: readonly TNode[],
  extras?: {
    readonly pendingText?: string | null
    readonly queued?: readonly HistoryQueueLike[]
  },
): string[] {
  const out: string[] = []
  const push = (raw: string | null | undefined) => {
    if (!raw) return
    const norm = normalizeHistoryEntry(raw)
    if (!norm) return
    if (out.length > 0 && out[out.length - 1] === norm) return
    out.push(norm)
  }

  for (const n of nodes) {
    if (n.k !== 'user' || n.from !== 'you') continue
    push(n.text)
  }
  if (extras?.pendingText) {
    push(extras.pendingText)
  }
  if (extras?.queued) {
    for (const q of extras.queued) {
      if (q.origin && q.origin.kind && q.origin.kind !== 'user') continue
      if (q.textTruncated) continue
      push(q.fullText ?? q.text)
    }
  }
  return out.length > MAX_HISTORY_ENTRIES ? out.slice(out.length - MAX_HISTORY_ENTRIES) : out
}

export interface PendingLocalEntry {
  readonly text: string
  /** Normalized external history length at the moment this message was sent locally. */
  readonly atExternalCount: number
}

/**
 * Drop locally recorded entries once matching entries appear in the external chronological history
 * at or after their recorded baseline offset, preserving 1-to-1 multiplicity for repeated messages.
 */
export function reconcilePendingLocal(
  pending: readonly PendingLocalEntry[],
  rawExternal: readonly string[],
): PendingLocalEntry[] {
  if (pending.length === 0) return []
  const remaining: PendingLocalEntry[] = []
  let scanFrom = 0

  for (const item of pending) {
    const baseStart = rawExternal.length < item.atExternalCount
      ? Math.max(0, rawExternal.length - pending.length - 4)
      : item.atExternalCount
    const start = Math.max(scanFrom, baseStart)
    let matchedIdx = -1
    for (let i = start; i < rawExternal.length; i++) {
      if (rawExternal[i] === item.text) {
        matchedIdx = i
        break
      }
    }
    if (matchedIdx >= 0) {
      scanFrom = matchedIdx + 1
    } else {
      remaining.push(item)
    }
  }
  return remaining
}

/**
 * Merge normalized external chronological entries with un-echoed local entries, collapse consecutive
 * duplicates, cap length, and return newest-first order (`[0]` = most recent).
 */
export function buildNewestFirstHistory(
  externalChronological: readonly string[],
  pendingLocal: readonly PendingLocalEntry[] = [],
  maxEntries = MAX_HISTORY_ENTRIES,
): { readonly entries: string[]; readonly normalizedExternal: string[]; readonly remainingPending: PendingLocalEntry[] } {
  const normalizedExternal: string[] = []
  for (const raw of externalChronological) {
    const norm = normalizeHistoryEntry(raw)
    if (norm) normalizedExternal.push(norm)
  }

  const remainingPending = reconcilePendingLocal(pendingLocal, normalizedExternal)
  const deduped: string[] = []
  const push = (text: string) => {
    if (deduped.length > 0 && deduped[deduped.length - 1] === text) return
    deduped.push(text)
  }

  for (const text of normalizedExternal) push(text)
  for (const item of remainingPending) push(item.text)

  const capped = deduped.length > maxEntries ? deduped.slice(deduped.length - maxEntries) : deduped
  return {
    entries: capped.reverse(),
    normalizedExternal,
    remainingPending,
  }
}

export interface ComposerHistoryNavState {
  /** -1 when not browsing history; 0 = most recent sent message, 1 = older, ... */
  readonly index: number
  /** Verbatim draft text captured right before entering history browsing. */
  readonly savedDraft: string
  /** Exact text loaded into the composer by the most recent history navigation step. */
  readonly navigatedText: string | null
  /**
   * True immediately after an ArrowUp/ArrowDown history jump until manual caret interaction
   * (pointer click / Left / Right / Home / End) or text editing. Enables smooth consecutive
   * ArrowUp/ArrowDown paging through multi-line history entries without getting trapped on inner lines.
   */
  readonly freshNav: boolean
  /** Programmatic caret position placed on the last history jump. */
  readonly expectedCaret: number | null
}

export const INITIAL_HISTORY_NAV_STATE: ComposerHistoryNavState = Object.freeze({
  index: -1,
  savedDraft: '',
  navigatedText: null,
  freshNav: false,
  expectedCaret: null,
})

/** True when selection is collapsed and caret is on the first logical line (no `\n` before caret). */
export function isCaretOnFirstLine(value: string, selectionStart: number, selectionEnd: number): boolean {
  if (selectionStart !== selectionEnd) return false
  const pos = Math.max(0, Math.min(value.length, selectionStart))
  if (pos === 0) return true
  return value.lastIndexOf('\n', pos - 1) === -1
}

/** True when selection is collapsed and caret is on the last logical line (no `\n` at or after caret). */
export function isCaretOnLastLine(value: string, selectionStart: number, selectionEnd: number): boolean {
  if (selectionStart !== selectionEnd) return false
  const pos = Math.max(0, Math.min(value.length, selectionStart))
  if (pos >= value.length) return true
  return value.indexOf('\n', pos) === -1
}

const MANUAL_CARET_KEYS: ReadonlySet<string> = new Set([
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
])

export interface StepComposerHistoryInput {
  readonly state: ComposerHistoryNavState
  /** Newest-first history entries (`entries[0]` is most recent). */
  readonly entries: readonly string[]
  readonly key: string
  readonly shiftKey?: boolean
  readonly altKey?: boolean
  readonly ctrlKey?: boolean
  readonly metaKey?: boolean
  readonly isComposing?: boolean
  readonly keyCode?: number
  readonly nativeEvent?: { readonly isComposing?: boolean; readonly keyCode?: number } | null
  readonly imeActive?: boolean
  readonly popupOpen?: boolean
  readonly value: string
  readonly selectionStart: number | null
  readonly selectionEnd: number | null
}

export interface StepComposerHistoryResult {
  readonly handled: boolean
  readonly nextState: ComposerHistoryNavState
  /** Present when the textarea value should be replaced. */
  readonly nextText?: string
  /** Present when caret should be positioned programmatically. */
  readonly nextCaret?: number
  readonly enteringHistory?: boolean
  readonly exitingToDraft?: boolean
}

function disengageFreshNav(state: ComposerHistoryNavState): ComposerHistoryNavState {
  if (!state.freshNav && state.expectedCaret === null) return state
  return { ...state, freshNav: false, expectedCaret: null }
}

/**
 * Pure state transition for `ArrowUp` / `ArrowDown` composer history navigation.
 */
export function stepComposerHistory(input: StepComposerHistoryInput): StepComposerHistoryResult {
  if (
    isDirectImeEvent({
      key: input.key,
      keyCode: input.keyCode,
      isComposing: input.isComposing,
      nativeEvent: input.nativeEvent ? { isComposing: input.nativeEvent.isComposing, keyCode: input.nativeEvent.keyCode } : null,
    })
    || input.imeActive
  ) {
    return { handled: false, nextState: input.state }
  }
  if (input.popupOpen) {
    return { handled: false, nextState: input.state }
  }
  if (input.shiftKey || input.altKey || input.ctrlKey || input.metaKey) {
    return { handled: false, nextState: input.state }
  }
  if (MANUAL_CARET_KEYS.has(input.key)) {
    return { handled: false, nextState: disengageFreshNav(input.state) }
  }
  if (input.key !== 'ArrowUp' && input.key !== 'ArrowDown') {
    return { handled: false, nextState: input.state }
  }

  const isBrowsing =
    input.state.index >= 0
    && input.state.navigatedText !== null
    && input.value === input.state.navigatedText
  const effectiveState = isBrowsing ? input.state : INITIAL_HISTORY_NAV_STATE

  const selStart = typeof input.selectionStart === 'number' ? input.selectionStart : input.value.length
  const selEnd = typeof input.selectionEnd === 'number' ? input.selectionEnd : selStart

  if (selStart !== selEnd) {
    return { handled: false, nextState: disengageFreshNav(effectiveState) }
  }

  const isFreshNav =
    isBrowsing
    && effectiveState.freshNav
    && (effectiveState.expectedCaret === null || selStart === effectiveState.expectedCaret)

  if (input.key === 'ArrowUp') {
    if (input.entries.length === 0) {
      return { handled: false, nextState: effectiveState }
    }
    if (!isBrowsing) {
      const canEnter = input.value === '' || isCaretOnFirstLine(input.value, selStart, selEnd)
      if (!canEnter) {
        return { handled: false, nextState: effectiveState }
      }
      const nextText = input.entries[0]!
      const nextCaret = nextText.length
      return {
        handled: true,
        nextText,
        nextCaret,
        enteringHistory: true,
        nextState: {
          index: 0,
          savedDraft: input.value,
          navigatedText: nextText,
          freshNav: true,
          expectedCaret: nextCaret,
        },
      }
    }

    const canStep = isFreshNav || input.value === '' || isCaretOnFirstLine(input.value, selStart, selEnd)
    if (!canStep) {
      return { handled: false, nextState: disengageFreshNav(effectiveState) }
    }

    // Re-anchor index if new messages arrived at the front while browsing.
    const anchoredIdx =
      input.entries[effectiveState.index] === effectiveState.navigatedText
        ? effectiveState.index
        : (() => {
            const found = input.entries.indexOf(effectiveState.navigatedText!)
            return found >= 0 ? found : Math.min(effectiveState.index, input.entries.length - 1)
          })()
    const nextIndex = anchoredIdx + 1
    if (nextIndex >= input.entries.length) {
      // Clamped at the oldest item: swallow key while in freshNav so repeated ArrowUp stays cleanly parked.
      return {
        handled: isFreshNav,
        nextState: anchoredIdx === effectiveState.index ? effectiveState : { ...effectiveState, index: anchoredIdx },
      }
    }
    const nextText = input.entries[nextIndex]!
    const nextCaret = nextText.length
    return {
      handled: true,
      nextText,
      nextCaret,
      nextState: {
        ...effectiveState,
        index: nextIndex,
        navigatedText: nextText,
        freshNav: true,
        expectedCaret: nextCaret,
      },
    }
  }

  // input.key === 'ArrowDown'
  if (!isBrowsing) {
    return { handled: false, nextState: effectiveState }
  }

  const canStep = isFreshNav || input.value === '' || isCaretOnLastLine(input.value, selStart, selEnd)
  if (!canStep) {
    return { handled: false, nextState: disengageFreshNav(effectiveState) }
  }

  const anchoredIdx =
    input.entries[effectiveState.index] === effectiveState.navigatedText
      ? effectiveState.index
      : (() => {
          const found = input.entries.indexOf(effectiveState.navigatedText!)
          return found >= 0 ? found : Math.min(effectiveState.index, input.entries.length - 1)
        })()
  const nextIndex = anchoredIdx - 1
  if (nextIndex < 0 || input.entries.length === 0) {
    const nextText = effectiveState.savedDraft
    const nextCaret = nextText.length
    return {
      handled: true,
      nextText,
      nextCaret,
      exitingToDraft: true,
      nextState: INITIAL_HISTORY_NAV_STATE,
    }
  }

  const clamped = Math.min(nextIndex, input.entries.length - 1)
  const nextText = input.entries[clamped]!
  const nextCaret = nextText.length
  return {
    handled: true,
    nextText,
    nextCaret,
    nextState: {
      ...effectiveState,
      index: clamped,
      navigatedText: nextText,
      freshNav: true,
      expectedCaret: nextCaret,
    },
  }
}

export interface UseComposerHistoryOptions {
  /** Stable key identifying the active session/scope; changing it resets cursor & saved draft. */
  readonly sessionKey: string
  /** Chronological (oldest -> newest) user-sent message texts from the active session. */
  readonly externalHistory?: readonly string[]
  /** Current textarea value. */
  readonly value: string
  /** Called whenever ArrowUp/ArrowDown switches to a history item or restores the draft. */
  readonly onApplyText: (
    nextText: string,
    meta: { readonly enteringHistory: boolean; readonly exitingToDraft: boolean; readonly caret: number },
  ) => void
  /** Ref to the controlled textarea so caret placement is synchronized cleanly after commit. */
  readonly textareaRef?: RefObject<HTMLTextAreaElement | null>
  /** True when any completion popup (`/` commands, `@` mentions, etc.) is currently open. */
  readonly popupOpen?: boolean
  /** Optional local IME guard (combined with global IME tracker and direct event flags). */
  readonly imeGuard?: Pick<ImeGuard, 'shouldIgnore'>
}

export interface ComposerHistoryController {
  readonly isBrowsing: boolean
  readonly isFreshNav: boolean
  readonly entries: readonly string[]
  readonly onKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>, override?: { readonly popupOpen?: boolean }) => boolean
  readonly onPointerInteract: () => void
  readonly onUserEdit: () => void
  readonly recordSent: (text: string) => void
  readonly resetBrowse: () => void
}

const EMPTY_HISTORY: readonly string[] = Object.freeze([])
const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

export function useComposerHistory(opts: UseComposerHistoryOptions): ComposerHistoryController {
  const {
    sessionKey,
    externalHistory = EMPTY_HISTORY,
    value,
    onApplyText,
    textareaRef,
    popupOpen = false,
    imeGuard,
  } = opts

  const [navState, setNavState] = useState<ComposerHistoryNavState>(INITIAL_HISTORY_NAV_STATE)
  const [localTick, setLocalTick] = useState(0)
  const [caretTick, setCaretTick] = useState(0)

  const navStateRef = useRef<ComposerHistoryNavState>(navState)
  const prevSessionKeyRef = useRef(sessionKey)
  const pendingBySessionRef = useRef(new Map<string, PendingLocalEntry[]>())
  const pendingCaretRef = useRef<number | null>(null)
  const valueRef = useRef(value)
  valueRef.current = value
  const onApplyTextRef = useRef(onApplyText)
  onApplyTextRef.current = onApplyText
  const popupOpenRef = useRef(popupOpen)
  popupOpenRef.current = popupOpen
  const imeGuardRef = useRef(imeGuard)
  imeGuardRef.current = imeGuard

  // Reset browse cursor & saved draft synchronously when switching sessions.
  if (prevSessionKeyRef.current !== sessionKey) {
    prevSessionKeyRef.current = sessionKey
    pendingCaretRef.current = null
    if (navStateRef.current !== INITIAL_HISTORY_NAV_STATE) {
      navStateRef.current = INITIAL_HISTORY_NAV_STATE
      setNavState(INITIAL_HISTORY_NAV_STATE)
    }
  }

  // Keep `pendingBySessionRef` intact across transient optimistic rollbacks (e.g. an optimistic
  // queue item removed when the server reports `landed: 'delivered'` before SSE echoes it into
  // transcript nodes). `buildNewestFirstHistory` reconciles purely without mutating the ref.
  const merged = useMemo(() => {
    const rawPending = pendingBySessionRef.current.get(sessionKey) ?? []
    return buildNewestFirstHistory(externalHistory, rawPending)
    // `localTick` invalidates memo when `recordSent` appends a local entry.
  }, [sessionKey, externalHistory, localTick])

  const entriesRef = useRef<readonly string[]>(merged.entries)
  entriesRef.current = merged.entries
  const normalizedExtCountRef = useRef(merged.normalizedExternal.length)
  normalizedExtCountRef.current = merged.normalizedExternal.length

  useIsomorphicLayoutEffect(() => {
    const pos = pendingCaretRef.current
    if (pos === null) return
    pendingCaretRef.current = null
    const el = textareaRef?.current
    if (!el) return
    const clamped = Math.max(0, Math.min(el.value.length, pos))
    try {
      el.setSelectionRange(clamped, clamped)
    } catch {
      /* ignore non-selectable environments */
    }
    if (clamped >= el.value.length) {
      el.scrollTop = el.scrollHeight
    } else if (clamped === 0) {
      el.scrollTop = 0
    }
  }, [caretTick, value, textareaRef])

  const commitNavState = useCallback((next: ComposerHistoryNavState) => {
    if (navStateRef.current === next) return
    navStateRef.current = next
    setNavState(next)
  }, [])

  const resetBrowse = useCallback(() => {
    pendingCaretRef.current = null
    commitNavState(INITIAL_HISTORY_NAV_STATE)
  }, [commitNavState])

  const onUserEdit = useCallback(() => {
    pendingCaretRef.current = null
    if (navStateRef.current !== INITIAL_HISTORY_NAV_STATE) {
      commitNavState(INITIAL_HISTORY_NAV_STATE)
    }
  }, [commitNavState])

  const onPointerInteract = useCallback(() => {
    const cur = navStateRef.current
    if (cur.freshNav || cur.expectedCaret !== null) {
      commitNavState(disengageFreshNav(cur))
    }
  }, [commitNavState])

  const recordSent = useCallback((rawText: string) => {
    pendingCaretRef.current = null
    commitNavState(INITIAL_HISTORY_NAV_STATE)
    const norm = normalizeHistoryEntry(rawText)
    if (!norm) return
    const map = pendingBySessionRef.current
    const existing = map.get(sessionKey) ?? []
    const next = [...existing, { text: norm, atExternalCount: normalizedExtCountRef.current }]
    const trimmed = next.length > MAX_LOCAL_PENDING_PER_SESSION
      ? next.slice(next.length - MAX_LOCAL_PENDING_PER_SESSION)
      : next
    map.set(sessionKey, trimmed)
    if (map.size > MAX_TRACKED_SESSIONS) {
      const oldestKey = map.keys().next().value
      if (oldestKey !== undefined && oldestKey !== sessionKey) map.delete(oldestKey)
    }
    setLocalTick((n) => n + 1)
  }, [sessionKey, commitNavState])

  const onKeyDown = useCallback((e: KeyboardEvent<HTMLTextAreaElement>, override?: { readonly popupOpen?: boolean }): boolean => {
    const imeActive = Boolean(isImeEvent(e) || imeGuardRef.current?.shouldIgnore(e))
    const target = e.currentTarget
    const selStart = pendingCaretRef.current !== null
      ? pendingCaretRef.current
      : (typeof target.selectionStart === 'number' ? target.selectionStart : valueRef.current.length)
    const selEnd = pendingCaretRef.current !== null
      ? pendingCaretRef.current
      : (typeof target.selectionEnd === 'number' ? target.selectionEnd : selStart)

    const res = stepComposerHistory({
      state: navStateRef.current,
      entries: entriesRef.current,
      key: e.key,
      shiftKey: e.shiftKey,
      altKey: e.altKey,
      ctrlKey: e.ctrlKey,
      metaKey: e.metaKey,
      isComposing: e.nativeEvent?.isComposing,
      keyCode: e.keyCode,
      nativeEvent: e.nativeEvent,
      imeActive,
      popupOpen: override?.popupOpen ?? popupOpenRef.current,
      value: valueRef.current,
      selectionStart: selStart,
      selectionEnd: selEnd,
    })

    if (res.nextState !== navStateRef.current) {
      commitNavState(res.nextState)
    }

    if (!res.handled) return false

    e.preventDefault()
    if (res.nextText !== undefined) {
      const caret = res.nextCaret ?? res.nextText.length
      valueRef.current = res.nextText
      pendingCaretRef.current = caret
      setCaretTick((n) => n + 1)
      onApplyTextRef.current(res.nextText, {
        enteringHistory: Boolean(res.enteringHistory),
        exitingToDraft: Boolean(res.exitingToDraft),
        caret,
      })
    }
    return true
  }, [commitNavState])

  return {
    isBrowsing: navState.index >= 0,
    isFreshNav: navState.freshNav,
    entries: merged.entries,
    onKeyDown,
    onPointerInteract,
    onUserEdit,
    recordSent,
    resetBrowse,
  }
}
