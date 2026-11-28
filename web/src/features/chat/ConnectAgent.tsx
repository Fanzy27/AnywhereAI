/** "Connect an agent": engines detected per device (Claude Code, Codex, DSH, generic ACP) with ready / sign-in state. Mock detection; swap for AgentAdapter.detect(). */
import { useState } from 'react'
import { KeyRound } from 'lucide-react'
import { Check, Copy, Plug } from '../../ui/icons'
import { copyText } from '../../lib/clipboard'
import { useStore } from '../../lib/store'
import { useT } from '../../lib/i18n'
import { ENGINES, mockDetect, type DetectState } from '../../lib/agentAdapter'
import { Button, Dot, Overlay, cx, BrandIcon, brandOfAgent } from '../../ui'
import './chat-ext.css'

const DOT: Record<DetectState, 'ok' | 'waiting_user' | 'offline' | 'idle'> = { ready: 'ok', needs_login: 'waiting_user', missing: 'offline', unknown: 'idle' }

export function ConnectAgent({ open, onClose, onUse }: { open: boolean; onClose: () => void; onUse?: (deviceId: string, engineId: string) => void }) {
  const t = useT()
  const { devices, toast } = useStore()
  const [rescanning, setRescanning] = useState(false)
  const [tick, setTick] = useState(0)
  const rescan = () => { setRescanning(true); window.setTimeout(() => { setRescanning(false); setTick((n) => n + 1) }, 600) }
  const copy = (cmd: string) => { void copyText(cmd).then((ok) => toast(t(ok ? 'cx.copied' : 'sources.copyFailed'))) }
  return (
    <Overlay open={open} onClose={onClose} title={t('cx.connect.title')} wide>
      <div className="stack gap-4" data-scan={tick}>
        <p className="muted" style={{ fontSize: 'var(--fs-sm)', margin: 0 }}>{t('cx.connect.body')}</p>
        {devices.filter((d) => d.platform !== 'android' && d.platform !== 'ios').map((d) => (
          <section key={d.id} className="stack gap-2" aria-label={d.name}>
            <h4 style={{ margin: 0 }}>{d.name}{d.state === 'offline' && <span className="muted"> · {t('cx.connect.offline')}</span>}</h4>
            <ul className="cx-engines">
              {mockDetect(d.id, d.platform).map((e) => {
                const spec = ENGINES.find((x) => x.id === e.engineId)!
                const offline = d.state === 'offline'
                return <li key={e.engineId} className={cx('cx-engine', rescanning && 'is-scan')}>
                  <Dot state={offline ? 'offline' : DOT[e.state]} />
                  {(() => { const b = brandOfAgent({ id: spec.id, name: spec.name, kind: 'cli' }); return b ? <BrandIcon brand={b} size={20} /> : null })()}
                  <span className="grow"><b>{spec.name}</b>{e.version && <span className="muted"> {e.version}</span>}<br /><small className="muted">{t(`cx.engine.${e.state}`)}{e.path && !offline ? ` · ${e.path}` : ''}</small></span>
                  {!offline && e.state === 'ready' && <Button size="sm" variant="ghost" onClick={() => { onUse?.(d.id, spec.id); onClose() }}><Plug size={14} aria-hidden /> {t('cx.connect.use')}</Button>}
                  {!offline && e.state === 'needs_login' && <Button size="sm" variant="ghost" onClick={() => copy(spec.loginHint)}><KeyRound size={14} aria-hidden /> {t('cx.connect.login')}</Button>}
                  {!offline && (e.state === 'missing' || e.state === 'unknown') && <Button size="sm" variant="ghost" onClick={() => copy(spec.command)}><Copy size={14} aria-hidden /> {t('cx.connect.command')}</Button>}
                  {e.state === 'ready' && !offline && <Check size={14} aria-hidden className="faint" />}
                </li>
              })}
            </ul>
          </section>
        ))}
        <div className="row gap-2" style={{ justifyContent: 'flex-end' }}>
          <Button variant="ghost" onClick={rescan} disabled={rescanning}>{t('cx.connect.rescan')}</Button>
          <Button variant="primary" onClick={onClose}>{t('cx.connect.done')}</Button>
        </div>
      </div>
    </Overlay>
  )
}
