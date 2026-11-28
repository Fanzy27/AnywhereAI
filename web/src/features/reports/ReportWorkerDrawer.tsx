/**
 * Global read-only drawer for inspecting periodic report worker sessions (`报告员`).
 * Never appears in the main chat sidebar; opened from:
 *   1. Floating chip `[[worker:<sessionId>|...]]` inside Super Agent's chat message
 *   2. Document right sidebar (`AboutPanel`) on daily journals, weekly/monthly reviews, and synced project docs
 *   3. Settings → Daily digest recent periodic reports history
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ExternalLink, FileText, RefreshCw } from 'lucide-react'
import { X } from '../../ui/icons'
import type { PageProps } from '../../App'
import { Button, IconButton } from '../../ui'
import { useT } from '../../lib/i18n'
import { hubClient } from '../../lib/api'
import { loadProtocol, type SessionEvent, type SessionMeta } from '../../lib/api/protocol'
import { projectAll } from '../../lib/api/timeline'
import { EMPTY_TRANSCRIPT, foldEvents, type Transcript } from '../../lib/agentEvents'
import {
  closeWorkerDrawer,
  subscribeWorkerDrawer,
  type ReportKind,
  type ReportScopeKind,
  type WorkerDrawerTarget,
} from '../../lib/api/reports'
import { OrcaTranscript } from '../orca-chat/OrcaTranscript'
import './report-worker-drawer.css'

const NOOP = () => {}

const SCOPE_KEY: Record<ReportScopeKind, string> = {
  daily: 'reports.scope.daily',
  weekly: 'reports.scope.weekly',
  monthly: 'reports.scope.monthly',
}

const REPORT_KIND_KEY: Record<ReportKind, string> = {
  morning_brief: 'cx.hub.type.morning_brief',
  evening_brief: 'cx.hub.type.evening_brief',
  daily_digest: 'cx.hub.type.daily_digest',
  weekly_review: 'cx.hub.type.weekly_review',
  monthly_review: 'cx.hub.type.monthly_review',
}

function foldSessionEvents(
  proto: Awaited<ReturnType<typeof loadProtocol>>,
  events: readonly SessionEvent[],
): Transcript {
  const tl = projectAll(proto, events)
  return foldEvents(tl.events)
}

export function ReportWorkerDrawer({ go }: { go: PageProps['go'] }) {
  const t = useT()
  const [target, setTarget] = useState<WorkerDrawerTarget | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [meta, setMeta] = useState<SessionMeta | null>(null)
  const [transcript, setTranscript] = useState<Transcript>(EMPTY_TRANSCRIPT)
  const [hasMore, setHasMore] = useState(false)

  const rawEventsRef = useRef<SessionEvent[]>([])
  const firstSeqRef = useRef<number | null>(null)
  const protoRef = useRef<Awaited<ReturnType<typeof loadProtocol>> | null>(null)
  const reqIdRef = useRef(0)

  useEffect(() => subscribeWorkerDrawer(setTarget), [])

  const loadSnapshot = useCallback(async (sessionId: string) => {
    const reqId = ++reqIdRef.current
    setLoading(true)
    setError(null)
    setMeta(null)
    setTranscript(EMPTY_TRANSCRIPT)
    setHasMore(false)
    rawEventsRef.current = []
    firstSeqRef.current = null
    try {
      const [proto, raw] = await Promise.all([
        loadProtocol(),
        hubClient.get<unknown>(`/api/v1/sessions/${encodeURIComponent(sessionId)}/snapshot`, { query: { limit: 200 } }),
      ])
      if (reqId !== reqIdRef.current) return
      protoRef.current = proto
      const parsed = proto.SnapshotResponseSchema.parse(raw)
      rawEventsRef.current = parsed.events
      firstSeqRef.current = parsed.events.length > 0 ? parsed.events[0]!.seq : null
      setMeta(parsed.session)
      setHasMore(parsed.hasMore === true)
      setTranscript(foldSessionEvents(proto, parsed.events))
    } catch {
      if (reqId !== reqIdRef.current) return
      setError(t('reports.drawer.loadFailed'))
    } finally {
      if (reqId === reqIdRef.current) setLoading(false)
    }
  }, [t])

  useEffect(() => {
    if (!target) return
    void loadSnapshot(target.sessionId)
  }, [target, loadSnapshot])

  useEffect(() => {
    if (!target) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        closeWorkerDrawer()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [target])

  const loadOlder = useCallback(async () => {
    if (!target || loadingOlder || !hasMore || firstSeqRef.current === null) return
    const beforeSeq = firstSeqRef.current
    setLoadingOlder(true)
    try {
      const proto = protoRef.current ?? (await loadProtocol())
      protoRef.current = proto
      const raw = await hubClient.get<unknown>(`/api/v1/sessions/${encodeURIComponent(target.sessionId)}/history`, {
        query: { beforeOrderSeq: beforeSeq, limit: 200 },
      })
      const parsed = proto.HistoryResponseSchema.parse(raw)
      if (parsed.events.length > 0) {
        const merged = [...parsed.events, ...rawEventsRef.current]
        rawEventsRef.current = merged
        firstSeqRef.current = merged[0]!.seq
        setTranscript(foldSessionEvents(proto, merged))
      }
      setHasMore(parsed.hasMore === true)
    } catch {
      // Non-fatal; user can retry scrolling up
    } finally {
      setLoadingOlder(false)
    }
  }, [target, loadingOlder, hasMore])

  if (!target) return null

  const title = target.title || meta?.title || t('reports.drawer.defaultTitle')
  const stateLabel = meta?.state === 'running'
    ? t('reports.state.running')
    : meta?.state === 'archived' || target.workerState === 'archived'
      ? t('reports.state.archived')
      : t('reports.state.done')

  const handleGo: PageProps['go'] = (page, param) => {
    closeWorkerDrawer()
    go(page, param)
  }

  return createPortal(
    <>
      <div className="rw-scrim" onClick={closeWorkerDrawer} aria-hidden />
      <aside
        className="rw-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <header className="rw-head">
          <div className="rw-head-main">
            <div className="rw-title-row">
              <FileText size={16} aria-hidden />
              <h3 className="rw-title clamp-1">{title}</h3>
            </div>
            <div className="rw-meta-row">
              <span className="rw-tag is-accent">{t('reports.drawer.readonlyBadge')}</span>
              {target.scopeKind && <span className="rw-tag">{t(SCOPE_KEY[target.scopeKind])}</span>}
              {target.periodLabel && <span className="rw-tag">{target.periodLabel}</span>}
              {(target.reportsIncluded ?? []).map((kind) => {
                const k = REPORT_KIND_KEY[kind as ReportKind]
                return <span key={kind} className="rw-tag">{k ? t(k) : kind}</span>
              })}
              <span className="rw-tag">{stateLabel}</span>
            </div>
          </div>
          <div className="rw-head-actions">
            {target.targetDocPath && (
              <Button
                size="sm"
                variant="ghost"
                icon={ExternalLink}
                onClick={() => handleGo('docs', target.targetDocPath!)}
              >
                {t('reports.drawer.openDoc')}
              </Button>
            )}
            <IconButton
              icon={RefreshCw}
              size={16}
              label={t('live.server.browser.refresh')}
              onClick={() => void loadSnapshot(target.sessionId)}
            />
            <IconButton icon={X} size={18} label={t('common.close')} onClick={closeWorkerDrawer} />
          </div>
        </header>

        <div className="rw-body page chat">
          {loading ? (
            <div className="rw-state">{t('common.loading')}</div>
          ) : error ? (
            <div className="rw-state">
              <span>{error}</span>
              <Button size="sm" icon={RefreshCw} onClick={() => void loadSnapshot(target.sessionId)}>
                {t('live.server.browser.refresh')}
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
              empty={<div className="rw-state">{t('reports.drawer.empty')}</div>}
              loading={<div className="rw-state">{t('common.loading')}</div>}
            />
          )}
        </div>

        <footer className="rw-foot">
          <span>{t('reports.drawer.footerHint')}</span>
          {(meta?.turnCount ?? 0) > 0 && (
            <span>{t('reports.drawer.turns', { n: meta!.turnCount ?? 0 })}</span>
          )}
        </footer>
      </aside>
    </>,
    document.body,
  )
}
