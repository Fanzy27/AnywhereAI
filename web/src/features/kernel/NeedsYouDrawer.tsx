/**
 * Permanent Core Microkernel TopBar "Needs You (N)" Drawer (`0.2.0` Phase 3, `design-final.md` §2.2 & ADR-2).
 *
 * ALWAYS available in the TopBar even when `anywhere.inbox` is disabled or completely uninstalled!
 * Surfaces and resolves ONLY Core Microkernel HITL primitives:
 *  - `app_request` approvals & `ask_user` questions (`POST /api/v1/sessions/:id/answers`)
 *  - `session_action_confirmations` (`POST /api/v1/session-confirmations/:id/decide`)
 *  - `human_lease_wait_queue` items & Human-Stop (`POST /api/v1/sessions/:id/stop`)
 */
import { useState } from 'react'
import { AlertCircle, Check, ExternalLink, Hand, ShieldAlert, Square, X } from 'lucide-react'
import { useT } from '../../lib/i18n'
import {
  answerKernelHitlRequest,
  decideKernelConfirmation,
  stopSessionFromHitl,
  useKernelHitl,
} from '../../lib/api/hitl'
import type { PageId } from '../../lib/router'

export interface NeedsYouDrawerProps {
  go: (p: PageId, param?: string) => void
  compact?: boolean
}

function makeIdemKey(prefix: string, id: string): string {
  return `${prefix}:${id}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`
}

