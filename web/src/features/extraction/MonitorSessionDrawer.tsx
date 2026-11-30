/**
 * Temporary right-side read-only drawer for inspecting an isolated monitor-bot window session
 * directly from Source detail → Analysis.
 *
 * Scoped strictly to the analysis view: never adds the session to the main chat sidebar or URL,
 * and closes automatically when leaving the Sources page, switching source/tab, pressing Escape,
 * or clicking the close button / scrim.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { AlertCircle, Bot, Copy, RefreshCw, X } from '../../ui/icons'
import type { PageProps } from '../../App'
import { Button, IconButton, cx } from '../../ui'
import { useLang, useT } from '../../lib/i18n'
import { useActivePage, usePageLive } from '../../lib/active'
import { hubClient } from '../../lib/api'
import { errorCodeOf, type SourceWindow } from '../../lib/api/extraction'
import { loadProtocol, type SessionEvent, type SessionMeta } from '../../lib/api/protocol'
import { projectAll } from '../../lib/api/timeline'
import { EMPTY_TRANSCRIPT, foldEvents, type Transcript } from '../../lib/agentEvents'
import { errText } from '../live/errors'
import { OrcaTranscript } from '../orca-chat/OrcaTranscript'
import '../reports/report-worker-drawer.css'

const NOOP = () => {}
const LIVE_REFRESH_MS = 3_000

function foldSessionEvents(
  proto: Awaited<ReturnType<typeof loadProtocol>>,
  events: readonly SessionEvent[],
): Transcript {
  const tl = projectAll(proto, events)
  return foldEvents(tl.events)
}

function mergeEventsBySeq(
  older: readonly SessionEvent[],
  current: readonly SessionEvent[],
): SessionEvent[] {
  if (older.length === 0) return [...current]
  if (current.length === 0) return [...older]
  const seen = new Set<number>()
  const merged: SessionEvent[] = []
  for (const ev of older) {
    if (seen.has(ev.seq)) continue
    seen.add(ev.seq)
    merged.push(ev)
  }
  for (const ev of current) {
    if (seen.has(ev.seq)) continue
    seen.add(ev.seq)
    merged.push(ev)
  }
  merged.sort((a, b) => a.seq - b.seq)
  return merged
}

export interface MonitorSessionDrawerProps {
  window: SourceWindow | null
  onClose: () => void
  onCopySession?: (sessionId: string) => void
  go?: PageProps['go']
}

export function MonitorSessionDrawer({
  window: target,
  onClose,
  onCopySession,
  go,
}: MonitorSessionDrawerProps) {
  const t = useT()
  const lang = useLang()
  const pageActive = useActivePage()
  const pageLive = usePageLive()

  const sessionId = target?.sessionId?.trim() || ''
  const open = target !== null && sessionId !== ''

  const [loading, setLoading] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [errorCode, setErrorCode] = useState<string | null>(null)
  const [meta, setMeta] = useState<SessionMeta | null>(null)
  const [transcript, setTranscript] = useState<Transcript>(EMPTY_TRANSCRIPT)
  const [hasMore, setHasMore] = useState(false)

  const rawEventsRef = useRef<SessionEvent[]>([])
  const oldestSeqRef = useRef<number | null>(null)
  const protoRef = useRef<Awaited<ReturnType<typeof loadProtocol>> | null>(null)
  const reqIdRef = useRef(0)

  // Strictly scoped to this page: close the temporary drawer if the user navigates to another keep-alive page.
  useEffect(() => {
    if (open && !pageActive) onClose()
  }, [open, pageActive, onClose])

  const loadSnapshot = useCallback(async (sid: string, opts: { silent?: boolean } = {}) => {
    const reqId = ++reqIdRef.current
    const silent = opts.silent === true
    if (silent) {
      setRefreshing(true)
    } else {
      setLoading(true)
      setErrorCode(null)
      setMeta(null)
      setTranscript(EMPTY_TRANSCRIPT)
      setHasMore(false)
      rawEventsRef.current = []
      oldestSeqRef.current = null
    }
    try {
      const [proto, raw] = await Promise.all([
        protoRef.current ? Promise.resolve(protoRef.current) : loadProtocol(),
        hubClient.get<unknown>(`/api/v1/sessions/${encodeURIComponent(sid)}/snapshot`, { query: { limit: 200 } }),
      ])
      if (reqId !== reqIdRef.current) return
      protoRef.current = proto
      const parsed = proto.SnapshotResponseSchema.parse(raw)
      if (silent && rawEventsRef.current.length > 0 && parsed.events.length > 0) {
        const currentFirst = rawEventsRef.current[0]!.seq
        const snapshotFirst = parsed.events[0]!.seq
        if (currentFirst < snapshotFirst) {
          // Preserve earlier paged-in history while refreshing the latest tail.
          const merged = mergeEventsBySeq(rawEventsRef.current, parsed.events)
          rawEventsRef.current = merged
          oldestSeqRef.current = merged[0]?.seq ?? null
          setMeta(parsed.session)
          setTranscript(foldSessionEvents(proto, merged))
          setErrorCode(null)
          return
        }
      }
      rawEventsRef.current = parsed.events
      oldestSeqRef.current = parsed.oldestOrderSeq ?? (parsed.events.length > 0 ? parsed.events[0]!.seq : null)
      setMeta(parsed.session)
      setHasMore(parsed.hasMoreBefore === true)
      setTranscript(foldSessionEvents(proto, parsed.events))
      setErrorCode(null)
    } catch (e) {
      if (reqId !== reqIdRef.current) return
      if (!silent) setErrorCode(errorCodeOf(e))
    } finally {
      if (reqId === reqIdRef.current) {
        setLoading(false)
        setRefreshing(false)
      }
    }
  }, [])

  useEffect(() => {
    if (!open) {
      reqIdRef.current++
      return
    }
    void loadSnapshot(sessionId)
  }, [open, sessionId, loadSnapshot])

  // Gently poll for new events only while the monitor worker session is actively running and visible.
  useEffect(() => {
    if (!open || !pageLive) return
    const activeRun = meta?.state === 'running' || (meta === null && target?.state === 'processing')
    if (!activeRun) return
    const timer = setInterval(() => {
      void loadSnapshot(sessionId, { silent: true })
    }, LIVE_REFRESH_MS)
    return () => clearInterval(timer)
  }, [open, pageLive, meta, target?.state, sessionId, loadSnapshot])

  useEffect(() => {
    if (!open || !pageActive) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        onClose()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open, pageActive, onClose])

  const loadOlder = useCallback(async () => {
    if (!open || loadingOlder || !hasMore || oldestSeqRef.current === null) return
    const beforeSeq = oldestSeqRef.current
    const activeSid = sessionId
    setLoadingOlder(true)
    try {
      const proto = protoRef.current ?? (await loadProtocol())
      protoRef.current = proto
      const raw = await hubClient.get<unknown>(`/api/v1/sessions/${encodeURIComponent(activeSid)}/history`, {
        query: { beforeOrderSeq: beforeSeq, limit: 200 },
      })
      const parsed = proto.HistoryResponseSchema.parse(raw)
      if (parsed.events.length > 0) {
        const merged = mergeEventsBySeq(parsed.events, rawEventsRef.current)
        rawEventsRef.current = merged
        oldestSeqRef.current = parsed.nextBeforeOrderSeq ?? (merged[0]?.seq ?? null)
        setTranscript(foldSessionEvents(proto, merged))
      }
      setHasMore(parsed.hasMore === true)
    } catch {
      // Non-fatal; user can scroll up again to retry
    } finally {
      setLoadingOlder(false)
    }
  }, [open, sessionId, loadingOlder, hasMore])

  if (!open || !target) return null

  const title = meta?.title?.trim() || t('sources.analysis.windows.drawer.defaultTitle')
  const fmtTime = (ms: number | undefined): string =>
    ms ? new Date(ms).toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US') : ''

  const sessionState = meta?.state ?? (target.sessionArchived ? 'archived' : target.state === 'processing' ? 'running' : 'idle')
  const sessionStateLabel = t(`sources.analysis.windows.drawer.sessionState.${sessionState}`)
  const handleGo: PageProps['go'] = (page, param) => {
    onClose()
    go?.(page, param)
  }

  return createPortal(
    <>
      <div className="rw-scrim" onClick={onClose} aria-hidden />
      <aside
        className="rw-drawer mon-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <header className="rw-head">
          <div className="rw-head-main">
            <div className="rw-title-row">
              <Bot size={16} aria-hidden />
              <h3 className="rw-title clamp-1">{title}</h3>
            </div>
            <div className="rw-meta-row">
              <span className="rw-tag is-accent">{t('sources.analysis.windows.drawer.readonlyBadge')}</span>
              <span className="rw-tag">
                <span className={cx('sources-window-state', `is-${target.state}`)}>
                  {t(`sources.analysis.windows.state.${target.state}`)}
                </span>
              </span>
              <span className="rw-tag">{t('sources.analysis.windows.events', { n: target.eventCount })}</span>
              <span className="rw-tag">{sessionStateLabel}</span>
              {target.closedAt > 0 && <span className="rw-tag tabular">{fmtTime(target.closedAt)}</span>}
            </div>
          </div>
          <div className="rw-head-actions">
            {onCopySession && (
              <IconButton
                icon={Copy}
                size={15}
                label={t('sources.analysis.windows.copySession')}
                onClick={() => onCopySession(sessionId)}
              />
            )}
            <IconButton
              icon={RefreshCw}
              size={15}
              label={t('sources.analysis.windows.drawer.refresh')}
              disabled={loading || refreshing}
              onClick={() => void loadSnapshot(sessionId)}
            />
            <IconButton icon={X} size={18} label={t('common.close')} onClick={onClose} />
          </div>
        </header>

        {target.lastError && (
          <div className="mon-drawer-error" role="status">
            <AlertCircle size={15} aria-hidden />
            <span>{target.lastError}</span>
          </div>
        )}

        <div className="rw-body page chat">
          {loading ? (
            <div className="rw-state">{t('common.loading')}</div>
          ) : errorCode ? (
            <div className="rw-state">
              <span>{t('sources.analysis.windows.drawer.loadFailed', { error: errText(t, errorCode) })}</span>
              <Button size="sm" icon={RefreshCw} onClick={() => void loadSnapshot(sessionId)}>
                {t('sources.analysis.windows.drawer.refresh')}
              </Button>
            </div>
          ) : (
            <OrcaTranscript
              nodes={transcript.nodes}
              turns={transcript.turns}
              running={meta?.state === 'running'}
              chiefSession={false}
              canResult={false}
              onResult={NOOP}
              go={handleGo}
              hasMoreHistory={hasMore}
              loadingHistory={loadingOlder}
              onLoadOlder={() => void loadOlder()}
              empty={<div className="rw-state">{t('sources.analysis.windows.drawer.empty')}</div>}
              loading={<div className="rw-state">{t('common.loading')}</div>}
            />
          )}
        </div>

        <footer className="rw-foot">
          <span>{t('sources.analysis.windows.drawer.footerHint')}</span>
          <span className="mon-drawer-foot-meta">
            <code className="mon-drawer-sid">{sessionId}</code>
            {(meta?.turnCount ?? 0) > 0 && (
              <span>{t('sources.analysis.windows.drawer.turns', { n: meta!.turnCount ?? 0 })}</span>
            )}
          </span>
        </footer>
      </aside>
    </>,
    document.body,
  )
}
