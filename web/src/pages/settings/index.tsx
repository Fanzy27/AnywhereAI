/**
 * Settings — the single question this screen answers:
 *   "How do I control it so it works at MY pace?"
 * A trust-calibration panel, not an option dump: 8 sections in 3 groups (Hick/Miller), the most common items first,
 * advanced items folded away, every change applied instantly with an inline ✓ (no Save button), and the
 * consequence of notification settings shown live (Nielsen #1).
 * Phone: grouped list → sub-page with back. Tablet/desktop: left section nav + content.
 * `#/settings/onboarding` renders the first-run wizard (Onboarding.tsx) as a full-screen layer.
 */
import { useEffect, type ReactNode } from 'react'
import { Bell, Bot, CalendarClock, Cloud, ChevronLeft, ChevronRight, Database, Info, LayoutDashboard, Palette, Radio, ShieldCheck, Smartphone, Sparkles, type LucideIcon } from 'lucide-react'
import type { PageProps } from '../../App'
import { Card, IconButton, cx } from '../../ui'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { useBreakpoint } from '../../lib/router'
import './settings.css'
import { Notifications } from './Notifications'
import { Autonomy } from './Autonomy'
import { Devices } from './Devices'
import { DevicesLive } from './DevicesLive'
import { Server } from './Server'
import { useLiveMode } from '../../lib/api'
import { Agents } from './Agents'
import { MobileOnboarding } from './MobileOnboarding'
import { Sources } from './Sources'
import { Appearance } from './Appearance'
import { Home } from './Home'
import { DataPrivacy } from './DataPrivacy'
import { About } from './About'
import { DailyDigestSettings } from './DailyDigest'
import Onboarding from './Onboarding'
import { usePrefs, applyFontSize, getPrefs } from './prefs'
import { APP_VERSION } from './data'
import { WORKBENCH_PATH, defaultWorkbenchText, parseWorkbench } from '../../lib/workbenchDoc'

type SectionId = 'server' | 'notifications' | 'autonomy' | 'daily' | 'devices' | 'agents' | 'sources' | 'home' | 'appearance' | 'data' | 'about'
const GROUPS: { id: string; items: { id: SectionId; icon: LucideIcon }[] }[] = [
  { id: 'control', items: [{ id: 'notifications', icon: Bell }, { id: 'autonomy', icon: ShieldCheck }, { id: 'daily', icon: CalendarClock }, { id: 'devices', icon: Smartphone }, { id: 'agents', icon: Bot }] },
  { id: 'data', items: [{ id: 'server', icon: Cloud }, { id: 'sources', icon: Radio }, { id: 'data', icon: Database }] },
  { id: 'app', items: [{ id: 'home', icon: LayoutDashboard }, { id: 'appearance', icon: Palette }, { id: 'about', icon: Info }] },
]
const ALL = GROUPS.flatMap((g) => g.items.map((i) => i.id))
const BODY: Record<SectionId, (go: PageProps['go']) => ReactNode> = {
  notifications: () => <Notifications />, autonomy: () => <Autonomy />, daily: () => <DailyDigestSettings />, devices: () => <DevicesSection />, server: () => <Server />, agents: () => <Agents />,
  home: (go) => <Home go={go} />, sources: () => <Sources />, appearance: () => <Appearance />, data: () => <DataPrivacy />, about: () => <About />,
}

/** Live mode swaps the demo device list for the hub's; demo mode renders exactly the old Devices. */
function DevicesSection() { return useLiveMode() ? <DevicesLive /> : <Devices /> }

function useSummaries(): Record<SectionId, string> {
  const t = useT()
  const { quietHours, devices, sources, agents, theme, lang, documentBodies } = useStore()
  const p = usePrefs()
  const hubOn = useLiveMode()
  const live = devices.filter((d) => !p.revokedDevices.includes(d.id))
  const autoN = Object.values(p.autonomy).filter((v) => v === 'auto').length
  const bad = sources.filter((s) => s.state === 'error').length
  return {
    notifications: t('settings.sum.notifications', { from: quietHours.from, to: quietHours.to, n: p.digests }),
    autonomy: t('settings.sum.autonomy', { n: autoN }),
    daily: t('settings.sum.daily'),
    devices: t('settings.sum.devices', { n: live.length, m: live.filter((d) => d.state === 'online').length }),
    agents: t('settings.sum.agents', { n: agents.length }),
    sources: bad ? t('settings.sum.sourcesBad', { n: sources.length, m: bad }) : t('settings.sum.sources', { n: sources.length }),
    home: (() => { const l = parseWorkbench(documentBodies[WORKBENCH_PATH] ?? defaultWorkbenchText(lang)).layout; return t('settings.sum.home', { a: l.main.length, b: l.side.length }) })(),
    appearance: t('settings.sum.appearance', { theme: t(`settings.look.theme.${theme}`), lang: lang === 'zh' ? '中文' : 'English' }),
    data: t('settings.sum.data', { n: p.retention }),
    server: hubOn ? t('live.server.sum.on') : t('live.server.sum.off'),
    about: `v${APP_VERSION.split(' ')[0]}`,
  }
}