export function NeedsYouDrawer({ go, compact = false }: NeedsYouDrawerProps) {
  const t = useT()
  const { data, loading, error: loadError, refresh } = useKernelHitl(true)
  const [open, setOpen] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({})

  const count = data.totalCount

  const handleApprove = async (sessionId: string, requestId: string, decision: 'allow_once' | 'deny') => {
    setBusyId(requestId)
    setActionError(null)
    try {
      await answerKernelHitlRequest(sessionId, {
        requestId,
        decision,
        idempotencyKey: makeIdemKey('hitl_app', requestId),
      })
      await refresh()
    } catch (err) {
      setActionError(err instanceof Error ? err.message : t('hitl.actionFailed'))
    } finally {
      setBusyId(null)
    }
  }

  const handleAnswerQuestion = async (sessionId: string, requestId: string, questionId: string, valueOverride?: string) => {
    const val = (valueOverride ?? replyDrafts[requestId] ?? '').trim()
    if (!val) return
    setBusyId(requestId)
    setActionError(null)
    try {
      await answerKernelHitlRequest(sessionId, {
        requestId,
        answers: { [questionId]: val },
        idempotencyKey: makeIdemKey('hitl_q', requestId),
      })
      setReplyDrafts((prev) => {
        const next = { ...prev }
        delete next[requestId]
        return next
      })
      await refresh()
    } catch (err) {
      setActionError(err instanceof Error ? err.message : t('hitl.actionFailed'))
    } finally {
      setBusyId(null)
    }
  }

  const handleConfirmation = async (id: string, decision: 'approve' | 'deny') => {
    setBusyId(id)
    setActionError(null)
    try {
      await decideKernelConfirmation(id, decision)
      await refresh()
    } catch (err) {
      setActionError(err instanceof Error ? err.message : t('hitl.actionFailed'))
    } finally {
      setBusyId(null)
    }
  }

  const handleStop = async (sessionId: string) => {
    setBusyId(sessionId)
    setActionError(null)
    try {
      await stopSessionFromHitl(sessionId)
      await refresh()
    } catch (err) {
      setActionError(err instanceof Error ? err.message : t('hitl.actionFailed'))
    } finally {
      setBusyId(null)
    }
  }

  const displayError = actionError || loadError

  // Stay quiet in the TopBar when there are zero pending HITL requests; light up immediately once `count > 0`
  // (or remain mounted while the user has the drawer open to finish reviewing).
  if (count === 0 && !open) return null

  return (
    <div style={{ position: 'relative', display: 'inline-flex', alignItems: 'center' }} className="no-drag">
      <button
        type="button"
        className="strip-action"
        data-testid="kernel-needs-you-btn"
        aria-expanded={open}
        aria-label={`${t('hitl.needsYou')} (${count})`}
        onClick={() => {
          setOpen((v) => !v)
          if (!open) {
            setActionError(null)
            void refresh()
          }
        }}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 5,
          width: 'auto',
          minWidth: 'auto',
          whiteSpace: 'nowrap',
          flex: 'none',
          padding: compact ? '4px 7px' : '4px 9px',
          borderRadius: 999,
          fontSize: 12,
          fontWeight: count > 0 ? 600 : 500,
          color: count > 0 ? 'var(--warn, #d97706)' : 'var(--text-2)',
          background: count > 0 ? 'rgba(217, 119, 6, 0.12)' : 'transparent',
        }}
      >
        <Hand size={14} aria-hidden />
        {!compact && <span>{t('hitl.needsYou')}</span>}
        <span data-testid="kernel-needs-you-count">({count})</span>
      </button>

      {open && (
        <div
          role="dialog"
          aria-label={t('hitl.needsYou')}
          data-testid="kernel-needs-you-drawer"
          style={{
            position: 'fixed',
            top: 44,
            right: 12,
            width: 'min(400px, calc(100vw - 24px))',
            maxHeight: 'min(76vh, 620px)',
            display: 'flex',
            flexDirection: 'column',
            borderRadius: 12,
            border: '1px solid var(--border)',
            background: 'var(--bg-elevated, var(--bg))',
            boxShadow: '0 14px 36px rgba(0, 0, 0, 0.22)',
            zIndex: 1200,
            overflow: 'hidden',
          }}
        >
          <header
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '10px 12px',
              borderBottom: '1px solid var(--border)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <Hand size={15} aria-hidden />
              <strong style={{ fontSize: 13 }}>{t('hitl.needsYou')} ({count})</strong>
            </div>
            <button
              type="button"
              className="strip-action"
              onClick={() => setOpen(false)}
              aria-label={t('common.close')}
            >
              <X size={14} aria-hidden />
            </button>
          </header>

          <div style={{ flex: 1, overflowY: 'auto', padding: 12, display: 'flex', flexDirection: 'column', gap: 10 }}>
            {displayError && (
              <div
                role="alert"
                data-testid="kernel-needs-you-error"
                style={{
                  fontSize: 12,
                  padding: '8px 10px',
                  borderRadius: 8,
                  border: '1px solid var(--danger, #dc2626)',
                  color: 'var(--danger, #dc2626)',
                  background: 'rgba(220, 38, 38, 0.08)',
                }}
              >
                {displayError}
              </div>
            )}

            {count === 0 && !loading && (
              <p style={{ margin: '12px 0', fontSize: 13, color: 'var(--fg-muted)', textAlign: 'center' }} data-testid="kernel-needs-you-empty">
                {t('hitl.empty')}
              </p>
            )}

            {data.appRequests.map((req) => {
              const firstQ = req.questions?.[0]
              const isBusy = busyId === req.requestId
              const isPrivate = req.privacy && req.privacy !== 'normal'
              const heading = isPrivate
                ? t('hitl.privateRequest')
                : (req.action || req.title || req.requestId)
              const allowFreeText = firstQ?.allowFreeText !== false
              return (
                <div
                  key={`${req.sessionId}:${req.requestId}`}
                  data-testid={`hitl-app-request-${req.requestId}`}
                  style={{
                    border: '1px solid var(--border)',
                    borderRadius: 8,
                    padding: 10,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 6,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, fontWeight: 600 }}>
                      <AlertCircle size={13} aria-hidden />
                      {heading}
                    </span>
                    <button
                      type="button"
                      className="strip-action"
                      onClick={() => { setOpen(false); go('chat', req.sessionId) }}
                      title={t('hitl.openSession')}
                    >
                      <ExternalLink size={13} aria-hidden />
                    </button>
                  </div>
                  {!isPrivate && req.detail && <div style={{ fontSize: 12, color: 'var(--fg-muted)' }}>{req.detail}</div>}
                  {req.kind === 'question' && firstQ ? (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 4 }}>
                      {!isPrivate && firstQ.options && firstQ.options.length > 0 && (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                          {firstQ.options.map((opt) => (
                            <button
                              key={opt.id}
                              type="button"
                              className="btn btn-sm"
                              disabled={isBusy}
                              onClick={() => void handleAnswerQuestion(req.sessionId, req.requestId, firstQ.id, opt.id)}
                              title={opt.hint}
                            >
                              {opt.label}
                            </button>
                          ))}
                        </div>
                      )}
                      {!isPrivate && allowFreeText && (
                        <div style={{ display: 'flex', gap: 6 }}>
                          <input
                            type="text"
                            value={replyDrafts[req.requestId] ?? ''}
                            onChange={(e) => setReplyDrafts((prev) => ({ ...prev, [req.requestId]: e.target.value }))}
                            placeholder={t('hitl.answerPlaceholder')}
                            style={{ flex: 1, fontSize: 12, padding: '4px 8px', borderRadius: 6, border: '1px solid var(--border)' }}
                          />
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={isBusy || !(replyDrafts[req.requestId] ?? '').trim()}
                            onClick={() => void handleAnswerQuestion(req.sessionId, req.requestId, firstQ.id)}
                          >
                            {t('hitl.sendAnswer')}
                          </button>
                        </div>
                      )}
                      {isPrivate && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => { setOpen(false); go('chat', req.sessionId) }}
                        >
                          {t('hitl.openSession')}
                        </button>
                      )}
                    </div>
                  ) : req.kind === 'approval' ? (
                    <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={isBusy}
                        onClick={() => void handleApprove(req.sessionId, req.requestId, 'allow_once')}
                      >
                        <Check size={12} aria-hidden /> {t('hitl.approve')}
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={isBusy}
                        onClick={() => void handleApprove(req.sessionId, req.requestId, 'deny')}
                      >
                        {t('hitl.deny')}
                      </button>
                    </div>
                  ) : (
                    <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => { setOpen(false); go('chat', req.sessionId) }}
                      >
                        {t('hitl.openSession')}
                      </button>
                    </div>
                  )}
                </div>
              )
            })}

            {data.confirmations.map((cf) => {
              const isBusy = busyId === cf.id
              const label = cf.privacy && cf.privacy !== 'normal'
                ? t('hitl.privateConfirmation')
                : (cf.reason || cf.sessionTitle || cf.id)
              return (
                <div
                  key={cf.id}
                  data-testid={`hitl-confirmation-${cf.id}`}
                  style={{
                    border: '1px solid var(--border)',
                    borderRadius: 8,
                    padding: 10,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 6,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, fontWeight: 600 }}>
                      <ShieldAlert size={13} aria-hidden />
                      {label}
                    </span>
                    <button
                      type="button"
                      className="strip-action"
                      onClick={() => { setOpen(false); go('chat', cf.sessionId) }}
                    >
                      <ExternalLink size={13} aria-hidden />
                    </button>
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={isBusy}
                      onClick={() => void handleConfirmation(cf.id, 'approve')}
                    >
                      {t('hitl.approve')}
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={isBusy}
                      onClick={() => void handleConfirmation(cf.id, 'deny')}
                    >
                      {t('hitl.deny')}
                    </button>
                  </div>
                </div>
              )
            })}

            {data.waitingHumanLease.map((w) => (
              <div
                key={w.id}
                data-testid={`hitl-lease-${w.id}`}
                style={{
                  border: '1px solid var(--border)',
                  borderRadius: 8,
                  padding: 10,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                }}
              >
                <span style={{ fontSize: 12 }}>{w.title}</span>
                <div style={{ display: 'flex', gap: 4 }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => { setOpen(false); go('chat', w.sessionId) }}
                  >
                    {t('hitl.openSession')}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busyId === w.sessionId}
                    onClick={() => void handleStop(w.sessionId)}
                    title={t('hitl.stopSession')}
                  >
                    <Square size={11} aria-hidden />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
