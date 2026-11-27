/** Device-local workspace directory browser (Overlay): breadcrumbs + parent + subdirectories, New folder, Open.
 *  A directory is a fact of ONE device: every request carries the session agent's deviceId and nothing falls
 *  back to another device. Adopting a folder (Open) is the owner's job — this dialog only reports the path. */
import { useCallback, useEffect, useRef, useState } from 'react'
import { FolderPlus, Loader2 } from 'lucide-react'
import { ArrowUp, ChevronRight, Folder } from '../../ui/icons'
import { Button, Input } from '@deepseek-ai/dsh-client-ui-primitives'
import { Overlay, cx } from '../../ui'
import { useT } from '../../lib/i18n'
import { hubClient } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import { errText } from '../live/errors'
import './workspace.css'

/** `node.workspace.browse` result: one level of the device's filesystem (directories only). */
export interface WorkspaceListing {
  path: string
  home?: string
  parent?: string
  crumbs: { name: string; path: string }[]
  entries: { name: string; path: string; hidden?: boolean }[]
}

export function DirectoryBrowser({ open, deviceId, startPath, onClose, onOpen, source }: {
  open: boolean
  /** The session agent's device; absent = the dialog asks nothing and shows the device-unavailable state. */
  deviceId?: string
  /** Where to start browsing (the session's current workspace); absent = the device default workspace. */
  startPath?: string
  onClose: () => void
  /** The operator adopted a directory: the owner PATCHes the session's cwd and closes. */
  onOpen: (path: string) => void
  /** Offline listing (demo). When set, the dialog does not call the device. */
  source?: (path?: string) => Promise<WorkspaceListing>
}) {
  const t = useT()
  const [listing, setListing] = useState<WorkspaceListing>()
  const [selected, setSelected] = useState<string>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string>()
  const [newFolder, setNewFolder] = useState(false)
  const [folderName, setFolderName] = useState('')
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState<string>()
  // A browse request may land after a newer one (breadcrumb jump, close/reopen): only the newest mutates the view.
  const seq = useRef(0)
  const nameInput = useRef<HTMLInputElement>(null)

  const load = useCallback(async (path?: string, select?: string) => {
    if (!deviceId && !source) return
    const mine = ++seq.current
    setLoading(true); setError(undefined); setCreateError(undefined); setSelected(undefined)
    try {
      const r = source
        ? await source(path)
        : await hubClient.get<WorkspaceListing>(`/api/v1/devices/${encodeURIComponent(deviceId!)}/workspaces/browse`, path ? { query: { path } } : undefined)
      if (mine !== seq.current) return
      setListing(r); setSelected(select)
    } catch (e) {
      if (mine !== seq.current) return
      setError(errText(t, isApiError(e) ? e.code : 'E_NETWORK'))
    } finally { if (mine === seq.current) setLoading(false) }
  }, [deviceId, source, t])

  // Each open starts clean; closing invalidates an in-flight listing so it cannot repopulate a dismissed dialog.
  useEffect(() => {
    if (!open) { seq.current++; setLoading(false); return }
    setListing(undefined); setSelected(undefined); setError(undefined); setNewFolder(false); setFolderName(''); setCreateError(undefined); setCreating(false)
    void load(startPath)
  }, [open]) // eslint-disable-line react-hooks/exhaustive-deps

  const navigate = (path?: string) => { setNewFolder(false); setFolderName(''); void load(path) }
  const createFolder = async () => {
    const name = folderName.trim()
    if (!deviceId || !listing || !name || creating) return
    const parent = listing.path
    setCreating(true); setCreateError(undefined)
    try {
      const r = await hubClient.post<{ cwd: string }>(`/api/v1/devices/${encodeURIComponent(deviceId)}/workspaces`, { name, parent })
      setNewFolder(false); setFolderName('')
      // Refresh the level and select the folder that was just made, so Open adopts it.
      await load(parent, r.cwd)
    } catch (e) {
      setCreateError(errText(t, isApiError(e) ? e.code : 'E_NETWORK'))
    } finally { setCreating(false) }
  }
  const target = selected ?? listing?.path
  const crumbs = listing?.crumbs ?? []

  return <Overlay open={open} onClose={onClose} title={t('chat.dir.title')} wide>
    <div className="aa-dir">
      <div className="aa-dir-nav">
        <button type="button" className="aa-dir-up" disabled={!listing?.parent || loading} onClick={()=>listing?.parent&&navigate(listing.parent)} title={t('chat.dir.parent')}>
          <ArrowUp size={16}/>{t('chat.dir.parent')}
        </button>
        <nav className="aa-dir-crumbs" aria-label={t('chat.dir.crumbs')}>
          {crumbs.map((crumb,i)=><span key={crumb.path} className="aa-dir-crumb">
            {i>0 && <ChevronRight size={13} className="aa-dir-crumb-sep" aria-hidden/>}
            <button type="button" title={crumb.path} disabled={loading||crumb.path===listing?.path} aria-current={crumb.path===listing?.path?'page':undefined} onClick={()=>navigate(crumb.path)}>{crumb.name}</button>
          </span>)}
        </nav>
      </div>
      <div className="aa-dir-body" role="list" aria-label={t('chat.dir.list')} aria-busy={loading}>
        {/* A scan keeps the readable level on screen (no blank flash); only the status line changes. */}
        {loading && <p className="aa-dir-state" role="status"><Loader2 size={16} className="aa-spin" aria-hidden/>{t('chat.dir.loading')}</p>}
        {!loading && !deviceId && !source && <p className="aa-dir-state is-error" role="alert">{t('chat.workspace.noDevice')}</p>}
        {!loading && deviceId && error && <div className="aa-dir-state is-error" role="alert"><span>{t('chat.dir.failed')} · {error}</span><Button size="sm" variant="ghost" onClick={()=>void load(listing?.path ?? startPath)}>{t('chat.dir.retry')}</Button></div>}
        {!error && listing && (listing.entries.length === 0
          ? <p className="aa-dir-state">{t('chat.dir.empty')}</p>
          : listing.entries.map(entry=>{
            const isSelected = entry.path === selected
            return <div key={entry.path} className={cx('aa-dir-row', isSelected && 'is-sel')} role="listitem">
              <button type="button" className="aa-dir-row-main" title={entry.path} disabled={loading} aria-current={isSelected?'true':undefined} onClick={()=>setSelected(isSelected?undefined:entry.path)} onDoubleClick={()=>navigate(entry.path)}>
                <Folder size={18}/><span className="aa-dir-row-name">{entry.name}</span>
              </button>
              <button type="button" className="aa-dir-row-enter" disabled={loading} aria-label={t('chat.dir.enter', { name: entry.name })} title={t('chat.dir.enter', { name: entry.name })} onClick={()=>navigate(entry.path)}>
                <ChevronRight size={15}/>
              </button>
            </div>
          }))}
      </div>
      <div className="aa-dir-foot">
        {newFolder
          ? <form className="aa-dir-create" onSubmit={(e)=>{e.preventDefault();void createFolder()}}>
            <Input ref={nameInput} autoFocus value={folderName} placeholder={t('chat.dir.namePh')} aria-label={t('chat.dir.name')} disabled={creating}
              onChange={(e)=>setFolderName(e.target.value)} onKeyDown={(e)=>{if(e.key==='Escape'){e.stopPropagation();setNewFolder(false);setFolderName('');setCreateError(undefined)}}}/>
            <Button type="submit" size="sm" variant="primary" disabled={creating||!folderName.trim()}>{creating?t('chat.dir.creating'):t('chat.dir.create')}</Button>
            <Button type="button" size="sm" variant="ghost" disabled={creating} onClick={()=>{setNewFolder(false);setFolderName('');setCreateError(undefined)}}>{t('common.cancel')}</Button>
          </form>
          : <div><Button size="sm" variant="ghost" icon={<FolderPlus size={16}/>} disabled={!deviceId||!!source||loading||!listing} onClick={()=>{setNewFolder(true);setCreateError(undefined);window.setTimeout(()=>nameInput.current?.focus(),0)}}>{t('chat.dir.newFolder')}</Button></div>}
        {createError && <p className="aa-dir-error" role="alert">{t('chat.dir.createFailed')} · {createError}</p>}
      </div>
      <div className="aa-dir-actions">
        <span className="aa-dir-target" title={target}>{target ?? t('chat.dir.notChosen')}</span>
        <span className="grow"/>
        <Button variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
        <Button variant="primary" disabled={!target||loading} onClick={()=>{if(target)onOpen(target)}}>{t('chat.dir.open')}</Button>
      </div>
    </div>
  </Overlay>
}
