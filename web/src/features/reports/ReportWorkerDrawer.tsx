/**
 * Global read-only drawer for inspecting periodic report worker sessions (`报告员`).
 * Never appears in the main chat sidebar; opened from:
 *   1. Floating chip `[[worker:<sessionId>|...]]` inside Super Agent's chat message
 *   2. Document right sidebar (`AboutPanel`) on daily journals, weekly/monthly reviews, and synced project docs
 *   3. Settings → Daily digest recent periodic reports history
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Archive, ExternalLink, FileText, Info, Lock, RefreshCw } from 'lucide-react'
import { X } from '../../ui/icons'
import type { PageProps } from '../../App'
import { Button, IconButton } from '../../ui'
import { useT } from '../../lib/i18n'
import { hubClient } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import { getHub } from '../../lib/api/hub'
import { loadProtocol, type SessionEvent, type SessionMeta } from '../../lib/api/protocol'
import { projectAll } from '../../lib/api/timeline'
import { loadOlderWorkerHistory, loadWorkerSessionTrace } from '../../lib/api/workerHistory'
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

type DrawerIssue =
  | { kind: 'not_found' }
  | { kind: 'forbidden' }
  | { kind: 'archived' }
  | { kind: 'offline' }
  | { kind: 'network' }

function classifyDrawerError(err: unknown): DrawerIssue {
  if (isApiError(err)) {
    if (err.status === 404 || err.code === 'E_SESSION_NOT_FOUND' || err.code === 'E_NOT_FOUND') {
      return { kind: 'not_found' }
    }
    if (
      err.status === 401
      || err.status === 403
      || err.code === 'E_FORBIDDEN'
      || err.code === 'E_UNAUTHENTICATED'
      || err.code === 'E_TOKEN_REVOKED'
      || err.code === 'E_SCOPE_DENIED'
    ) {
      return { kind: 'forbidden' }
    }
    if (err.status === 410 || err.code === 'E_SESSION_ARCHIVED' || err.code === 'E_ARCHIVED') {
      return { kind: 'archived' }
    }
  }
  return { kind: 'network' }
}

export function ReportWorkerDrawer({ go }: { go: PageProps['go'] }) {
  const t = useT()
  const [target, setTarget] = useState<WorkerDrawerTarget | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [issue, setIssue] = useState<DrawerIssue | null>(null)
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
    setLoadingOlder(false)
    setIssue(null)
    setMeta(null)
    setTranscript(EMPTY_TRANSCRIPT)
    setHasMore(false)
    rawEventsRef.current = []
    firstSeqRef.current = null
    if (!getHub()) {
      setIssue({ kind: 'offline' })
      setLoading(false)
      return
    }
    try {
      const proto = protoRef.current ?? (await loadProtocol())
      if (reqId !== reqIdRef.current) return
      protoRef.current = proto
      const trace = await loadWorkerSessionTrace(hubClient, proto, sessionId, {
        isStale: () => reqId !== reqIdRef.current,
      })
      if (reqId !== reqIdRef.current) return
      rawEventsRef.current = trace.events
      firstSeqRef.current = trace.oldestSeq
      setMeta(trace.session)
      setHasMore(trace.hasMore)
      setTranscript(foldSessionEvents(proto, trace.events))
    } catch (e) {
      if (reqId !== reqIdRef.current) return
      setIssue(classifyDrawerError(e))
    } finally {
      if (reqId === reqIdRef.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!target) {
      reqIdRef.current++
      setLoadingOlder(false)
      return
    }
    void loadSnapshot(target.sessionId)
  }, [target, loadSnapshot])

  useEffect(() => {
    if (!target) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || e.keyCode === 229) return
      e.stopPropagation()
      closeWorkerDrawer()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [target])

  const loadOlder = useCallback(async () => {
    if (!target || loadingOlder || !hasMore || firstSeqRef.current === null) return
    const beforeSeq = firstSeqRef.current
    const reqId = reqIdRef.current
    const activeSid = target.sessionId
    setLoadingOlder(true)
    try {
      const proto = protoRef.current ?? (await loadProtocol())
      if (reqId !== reqIdRef.current) return
      protoRef.current = proto
      const older = await loadOlderWorkerHistory(
        hubClient,
        proto,
        activeSid,
        rawEventsRef.current,
        beforeSeq,
        { isStale: () => reqId !== reqIdRef.current },
      )
      if (reqId !== reqIdRef.current) return
      if (older.events.length !== rawEventsRef.current.length) {
        rawEventsRef.current = older.events
        setTranscript(foldSessionEvents(proto, older.events))
      }
      firstSeqRef.current = older.oldestSeq
      setHasMore(older.hasMore)
    } catch {
      // Non-fatal; user can retry scrolling up
    } finally {
      if (reqId === reqIdRef.current) setLoadingOlder(false)
    }
  }, [target, loadingOlder, hasMore])

  if (!target) return null

  const title = meta?.title?.trim() || target.title || t('reports.drawer.defaultTitle')
  const isArchived = meta?.state === 'archived' || target.workerState === 'archived'
  const stateLabel = meta
    ? meta.state === 'running'
      ? t('reports.state.running')
      : meta.state === 'archived'
        ? t('reports.state.archived')
        : t('reports.state.done')
    : target.workerState === 'archived'
      ? t('reports.state.archived')
      : null

  const effectiveIssue: DrawerIssue | null = issue
    ?? (!loading && isArchived && transcript.nodes.length === 0 ? { kind: 'archived' } : null)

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
        data-testid="report-worker-drawer"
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
              {stateLabel && <span className="rw-tag">{stateLabel}</span>}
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
          ) : effectiveIssue ? (
            <div className="rw-state rw-unavailable" role="status" data-testid="rw-unavailable" data-reason={effectiveIssue.kind}>
              {effectiveIssue.kind === 'forbidden' ? (
                <Lock size={20} className="rw-state-ic" aria-hidden />
              ) : effectiveIssue.kind === 'archived' ? (
                <Archive size={20} className="rw-state-ic" aria-hidden />
              ) : (
                <Info size={20} className="rw-state-ic" aria-hidden />
              )}
              {effectiveIssue.kind === 'not_found' && (
                <>
                  <strong className="rw-state-title">{t('reports.drawer.notFoundTitle')}</strong>
                  <p className="rw-state-desc">{t('reports.drawer.notFoundBody')}</p>
                </>
              )}
              {effectiveIssue.kind === 'forbidden' && (
                <>
                  <strong className="rw-state-title">{t('reports.drawer.forbiddenTitle')}</strong>
                  <p className="rw-state-desc">{t('reports.drawer.forbiddenBody')}</p>
                </>
              )}
              {effectiveIssue.kind === 'archived' && (
                <>
                  <strong className="rw-state-title">{t('reports.drawer.archivedTitle')}</strong>
                  <p className="rw-state-desc">{t('reports.drawer.archivedBody')}</p>
                </>
              )}
              {effectiveIssue.kind === 'offline' && (
                <>
                  <strong className="rw-state-title">{t('reports.drawer.offlineTitle')}</strong>
                  <p className="rw-state-desc">{t('reports.drawer.offlineBody')}</p>
                </>
              )}
              {effectiveIssue.kind === 'network' && (
                <p className="rw-state-desc">{t('reports.drawer.loadFailed')}</p>
              )}
              <span className="rw-state-ref">{t('reports.drawer.sessionRef', { id: target.sessionId })}</span>
              {effectiveIssue.kind === 'network' ? (
                <Button size="sm" icon={RefreshCw} onClick={() => void loadSnapshot(target.sessionId)}>
                  {t('live.server.browser.refresh')}
                </Button>
              ) : (
                <Button size="sm" variant="secondary" onClick={closeWorkerDrawer}>
                  {t('common.close')}
                </Button>
              )}
            </div>
          ) : (
            <>
              {isArchived && (
                <div className="rw-archived-banner" role="status" data-testid="rw-archived-banner">
                  <Archive size={14} aria-hidden />
                  <span>{t('reports.drawer.archivedBanner')}</span>
                </div>
              )}
              <OrcaTranscript
                key={target.sessionId}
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
                loading={null}
              />
            </>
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