export default function Page({ param, go }: PageProps) {
  const bp = useBreakpoint()
  const t = useT()
  const prefs = usePrefs()
  // Font size applies synchronously on mount; there is no fake "loading" window before the panel renders.
  useEffect(() => { applyFontSize(getPrefs().fontSize) }, [])
  const sums = useSummaries()

  // Phone shell check is inline: the shared `nativePlatform()` helper is also used by desktop-titlebar code and
  // a Capacitor WebView must reliably take the server-only first-run path regardless of module duplication.
  // Phones (native shell or mobile browser) only configure the server; desktop keeps the full first-run wizard.
  // UA is used instead of Capacitor globals: the WebView injects them at an unspecified point during boot.
  const phoneShell = typeof window !== 'undefined' && typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) && !window.aaNative
  if (param === 'onboarding') return phoneShell ? <MobileOnboarding go={go} /> : <Onboarding go={go} />

  const section: SectionId | undefined = (ALL as string[]).includes(param ?? '') ? (param as SectionId) : undefined
  const open = (s: SectionId) => go('settings', s)
  const onboardCard = (
    <button className="settings-onboard" onClick={() => go('settings', 'onboarding')}>
      <span className="tile tile-accent" aria-hidden><Sparkles size={18} strokeWidth={1.75} /></span>
      <span className="grow stack"><strong>{t(prefs.onboardingDone ? 'settings.onboard.redo' : 'settings.onboard.first')}</strong><span className="settings-hint">{t('settings.onboard.sub')}</span></span>
      <ChevronRight size={18} strokeWidth={1.8} aria-hidden />
    </button>
  )

  /* ---------- phone: list → sub-page ---------- */
  if (bp === 'phone') {
    if (!section) {
      return (
        <div className="page settings">
          {onboardCard}
          {GROUPS.map((g) => (
            <section key={g.id} aria-labelledby={`settings-g-${g.id}`}>
              <h3 className="eyebrow settings-group-title" id={`settings-g-${g.id}`}>{t(`settings.group.${g.id}`)}</h3>
              <Card pad={false}>
                <ul className="list">
                  {g.items.map((i) => (
                    <li key={i.id}>
                      <button className="list-row settings-list-row" onClick={() => open(i.id)}>
                        <span className="tile tile-md" aria-hidden><i.icon size={18} strokeWidth={1.75} /></span>
                        <span className="grow"><span className="settings-list-title">{t(`settings.sec.${i.id}`)}</span><span className="sub clamp-1">{sums[i.id]}</span></span>
                        <ChevronRight size={18} strokeWidth={1.8} aria-hidden className="faint" />
                      </button>
                    </li>
                  ))}
                </ul>
              </Card>
            </section>
          ))}
        </div>
      )
    }
    return (
      <div className="page settings">
        <div className="settings-back">
          <IconButton icon={ChevronLeft} label={t('settings.back')} onClick={() => go('settings')} />
          <div className="grow stack"><h2>{t(`settings.sec.${section}`)}</h2></div>
        </div>
        <p className="muted">{t(`settings.sec.${section}.sub`)}</p>
        <div className="settings-content">{BODY[section](go)}</div>
      </div>
    )
  }

  /* ---------- tablet / desktop: nav + content ---------- */
  const cur: SectionId = section ?? 'notifications'
  return (
    <div className="page settings">
      <div className={cx('settings-shell', bp === 'tablet' && 'is-tablet')}>
        <nav className="settings-nav" aria-label={t('settings.nav')}>
          {onboardCard}
          {GROUPS.map((g) => (
            <div key={g.id} className="settings-nav-group">
              <div className="eyebrow settings-group-title">{t(`settings.group.${g.id}`)}</div>
              {g.items.map((i) => (
                <button key={i.id} className="settings-nav-item" aria-current={cur === i.id ? 'page' : undefined} onClick={() => open(i.id)}>
                  <i.icon size={17} strokeWidth={1.8} aria-hidden /><span className="grow clamp-1">{t(`settings.sec.${i.id}`)}</span>
                </button>
              ))}
            </div>
          ))}
        </nav>
        <section className="settings-pane" aria-labelledby="settings-title">
          <header className="settings-pane-head"><h2 id="settings-title">{t(`settings.sec.${cur}`)}</h2><p className="muted">{t(`settings.sec.${cur}.sub`)}</p></header>
          <div className="settings-content">{BODY[cur](go)}</div>
        </section>
      </div>
    </div>
  )
}
