/**
 * Settings — the single question this screen answers:
 *   "How do I control it so it works at MY pace?"
 * A trust-calibration panel, not an option dump: 8 sections in 3 groups (Hick/Miller), the most common items first,
 * advanced items folded away, every change applied instantly with an inline ✓ (no Save button), and the
 * consequence of notification settings shown live (Nielsen #1).
 * Phone: grouped list → sub-page with back. Tablet/desktop: left section nav + content.
 * `#/settings/onboarding` renders the first-run wizard (Onboarding.tsx) as a full-screen layer.
 */
import { useEffect, useState, type ReactNode } from 'react'
import { Bell, Bot, Cloud, ChevronLeft, ChevronRight, Database, Info, LayoutDashboard, Palette, Radio, ShieldCheck, Smartphone, Sparkles, type LucideIcon } from 'lucide-react'
import type { PageProps } from '../../App'
import { Card, IconButton, Skeleton, cx } from '../../ui'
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
import { Sources } from './Sources'
import { Appearance } from './Appearance'
import { Home } from './Home'
import { DataPrivacy } from './DataPrivacy'
import { About } from './About'
import Onboarding from './Onboarding'
import { usePrefs, applyFontSize, getPrefs } from './prefs'
import { APP_VERSION } from './data'
import { WORKBENCH_PATH, defaultWorkbenchText, parseWorkbench } from '../../lib/workbenchDoc'

type SectionId = 'server' | 'notifications' | 'autonomy' | 'devices' | 'agents' | 'sources' | 'home' | 'appearance' | 'data' | 'about'
const GROUPS: { id: string; items: { id: SectionId; icon: LucideIcon }[] }[] = [
  { id: 'control', items: [{ id: 'notifications', icon: Bell }, { id: 'autonomy', icon: ShieldCheck }, { id: 'devices', icon: Smartphone }, { id: 'agents', icon: Bot }] },
  { id: 'data', items: [{ id: 'server', icon: Cloud }, { id: 'sources', icon: Radio }, { id: 'data', icon: Database }] },
  { id: 'app', items: [{ id: 'home', icon: LayoutDashboard }, { id: 'appearance', icon: Palette }, { id: 'about', icon: Info }] },
]
const ALL = GROUPS.flatMap((g) => g.items.map((i) => i.id))
const BODY: Record<SectionId, (go: PageProps['go']) => ReactNode> = {
  notifications: () => <Notifications />, autonomy: () => <Autonomy />, devices: () => <DevicesSection />, server: () => <Server />, agents: () => <Agents />,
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
  const [loading, setLoading] = useState(true)
  const prefs = usePrefs()
  useEffect(() => { applyFontSize(getPrefs().fontSize); const id = window.setTimeout(() => setLoading(false), 260); return () => window.clearTimeout(id) }, [])
  const sums = useSummaries()

  if (param === 'onboarding') return <Onboarding go={go} />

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
        <div className="settings-content">{loading ? <Loading /> : BODY[section](go)}</div>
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
          <div className="settings-content">{loading ? <Loading /> : BODY[cur](go)}</div>
        </section>
      </div>
    </div>
  )
}

function Loading() {
  const t = useT()
  return (
    <div className="settings-stack" aria-busy="true" aria-label={t('common.loading')}>
      {[0, 1].map((i) => <Card key={i} className="settings-card"><Skeleton w="40%" h={16} /><Skeleton h={40} /><Skeleton w="70%" h={14} /></Card>)}
    </div>
  )
}
