import { useEffect, useState } from 'react'
import { WifiOff } from 'lucide-react'
import { AlertTriangle, Info } from '../../ui/icons'
import type { TodoApproval, TodoItem, TodoLaunchMode } from '../../data/types'
import { useT } from '../../lib/i18n'
import { useTodoLaunch, type LaunchResult } from '../../lib/todoSessions'
import { AgentTile, Button, Overlay, Segmented, cx } from '../../ui'
import './todo-launch.css'

/**
 * Launch dialog (modal on desktop, bottom sheet on phone): recommended agent + override, device/dir/write access,
 * session mode (new / resume / attach), approval level, budget, and the exact first prompt. Calls `useTodoLaunch().launch`.
 * Controlled by the page: `<TodoLaunchPopover todo={t} open={open} onClose={…} onLaunched={(r) => go('chat', r.sessionId)} />`.
 */
export function TodoLaunchPopover({ todo, open, onClose, onLaunched, startedBy = 'you' }: { todo: TodoItem; open: boolean; onClose: () => void; onLaunched?: (r: Extract<LaunchResult, { ok: true }>) => void; startedBy?: 'you' | 'chief' }) {
  const t = useT()
  const tl = useTodoLaunch()
  const [agentId, setAgentId] = useState<string>()
  const [cwd, setCwd] = useState<string>()
  const [mode, setMode] = useState<TodoLaunchMode>()
  const [sessionId, setSessionId] = useState<string>()
  const [approval, setApproval] = useState<TodoApproval>()
  const [readonly, setReadonly] = useState(false)
  const [showPrompt, setShowPrompt] = useState(false)
  const [error, setError] = useState<string>()
  useEffect(() => { if (open) { setAgentId(undefined); setCwd(undefined); setMode(undefined); setSessionId(undefined); setApproval(undefined); setReadonly(false); setShowPrompt(false); setError(undefined) } }, [open, todo.id])

  const pv = tl.preview(todo, { agentId, cwd, mode, sessionId, approval, onLeaseTaken: readonly ? 'readonly' : 'fail', writes: readonly ? false : undefined })
  const isCli = pv.agent?.kind === 'cli'
  const best = pv.candidates.find((c) => !c.excluded)?.agent.id
  const go = () => {
    const r = tl.launch(todo, { agentId: pv.agent?.id, cwd: pv.cwd || undefined, mode: pv.mode, sessionId: pv.mode === 'new' ? undefined : (sessionId ?? (pv.mode === 'resume' ? pv.boundSession?.id : undefined)), approval: pv.approval, writes: pv.writes, onLeaseTaken: readonly ? 'readonly' : 'fail', startedBy })
    if (!r.ok) { setError(tl.errorText(r.code)); return }
    onClose(); onLaunched?.(r)
  }
  const modeOptions: { value: TodoLaunchMode; label: string }[] = [{ value: 'new', label: t('todoLaunch.mode.new') }]
  if (pv.boundSession) modeOptions.push({ value: 'resume', label: t('todoLaunch.mode.resume') })
  if (pv.attachable.length) modeOptions.push({ value: 'attach', label: t('todoLaunch.mode.attach') })
  const blocked = !!pv.blocker && pv.blocker !== 'E_WRITE_LEASE_TAKEN' || (pv.mode === 'attach' && !sessionId)

  return (
    <Overlay open={open} onClose={onClose} title={t('todoLaunch.title')}>
      <div className="tl">
        <p className="tl-todo">{todo.text}</p>

        {pv.activeSession && <div className="tl-note tl-note-info"><Info size={14} aria-hidden />{t('todoLaunch.activeNote')}</div>}

        <div className="tl-row">
          <span className="tl-label">{t('todoLaunch.agent')}</span>
          <div className="tl-agents" role="group" aria-label={t('todoLaunch.agent')}>
            {pv.candidates.map((c) => (
              <button key={c.agent.id} type="button" className="tl-agent" aria-pressed={pv.agent?.id === c.agent.id} disabled={c.excluded} onClick={() => { setAgentId(c.agent.id); setCwd(undefined); setSessionId(undefined); setMode(undefined) }}>
                <AgentTile agent={c.agent} size="sm" />
                <span className="tl-agent-main">
                  <span className="tl-agent-name">{c.agent.name}{c.agent.id === best ? ` · ${t('todoLaunch.recommended')}` : ''}</span>
                  <span className="tl-agent-why">{c.device?.name ?? t('todoLaunch.server')}{c.reasons.length ? ' — ' + c.reasons.map((r) => t(r.key, { n: r.n ?? 0 })).join(' · ') : ''}</span>
                </span>
              </button>
            ))}
          </div>
        </div>

        {modeOptions.length > 1 && <div className="tl-row"><span className="tl-label">{t('todoLaunch.mode')}</span><Segmented label={t('todoLaunch.mode')} value={pv.mode} options={modeOptions} onChange={(m) => { setMode(m); if (m !== 'attach') setSessionId(undefined) }} /></div>}
        {pv.mode === 'attach' && (
          <div className="tl-row"><span className="tl-label">{t('todoLaunch.pickSession')}</span>
            <div className="tl-sessions">{pv.attachable.map((s) => <button key={s.id} type="button" className={cx('tl-agent')} aria-pressed={sessionId === s.id} onClick={() => setSessionId(s.id)}><span className="tl-agent-main"><span className="tl-agent-name">{s.title}</span><span className="tl-agent-why">{s.cwd ?? ''}</span></span></button>)}</div>
          </div>
        )}

        {isCli && pv.mode === 'new' && (
          <div className="tl-row">
            <label className="tl-label" htmlFor="tl-cwd">{t('todoLaunch.dir')}</label>
            <input id="tl-cwd" className="tl-input" value={pv.cwd} onChange={(e) => setCwd(e.target.value)} spellCheck={false} />
            {pv.cwdSuggestions.length > 0 && <div className="tl-dirs">{pv.cwdSuggestions.map((d) => <button key={d} type="button" className="tl-dir" onClick={() => setCwd(d)}>{d}</button>)}</div>}
          </div>
        )}

        {isCli && (
          <div className="tl-row">
            <span className="tl-label">{t('todoLaunch.perm')}</span>
            <Segmented label={t('todoLaunch.perm')} value={pv.writes ? 'w' : 'r'} options={[{ value: 'w', label: t('todoLaunch.perm.write') }, { value: 'r', label: t('todoLaunch.perm.read') }]} onChange={(v) => setReadonly(v === 'r')} />
          </div>
        )}
        {pv.lease && pv.blocker === 'E_WRITE_LEASE_TAKEN' && (
          <div className="tl-note"><AlertTriangle size={14} aria-hidden />{t('todoLaunch.lease', { title: pv.lease.title })}<Button size="sm" onClick={() => setReadonly(true)}>{t('todoLaunch.lease.readonly')}</Button></div>
        )}
        {pv.willQueue && <div className="tl-note tl-note-info"><WifiOff size={14} aria-hidden />{t('todoLaunch.offlineNote')}</div>}

        <div className="tl-row">
          <span className="tl-label">{t('todoLaunch.approval')}</span>
          <Segmented label={t('todoLaunch.approval')} value={pv.approval} options={(['ask', 'edits', 'auto'] as TodoApproval[]).map((v) => ({ value: v, label: t(`todoLaunch.approval.${v}`) }))} onChange={setApproval} />
        </div>
        <div className="tl-row"><span className="tl-label">{t('todoLaunch.budget')}</span><span>{t('todoLaunch.budget.value', { minutes: pv.budget.minutes, tokens: pv.budget.tokensK })}</span></div>

        <div className="tl-row">
          <button type="button" className="tl-dir" style={{ alignSelf: 'flex-start', fontFamily: 'inherit' }} onClick={() => setShowPrompt((v) => !v)} aria-expanded={showPrompt}>{t('todoLaunch.promptPreview')}</button>
          {showPrompt && <pre className="tl-prompt">{tl.previewPrompt(todo, pv)}</pre>}
        </div>

        <div className="tl-foot">
          {error && <span className="tl-err" role="alert">{error}</span>}
          <Button variant="ghost" onClick={onClose}>{t('todoLaunch.cancel')}</Button>
          <Button variant="primary" disabled={blocked || (pv.blocker === 'E_WRITE_LEASE_TAKEN' && !readonly)} onClick={go}>{pv.mode === 'attach' ? t('todoLaunch.goAttach') : pv.willQueue ? t('todoLaunch.goQueued') : t('todoLaunch.go')}</Button>
        </div>
      </div>
    </Overlay>
  )
}
