/**
 * Chat Top Bar Real-Time "Plugin Injection Pill" (`🧩 N 插件 · Xk tok`, 0.2.0 Phase 1).
 *
 * Calls `GET /api/v1/sessions/:id/injection-summary`, `PATCH /api/v1/sessions/:id/plugin-overrides`,
 * and `POST /api/v1/sessions/:id/reload-tools` to inspect mounted plugins, tool counts, prompt/context
 * token budgets, toggle per-session overrides, and explicitly reload the frozen tool epoch.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { RefreshCw, ShieldAlert } from 'lucide-react'
import { Button, Pill } from '../../ui'
import { useLang, useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { getHub, useHub } from '../../lib/api/hub'
import {
  fetchSessionInjectionSummary,
  formatCompactTokens,
  reloadSessionTools,
  resolvePluginText,
  setSessionPluginOverride,
  type SessionInjectionSummary,
  type SessionPluginInjectionItem,
} from '../../lib/api/plugins'
import './plugin-injection-pill.css'

function statusTone(status: SessionPluginInjectionItem['status']): 'ok' | 'info' | 'warn' | undefined {
  switch (status) {
    case 'active': return 'ok'
    case 'folded': return 'info'
    case 'pending_reload':
    case 'skipped_privacy': return 'warn'
    default: return undefined
  }
}

export function PluginInjectionPill({
  sessionId,
  live,
  compact = false,
}: {
  sessionId: string
  live: boolean
  compact?: boolean
}) {
  const t = useT()
  const lang = useLang()
  const { toast } = useStore()
  const hub = useHub()
  const hubIdentity = hub ? `${hub.url}\0${hub.token}` : ''

  const [open, setOpen] = useState(false)
  const [summary, setSummary] = useState<SessionInjectionSummary | null>(null)
  const [loading, setLoading] = useState(false)
  const [err, setErr] = useState(false)
  const [busyPluginId, setBusyPluginId] = useState<string | null>(null)
  const [reloading, setReloading] = useState(false)
  const [pos, setPos] = useState<{ top: number; right: number }>({ top: 44, right: 16 })

  const btnRef = useRef<HTMLButtonElement>(null)
  const popRef = useRef<HTMLDivElement>(null)
  const reqIdRef = useRef(0)

  const loadSummary = useCallback(async () => {
    if (!live || !sessionId || !hubIdentity || !getHub()) return
    const reqId = ++reqIdRef.current
    setLoading(true)
    setErr(false)
    try {
      const next = await fetchSessionInjectionSummary(sessionId)
      if (reqId !== reqIdRef.current) return
      setSummary(next)
    } catch {
      if (reqId !== reqIdRef.current) return
      setErr(true)
    } finally {
      if (reqId === reqIdRef.current) setLoading(false)
    }
  }, [live, sessionId, hubIdentity])

  useEffect(() => {
    // Invalidate any in-flight load/toggle/reload when session or Hub switches, and clear stale UI state.
    reqIdRef.current++
    setSummary(null)
    setErr(false)
    setLoading(false)
    setBusyPluginId(null)
    setReloading(false)
    setOpen(false)
    if (!live || !sessionId || !hubIdentity || !getHub()) return
    void loadSummary()
    return () => {
      reqIdRef.current++
    }
  }, [live, sessionId, hubIdentity, loadSummary])

  const updatePopoverPos = useCallback(() => {
    const rect = btnRef.current?.getBoundingClientRect()
    if (!rect || typeof window === 'undefined') return
    const right = Math.max(12, window.innerWidth - rect.right)
    const top = Math.min(window.innerHeight - 120, rect.bottom + 6)
    setPos({ top, right })
  }, [])

  useEffect(() => {
    if (!open) return
    updatePopoverPos()
    void loadSummary()
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null
      if (btnRef.current?.contains(target) || popRef.current?.contains(target)) return
      setOpen(false)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing && e.keyCode !== 229) setOpen(false)
    }
    const onResize = () => updatePopoverPos()
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    window.addEventListener('resize', onResize)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('resize', onResize)
    }
  }, [open, loadSummary, updatePopoverPos])

  if (!live || !sessionId) return null

  const activeCount = summary?.activePluginCount ?? 0
  const compactTok = formatCompactTokens(summary?.totalTokens ?? 0)
  const label = compact
    ? `🧩 ${activeCount}`
    : activeCount > 0 || (summary?.totalTokens ?? 0) > 0
      ? `🧩 ${t('plugins.pill.label', { count: activeCount, tokens: compactTok })}`
      : `🧩 ${t('plugins.pill.labelZero')}`

  const handleToggle = async (plugin: SessionPluginInjectionItem) => {
    if (!plugin.globalEnabled || busyPluginId) return
    const reqId = ++reqIdRef.current
    setBusyPluginId(plugin.pluginId)
    try {
      const res = await setSessionPluginOverride(sessionId, plugin.pluginId, !plugin.effectiveEnabled)
      if (reqId !== reqIdRef.current) return
      setSummary(res.summary)
      setErr(false)
    } catch {
      if (reqId !== reqIdRef.current) return
      toast(t('plugins.pill.toggleFailed'))
    } finally {
      if (reqId === reqIdRef.current) setBusyPluginId(null)
    }
  }

  const handleReload = async () => {
    if (reloading) return
    const reqId = ++reqIdRef.current
    setReloading(true)
    try {
      const res = await reloadSessionTools(sessionId)
      if (reqId !== reqIdRef.current) return
      setSummary(res.summary)
      setErr(false)
      toast(t('plugins.pill.reloaded'))
    } catch {
      if (reqId !== reqIdRef.current) return
      toast(t('plugins.pill.reloadFailed'))
    } finally {
      if (reqId === reqIdRef.current) setReloading(false)
    }
  }

  return (
    <span className="plugin-pill-wrap">
      <button
        ref={btnRef}
        type="button"
        className={`plugin-pill-btn${open ? ' is-open' : ''}${summary?.needsReload ? ' has-reload' : ''}`}
        aria-label={t('plugins.pill.aria')}
        aria-expanded={open}
        data-testid="chat-plugin-injection-pill"
        onClick={() => setOpen((v) => !v)}
      >
        <span>{label}</span>
        {summary?.needsReload && <span className="plugin-pill-dot" aria-hidden />}
      </button>

      {open && typeof document !== 'undefined' && createPortal(
        <div
          ref={popRef}
          className="plugin-pill-popover"
          style={{ top: pos.top, right: pos.right }}
          role="dialog"
          aria-label={t('plugins.pill.title')}
          data-testid="chat-plugin-injection-popover"
        >
          <div className="plugin-pill-head">
            <div className="plugin-pill-head-meta">
              <h4 className="plugin-pill-title">{t('plugins.pill.title')}</h4>
              <span className="plugin-pill-sub">
                {summary?.epochId
                  ? t('plugins.pill.epoch', { epoch: summary.epochId.slice(0, 12) })
                  : t('plugins.pill.epochNone')}
              </span>
              {summary && (
                <span className="plugin-pill-sub">
                  {t('plugins.pill.tokensSummary', {
                    schema: formatCompactTokens(summary.schemaTokens),
                    prompt: formatCompactTokens(summary.promptTokens),
                    context: formatCompactTokens(summary.contextTokens),
                  })}
                </span>
              )}
            </div>
            <Button size="sm" variant="ghost" icon={RefreshCw} disabled={loading} onClick={() => void loadSummary()}>
              {t('plugins.workerRuns.refresh')}
            </Button>
          </div>

          {summary?.privacy === 'sensitive' && (
            <div className="plugin-pill-notice row gap-2" role="status">
              <ShieldAlert size={14} style={{ flexShrink: 0, marginTop: 1 }} aria-hidden />
              <span>{t('plugins.pill.sensitiveNotice')}</span>
            </div>
          )}

          {summary?.needsReload && (
            <div className="plugin-pill-notice" role="status">
              {t('plugins.pill.needsReload')}
            </div>
          )}

          {loading && !summary ? (
            <span className="plugin-pill-sub">{t('plugins.pill.loading')}</span>
          ) : err && !summary ? (
            <span className="plugin-pill-sub">{t('plugins.pill.error')}</span>
          ) : (summary?.plugins.length ?? 0) === 0 ? (
            <span className="plugin-pill-sub">{t('plugins.pill.empty')}</span>
          ) : (
            <ul className="plugin-pill-list">
              {summary!.plugins.map((p) => {
                const name = resolvePluginText(p.displayName, lang) || p.pluginId
                const toolText = p.foldedToolCount > 0
                  ? t('plugins.pill.toolsFolded', { direct: p.directToolCount, folded: p.foldedToolCount })
                  : p.officialToolCount > 0 && p.directToolCount === 0
                    ? t('plugins.pill.officialTools', { count: p.officialToolCount })
                    : t('plugins.pill.toolsMeta', { direct: p.directToolCount })
                const disabledToggle = !p.globalEnabled || p.status === 'skipped_privacy' || busyPluginId === p.pluginId
                return (
                  <li key={p.pluginId} className="plugin-pill-item" data-plugin-id={p.pluginId}>
                    <div className="plugin-pill-item-main">
                      <div className="plugin-pill-item-row">
                        <span className="plugin-pill-item-name" title={p.pluginId}>{name}</span>
                        <Pill>{t(`plugins.tier.${p.trustTier}`)}</Pill>
                        <Pill tone={statusTone(p.status)}>{t(`plugins.pill.status.${p.status}`)}</Pill>
                      </div>
                      <div className="plugin-pill-item-meta">
                        <span>{toolText}</span>
                        <span>{t('plugins.pill.tokenShort', { tokens: formatCompactTokens(p.totalTokens) })}</span>
                      </div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={p.effectiveEnabled}
                      aria-label={name}
                      disabled={disabledToggle}
                      className="plugin-pill-toggle"
                      data-testid={`plugin-override-toggle-${p.slug}`}
                      onClick={() => void handleToggle(p)}
                    />
                  </li>
                )
              })}
            </ul>
          )}

          <div className="plugin-pill-foot">
            <span className="plugin-pill-sub">
              {summary?.surfaceHash ? `#${summary.surfaceHash.slice(0, 8)}` : ''}
            </span>
            <Button
              size="sm"
              variant={summary?.needsReload ? 'primary' : 'secondary'}
              icon={RefreshCw}
              disabled={reloading || loading}
              data-testid="plugin-reload-tools-btn"
              onClick={() => void handleReload()}
            >
              {reloading ? t('plugins.pill.reloading') : t('plugins.pill.reload')}
            </Button>
          </div>
        </div>,
        document.body,
      )}
    </span>
  )
}
