/**
 * Mobile Home Screen Widgets — first-time setup wizard, live status & diagnostics,
 * one-tap Android pinning / iOS Widget Gallery guide, real-data widget preview, and saved preferences.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  CalendarDays,
  CheckSquare,
  CloudOff,
  ExternalLink,
  Inbox,
  LayoutGrid,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  SlidersHorizontal,
  Smartphone,
} from 'lucide-react'
import type { PageProps } from '../../App'
import { useStore } from '../../lib/store'
import { useHub, useLiveMode } from '../../lib/api'
import { useLang, useT } from '../../lib/i18n'
import { relTime, clock, dayLabel } from '../../lib/format'
import { ymd } from '../../lib/clock'
import { nativePlatform } from '../../lib/native'
import { Button, Card, ConfirmDialog, Dot, Pill, SectionHeader, Segmented, SelectField, Switch, cx } from '../../ui'
import { Check } from '../../ui/icons'
import { flashSaved } from './prefs'
import { Saved } from './shared'
import {
  WIDGET_CATEGORIES,
  buildWidgetSnapshot,
  evaluateWidgetHealth,
  fallbackWidgetStatus,
  getWidgetPlatformStatus,
  openNativeAppSettings,
  refreshWidgetNative,
  requestPinAndroidWidget,
  resetWidgetConfig,
  saveWidgetConfig,
  syncWidgetToNative,
  useWidgetConfig,
  type WidgetCategory,
  type WidgetConfig,
  type WidgetMaxItems,
  type WidgetPinResult,
  type WidgetPlatformStatus,
  type WidgetRefreshMinutes,
  type WidgetScheduleDays,
} from '../../lib/mobileWidgets'

function categoryIcon(cat: WidgetCategory) {
  if (cat === 'todos') return CheckSquare
  if (cat === 'inbox') return Inbox
  return CalendarDays
}

export function WidgetsSettings({ go }: { go: PageProps['go'] }) {
  const t = useT()
  const lang = useLang()
  const { todos, events, inbox, docs, documentBodies, theme, toast } = useStore()
  const hub = useHub()
  const live = useLiveMode()
  const config = useWidgetConfig()
  const platform = nativePlatform()
  const isMobileOs = platform === 'android' || platform === 'ios'

  // First-time setup wizard shows automatically until saved, or when reopened manually.
  const [wizardMode, setWizardMode] = useState<boolean>(() => !config.configured)
  const [draft, setDraft] = useState<WidgetConfig>(() => config)
  const [previewCat, setPreviewCat] = useState<WidgetCategory>(() => config.defaultCategory)

  const [status, setStatus] = useState<WidgetPlatformStatus>(() => fallbackWidgetStatus(config))
  const [refreshing, setRefreshing] = useState(false)
  const [refreshError, setRefreshError] = useState<{ code: string; message: string } | null>(null)
  const [pinFeedback, setPinFeedback] = useState<{ kind: WidgetCategory; result: WidgetPinResult } | null>(null)
  const [saving, setSaving] = useState(false)

  // Keep draft aligned when external config changes and we're not editing wizard.
  useEffect(() => {
    if (!wizardMode) setDraft(config)
  }, [config, wizardMode])

  useEffect(() => {
    const activeCats = (wizardMode ? draft : config).enabledCategories
    if (!activeCats.includes(previewCat)) {
      setPreviewCat(activeCats[0] ?? 'todos')
    }
  }, [wizardMode, draft, config, previewCat])

  const activeConfig = wizardMode ? draft : config

  const snapshot = useMemo(
    () =>
      buildWidgetSnapshot({
        todos,
        events,
        inbox,
        docs,
        documentBodies,
        config: activeConfig,
        live,
        lang,
        theme,
        hubUrl: hub?.url,
        source: 'app',
      }),
    [todos, events, inbox, docs, documentBodies, activeConfig, live, lang, theme, hub?.url],
  )

  const health = useMemo(
    () => evaluateWidgetHealth({ platform, live, status, config: activeConfig, snapshot }),
    [platform, live, status, activeConfig, snapshot],
  )

  const reloadStatus = useCallback(async (cfg: WidgetConfig = config) => {
    const next = await getWidgetPlatformStatus(cfg)
    setStatus(next)
    return next
  }, [config])

  useEffect(() => {
    void reloadStatus(config)
  }, [reloadStatus, config])

  const projectOptions = useMemo(() => {
    const opts = [{ value: '', label: t('settings.widgets.projectAll'), hint: t('settings.widgets.projectAllHint') }]
    for (const p of snapshot.projects) {
      opts.push({ value: p.path, label: p.title, hint: p.path })
    }
    if (activeConfig.projectFilter && !opts.some((o) => o.value === activeConfig.projectFilter)) {
      opts.push({
        value: activeConfig.projectFilter,
        label: activeConfig.projectFilterLabel || activeConfig.projectFilter,
        hint: activeConfig.projectFilter,
      })
    }
    return opts
  }, [snapshot.projects, activeConfig.projectFilter, activeConfig.projectFilterLabel, t])

  const toggleDraftCategory = (cat: WidgetCategory) => {
    setDraft((prev) => {
      const has = prev.enabledCategories.includes(cat)
      if (has && prev.enabledCategories.length <= 1) {
        toast(t('settings.widgets.atLeastOne'))
        return prev
      }
      const enabledCategories = has
        ? prev.enabledCategories.filter((c) => c !== cat)
        : [...prev.enabledCategories, cat]
      const defaultCategory = enabledCategories.includes(prev.defaultCategory)
        ? prev.defaultCategory
        : enabledCategories[0]
      return { ...prev, enabledCategories, defaultCategory }
    })
  }

  const applyLivePatch = async (patch: Partial<WidgetConfig>) => {
    const next = saveWidgetConfig({ ...patch, configured: true, promptDismissed: true })
    flashSaved('widgets-prefs')
    const nextSnap = buildWidgetSnapshot({
      todos,
      events,
      inbox,
      docs,
      documentBodies,
      config: next,
      live,
      lang,
      theme,
      hubUrl: hub?.url,
      source: 'app',
    })
    await syncWidgetToNative({ config: next, snapshot: nextSnap, hub })
    await reloadStatus(next)
  }

  const completeWizard = async () => {
    if (saving) return
    setSaving(true)
    setRefreshError(null)
    try {
      const label = draft.projectFilter
        ? (snapshot.projects.find((p) => p.path === draft.projectFilter)?.title ?? draft.projectFilter)
        : ''
      const saved = saveWidgetConfig({
        ...draft,
        projectFilterLabel: label,
        configured: true,
        promptDismissed: true,
      })
      const nextSnap = buildWidgetSnapshot({
        todos,
        events,
        inbox,
        docs,
        documentBodies,
        config: saved,
        live,
        lang,
        theme,
        hubUrl: hub?.url,
        source: 'app',
      })
      await syncWidgetToNative({ config: saved, snapshot: nextSnap, hub })
      await reloadStatus(saved)
      setWizardMode(false)
      toast(t('settings.widgets.savedToast'), { tone: 'ok' })
    } finally {
      setSaving(false)
    }
  }

  const handleManualRefresh = async () => {
    if (refreshing) return
    setRefreshing(true)
    setRefreshError(null)
    try {
      if (!live || !hub) {
        setRefreshError({ code: 'E_DISCONNECTED', message: t('settings.widgets.err.disconnected') })
        return
      }
      if (status.bridgeAvailable) {
        const res = await refreshWidgetNative()
        await reloadStatus(config)
        if (!res.ok) {
          setRefreshError({
            code: res.code || 'E_NETWORK',
            message: res.message || t('settings.widgets.err.refreshGeneric'),
          })
          return
        }
        toast(t('settings.widgets.refreshedOk'), { tone: 'ok' })
        return
      }
      // Web / Desktop fallback: re-evaluate snapshot cleanly, while honestly keeping platform diagnostic visible.
      toast(t('settings.widgets.previewUpdated'), { tone: 'ok' })
    } finally {
      setRefreshing(false)
    }
  }

  const handlePin = async (cat: WidgetCategory) => {
    const result = await requestPinAndroidWidget(cat)
    setPinFeedback({ kind: cat, result })
    if (result.ok) {
      toast(t('settings.widgets.pinRequested', { cat: t(`settings.widgets.cat.${cat}`) }), { tone: 'ok' })
      window.setTimeout(() => { void reloadStatus(config) }, 1200)
    }
  }

  const handleOpenOsSettings = async () => {
    const ok = await openNativeAppSettings()
    if (!ok) toast(t('settings.widgets.openOsSettingsFallback'))
  }

  const [resetConfirmOpen, setResetConfirmOpen] = useState(false)
  const handleReset = async () => {
    const prevSnapshot: WidgetConfig = { ...config }
    const fresh = resetWidgetConfig()
    setDraft(fresh)
    setWizardMode(true)
    setRefreshError(null)
    setPinFeedback(null)
    const freshSnap = buildWidgetSnapshot({
      todos,
      events,
      inbox,
      docs,
      documentBodies,
      config: fresh,
      live,
      lang,
      theme,
      hubUrl: hub?.url,
      source: 'app',
    })
    await syncWidgetToNative({ config: fresh, snapshot: freshSnap, hub })
    await reloadStatus(fresh)
    toast(t('settings.widgets.resetDone'), {
      undo: () => {
        void (async () => {
          const restored = saveWidgetConfig(prevSnapshot)
          setDraft(restored)
          setWizardMode(!restored.configured)
          const restoredSnap = buildWidgetSnapshot({
            todos,
            events,
            inbox,
            docs,
            documentBodies,
            config: restored,
            live,
            lang,
            theme,
            hubUrl: hub?.url,
            source: 'app',
          })
          await syncWidgetToNative({ config: restored, snapshot: restoredSnap, hub })
          await reloadStatus(restored)
          toast(t('settings.widgets.restored'), { tone: 'ok' })
        })()
      },
    })
  }

  const today = ymd(0)

  const renderDiagnostics = () => {
    const cards: React.ReactNode[] = []
    for (const d of health.diagnostics) {
      if (d.code === 'unsupported_platform') {
        cards.push(
          <div key={d.code} className="wg-banner is-info" role="status" data-diag="unsupported_platform">
            <Smartphone size={16} aria-hidden />
            <div className="stack gap-1 grow">
              <strong>{t('settings.widgets.diag.unsupportedTitle')}</strong>
              <p className="settings-hint">{t('settings.widgets.diag.unsupportedBody')}</p>
            </div>
          </div>,
        )
      } else if (d.code === 'bridge_unavailable') {
        cards.push(
          <div key={d.code} className="wg-banner is-warn" role="status" data-diag="bridge_unavailable">
            <AlertTriangle size={16} aria-hidden />
            <div className="stack gap-1 grow">
              <strong>{t('settings.widgets.diag.bridgeTitle')}</strong>
              <p className="settings-hint">{t('settings.widgets.diag.bridgeBody')}</p>
            </div>
          </div>,
        )
      } else if (d.code === 'app_group_unavailable') {
        cards.push(
          <div key={d.code} className="wg-banner is-warn" role="status" data-diag="app_group_unavailable">
            <ShieldAlert size={16} aria-hidden />
            <div className="stack gap-1 grow">
              <strong>{t('settings.widgets.diag.appGroupTitle')}</strong>
              <p className="settings-hint">{t('settings.widgets.diag.appGroupBody')}</p>
            </div>
          </div>,
        )
      } else if (d.code === 'disconnected') {
        cards.push(
          <div key={d.code} className="wg-banner is-warn" role="status" data-diag="disconnected">
            <CloudOff size={16} aria-hidden />
            <div className="stack gap-1 grow">
              <strong>{t('settings.widgets.diag.disconnectedTitle')}</strong>
              <p className="settings-hint">{t('settings.widgets.diag.disconnectedBody')}</p>
              <div>
                <Button size="sm" variant="secondary" onClick={() => go('settings', 'server')}>
                  {t('settings.widgets.goServer')}
                </Button>
              </div>
            </div>
          </div>,
        )
      } else if (d.code === 'permission_auth_denied') {
        cards.push(
          <div key={d.code} className="wg-banner is-danger" role="alert" data-diag="permission_auth_denied">
            <ShieldAlert size={16} aria-hidden />
            <div className="stack gap-1 grow">
              <strong>{t('settings.widgets.diag.authDeniedTitle')}</strong>
              <p className="settings-hint">
                {t('settings.widgets.diag.authDeniedBody', { code: d.errorCode || 'E_UNAUTHENTICATED' })}
              </p>
              <div>
                <Button size="sm" variant="secondary" onClick={() => go('settings', 'server')}>
                  {t('settings.widgets.reconnectServer')}
                </Button>
              </div>
            </div>
          </div>,
        )
      } else if (d.code === 'permission_background_restricted') {
        cards.push(
          <div key={d.code} className="wg-banner is-warn" role="alert" data-diag="permission_background_restricted">
            <ShieldAlert size={16} aria-hidden />
            <div className="stack gap-1 grow">
              <strong>{t('settings.widgets.diag.bgRestrictedTitle')}</strong>
              <p className="settings-hint">{t('settings.widgets.diag.bgRestrictedBody')}</p>
              <div>
                <Button size="sm" variant="secondary" icon={ExternalLink} onClick={() => void handleOpenOsSettings()}>
                  {t('settings.widgets.openOsSettings')}
                </Button>
              </div>
            </div>
          </div>,
        )
      } else if (d.code === 'battery_optimized') {
        cards.push(
          <div key={d.code} className="wg-banner is-info" role="status" data-diag="battery_optimized">
            <AlertTriangle size={16} aria-hidden />
            <div className="stack gap-1 grow">
              <strong>{t('settings.widgets.diag.batteryTitle')}</strong>
              <p className="settings-hint">{t('settings.widgets.diag.batteryBody')}</p>
              <div>
                <Button size="sm" variant="ghost" icon={ExternalLink} onClick={() => void handleOpenOsSettings()}>
                  {t('settings.widgets.openOsSettings')}
                </Button>
              </div>
            </div>
          </div>,
        )
      } else if (d.code === 'pin_unsupported') {
        cards.push(
          <div key={d.code} className="wg-banner is-info" role="status" data-diag="pin_unsupported">
            <Smartphone size={16} aria-hidden />
            <div className="stack gap-1 grow">
              <strong>{t('settings.widgets.diag.pinUnsupportedTitle')}</strong>
              <p className="settings-hint">{t('settings.widgets.diag.pinUnsupportedBody')}</p>
            </div>
          </div>,
        )
      } else if (d.code === 'refresh_failed') {
        cards.push(
          <div key={d.code} className="wg-banner is-danger" role="alert" data-diag="refresh_failed">
            <AlertTriangle size={16} aria-hidden />
            <div className="stack gap-1 grow">
              <strong>{t('settings.widgets.diag.refreshFailedTitle')}</strong>
              <p className="settings-hint">
                {t('settings.widgets.diag.refreshFailedBody', {
                  code: d.errorCode || 'E_NETWORK',
                  detail: d.detail || t('settings.widgets.err.refreshGeneric'),
                })}
              </p>
              <div>
                <Button size="sm" variant="secondary" icon={RefreshCw} disabled={refreshing} onClick={() => void handleManualRefresh()}>
                  {t('settings.widgets.retryRefresh')}
                </Button>
              </div>
            </div>
          </div>,
        )
      }
    }

    if (refreshError && !health.diagnostics.some((d) => d.code === 'refresh_failed' || d.code === 'permission_auth_denied')) {
      cards.push(
        <div key="manual-refresh-err" className="wg-banner is-danger" role="alert" data-diag="manual_refresh_error">
          <AlertTriangle size={16} aria-hidden />
          <div className="stack gap-1 grow">
            <strong>{t('settings.widgets.diag.refreshFailedTitle')}</strong>
            <p className="settings-hint">{refreshError.message} ({refreshError.code})</p>
          </div>
        </div>,
      )
    }

    if (pinFeedback && !pinFeedback.result.ok) {
      const msgKey =
        pinFeedback.result.status === 'denied'
          ? 'settings.widgets.pin.denied'
          : pinFeedback.result.status === 'ios_manual_add'
            ? 'settings.widgets.pin.iosManual'
            : pinFeedback.result.status === 'unsupported_launcher' || pinFeedback.result.status === 'unsupported_os'
              ? 'settings.widgets.pin.unsupported'
              : 'settings.widgets.pin.unavailable'
      cards.push(
        <div key="pin-err" className="wg-banner is-warn" role="alert" data-diag="pin_feedback">
          <AlertTriangle size={16} aria-hidden />
          <div className="stack gap-1 grow">
            <strong>{t('settings.widgets.pin.failedTitle')}</strong>
            <p className="settings-hint">{t(msgKey)}</p>
          </div>
        </div>,
      )
    }

    if (!cards.length) return null
    return <div className="stack gap-2">{cards}</div>
  }

  const renderPreview = () => {
    const emptyState = health.emptyByCategory[previewCat]
    const totalCount =
      previewCat === 'todos'
        ? snapshot.todosTotalOpen
        : previewCat === 'inbox'
          ? snapshot.inboxTotalCount
          : snapshot.eventsTotalCount
    const catTitle = t(`settings.widgets.cat.${previewCat}`)

    const previewCats = activeConfig.enabledCategories.length > 0 ? activeConfig.enabledCategories : WIDGET_CATEGORIES

    return (
      <Card>
        <SectionHeader
          title={t('settings.widgets.preview.title')}
          sub={t('settings.widgets.preview.sub')}
        />
        {previewCats.length > 1 && (
          <div className="wg-preview-tabs">
            <Segmented
              label={t('settings.widgets.preview.title')}
              value={previewCat}
              options={previewCats.map((c) => ({ value: c, label: t(`settings.widgets.catShort.${c}`) }))}
              onChange={(v) => setPreviewCat(v)}
            />
          </div>
        )}

        <div className="wg-phone-preview" data-category={previewCat}>
          <div className="wg-phone-preview-head">
            <div className="row gap-2" style={{ alignItems: 'center', minWidth: 0 }}>
              <strong className="clamp-1">{catTitle}</strong>
              <Pill tone={previewCat === 'inbox' && snapshot.inboxBlockingCount > 0 ? 'danger' : 'accent'}>
                {totalCount}
              </Pill>
              {activeConfig.projectFilter && previewCat !== 'inbox' && (
                <span className="wg-chip clamp-1">
                  {projectOptions.find((o) => o.value === activeConfig.projectFilter)?.label || activeConfig.projectFilter}
                </span>
              )}
            </div>
            <span className="wg-phone-preview-ts">
              {status.lastSyncAt
                ? relTime(new Date(status.lastSyncAt).toISOString(), lang)
                : t('settings.widgets.preview.liveNow')}
            </span>
          </div>

          {emptyState !== 'none' ? (
            <div className="wg-preview-empty" data-empty-kind={emptyState}>
              <p>
                {emptyState === 'disconnected'
                  ? t('settings.widgets.empty.disconnected')
                  : emptyState === 'filtered_empty'
                    ? t('settings.widgets.empty.filtered', {
                        project: projectOptions.find((o) => o.value === activeConfig.projectFilter)?.label || activeConfig.projectFilter,
                      })
                    : t(`settings.widgets.empty.${previewCat}`)}
              </p>
            </div>
          ) : previewCat === 'todos' ? (
            <ul className="wg-preview-list">
              {snapshot.todos.map((item) => (
                <li key={item.id} className="wg-preview-row">
                  <span className={cx('wg-dot', item.overdue ? 'is-danger' : item.priority === 'high' ? 'is-warn' : 'is-normal')} aria-hidden />
                  <div className="wg-preview-copy">
                    <span className="wg-preview-main clamp-1">{item.text}</span>
                    <span className="wg-preview-meta clamp-1">
                      {[
                        item.overdue ? t('settings.widgets.overdue', { date: item.due || '' }) : item.due,
                        item.project,
                      ].filter(Boolean).join(' · ') || t('settings.widgets.noDue')}
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          ) : previewCat === 'inbox' ? (
            <ul className="wg-preview-list">
              {snapshot.inbox.map((item) => (
                <li key={item.id} className="wg-preview-row">
                  <span className={cx('wg-dot', item.urgency === 'blocking' ? 'is-danger' : 'is-warn')} aria-hidden />
                  <div className="wg-preview-copy">
                    <span className="wg-preview-main clamp-1">{item.title}</span>
                    <span className="wg-preview-meta clamp-1">
                      {[
                        t(`settings.widgets.urgency.${item.urgency}`),
                        item.subtitle || item.source,
                      ].filter(Boolean).join(' · ')}
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <ul className="wg-preview-list">
              {snapshot.events.map((ev) => (
                <li key={ev.id} className="wg-preview-row">
                  <span className={cx('wg-dot', ev.ongoing ? 'is-ok' : 'is-normal')} aria-hidden />
                  <div className="wg-preview-copy">
                    <span className="wg-preview-main clamp-1">{ev.title}</span>
                    <span className="wg-preview-meta clamp-1">
                      {[
                        ev.start.slice(0, 10) !== today ? dayLabel(ev.start, lang) : t('settings.widgets.todayTag'),
                        ev.allDay ? t('settings.widgets.allDay') : `${clock(ev.start)}–${clock(ev.end)}`,
                        ev.location || ev.project,
                      ].filter(Boolean).join(' · ')}
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </Card>
    )
  }

  /* ==================== FIRST-TIME SETUP WIZARD ==================== */
  if (wizardMode) {
    return (
      <div className="stack gap-4" data-widget-view="wizard">
        {renderDiagnostics()}

        <Card>
          <div className="stack gap-2">
            <div className="row between gap-2" style={{ alignItems: 'center' }}>
              <div className="row gap-2" style={{ alignItems: 'center' }}>
                <LayoutGrid size={18} aria-hidden />
                <h3 style={{ margin: 0 }}>{t('settings.widgets.wizard.title')}</h3>
              </div>
              <Pill tone="accent">{t('settings.widgets.wizard.badge')}</Pill>
            </div>
            <p className="settings-hint">{t('settings.widgets.wizard.lead')}</p>
          </div>

          <div className="wg-step">
            <div className="wg-step-head">
              <span className="wg-step-num">1</span>
              <div className="stack">
                <strong>{t('settings.widgets.wizard.step1Title')}</strong>
                <span className="settings-hint">{t('settings.widgets.wizard.step1Hint')}</span>
              </div>
            </div>
            <div className="wg-cat-grid" role="group" aria-label={t('settings.widgets.wizard.step1Title')}>
              {WIDGET_CATEGORIES.map((cat) => {
                const Icon = categoryIcon(cat)
                const on = draft.enabledCategories.includes(cat)
                const count =
                  cat === 'todos' ? snapshot.todosTotalOpen : cat === 'inbox' ? snapshot.inboxTotalCount : snapshot.eventsTotalCount
                return (
                  <button
                    key={cat}
                    type="button"
                    className={cx('wg-cat-card', on && 'is-on')}
                    aria-pressed={on}
                    data-widget-cat={cat}
                    onClick={() => toggleDraftCategory(cat)}
                  >
                    <div className="row between gap-2" style={{ alignItems: 'center' }}>
                      <span className="row gap-2" style={{ alignItems: 'center' }}>
                        <Icon size={16} aria-hidden />
                        <strong>{t(`settings.widgets.cat.${cat}`)}</strong>
                      </span>
                      <span className={cx('wg-check-pill', on && 'is-on')} aria-hidden>
                        {on && <Check size={12} strokeWidth={3} />}
                      </span>
                    </div>
                    <span className="settings-hint">{t(`settings.widgets.catDesc.${cat}`, { n: count })}</span>
                  </button>
                )
              })}
            </div>
          </div>

          <div className="wg-step">
            <div className="wg-step-head">
              <span className="wg-step-num">2</span>
              <div className="stack">
                <strong>{t('settings.widgets.wizard.step2Title')}</strong>
                <span className="settings-hint">{t('settings.widgets.wizard.step2Hint')}</span>
              </div>
            </div>

            <div className="settings-rows">
              <div className="settings-row">
                <div className="stack">
                  <strong>{t('settings.widgets.projectLabel')}</strong>
                  <span className="settings-hint">{t('settings.widgets.projectHint')}</span>
                </div>
                <SelectField
                  value={draft.projectFilter}
                  options={projectOptions}
                  ariaLabel={t('settings.widgets.projectLabel')}
                  sheetTitle={t('settings.widgets.projectLabel')}
                  onChange={(val) => {
                    const label = projectOptions.find((o) => o.value === val)?.label ?? ''
                    setDraft((p) => ({ ...p, projectFilter: val, projectFilterLabel: val ? label : '' }))
                  }}
                />
              </div>

              <div className="settings-row">
                <div className="stack">
                  <strong>{t('settings.widgets.scheduleDaysLabel')}</strong>
                  <span className="settings-hint">{t('settings.widgets.scheduleDaysHint')}</span>
                </div>
                <Segmented
                  label={t('settings.widgets.scheduleDaysLabel')}
                  value={String(draft.scheduleDays)}
                  options={[
                    { value: '1', label: t('settings.widgets.days.1') },
                    { value: '3', label: t('settings.widgets.days.3') },
                    { value: '7', label: t('settings.widgets.days.7') },
                  ]}
                  onChange={(v) => setDraft((p) => ({ ...p, scheduleDays: Number(v) as WidgetScheduleDays }))}
                />
              </div>

              <div className="settings-row">
                <div className="stack">
                  <strong>{t('settings.widgets.maxItemsLabel')}</strong>
                  <span className="settings-hint">{t('settings.widgets.maxItemsHint')}</span>
                </div>
                <Segmented
                  label={t('settings.widgets.maxItemsLabel')}
                  value={String(draft.maxItems)}
                  options={[
                    { value: '5', label: t('settings.widgets.itemsCount', { n: 5 }) },
                    { value: '8', label: t('settings.widgets.itemsCount', { n: 8 }) },
                    { value: '12', label: t('settings.widgets.itemsCount', { n: 12 }) },
                  ]}
                  onChange={(v) => setDraft((p) => ({ ...p, maxItems: Number(v) as WidgetMaxItems }))}
                />
              </div>

              <div className="settings-row">
                <div className="stack">
                  <strong>{t('settings.widgets.refreshLabel')}</strong>
                  <span className="settings-hint">{t('settings.widgets.refreshHint')}</span>
                </div>
                <Segmented
                  label={t('settings.widgets.refreshLabel')}
                  value={String(draft.refreshIntervalMinutes)}
                  options={[
                    { value: '15', label: t('settings.widgets.refresh.15') },
                    { value: '30', label: t('settings.widgets.refresh.30') },
                    { value: '60', label: t('settings.widgets.refresh.60') },
                    { value: '0', label: t('settings.widgets.refresh.0') },
                  ]}
                  onChange={(v) => setDraft((p) => ({ ...p, refreshIntervalMinutes: Number(v) as WidgetRefreshMinutes }))}
                />
              </div>

              <div className="settings-row">
                <div className="stack">
                  <strong>{t('settings.widgets.includeOverdueLabel')}</strong>
                  <span className="settings-hint">{t('settings.widgets.includeOverdueHint')}</span>
                </div>
                <Switch
                  checked={draft.includeOverdueTodos}
                  onChange={(v) => setDraft((p) => ({ ...p, includeOverdueTodos: v }))}
                  label={t('settings.widgets.includeOverdueLabel')}
                />
              </div>
            </div>
          </div>

          <div className="row gap-2 wrap" style={{ marginTop: 12 }}>
            <Button variant="primary" size="lg" disabled={saving} onClick={() => void completeWizard()}>
              {saving ? t('settings.widgets.saving') : t('settings.widgets.wizard.saveBtn')}
            </Button>
            {config.configured && (
              <Button variant="ghost" onClick={() => { setDraft(config); setWizardMode(false) }}>
                {t('common.cancel')}
              </Button>
            )}
          </div>
        </Card>

        {renderPreview()}
      </div>
    )
  }

  /* ==================== CONFIGURED MANAGEMENT DASHBOARD ==================== */
  return (
    <div className="stack gap-4" data-widget-view="configured">
      {renderDiagnostics()}

      {/* 1. Live sync status & refresh triggers */}
      <Card>
        <SectionHeader
          title={t('settings.widgets.status.title')}
          sub={
            status.lastSyncAt
              ? t('settings.widgets.status.lastSync', {
                  time: relTime(new Date(status.lastSyncAt).toISOString(), lang),
                  src: t(`settings.widgets.source.${status.lastRefreshSource ?? 'app'}`),
                })
              : t('settings.widgets.status.neverSynced')
          }
          action={
            <Button size="sm" variant="secondary" icon={RefreshCw} disabled={refreshing} onClick={() => void handleManualRefresh()}>
              {refreshing ? t('settings.widgets.refreshing') : t('settings.widgets.refreshNow')}
            </Button>
          }
        />

        <dl className="settings-kv wg-status-kv">
          <dt>{t('settings.widgets.status.platform')}</dt>
          <dd className="row gap-2" style={{ alignItems: 'center' }}>
            <Dot state={status.supported && live ? 'ok' : isMobileOs ? 'warn' : 'offline'} />
            <span>
              {status.supported
                ? t('settings.widgets.status.platformReady', { platform: platform.toUpperCase() })
                : isMobileOs
                  ? t('settings.widgets.status.platformBridgeMissing', { platform: platform.toUpperCase() })
                  : t('settings.widgets.status.platformUnsupported')}
            </span>
          </dd>

          <dt>{t('settings.widgets.status.pinned')}</dt>
          <dd>
            {status.pinnedCounts.total > 0
              ? t('settings.widgets.status.pinnedDetail', {
                  total: status.pinnedCounts.total,
                  todos: status.pinnedCounts.todos,
                  inbox: status.pinnedCounts.inbox,
                  schedule: status.pinnedCounts.schedule,
                })
              : t('settings.widgets.status.pinnedNone')}
          </dd>

          <dt>{t('settings.widgets.status.cadence')}</dt>
          <dd>
            {config.refreshIntervalMinutes > 0
              ? t('settings.widgets.status.cadenceAuto', { m: config.refreshIntervalMinutes })
              : t('settings.widgets.status.cadenceManual')}
          </dd>
        </dl>

        <div className="wg-timing-box">
          <strong>{t('settings.widgets.timing.title')}</strong>
          <ul>
            <li>{t('settings.widgets.timing.foreground')}</li>
            <li>{t('settings.widgets.timing.background')}</li>
            <li>{t('settings.widgets.timing.manual')}</li>
          </ul>
        </div>
      </Card>

      {/* 2. Add to Home Screen */}
      <Card>
        <SectionHeader
          title={t('settings.widgets.add.title')}
          sub={
            platform === 'android'
              ? t('settings.widgets.add.androidSub')
              : platform === 'ios'
                ? t('settings.widgets.add.iosSub')
                : t('settings.widgets.add.webSub')
          }
        />

        {platform === 'android' && status.bridgeAvailable ? (
          <div className="wg-pin-grid">
            {config.enabledCategories.map((cat) => {
              const Icon = categoryIcon(cat)
              const pinnedN = status.pinnedCounts[cat]
              return (
                <div key={cat} className="wg-pin-row">
                  <div className="row gap-2" style={{ alignItems: 'center', minWidth: 0 }}>
                    <Icon size={16} aria-hidden />
                    <div className="stack">
                      <strong>{t(`settings.widgets.cat.${cat}`)}</strong>
                      <span className="settings-hint">
                        {pinnedN > 0 ? t('settings.widgets.add.pinnedCount', { n: pinnedN }) : t('settings.widgets.add.notPinnedYet')}
                      </span>
                    </div>
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={Plus}
                    disabled={!status.pinSupported}
                    onClick={() => void handlePin(cat)}
                  >
                    {t('settings.widgets.add.pinBtn')}
                  </Button>
                </div>
              )
            })}
            <p className="settings-hint">{t('settings.widgets.add.androidManualNote')}</p>
          </div>
        ) : (
          <ol className="wg-guide-steps">
            <li>{t(platform === 'ios' ? 'settings.widgets.add.iosStep1' : 'settings.widgets.add.manualStep1')}</li>
            <li>{t(platform === 'ios' ? 'settings.widgets.add.iosStep2' : 'settings.widgets.add.manualStep2')}</li>
            <li>{t(platform === 'ios' ? 'settings.widgets.add.iosStep3' : 'settings.widgets.add.manualStep3')}</li>
          </ol>
        )}
      </Card>

      {/* 3. Live Widget Preview */}
      {renderPreview()}

      {/* 4. Remembered Configuration */}
      <Card>
        <SectionHeader
          title={t('settings.widgets.prefs.title')}
          sub={t('settings.widgets.prefs.sub')}
          action={
            <div className="row gap-2" style={{ alignItems: 'center' }}>
              <Saved id="widgets-prefs" />
              <Button size="sm" variant="ghost" icon={SlidersHorizontal} onClick={() => { setDraft(config); setWizardMode(true) }}>
                {t('settings.widgets.rerunWizard')}
              </Button>
            </div>
          }
        />

        <div className="wg-cat-grid" role="group" aria-label={t('settings.widgets.wizard.step1Title')}>
          {WIDGET_CATEGORIES.map((cat) => {
            const Icon = categoryIcon(cat)
            const on = config.enabledCategories.includes(cat)
            return (
              <button
                key={cat}
                type="button"
                className={cx('wg-cat-card is-compact', on && 'is-on')}
                aria-pressed={on}
                onClick={() => {
                  if (on && config.enabledCategories.length <= 1) {
                    toast(t('settings.widgets.atLeastOne'))
                    return
                  }
                  const enabledCategories = on
                    ? config.enabledCategories.filter((c) => c !== cat)
                    : [...config.enabledCategories, cat]
                  const defaultCategory = enabledCategories.includes(config.defaultCategory)
                    ? config.defaultCategory
                    : enabledCategories[0]
                  void applyLivePatch({ enabledCategories, defaultCategory })
                }}
              >
                <div className="row between gap-2" style={{ alignItems: 'center' }}>
                  <span className="row gap-2" style={{ alignItems: 'center' }}>
                    <Icon size={15} aria-hidden />
                    <strong>{t(`settings.widgets.cat.${cat}`)}</strong>
                  </span>
                  <span className={cx('wg-check-pill', on && 'is-on')} aria-hidden>
                    {on && <Check size={12} strokeWidth={3} />}
                  </span>
                </div>
              </button>
            )
          })}
        </div>

        <div className="settings-rows" style={{ marginTop: 12 }}>
          <div className="settings-row">
            <div className="stack">
              <strong>{t('settings.widgets.projectLabel')}</strong>
              <span className="settings-hint">{t('settings.widgets.projectHint')}</span>
            </div>
            <SelectField
              value={config.projectFilter}
              options={projectOptions}
              ariaLabel={t('settings.widgets.projectLabel')}
              sheetTitle={t('settings.widgets.projectLabel')}
              onChange={(val) => {
                const label = projectOptions.find((o) => o.value === val)?.label ?? ''
                void applyLivePatch({ projectFilter: val, projectFilterLabel: val ? label : '' })
              }}
            />
          </div>

          <div className="settings-row">
            <div className="stack">
              <strong>{t('settings.widgets.scheduleDaysLabel')}</strong>
              <span className="settings-hint">{t('settings.widgets.scheduleDaysHint')}</span>
            </div>
            <Segmented
              label={t('settings.widgets.scheduleDaysLabel')}
              value={String(config.scheduleDays)}
              options={[
                { value: '1', label: t('settings.widgets.days.1') },
                { value: '3', label: t('settings.widgets.days.3') },
                { value: '7', label: t('settings.widgets.days.7') },
              ]}
              onChange={(v) => void applyLivePatch({ scheduleDays: Number(v) as WidgetScheduleDays })}
            />
          </div>

          <div className="settings-row">
            <div className="stack">
              <strong>{t('settings.widgets.maxItemsLabel')}</strong>
              <span className="settings-hint">{t('settings.widgets.maxItemsHint')}</span>
            </div>
            <Segmented
              label={t('settings.widgets.maxItemsLabel')}
              value={String(config.maxItems)}
              options={[
                { value: '5', label: t('settings.widgets.itemsCount', { n: 5 }) },
                { value: '8', label: t('settings.widgets.itemsCount', { n: 8 }) },
                { value: '12', label: t('settings.widgets.itemsCount', { n: 12 }) },
              ]}
              onChange={(v) => void applyLivePatch({ maxItems: Number(v) as WidgetMaxItems })}
            />
          </div>

          <div className="settings-row">
            <div className="stack">
              <strong>{t('settings.widgets.refreshLabel')}</strong>
              <span className="settings-hint">{t('settings.widgets.refreshHint')}</span>
            </div>
            <Segmented
              label={t('settings.widgets.refreshLabel')}
              value={String(config.refreshIntervalMinutes)}
              options={[
                { value: '15', label: t('settings.widgets.refresh.15') },
                { value: '30', label: t('settings.widgets.refresh.30') },
                { value: '60', label: t('settings.widgets.refresh.60') },
                { value: '0', label: t('settings.widgets.refresh.0') },
              ]}
              onChange={(v) => void applyLivePatch({ refreshIntervalMinutes: Number(v) as WidgetRefreshMinutes })}
            />
          </div>

          <div className="settings-row">
            <div className="stack">
              <strong>{t('settings.widgets.includeOverdueLabel')}</strong>
              <span className="settings-hint">{t('settings.widgets.includeOverdueHint')}</span>
            </div>
            <Switch
              checked={config.includeOverdueTodos}
              onChange={(v) => void applyLivePatch({ includeOverdueTodos: v })}
              label={t('settings.widgets.includeOverdueLabel')}
            />
          </div>
        </div>

        <div className="row gap-2 wrap" style={{ marginTop: 12 }}>
          <Button size="sm" variant="ghost" icon={RotateCcw} onClick={() => setResetConfirmOpen(true)}>
            {t('settings.widgets.resetBtn')}
          </Button>
        </div>
      </Card>
      <ConfirmDialog
        open={resetConfirmOpen}
        danger
        title={t('settings.widgets.resetConfirmTitle')}
        body={t('settings.widgets.resetConfirmBody')}
        confirmLabel={t('settings.widgets.resetConfirmCta')}
        onClose={() => setResetConfirmOpen(false)}
        onConfirm={() => {
          setResetConfirmOpen(false)
          void handleReset()
        }}
      />
    </div>
  )
}
