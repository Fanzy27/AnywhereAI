/** Workspace control next to the composer: a folder + the current folder's name, opening the DSH-style picker.
 *  The menu lists the device default workspace + its recent directories (deduped, the current one checked,
 *  name + grey parent suffix, full path in the tooltip), and a directory browser for anything else.
 *  Every request carries the session agent's deviceId — a workspace belongs to one device only. */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Button, Menu, MenuSurface } from '@deepseek-ai/dsh-client-ui-primitives'
import { Eye, FolderOpen, FolderSymlink, ShieldAlert, ShieldCheck } from 'lucide-react'
import { Check, ChevronDown, Folder, House, Lock } from '../../ui/icons'
import { useT } from '../../lib/i18n'
import { useFileReveal } from '../../lib/fileReveal'
import { hubClient } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import { isPathWithinRoot, pickDeepestProject, sameWorkspacePath } from '../../lib/api/projects'
import { errText } from '../live/errors'
import { cx } from '../../ui'
import { DirectoryBrowser } from './DirectoryBrowser'
import { basenameOf, filterLockedWorkspaces, parentPath, workspaceRows } from './workspaces'
import './workspace.css'
export type WorkspaceMode = 'read' | 'write' | 'full'
type Defaults = { defaultCwd: string; permissionMode: WorkspaceMode; recentProjects: string[]; home?: string }
export function WorkspaceControl({ deviceId, cwd, displayName, align = 'right', disabled, disabledReason, lockedProject, projects, onChange }: {
  /** The device of THIS session's agent; absent = no device, so the control stays disabled (never a fallback device). */
  deviceId?: string; cwd?: string; displayName?: string; align?: 'left' | 'right'; disabled: boolean; disabledReason?: string
  /** When bound to a Project, restrict workspace selection and DirectoryBrowser to `lockedProject.rootPath`. */
  lockedProject?: { name: string; rootPath: string; deviceId?: string }
  /** Optional active projects on this device so unlocked pickers (e.g. DraftSession) always surface them for quick switching. */
  projects?: readonly { id: string; name: string; rootPath: string }[]
  onChange: (cwd: string) => void
}) {
  const t = useT()
  const root = useRef<HTMLDivElement>(null), trigger = useRef<HTMLButtonElement>(null), pickerRef = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false), [browser, setBrowser] = useState(false)
  const [defaults, setDefaults] = useState<Defaults>(), [loading, setLoading] = useState(false), [error, setError] = useState<string>()
  const [pickerShift, setPickerShift] = useState(0)
  // One loader at a time: a closed (or re-opened) menu must never render a stale device's answer.
  const seq = useRef(0)
  const close = useCallback((focus = false) => { setOpen(false); if (focus) trigger.current?.focus() }, [])
  const load = useCallback(async () => {
    if (!deviceId) return
    const mine = ++seq.current
    setLoading(true); setError(undefined)
    try {
      const value = await hubClient.get<Defaults>(`/api/v1/devices/${encodeURIComponent(deviceId)}/workspaces`)
      if (mine === seq.current) setDefaults(value)
    } catch (e) {
      if (mine !== seq.current) return
      setError(isApiError(e) ? errText(t, e.code, e.details, e.message) : errText(t, 'E_NETWORK'))
    } finally { if (mine === seq.current) setLoading(false) }
  }, [deviceId, t])
  // The menu is a device read: fetch when it opens, invalidate whatever was in flight when it closes.
  useEffect(() => {
    if (!open) { seq.current++; setLoading(false); return }
    void load()
  }, [open, load])
  useEffect(() => {
    if (!open) return
    const outside = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) close() }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [open, close])
  // Clamp picker inside narrow viewports so it never clips off either horizontal edge.
  useEffect(() => {
    if (!open) { setPickerShift(0); return }
    const clamp = () => {
      const r = root.current, p = pickerRef.current
      if (!r || !p) return
      const rootRect = r.getBoundingClientRect()
      const pickerW = p.offsetWidth || 320
      if (align === 'left') {
        const naturalRight = rootRect.left + pickerW
        const overflowRight = Math.max(0, naturalRight - (window.innerWidth - 12))
        const maxShift = Math.max(0, rootRect.left - 12)
        setPickerShift(-Math.round(Math.min(overflowRight, maxShift)))
      } else {
        const naturalLeft = rootRect.right - pickerW
        const overflowLeft = Math.max(0, 12 - naturalLeft)
        const maxShift = Math.max(0, window.innerWidth - 12 - rootRect.right)
        setPickerShift(Math.round(Math.min(overflowLeft, maxShift)))
      }
    }
    clamp()
    window.addEventListener('resize', clamp)
    return () => window.removeEventListener('resize', clamp)
  }, [open, align])
  const current = cwd ?? (lockedProject ? lockedProject.rootPath : defaults?.defaultCwd)
  const fileReveal = useFileReveal({ deviceId, baseDir: current })
  const projectPaths = !lockedProject && projects?.length ? projects.map((p) => p.rootPath) : []
  // Nothing to list until the device answered once (unless unlocked project roots were provided).
  const baseRows = defaults
    ? workspaceRows(defaults.defaultCwd, [...projectPaths, ...defaults.recentProjects], current)
    : projectPaths.length > 0
      ? workspaceRows(undefined, projectPaths, current)
      : []
  const rows = lockedProject ? filterLockedWorkspaces(baseRows, lockedProject.rootPath, current) : baseRows
  // A directory the session already runs in must stay visible (and checked) even when the device did not
  // report it in `recentProjects` yet: the row is the truth, the recents list is only an index.
  if (current && !rows.some((row) => sameWorkspacePath(row.path, current))) rows.push({ path: current, name: basenameOf(current), suffix: parentPath(current), isDefault: false, current: true })
  const lockHint = lockedProject ? t('projects.workspace.locked', { name: lockedProject.name }) : undefined
  const currentProject = !lockedProject && current && projects?.length ? pickDeepestProject(projects, current) : undefined
  const triggerTitle = [disabled ? disabledReason : lockHint, currentProject ? currentProject.name : undefined, cwd ?? t('chat.workspace.default')].filter(Boolean).join(' · ')
  const choose = (path: string) => { close(true); if (!current || !sameWorkspacePath(path, current)) onChange(path) }
  const toggle = () => { if (disabled || !deviceId) return; if (open) close(true); else { setOpen(true); setError(undefined) } }
  const defaultAllowed = Boolean(defaults?.defaultCwd && (!current || !sameWorkspacePath(defaults.defaultCwd, current)) && (!lockedProject || isPathWithinRoot(defaults.defaultCwd, lockedProject.rootPath)))
  const status = loading && !defaults && rows.length === 0 ? <p className="aa-project-empty" role="status">{t('chat.workspace.loading')}</p>
    : !rows.length && error ? <p className="aa-project-error" role="alert">{t('chat.workspace.failed')} · {error}</p> : null
  return <div className="aa-workspace-bar" ref={root}>
    <button ref={trigger} type="button" className="aa-project-trigger" disabled={disabled} title={triggerTitle || undefined}
      aria-expanded={open} aria-controls="aa-project-picker" aria-haspopup="dialog" aria-label={disabled && disabledReason ? `${t('chat.workspace.menu')} — ${disabledReason}` : lockHint ?? t('chat.workspace.menu')} onClick={toggle}>
      {lockedProject ? <Lock size={12} strokeWidth={1.85} className="aa-project-trigger-icon" aria-hidden /> : <Folder size={14} strokeWidth={1.75} className="aa-project-trigger-icon" aria-hidden />}
      <span className="aa-project-trigger-name">{displayName ?? (cwd ? basenameOf(cwd) : lockedProject ? lockedProject.name : t('chat.workspace.default'))}</span>
      {!disabled && <ChevronDown size={12} strokeWidth={1.85} className={cx('aa-project-trigger-chev', open && 'is-open')} aria-hidden />}
    </button>
    {open && <div ref={pickerRef} className={cx('aa-project-picker-wrap', align === 'left' && 'is-align-left')} style={pickerShift !== 0 ? (align === 'left' ? { left: `${pickerShift}px` } : { right: `${-pickerShift}px` }) : undefined}><MenuSurface id="aa-project-picker" className="aa-project-picker" role="dialog" aria-label={t('chat.workspace.menu')} onKeyDown={e=>{
      if(e.key==='Escape'){e.preventDefault();close(true)}
      if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();const items=[...root.current!.querySelectorAll<HTMLButtonElement>('[data-project-row]:not(:disabled)')],at=items.indexOf(document.activeElement as HTMLButtonElement);items[(at+(e.key==='ArrowDown'?1:items.length-1)+items.length)%items.length]?.focus()}
    }}>
      {lockedProject && <div className="aa-project-empty" style={{ padding: '4px 8px 6px', textAlign: 'left', fontSize: 11 }}>{lockHint}</div>}
      {status}
      {rows.length > 0 && <div className="aa-project-list">{rows.map(row=>{
        const rowProject = !lockedProject && projects?.length ? pickDeepestProject(projects, row.path) : undefined
        const showProjTag = Boolean(rowProject && rowProject.name !== row.name)
        return <button type="button" data-project-row key={row.path}
          className={cx('aa-project-row', row.current && 'is-current')} title={row.path} aria-pressed={row.current} onClick={()=>choose(row.path)}>
            <Folder size={16}/>
            <span className="aa-project-row-copy">
              <span className="aa-project-row-name">{row.name}</span>
              {showProjTag && <span className="aa-project-row-tag">{rowProject!.name}</span>}
              {row.suffix && <span className="aa-project-row-path">{row.suffix}</span>}
            </span>
            {row.current && <Check size={16} className="aa-project-row-check"/>}
          </button>
      })}</div>}
      {error && rows.length > 0 && <p className="aa-project-error" role="alert">{t('chat.workspace.failed')} · {error}</p>}
      <div className="aa-project-actions">
        <button type="button" data-project-row onClick={()=>{close();setBrowser(true)}}><FolderOpen size={16}/>{t('chat.workspace.open')}</button>
        {!lockedProject && <button type="button" data-project-row disabled={!defaultAllowed} onClick={()=>{if(defaults?.defaultCwd)choose(defaults.defaultCwd)}}><House size={15}/>{t('chat.workspace.defaultAction')}</button>}
        {current && (
          <button
            type="button"
            data-project-row
            data-testid="workspace-reveal-btn"
            title={fileReveal.hint}
            onClick={() => { close(); void fileReveal.reveal(current) }}
          >
            <FolderSymlink size={15} />
            {fileReveal.label}
          </button>
        )}
      </div>
    </MenuSurface></div>}
    <DirectoryBrowser open={browser} deviceId={deviceId} startPath={cwd ?? lockedProject?.rootPath ?? defaults?.defaultCwd} minRootPath={lockedProject?.rootPath}
      onClose={()=>{setBrowser(false);trigger.current?.focus()}} onOpen={(path)=>{setBrowser(false);choose(path)}}/>
  </div>
}
export function PermissionControl({mode,disabled,onChange}:{mode:WorkspaceMode;disabled:boolean;onChange:(mode:WorkspaceMode)=>void}){
 const t=useT(),[open,setOpen]=useState(false)
 const Icon = mode === 'full' ? ShieldAlert : mode === 'read' ? Eye : ShieldCheck
 const label = t(mode==='write'?'chat.workspace.askApproval':'cx.perm.'+mode)
 return <Menu open={open} onClose={()=>setOpen(false)} side="top" compact selectedId={mode} anchor={<Button className={cx('aa-permission-trigger', mode === 'full' && 'is-danger', mode === 'read' && 'is-readonly')} size="sm" variant="toolbar" disabled={disabled} title={label} aria-label={label} onClick={()=>setOpen(!open)}><Icon size={13.5} strokeWidth={1.8} className="aa-permission-trigger-ic" aria-hidden /><span className="aa-permission-trigger-label">{label}</span></Button>}
 items={(['read','write','full'] as const).map(id=>({id,label:t('cx.perm.'+id)}))} onSelect={id=>{setOpen(false);if(id!==mode)onChange(id as WorkspaceMode)}}/>
}
