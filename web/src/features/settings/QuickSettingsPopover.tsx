/**
 * A+C Hybrid Secondary Expanding Quick Settings Popover (`web/src/features/settings/`).
 *
 * Strictly lower-layer (`features/settings/`): ZERO imports from `pages/*`.
 * Combines:
 *  - Scheme C's top 2-column Quick Control Tiles (Core `Devices` + dynamic plugin-contributed `quickSettings` tiles/toggles)
 *  - Scheme A's clean common settings rows (`Bots & Models`, `Notifications`, plus `row`-kind plugin quick settings)
 *  - Compact Hub status + instant Light/Dark & ZH/EN quick toggles
 *  - Direct footer shortcuts to `Installed Plugin Config (N)` and `More Detailed Settings →`
 */
import { useCallback, useEffect, useState, type CSSProperties } from 'react'
import {
  ArrowRight,
  Bell,
  Bot,
  ChevronRight,
  Moon,
  Package,
  Smartphone,
  Sun,
} from 'lucide-react'
import type { GoOptions, PageId } from '../../lib/router'
import { useStore } from '../../lib/store'
import { useLang, useT } from '../../lib/i18n'
import { hubClient, useLiveMode } from '../../lib/api'
import {
  resolvePluginText,
  updatePluginConfig,
  type PluginQuickSettingView,
} from '../../lib/api/plugins'
import { refreshPluginsFromHub, useUiContributions } from '../../kernel/uiRegistry'
import { PluginIcon } from '../plugins/PluginIcon'
import { Switch, cx } from '../../ui'
import './quick-settings.css'

function navigateQuickTarget(
  targetSection: string | undefined,
  pluginId: string,
  go: (p: PageId, param?: string, opts?: GoOptions) => void,
  onDone?: () => void,
): void {
  onDone?.()
  if (!targetSection) {
    go('settings', `plugin:${pluginId}`, { query: { from: 'quick' } })
    return
  }
  if (targetSection.startsWith('plugin:')) {
    go('settings', targetSection, { query: { from: 'quick' } })
    return
  }
  go('settings', targetSection)
}

/**
 * Reusable 2-column Quick Control Tiles grid (used in BOTH Desktop QuickSettingsPopover & Mobile `More` tab).
 * Dynamically reflects enabled plugins' `contributes.ui.quickSettings` — disabling a plugin removes its tile immediately!
 */
