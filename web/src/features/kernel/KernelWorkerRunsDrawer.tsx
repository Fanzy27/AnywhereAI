/**
 * Microkernel Generic Worker Runs Drawer & Run History List (`KernelWorkerRunsDrawer`, 0.2.0 Phase 1).
 *
 * Extracted out of `anywhere.reports` into the permanent microkernel so ANY plugin's `ephemeral_worker`
 * Bot (reports, sources monitor, code reviewer, etc.) can render run histories and inspect full
 * read-only worker execution traces — remaining 100% functional even when `anywhere.reports` is uninstalled.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Archive, ExternalLink, FileText, Info, Lock, RefreshCw } from 'lucide-react'
import { X } from '../../ui/icons'
import type { PageProps } from '../../App'
import { Button, IconButton, Pill } from '../../ui'
import { useLang, useT } from '../../lib/i18n'
import { relTime } from '../../lib/format'
import { hubClient } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import { getHub } from '../../lib/api/hub'
import { loadProtocol, type SessionEvent, type SessionMeta } from '../../lib/api/protocol'
import { projectAll } from '../../lib/api/timeline'
import { loadOlderWorkerHistory, loadWorkerSessionTrace } from '../../lib/api/workerHistory'
import { EMPTY_TRANSCRIPT, foldEvents, type Transcript } from '../../lib/agentEvents'
import {
  closeKernelWorkerDrawer,
  openKernelWorkerDrawer,
  subscribeKernelWorkerDrawer,
  type KernelWorkerDrawerTarget,
  type KernelWorkerRunItem,
} from '../../kernel/workerRuns'
import { OrcaTranscript } from '../orca-chat/OrcaTranscript'
import '../reports/report-worker-drawer.css'

const NOOP = () => {}

const LEGACY_SCOPE_KEY: Record<'daily' | 'weekly' | 'monthly', string> = {
  daily: 'reports.scope.daily',
  weekly: 'reports.scope.weekly',
  monthly: 'reports.scope.monthly',
}

const LEGACY_REPORT_KIND_KEY: Record<string, string> = {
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

/**
 * Reusable run-history list for any plugin's `ephemeral_worker` Bot.
 * Clicking inspect opens the microkernel `KernelWorkerRunsDrawer` trace viewer.
 */
export function KernelWorkerRunsList({
  runs,
  loading = false,
  subtitle,
  emptyText,
  retryingId,
  onRefresh,
  onRetry,
  onInspect,
}: {
  runs: readonly KernelWorkerRunItem[]
  loading?: boolean
  subtitle?: string
  emptyText?: string
  retryingId?: string | null
  onRefresh?: () => void
  onRetry?: (runId: string) => void
  onInspect?: (run: KernelWorkerRunItem) => void
}) {
  const t = useT()
  const lang = useLang()

  const handleInspect = (run: KernelWorkerRunItem) => {
    if (onInspect) {
      onInspect(run)
      return
    }
    if (!run.workerSessionId) return
    openKernelWorkerDrawer(run.workerSessionId, {
      title: run.title,
      ...(run.badges && run.badges.length > 0 ? { tags: run.badges } : {}),
      targetDocPath: run.targetDocPath ?? null,
      workerState: run.workerState ?? null,
    })
  }

  return (
    <div className="stack gap-3" data-testid="kernel-worker-runs-list">
      {(subtitle || onRefresh) && (
        <div className="row between gap-2">
          <span className="settings-hint">{subtitle ?? ''}</span>
          {onRefresh && (
            <Button size="sm" variant="ghost" icon={RefreshCw} disabled={loading} onClick={onRefresh}>
              {t('plugins.workerRuns.refresh')}
            </Button>
          )}
        </div>
      )}
      {runs.length === 0 ? (
        <p className="settings-hint">{emptyText ?? t('plugins.workerRuns.empty')}</p>
      ) : (
        <ul className="settings-home-blocks">
          {runs.map((r) => (
            <li key={r.id} className="settings-home-block">
              <div className="grow stack gap-1">
                <span className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                  <Pill tone={r.statusTone}>{r.statusLabel}</Pill>
                  {r.secondaryLabel && (
                    <Pill tone={r.secondaryTone}>{r.secondaryLabel}</Pill>
                  )}
                  <span>{r.title}</span>
                  <span className="muted">{relTime(new Date(r.timestampMs).toISOString(), lang)}</span>
                </span>
                {r.summary && <span className="settings-hint clamp-2">{r.summary}</span>}
                {r.error && (
                  <span className="settings-hint clamp-1" title={r.error}>
                    {r.error}
                  </span>
                )}
              </div>
              <div className="row gap-1" style={{ alignItems: 'center' }}>
                {r.canRetry && onRetry && (
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={RefreshCw}
                    disabled={retryingId === r.id}
                    onClick={() => onRetry(r.id)}
                  >
                    {t('plugins.workerRuns.retry')}
                  </Button>
                )}
                {r.workerSessionId && (
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={FileText}
                    onClick={() => handleInspect(r)}
                  >
                    {t('plugins.workerRuns.inspect')}
                  </Button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/**
 * Global read-only microkernel drawer for inspecting any plugin `ephemeral_worker` Bot session trace.
 */
export function KernelWorkerRunsDrawer({ go }: { go: PageProps['go'] }) {
  const t = useT()
  const [target, setTarget] = useState<KernelWorkerDrawerTarget | null>(null)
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

  useEffect(() => subscribeKernelWorkerDrawer(setTarget), [])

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
      closeKernelWorkerDrawer()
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

  const title = meta?.title?.trim() || target.title || t('plugins.workerRuns.drawerTitle')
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
    closeKernelWorkerDrawer()
    go(page, param)
  }

  return createPortal(
    <>
      <div className="rw-scrim" onClick={closeKernelWorkerDrawer} aria-hidden />
      <aside
        className="rw-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        data-testid="kernel-worker-runs-drawer"
      >
        <header className="rw-head">
          <div className="rw-head-main">
            <div className="rw-title-row">
              <FileText size={16} aria-hidden />
              <h3 className="rw-title clamp-1">{title}</h3>
            </div>
            <div className="rw-meta-row">
              <span className="rw-tag is-accent">{t('plugins.workerRuns.readonlyBadge')}</span>
              {target.scopeLabel && <span className="rw-tag">{target.scopeLabel}</span>}
              {target.scopeKind && <span className="rw-tag">{t(LEGACY_SCOPE_KEY[target.scopeKind])}</span>}
              {target.periodLabel && <span className="rw-tag">{target.periodLabel}</span>}
              {(target.reportsIncluded ?? []).map((kind) => {
                const k = LEGACY_REPORT_KIND_KEY[kind]
                return <span key={kind} className="rw-tag">{k ? t(k) : kind}</span>
              })}
              {(target.tags ?? []).map((tag) => (
                <span key={tag} className="rw-tag">{tag}</span>
              ))}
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
            <IconButton icon={X} size={18} label={t('common.close')} onClick={closeKernelWorkerDrawer} />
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
                <Button size="sm" variant="secondary" onClick={closeKernelWorkerDrawer}>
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
