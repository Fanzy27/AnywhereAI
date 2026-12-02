/**
 * Reusable user guidance card for server onboarding & settings.
 * Covers all four required topics:
 *   1. Where to get SSH credentials after having a server IP
 *   2. How to fill SSH fields (address, port, user, password vs private key, format/perms, host key fingerprint)
 *   3. How to connect to an already-installed server (paths, URL/port, connection code / token)
 *   4. Installation prerequisites, ports/firewall, and server-modifying actions requiring confirmation
 */
import { useState } from 'react'
import { KeyRound, ShieldCheck, Terminal, Link2 } from 'lucide-react'
import { cx } from '../../ui'
import { useT } from '../../lib/i18n'

export type GuideTab = 'credentials' | 'ssh' | 'installed' | 'prereqs'

export interface ServerSetupGuideProps {
  defaultTab?: GuideTab
  defaultOpen?: boolean
  compact?: boolean
  tabs?: GuideTab[]
}

const ALL_TABS: GuideTab[] = ['credentials', 'ssh', 'installed', 'prereqs']

const TAB_ICON = {
  credentials: KeyRound,
  ssh: Terminal,
  installed: Link2,
  prereqs: ShieldCheck,
} as const

export function ServerSetupGuide({
  defaultTab = 'credentials',
  defaultOpen = false,
  compact = false,
  tabs = ALL_TABS,
}: ServerSetupGuideProps) {
  const t = useT()
  const initialTab = tabs.includes(defaultTab) ? defaultTab : tabs[0]
  const [active, setActive] = useState<GuideTab>(initialTab)
  const [open, setOpen] = useState(defaultOpen)

  const body = (
    <div className="server-guide-body">
      {tabs.length > 1 && (
        <div className="server-guide-tabs" role="tablist" aria-label={t('serverGuide.title')}>
          {tabs.map((tab) => {
            const Icon = TAB_ICON[tab]
            const isOn = active === tab
            return (
              <button
                key={tab}
                type="button"
                role="tab"
                aria-selected={isOn}
                className={cx('server-guide-tab', isOn && 'is-on')}
                onClick={() => setActive(tab)}
              >
                <Icon size={13} aria-hidden />
                <span>{t(`serverGuide.tab.${tab}`)}</span>
              </button>
            )
          })}
        </div>
      )}

      <div className="server-guide-panel" role="tabpanel">
        {active === 'credentials' && (
          <ul className="server-guide-list">
            <li>
              <strong>{t('serverGuide.cred.cloudTitle')}</strong>
              <p>{t('serverGuide.cred.cloudBody')}</p>
            </li>
            <li>
              <strong>{t('serverGuide.cred.resetPwdTitle')}</strong>
              <p>{t('serverGuide.cred.resetPwdBody')}</p>
            </li>
            <li>
              <strong>{t('serverGuide.cred.keyLookTitle')}</strong>
              <p>{t('serverGuide.cred.keyLookBody')}</p>
            </li>
            <li>
              <strong>{t('serverGuide.cred.securityTitle')}</strong>
              <p>{t('serverGuide.cred.securityBody')}</p>
            </li>
          </ul>
        )}

        {active === 'ssh' && (
          <ul className="server-guide-list">
            <li>
              <strong>{t('serverGuide.ssh.fieldsTitle')}</strong>
              <p>{t('serverGuide.ssh.fieldsBody')}</p>
            </li>
            <li>
              <strong>{t('serverGuide.ssh.authTitle')}</strong>
              <p>{t('serverGuide.ssh.authBody')}</p>
            </li>
            <li>
              <strong>{t('serverGuide.ssh.formatTitle')}</strong>
              <p>{t('serverGuide.ssh.formatBody')}</p>
            </li>
            <li>
              <strong>{t('serverGuide.ssh.fingerprintTitle')}</strong>
              <p>{t('serverGuide.ssh.fingerprintBody')}</p>
            </li>
          </ul>
        )}

        {active === 'installed' && (
          <ul className="server-guide-list">
            <li>
              <strong>{t('serverGuide.inst.whereTitle')}</strong>
              <p>{t('serverGuide.inst.whereBody')}</p>
            </li>
            <li>
              <strong>{t('serverGuide.inst.urlTitle')}</strong>
              <p>{t('serverGuide.inst.urlBody')}</p>
            </li>
            <li>
              <strong>{t('serverGuide.inst.codeTitle')}</strong>
              <p>{t('serverGuide.inst.codeBody')}</p>
            </li>
            <li>
              <strong>{t('serverGuide.inst.wrongTitle')}</strong>
              <p>{t('serverGuide.inst.wrongBody')}</p>
            </li>
          </ul>
        )}

        {active === 'prereqs' && (
          <ul className="server-guide-list">
            <li>
              <strong>{t('serverGuide.pre.sysTitle')}</strong>
              <p>{t('serverGuide.pre.sysBody')}</p>
            </li>
            <li>
              <strong>{t('serverGuide.pre.sudoTitle')}</strong>
              <p>{t('serverGuide.pre.sudoBody')}</p>
            </li>
            <li>
              <strong>{t('serverGuide.pre.portsTitle')}</strong>
              <p>{t('serverGuide.pre.portsBody')}</p>
            </li>
            <li>
              <strong>{t('serverGuide.pre.changesTitle')}</strong>
              <p>{t('serverGuide.pre.changesBody')}</p>
            </li>
          </ul>
        )}
      </div>
    </div>
  )

  return (
    <details
      className={cx('server-guide', compact && 'is-compact')}
      open={open}
      onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}
    >
      <summary className="server-guide-summary">
        <span>{t(compact ? 'serverGuide.summaryCompact' : 'serverGuide.summary')}</span>
      </summary>
      {body}
    </details>
  )
}