export function QuickControlTiles({
  go,
  onAfterNavigate,
  className,
}: {
  go: (p: PageId, param?: string, opts?: GoOptions) => void
  onAfterNavigate?: () => void
  className?: string
}) {
  const t = useT()
  const lang = useLang()
  const { devices, sources, toast } = useStore()
  const liveOn = useLiveMode()
  const uiContribs = useUiContributions()

  const [dailyDigestEnabled, setDailyDigestEnabled] = useState<boolean | null>(null)
  const [dailyDigestTime, setDailyDigestTime] = useState<string | null>(null)
  const [togglingId, setTogglingId] = useState<string | null>(null)

  const reportsEnabled = uiContribs.enabledPluginIds.has('anywhere.reports')
  useEffect(() => {
    if (!liveOn || !reportsEnabled) {
      setDailyDigestEnabled(null)
      setDailyDigestTime(null)
      return
    }
    let cancelled = false
    void hubClient
      .get<{ enabled?: boolean; localTime?: string }>('/api/v1/daily-digest')
      .then((res) => {
        if (cancelled) return
        if (typeof res?.enabled === 'boolean') setDailyDigestEnabled(res.enabled)
        if (typeof res?.localTime === 'string') setDailyDigestTime(res.localTime)
      })
      .catch(() => { /* keep manifest fallback */ })
    return () => { cancelled = true }
  }, [liveOn, reportsEnabled])

  const tileItems = uiContribs.quickSettings.filter((q) => q.kind === 'tile' || q.kind === 'toggle')
  const onlineDevices = devices.filter((d) => d.state === 'online').length
  const badSources = sources.filter((s) => s.state === 'error').length

  const resolveToggleState = (qs: PluginQuickSettingView): boolean => {
    if (qs.pluginId === 'anywhere.reports' && dailyDigestEnabled !== null) {
      return dailyDigestEnabled
    }
    return Boolean(qs.toggleValue)
  }

  const resolveTileSub = (qs: PluginQuickSettingView): string => {
    if (qs.pluginId === 'anywhere.sources') {
      if (!liveOn) return t('live.server.sum.off')
      if (badSources > 0) return t('quickSettings.sourcesError', { n: badSources })
      return t('quickSettings.sourcesCount', { n: sources.length })
    }
    if (qs.pluginId === 'anywhere.reports') {
      const on = resolveToggleState(qs)
      if (!on) return t('quickSettings.toggleOff')
      return dailyDigestTime
        ? t('quickSettings.dailyAt', { time: dailyDigestTime })
        : t('quickSettings.toggleOn')
    }
    if (qs.kind === 'toggle' || qs.configToggleKey) {
      return resolveToggleState(qs) ? t('quickSettings.toggleOn') : t('quickSettings.toggleOff')
    }
    return qs.subtitle ? resolvePluginText(qs.subtitle, lang) : ''
  }

  const handleToggleQuickSetting = async (qs: PluginQuickSettingView, next: boolean) => {
    if (!liveOn || togglingId) return
    const key = `${qs.pluginId}:${qs.id}`
    setTogglingId(key)
    try {
      if (qs.pluginId === 'anywhere.reports') {
        setDailyDigestEnabled(next)
        await hubClient.patch('/api/v1/daily-digest', { enabled: next })
        void refreshPluginsFromHub({ force: true })
      } else if (qs.configToggleKey) {
        await updatePluginConfig(qs.pluginId, { [qs.configToggleKey]: next })
      }
      toast(
        t(next ? 'quickSettings.toastEnabled' : 'quickSettings.toastDisabled', {
          name: resolvePluginText(qs.title, lang),
        }),
        { tone: 'ok' },
      )
    } catch {
      if (qs.pluginId === 'anywhere.reports') setDailyDigestEnabled(!next)
      toast(t('quickSettings.toastFailed'), { tone: 'danger' })
    } finally {
      setTogglingId((cur) => (cur === key ? null : cur))
    }
  }

  return (
    <div className={cx('qsp-tiles-grid', tileItems.length === 0 && 'is-single', className)} data-testid="qsp-tiles-grid">
      {/* Core Tile #1: Device Management */}
      <button
        type="button"
        className={cx('qsp-tile', liveOn && onlineDevices > 0 && 'is-active')}
        style={{ '--qsp-accent': '#16734a' } as CSSProperties}
        data-testid="qsp-tile-devices"
        onClick={() => {
          onAfterNavigate?.()
          go('settings', 'devices')
        }}
      >
        <div className="qsp-tile-top">
          <span className="qsp-tile-icon" aria-hidden>
            <Smartphone size={15} strokeWidth={1.9} />
          </span>
          <span className="qsp-tile-badge">{liveOn ? `${onlineDevices}/${devices.length}` : t('quickSettings.offlineShort')}</span>
        </div>
        <div className="qsp-tile-copy">
          <span className="qsp-tile-title">{t('settings.sec.devices')}</span>
          <span className="qsp-tile-sub">
            {liveOn ? t('quickSettings.devicesOnline', { online: onlineDevices, total: devices.length }) : t('live.server.sum.off')}
          </span>
        </div>
      </button>

      {/* Dynamic Plugin-Contributed Quick Control Tiles */}
      {tileItems.map((qs) => {
        const accent = qs.accentColor ?? '#4f46e5'
        const isToggle = qs.kind === 'toggle' || Boolean(qs.configToggleKey)
        const checked = isToggle ? resolveToggleState(qs) : true
        const title = resolvePluginText(qs.title, lang)
        const sub = resolveTileSub(qs)
        const busy = togglingId === `${qs.pluginId}:${qs.id}`

        return (
          <div
            key={`${qs.pluginId}:${qs.id}`}
            role="button"
            tabIndex={0}
            className={cx('qsp-tile', checked && 'is-active')}
            style={{ '--qsp-accent': accent } as CSSProperties}
            data-testid={`qsp-tile-${qs.pluginId}-${qs.id}`}
            onClick={() => navigateQuickTarget(qs.targetSection, qs.pluginId, go, onAfterNavigate)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                navigateQuickTarget(qs.targetSection, qs.pluginId, go, onAfterNavigate)
              }
            }}
          >
            <div className="qsp-tile-top">
              <span className="qsp-tile-icon" aria-hidden>
                <PluginIcon name={qs.icon} size={15} strokeWidth={1.9} />
              </span>
              {isToggle ? (
                <div onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
                  <Switch
                    checked={checked}
                    disabled={!liveOn || busy}
                    onChange={(next) => void handleToggleQuickSetting(qs, next)}
                    label={title}
                  />
                </div>
              ) : (
                <ChevronRight size={14} className="qsp-row-chev" aria-hidden />
              )}
            </div>
            <div className="qsp-tile-copy">
              <span className="qsp-tile-title">{title}</span>
              <span className="qsp-tile-sub">{sub}</span>
            </div>
          </div>
        )
      })}
    </div>
  )
}

