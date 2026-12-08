/**
 * Source detail → Analysis (design §9 step 2): model configuration, window queue, 24h usage, the graded approval
 * preset and the recent windows. Honest by construction: everything shown comes from
 * `GET /sources/:id/analysis` / `GET /windows`; an unconfigured model says so instead of pretending to work.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Check, Play } from 'lucide-react'
import { Copy, MessageCircle, RefreshCw } from '../../ui/icons'
import type { PageProps } from '../../App'
import { useLang, useT } from '../../lib/i18n'
import { copyText } from '../../lib/clipboard'
import { useStore } from '../../lib/store'
import { isApiError } from '../../lib/api/client'
import { Button, ConfirmDialog, Skeleton, cx } from '../../ui'
import {
  analysisUnavailableReason, errorCodeOf, getAnalysis, listWindows, policyPresetOf, putPolicy, retryWindow, runAnalysis,
  type AnalysisBlockReason, type CandidateKind, type PolicyPreset, type SourceAnalysis, type SourceWindow,
} from '../../lib/api/extraction'
import { errText } from '../live/errors'
import { MonitorSessionDrawer } from './MonitorSessionDrawer'
import './extraction.css'

const PRESETS: PolicyPreset[] = ['conservative', 'daily', 'hands_off']
const CANDIDATE_KINDS: CandidateKind[] = ['doc_patch', 'todo', 'task']

export function SourceAnalysis({ sourceId, go }: { sourceId: string; go?: PageProps['go'] }) {
  const t = useT(), lang = useLang()
  const { toast } = useStore()
  const [status, setStatus] = useState<SourceAnalysis | null>(null)
  const [windows, setWindows] = useState<SourceWindow[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [running, setRunning] = useState(false)
  const [runError, setRunError] = useState<string | null>(null)
  const [policyBusy, setPolicyBusy] = useState(false)
  const [policyError, setPolicyError] = useState<string | null>(null)
  const [pendingPreset, setPendingPreset] = useState<PolicyPreset | null>(null)
  const [retrying, setRetrying] = useState<string | null>(null)
  const [windowError, setWindowError] = useState<string | null>(null)
  const [inspectWindow, setInspectWindow] = useState<SourceWindow | null>(null)
  const alive = useRef(true)
  const loadReqRef = useRef(0)

  const load = useCallback(async (): Promise<void> => {
    const req = ++loadReqRef.current
    setLoading(true); setError(null)
    try {
      const [analysis, list] = await Promise.all([getAnalysis(sourceId), listWindows(sourceId)])
      if (!alive.current || req !== loadReqRef.current) return
      setStatus(analysis); setWindows(list)
      setInspectWindow((cur) => (cur ? (list.find((item) => item.id === cur.id) ?? cur) : null))
    } catch (e) {
      if (alive.current && req === loadReqRef.current) setError(errorCodeOf(e))
    } finally {
      if (alive.current && req === loadReqRef.current) setLoading(false)
    }
  }, [sourceId])

  useEffect(() => {
    alive.current = true
    setInspectWindow(null)
    void load()
    return () => { alive.current = false; loadReqRef.current++ }
  }, [load])

  const fmtTime = (ms: number | undefined): string => {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0 || Math.abs(ms) > 8.64e15) {
      return t('sources.analysis.status.never')
    }
    const d = new Date(ms)
    return Number.isNaN(d.getTime()) ? t('sources.analysis.status.never') : d.toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US')
  }

  const runNow = async (): Promise<void> => {
    if (running || status === null) return
    setRunning(true); setRunError(null)
    try {
      const r = await runAnalysis(sourceId)
      if (!alive.current) return
      const empty = r.windows === 0 && r.candidates === 0 && r.proposals === 0
      toast(empty ? t('sources.analysis.runNone') : t('sources.analysis.runResult', { windows: r.windows, candidates: r.candidates, proposals: r.proposals }), { tone: 'ok' })
      await load()
    } catch (e) {
      if (!alive.current) return
      const code = errorCodeOf(e)
      if (code === 'E_ANALYSIS_UNAVAILABLE') {
        const message = isApiError(e) ? e.message : undefined
        setRunError(t(`sources.analysis.runBlocked.${analysisUnavailableReason(message)}`))
      } else {
        setRunError(t('sources.analysis.runFailed', { error: errText(t, code) }))
      }
    } finally {
      if (alive.current) setRunning(false)
    }
  }

  const savePreset = async (preset: PolicyPreset): Promise<void> => {
    if (policyBusy) return
    setPolicyBusy(true); setPolicyError(null)
    try {
      const policy = await putPolicy(sourceId, {
        preset,
        ...(status?.policy.dailyCap !== undefined ? { dailyCap: status.policy.dailyCap } : {}),
      })
      if (!alive.current) return
      setStatus((s) => (s ? { ...s, policy } : s))
      toast(t('sources.analysis.policy.saved'), { tone: 'ok' })
    } catch (e) {
      if (!alive.current) return
      setPolicyError(t('sources.analysis.policy.saveFailed', { error: errText(t, errorCodeOf(e)) }))
    } finally {
      if (alive.current) { setPolicyBusy(false); setPendingPreset(null) }
    }
  }

  const choosePreset = (preset: PolicyPreset): void => {
    if (!status || policyBusy || preset === currentPreset) return
    // "Hands off" is an explicit opt-in with a confirmation (design §12.2): say what it does before saving.
    if (preset === 'hands_off') { setPendingPreset(preset); return }
    void savePreset(preset)
  }

  const retry = async (id: string): Promise<void> => {
    if (retrying !== null) return
    setRetrying(id); setWindowError(null)
    try {
      const ok = await retryWindow(id)
      if (!alive.current) return
      if (!ok) setWindowError(t('sources.analysis.windows.retryFailed', { error: errText(t, 'E_CONFLICT') }))
      else {
        toast(t('sources.analysis.windows.retried'), { tone: 'ok' })
        const list = await listWindows(sourceId)
        if (!alive.current) return
        setWindows(list)
        setInspectWindow((cur) => (cur ? (list.find((item) => item.id === cur.id) ?? cur) : null))
      }
    } catch (e) {
      if (alive.current) setWindowError(t('sources.analysis.windows.retryFailed', { error: errText(t, errorCodeOf(e)) }))
    } finally {
      if (alive.current) setRetrying(null)
    }
  }

  const copyWindowSession = async (sessionId: string): Promise<void> => {
    const ok = await copyText(sessionId)
    toast(ok ? t('sources.analysis.windows.sessionCopied') : t('sources.analysis.windows.sessionCopyFailed'), { tone: ok ? 'ok' : 'danger' })
  }

  const closeInspect = useCallback(() => setInspectWindow(null), [])

  const currentPreset = status ? policyPresetOf(status.policy) : undefined
  const blocked: AnalysisBlockReason | null =
    status === null ? null
      : status.paused ? 'paused'
      : !status.cloudAnalysis ? 'cloud_off'
      : !status.configured ? 'model'
      : null
  const counts = status === null ? [] : CANDIDATE_KINDS.map((kind) => [kind, status.candidates24h[kind] ?? 0] as const).filter(([, n]) => n > 0)

  if (loading && status === null) {
    return (
      <div className="sources-analysis" role="status" aria-label={t('sources.analysis.loading')}>
        <Skeleton w="35%" h={18} />
        <div className="sources-analysis-stats">{[0, 1, 2, 3].map((i) => <Skeleton key={i} w="100%" h={56} />)}</div>
      </div>
    )
  }
  if (status === null) {
    return (
      <div className="sources-analysis">
        <p className="sources-error" role="alert">
          {t('sources.analysis.loadError', { error: errText(t, error ?? 'E_NETWORK') })}{' '}
          <button type="button" className="ext-link" onClick={() => void load()}>{t('sources.analysis.retry')}</button>
        </p>
      </div>
    )
  }

  return (
    <div className="sources-analysis">
      <div className="row between gap-3 wrap">
        <div className="sources-analysis-head">
          <h3>{t('sources.analysis.title')}</h3>
          <p>{t('sources.analysis.sub')}</p>
        </div>
        <Button variant="ghost" icon={RefreshCw} aria-label={t('sources.analysis.refresh')} disabled={loading} onClick={() => void load()} />
      </div>

      {error && (
        <p className="sources-error" role="alert">
          {t('sources.analysis.loadError', { error: errText(t, error) })}{' '}
          <button type="button" className="ext-link" onClick={() => void load()}>{t('sources.analysis.retry')}</button>
        </p>
      )}

      {!status.configured && (
        <div className="sources-analysis-note stack gap-2">
          <strong>{t('sources.analysis.unconfigured.title')}</strong>
          <p>{t('sources.analysis.unconfigured.body')}</p>
          <div>
            <Button size="sm" variant="secondary" onClick={() => { window.location.hash = '#/settings/agents?tab=model' }} data-testid="sources-analysis-config-model">
              {t('live.monitor.configureAgent')}
            </Button>
          </div>
        </div>
      )}
      {status.paused && <p className="sources-warning">{t('sources.analysis.paused')}</p>}
      {!status.cloudAnalysis && <p className="sources-warning">{t('sources.analysis.cloudOff')}</p>}
      {status.lastError && <p className="sources-warning">{t('sources.analysis.lastError', { error: status.lastError })}</p>}

      <dl className="sources-analysis-stats">
        <div>
          <dt>{t('sources.analysis.status.pending')}</dt>
          <dd className="tabular">{status.pendingWindows}</dd>
        </div>
        <div>
          <dt>{t('sources.analysis.status.processing')}</dt>
          <dd className="tabular">{status.processingWindows}</dd>
        </div>
        <div>
          <dt>{t('sources.analysis.tokens24h')}</dt>
          <dd className="tabular">{status.tokens24h.toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US')}</dd>
        </div>
        <div>
          <dt>{t('sources.analysis.status.model')}</dt>
          <dd>{status.model ?? t('sources.analysis.status.modelUnknown')}</dd>
        </div>
        <div>
          <dt>{t('sources.analysis.candidates24h')}</dt>
          <dd className="sources-analysis-chips">
            {counts.length > 0
              ? counts.map(([kind, n]) => (
                  <span key={kind} className="sources-analysis-chip">
                    {t(`sources.analysis.kind.${kind}`)} {n}
                  </span>
                ))
              : <span className="faint">{t('sources.analysis.candidates24h.none')}</span>}
          </dd>
        </div>
        <div>
          <dt>{t('sources.analysis.status.last')}</dt>
          <dd>{fmtTime(status.lastProcessedAt)}</dd>
        </div>
      </dl>

      <div className="sources-analysis-run">
        <Button variant="primary" className="sources-pill-cta" icon={Play} disabled={running || blocked !== null} onClick={() => void runNow()}>
          {running ? t('sources.analysis.running') : t('sources.analysis.run')}
        </Button>
        {blocked && <p className="sources-analysis-hint">{t(`sources.analysis.runBlocked.${blocked}`)}</p>}
        {runError && <p className="sources-error" role="alert">{runError}</p>}
      </div>

      <div className="sources-analysis-policy">
        <h3>{t('sources.analysis.policy.title')}</h3>
        <p>{t('sources.analysis.policy.sub')}</p>
        {policyError && <p className="sources-error" role="alert">{policyError}</p>}
        <div className="sources-analysis-presets" role="group" aria-label={t('sources.analysis.policy.title')}>
          {PRESETS.map((preset) => {
            const selected = currentPreset === preset
            const hintKey = preset === 'hands_off' ? 'sources.analysis.policy.handsOffHint' : `sources.analysis.policy.${preset}Hint`
            return (
              <button key={preset} type="button" className={cx('sources-analysis-preset', selected && 'is-selected')}
                aria-pressed={selected} disabled={policyBusy} onClick={() => choosePreset(preset)}>
                <span className="sources-analysis-preset-top">
                  <strong>{t(`sources.analysis.policy.${preset}`)}</strong>
                  {selected && (
                    <span className="sources-analysis-preset-check" aria-hidden>
                      <Check size={11} strokeWidth={2.6} />
                    </span>
                  )}
                </span>
                <span>{t(hintKey)}</span>
              </button>
            )
          })}
        </div>
        {currentPreset === undefined && <p className="sources-analysis-hint">{t('sources.analysis.policy.customHint')}</p>}
      </div>

      <div className="sources-analysis-windows">
        <h3>{t('sources.analysis.windows.title')}</h3>
        {windows.length === 0 ? (
          <p className="ext-faint">{t('sources.analysis.windows.empty')}</p>
        ) : (
          <ol className="sources-window-list">
            {windows.slice(0, 5).map((w) => {
              const sid = w.sessionId
              const inspecting = inspectWindow?.id === w.id
              return (
                <li key={w.id} className={cx(inspecting && 'is-inspecting')}>
                  <div className="sources-window-row">
                    <div className="sources-window-meta">
                      <span className={cx('sources-window-state', `is-${w.state}`)}>{t(`sources.analysis.windows.state.${w.state}`)}</span>
                      <span className="sources-window-tag">{t('sources.analysis.windows.events', { n: w.eventCount })}</span>
                      {sid && (
                        <span className="sources-window-session">
                          {t(w.sessionArchived === true ? 'sources.analysis.windows.sessionArchived' : 'sources.analysis.windows.session')}
                        </span>
                      )}
                      <time className="faint">{fmtTime(w.closedAt)}</time>
                    </div>
                    <div className="sources-window-actions">
                      {w.state === 'failed' && (
                        <Button size="sm" variant="secondary" disabled={retrying !== null} onClick={() => void retry(w.id)}>
                          {retrying === w.id ? t('common.loading') : t('sources.analysis.windows.retry')}
                        </Button>
                      )}
                      {sid && (
                        <Button
                          size="sm"
                          variant={inspecting ? 'secondary' : 'ghost'}
                          icon={MessageCircle}
                          aria-pressed={inspecting}
                          onClick={() => setInspectWindow((cur) => (cur?.id === w.id ? null : w))}
                        >
                          {t('sources.analysis.windows.openSession')}
                        </Button>
                      )}
                      {sid && (
                        <Button size="sm" variant="ghost" icon={Copy} aria-label={t('sources.analysis.windows.copySession')}
                          onClick={() => void copyWindowSession(sid)}>
                          {t('sources.analysis.windows.copySession')}
                        </Button>
                      )}
                    </div>
                  </div>
                  {w.lastError && <p className="ext-error">{w.lastError}</p>}
                </li>
              )
            })}
          </ol>
        )}
        {windowError && <p className="sources-error" role="alert">{windowError}</p>}
      </div>

      <MonitorSessionDrawer
        window={inspectWindow}
        onClose={closeInspect}
        onCopySession={(sid) => void copyWindowSession(sid)}
        go={go}
      />

      <ConfirmDialog
        open={pendingPreset === 'hands_off'}
        title={t('sources.analysis.policy.confirmTitle')}
        body={t('sources.analysis.policy.confirmBody')}
        confirmLabel={t('sources.analysis.policy.confirmCta')}
        onClose={() => setPendingPreset(null)}
        onConfirm={() => { if (pendingPreset) void savePreset(pendingPreset) }}
      />
    </div>
  )
}
