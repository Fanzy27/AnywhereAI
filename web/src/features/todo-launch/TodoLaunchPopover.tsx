import { useEffect, useState } from 'react'
import { Folder, FolderOpen, RotateCcw, WifiOff } from 'lucide-react'
import { Info } from '../../ui/icons'
import type { TodoApproval, TodoItem, TodoLaunchMode } from '../../data/types'
import { useT } from '../../lib/i18n'
import { useLiveMode } from '../../lib/api'
import { isPathWithinRoot } from '../../lib/api/projects'
import { isExecAgentKind, useTodoLaunch, type LaunchResult } from '../../lib/todoSessions'
import { DirectoryBrowser, type WorkspaceListing } from '../chat/DirectoryBrowser'
import { ModelEffortPicker, type ModelEffortValue } from '../ModelEffortPicker'

/** One level of the directories this launch already knows, so a demo without a device can still be walked. */
function demoWorkspaceListing(requested: string | undefined, known: string[]): WorkspaceListing {
  const paths = [...new Set(known.map((p) => p.trim()).filter(Boolean))]
  const current = requested?.trim() || paths[0] || '~'
  const root = current.startsWith('~/') || current === '~' ? '~' : '/'
  const crumbs: WorkspaceListing['crumbs'] = [{ name: root === '~' ? '~' : '/', path: root }]
  const rel = current === root ? '' : current.startsWith('~/') ? current.slice(2) : current.replace(/^\//, '')
  let acc = root
  for (const part of rel.split('/').filter(Boolean)) {
    acc = acc === '/' ? `/${part}` : acc === '~' ? `~/${part}` : `${acc}/${part}`
    crumbs.push({ name: part, path: acc })
  }
  const prefix = current.endsWith('/') ? current : `${current}/`
  const names = new Set<string>()
  for (const p of paths) {
    if (!p.startsWith(prefix)) continue
    const name = p.slice(prefix.length).split('/')[0]
    if (name) names.add(name)
  }
  return {
    path: current,
    home: root === '~' ? '~' : undefined,
    parent: crumbs.length > 1 ? crumbs[crumbs.length - 2].path : undefined,
    crumbs,
    entries: [...names].sort().map((name) => ({ name, path: `${prefix}${name}` })),
  }
}
import { AgentTile, AutoGrowTextarea, Button, Overlay, Segmented, cx } from '../../ui'
import './todo-launch.css'

/**
 * Launch dialog (modal on desktop, bottom sheet on phone): recommended agent + override, device/dir/write access,
 * session mode (new / resume / attach), approval level, and an editable first message. Calls `useTodoLaunch().launch`.
 * Controlled by the page: `<TodoLaunchPopover todo={t} open={open} onClose={…} onLaunched={(r) => go('chat', r.sessionId)} />`.
 */
export function TodoLaunchPopover({ todo, open, onClose, onLaunched, startedBy = 'you' }: { todo: TodoItem; open: boolean; onClose: () => void; onLaunched?: (r: Extract<LaunchResult, { ok: true }>) => void; startedBy?: 'you' | 'chief' }) {
  const t = useT()
  const live = useLiveMode()
  const tl = useTodoLaunch()
  const [agentId, setAgentId] = useState<string>()
  const [cwd, setCwd] = useState<string>()
  const [mode, setMode] = useState<TodoLaunchMode>()
  const [sessionId, setSessionId] = useState<string>()
  const [approval, setApproval] = useState<TodoApproval>()
  const [writesOverride, setWritesOverride] = useState<boolean>()
  const [pick, setPick] = useState<ModelEffortValue>({})
  const [customPrompt, setCustomPrompt] = useState<string | null>(null)
  const [browsing, setBrowsing] = useState(false)
  const [error, setError] = useState<string>()

  useEffect(() => {
    if (open) {
      setAgentId(undefined)
      setCwd(undefined)
      setMode(undefined)
      setSessionId(undefined)
      setApproval(undefined)
      setWritesOverride(undefined)
      setPick({})
      setCustomPrompt(null)
      setBrowsing(false)
      setError(undefined)
    }
  }, [open, todo.id])

  const pv = tl.preview(todo, { agentId, cwd, mode, sessionId, approval, writes: writesOverride })
  const isProjectBot = Boolean(pv.isProjectBotTarget)
  const isExec = isExecAgentKind(pv.agent?.kind) && !isProjectBot
  const best = pv.candidates.find((c) => !c.excluded)?.agent.id
  const defaultPrompt = tl.previewPrompt(todo, pv)
  const promptText = customPrompt ?? defaultPrompt
  const typedCwdInvalid = Boolean(
    isExec && pv.project && cwd !== undefined && cwd.trim() !== '' && !isPathWithinRoot(cwd, pv.project.rootPath),
  )
  const shownCwd = cwd ?? pv.cwd

  const [busy, setBusy] = useState(false)
  const go = async () => {
    if (busy || typedCwdInvalid) return
    const launch = live ? tl.launchLive : (x: TodoItem, o: Parameters<typeof tl.launch>[1]) => Promise.resolve(tl.launch(x, o))
    setBusy(true)
    const r = await launch(todo, {
      agentId: pv.agent?.id,
      cwd: isProjectBot ? undefined : (pv.cwd || undefined),
      mode: pv.mode,
      sessionId: pv.mode === 'new' ? undefined : (sessionId ?? (pv.mode === 'resume' ? pv.boundSession?.id : undefined)),
      approval: pv.approval,
      writes: pv.writes,
      // model / effort only apply to a session this launch opens, and only when the device's catalogue offered them
      ...(!isProjectBot && pv.mode === 'new' && live && pick.model ? { model: pick.model } : {}),
      ...(!isProjectBot && pv.mode === 'new' && live && pick.effort ? { effort: pick.effort } : {}),
      prompt: promptText.trim(),
      startedBy,
    }).finally(() => setBusy(false))
    if (!r.ok) { setError(tl.errorText(r.code) + (r.detail ? ` (${r.detail})` : '')); return }
    onClose(); onLaunched?.(r)
  }

  const modeOptions: { value: TodoLaunchMode; label: string }[] = [{ value: 'new', label: t('todoLaunch.mode.new') }]
  if (!isProjectBot && pv.boundSession) modeOptions.push({ value: 'resume', label: t('todoLaunch.mode.resume') })
  if (!isProjectBot && pv.attachable.length) modeOptions.push({ value: 'attach', label: t('todoLaunch.mode.attach') })
  const blocked = !!pv.blocker || typedCwdInvalid || (pv.mode === 'attach' && !sessionId) || !promptText.trim()

  const deviceId = pv.project ? pv.project.deviceId : (pv.agent?.deviceId ?? pv.device?.id)

  return (
    <>
    <Overlay open={open && !browsing} onClose={onClose} title={t('todoLaunch.title')}>
      <div className="tl">
        <p className="tl-todo">{todo.text}</p>

        {pv.project && (
          <div className="tl-note tl-note-info">
            <Folder size={14} aria-hidden />
            <span>{t('todoLaunch.projectBound', { name: pv.project.name, device: pv.device?.name ?? pv.project.deviceName ?? pv.project.deviceId, root: pv.project.rootPath })}</span>
          </div>
        )}

        {pv.blocker === 'E_DEVICE_OFFLINE' && pv.project && (
          <div className="tl-note" role="status">
            <WifiOff size={14} aria-hidden />
            <span>{t('todoLaunch.projectDeviceOffline', { device: pv.device?.name ?? pv.project.deviceName ?? pv.project.deviceId })}</span>
          </div>
        )}

        {pv.activeSession && <div className="tl-note tl-note-info"><Info size={14} aria-hidden />{t('todoLaunch.activeNote')}</div>}

        <div className="tl-row">
          <span className="tl-label">{t('todoLaunch.agent')}</span>
          <div className="tl-agents" role="group" aria-label={t('todoLaunch.agent')}>
            {pv.candidates.map((c) => (
              <button key={c.agent.id} type="button" className="tl-agent" aria-pressed={pv.agent?.id === c.agent.id} disabled={c.excluded} onClick={() => { setAgentId(c.agent.id); setCwd(undefined); setSessionId(undefined); setMode(undefined); setPick({}) }}>
                <AgentTile agent={c.agent} size="sm" />
                <span className="tl-agent-main">
                  <span className="tl-agent-name">{c.agent.name}{c.agent.id === best ? ` · ${t('todoLaunch.recommended')}` : ''}</span>
                  <span className="tl-agent-why">{c.device?.name ?? t('todoLaunch.server')}{c.reasons.length ? ' — ' + c.reasons.map((r) => t(r.key, { n: r.n ?? 0 })).join(' · ') : ''}</span>
                </span>
              </button>
            ))}
          </div>
        </div>

        {isProjectBot && pv.project && (
          <div className="tl-note tl-note-info">
            <Info size={14} aria-hidden />
            <span>{t('todoLaunch.projectBotHint', { device: pv.device?.name ?? pv.project.deviceName ?? pv.project.deviceId })}</span>
          </div>
        )}

        {!isProjectBot && modeOptions.length > 1 && <div className="tl-row"><span className="tl-label">{t('todoLaunch.mode')}</span><Segmented label={t('todoLaunch.mode')} value={pv.mode} options={modeOptions} onChange={(m) => { setMode(m); if (m !== 'attach') setSessionId(undefined) }} /></div>}
        {!isProjectBot && pv.mode === 'attach' && (
          <div className="tl-row"><span className="tl-label">{t('todoLaunch.pickSession')}</span>
            <div className="tl-sessions">{pv.attachable.map((s) => <button key={s.id} type="button" className={cx('tl-agent')} aria-pressed={sessionId === s.id} onClick={() => setSessionId(s.id)}><span className="tl-agent-main"><span className="tl-agent-name">{s.title}</span><span className="tl-agent-why">{s.cwd ?? ''}</span></span></button>)}</div>
          </div>
        )}

        {isExec && pv.mode === 'new' && (
          <div className="tl-row">
            <label className="tl-label" htmlFor="tl-cwd">{t('todoLaunch.dir')}</label>
            <div className="tl-dir-row">
              <input id="tl-cwd" className="tl-input" value={shownCwd} onChange={(e) => setCwd(e.target.value)} spellCheck={false} />
              <Button type="button" icon={FolderOpen} disabled={!deviceId || pv.blocker === 'E_DEVICE_OFFLINE'} onClick={() => setBrowsing(true)}>{t('todoLaunch.dir.browse')}</Button>
            </div>
            {pv.project && <span className="tl-agent-why">{t('todoLaunch.cwdLockedHint', { root: pv.project.rootPath })}</span>}
            {typedCwdInvalid && pv.project && <span className="tl-err" role="alert">{t('todoLaunch.cwdOutOfRoot', { root: pv.project.rootPath })}</span>}
            {pv.cwdSuggestions.length > 0 && <div className="tl-dirs">{pv.cwdSuggestions.map((d) => <button key={d} type="button" className="tl-dir" onClick={() => setCwd(d)}>{d}</button>)}</div>}
          </div>
        )}

        {!isProjectBot && live && pv.mode === 'new' && pv.agent && deviceId && (
          <div className="tl-row">
            <ModelEffortPicker idPrefix="tl-pick" agentId={pv.agent.id} deviceId={deviceId} value={pick} onChange={setPick} disabled={busy} />
          </div>
        )}

        {isExec && (
          <div className="tl-row">
            <span className="tl-label">{t('todoLaunch.perm')}</span>
            <Segmented
              label={t('todoLaunch.perm')}
              value={pv.writes ? 'w' : 'r'}
              options={[{ value: 'w', label: t('todoLaunch.perm.write') }, { value: 'r', label: t('todoLaunch.perm.read') }]}
              onChange={(v) => setWritesOverride(v === 'w')}
            />
          </div>
        )}
        {pv.willQueue && <div className="tl-note tl-note-info"><WifiOff size={14} aria-hidden />{t('todoLaunch.offlineNote')}</div>}

        {!isProjectBot && (
          <div className="tl-row">
            <span className="tl-label">{t('todoLaunch.approval')}</span>
            <Segmented label={t('todoLaunch.approval')} value={pv.approval} options={(['ask', 'edits', 'auto'] as TodoApproval[]).map((v) => ({ value: v, label: t(`todoLaunch.approval.${v}`) }))} onChange={setApproval} />
          </div>
        )}

        <div className="tl-row">
          <div className="tl-prompt-head">
            <label className="tl-label" htmlFor="tl-prompt">{t('todoLaunch.promptPreview')}</label>
            {customPrompt !== null && (
              <button type="button" className="tl-reset" onClick={() => setCustomPrompt(null)}>
                <RotateCcw size={12} aria-hidden />{t('todoLaunch.promptReset')}
              </button>
            )}
          </div>
          <AutoGrowTextarea
            id="tl-prompt"
            className="tl-prompt-input"
            minRows={4}
            value={promptText}
            placeholder={t('todoLaunch.promptPlaceholder')}
            onChange={(e) => setCustomPrompt(e.target.value)}
          />
        </div>

        <div className="tl-foot">
          {error && <span className="tl-err" role="alert">{error}</span>}
          <Button variant="ghost" onClick={onClose}>{t('todoLaunch.cancel')}</Button>
          <Button variant="primary" disabled={blocked || busy} onClick={() => void go()}>{pv.mode === 'attach' ? t('todoLaunch.goAttach') : pv.willQueue ? t('todoLaunch.goQueued') : t('todoLaunch.go')}</Button>
        </div>
      </div>
    </Overlay>
    <DirectoryBrowser
      open={open && browsing}
      deviceId={deviceId}
      startPath={pv.cwd || pv.project?.rootPath || undefined}
      minRootPath={pv.project?.rootPath}
      source={live ? undefined : (path) => Promise.resolve(demoWorkspaceListing(path, [pv.cwd, ...pv.cwdSuggestions]))}
      onClose={() => setBrowsing(false)}
      onOpen={(path) => {
        if (pv.project && !isPathWithinRoot(path, pv.project.rootPath)) {
          setError(t('todoLaunch.cwdOutOfRoot', { root: pv.project.rootPath }))
          setBrowsing(false)
          return
        }
        setCwd(path)
        setBrowsing(false)
      }}
    />
    </>
  )
}