export function QuickSettingsPopover({
  open,
  onClose,
  go,
}: {
  open: boolean
  onClose: () => void
  go: (p: PageId, param?: string, opts?: GoOptions) => void
}) {
  const t = useT()
  const lang = useLang()
  const { agents, theme, setTheme, setLang } = useStore()
  const liveOn = useLiveMode()
  const uiContribs = useUiContributions()

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  const openSec = useCallback((sec: string) => {
    onClose()
    go('settings', sec)
  }, [go, onClose])

  if (!open) return null

  const rowQuickItems = uiContribs.quickSettings.filter((q) => q.kind === 'row')
  const installedCount = uiContribs.installedPluginIds.size
  const isDark = theme === 'dark' || (theme === 'system' && typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches)

  return (
    <>
      <div className="qsp-backdrop" aria-hidden onClick={onClose} />
      <section
        className="qsp-popover"
        role="dialog"
        aria-label={t('quickSettings.title')}
        data-testid="quick-settings-popover"
      >
        {/* Compact Header: Hub status + Theme & Language quick toggles */}
        <header className="qsp-head">
          <button
            type="button"
            className="qsp-hub-btn"
            data-testid="qsp-hub-status"
            onClick={() => openSec('server')}
          >
            <span className={cx('qsp-hub-dot', liveOn && 'is-on')} aria-hidden />
            <span className="clamp-1">{liveOn ? t('quickSettings.hubOnline') : t('quickSettings.hubOffline')}</span>
          </button>

          <div className="qsp-head-utils">
            <button
              type="button"
              className="qsp-util-btn"
              title={t('quickSettings.toggleTheme')}
              aria-label={t('quickSettings.toggleTheme')}
              data-testid="qsp-theme-toggle"
              onClick={() => setTheme(isDark ? 'light' : 'dark')}
            >
              {isDark ? <Sun size={14} aria-hidden /> : <Moon size={14} aria-hidden />}
            </button>
            <button
              type="button"
              className="qsp-util-btn"
              title={t('quickSettings.toggleLang')}
              aria-label={t('quickSettings.toggleLang')}
              data-testid="qsp-lang-toggle"
              onClick={() => setLang(lang === 'zh' ? 'en' : 'zh')}
            >
              {lang === 'zh' ? 'EN' : '中'}
            </button>
          </div>
        </header>

        {/* Main Scrollable Body */}
        <div className="qsp-body">
          {/* Scheme C Top Quick Control Tiles */}
          <QuickControlTiles go={go} onAfterNavigate={onClose} />

          {/* Scheme A Common Settings Rows + Plugin Row Injections */}
          <div className="qsp-rows">
            <div className="qsp-sec-label">{t('quickSettings.commonSection')}</div>
            <button
              type="button"
              className="qsp-row"
              data-testid="qsp-row-agents"
              onClick={() => openSec('agents')}
            >
              <span className="qsp-row-ic" aria-hidden>
                <Bot size={15} strokeWidth={1.85} />
              </span>
              <span className="qsp-row-copy">
                <span className="qsp-row-title">{t('settings.sec.agents')}</span>
                <span className="qsp-row-sub">
                  {liveOn ? t('settings.sum.agents', { n: agents.length }) : t('live.server.sum.off')}
                </span>
              </span>
              <ChevronRight size={15} className="qsp-row-chev" aria-hidden />
            </button>

            <button
              type="button"
              className="qsp-row"
              data-testid="qsp-row-notifications"
              onClick={() => openSec('notifications')}
            >
              <span className="qsp-row-ic" aria-hidden>
                <Bell size={15} strokeWidth={1.85} />
              </span>
              <span className="qsp-row-copy">
                <span className="qsp-row-title">{t('settings.sec.notifications')}</span>
                <span className="qsp-row-sub">{t('quickSettings.notificationsSub')}</span>
              </span>
              <ChevronRight size={15} className="qsp-row-chev" aria-hidden />
            </button>

            {rowQuickItems.map((qs) => (
              <button
                key={`${qs.pluginId}:${qs.id}`}
                type="button"
                className="qsp-row"
                data-testid={`qsp-row-${qs.pluginId}-${qs.id}`}
                onClick={() => navigateQuickTarget(qs.targetSection, qs.pluginId, go, onClose)}
              >
                <span
                  className="qsp-row-ic"
                  style={
                    qs.accentColor
                      ? {
                          color: qs.accentColor,
                          background: `color-mix(in srgb, ${qs.accentColor} 13%, var(--surface-card))`,
                        }
                      : undefined
                  }
                  aria-hidden
                >
                  <PluginIcon name={qs.icon} size={15} strokeWidth={1.85} />
                </span>
                <span className="qsp-row-copy">
                  <span className="qsp-row-title">{resolvePluginText(qs.title, lang)}</span>
                  {qs.subtitle && <span className="qsp-row-sub">{resolvePluginText(qs.subtitle, lang)}</span>}
                </span>
                <ChevronRight size={15} className="qsp-row-chev" aria-hidden />
              </button>
            ))}
          </div>
        </div>

        {/* Footer: Installed Plugin Config + More Detailed Settings */}
        <footer className="qsp-foot">
          <button
            type="button"
            className="qsp-foot-btn"
            data-testid="qsp-installed-plugins-btn"
            onClick={() => {
              if (installedCount === 0) {
                onClose()
                go('plugins')
              } else {
                openSec('plugins-overview')
              }
            }}
          >
            <Package size={14} aria-hidden />
            <span>{t('quickSettings.installedPlugins', { count: installedCount })}</span>
          </button>

          <button
            type="button"
            className="qsp-foot-more"
            data-testid="qsp-more-settings-btn"
            onClick={() => openSec(liveOn ? 'devices' : 'server')}
          >
            <span>{t('quickSettings.moreSettings')}</span>
            <ArrowRight size={14} aria-hidden />
          </button>
        </footer>
      </section>
    </>
  )
}
