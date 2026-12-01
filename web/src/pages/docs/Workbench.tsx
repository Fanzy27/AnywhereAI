/**
 * Docs landing page — a calm Obsidian-like "workbench" (the owner's personal `vault-workbench` home):
 * one hero with today's date and quick actions, then a two-column grid of *document entry points*
 * (folders, recent notes, inbox, my folders). No tasks, no dashboards beyond navigation.
 */
import { useMemo } from 'react'
import { ArrowRight, ArrowUpRight, FileCode2, FolderPlus, LayoutGrid, UserRound } from 'lucide-react'
import { CalendarDays, FileText, Folder, Plus, AiMark } from '../../ui/icons'
import type { DocNode } from '../../data/types'
import { useLang, useT } from '../../lib/i18n'
import { currentTime } from '../../lib/clock'
import { relTime } from '../../lib/format'
import { BrandIcon, Button, cx } from '../../ui'
import { typeIcon } from './parts'
import type { Flat } from './parts'

export interface WorkbenchFolder {
  node: DocNode
  count: number
  /** Latest document under this folder (already sorted by the page). */
  recent?: Flat
}

export function Workbench({ folders, userFolders, files, metaOf, onOpen, onNewDoc, onNewFolder, onToday, onImportObsidian, onUploadHtml }: {
  folders: WorkbenchFolder[]
  userFolders: WorkbenchFolder[]
  files: Flat[]
  metaOf: (f: Flat) => { by: 'human' | 'agent'; ago: number; agent?: string }
  onOpen: (path: string) => void
  onNewDoc: () => void
  onNewFolder: () => void
  onToday: () => void
  onImportObsidian?: () => void
  onUploadHtml?: () => void
}) {
  const t = useT(); const lang = useLang()
  const docs = useMemo(() => files.filter((f) => f.node.type !== 'folder'), [files])
  const recent = useMemo(() => [...docs].sort((a, b) => metaOf(a).ago - metaOf(b).ago).slice(0, 8), [docs, metaOf])
  const inbox = useMemo(() => docs.filter((f) => f.node.path === 'inbox' || f.node.path.startsWith('inbox/')).sort((a, b) => metaOf(a).ago - metaOf(b).ago).slice(0, 6), [docs, metaOf])
  const agentRecent = useMemo(() => docs.filter((f) => metaOf(f).by === 'agent').sort((a, b) => metaOf(a).ago - metaOf(b).ago).slice(0, 4), [docs, metaOf])
  const day = currentTime()
  const dateText = day.toLocaleDateString(lang === 'zh' ? 'zh-CN' : 'en-US', { month: 'long', day: 'numeric', weekday: 'long' })
  const documentCount = docs.length
  return (
    <div className="docs-workbench" data-testid="docs-workbench">
      <section className="dwb-hero">
        <div className="dwb-eyebrow">{dateText}</div>
        <h1>{t('docs.wb.title')}</h1>
        <p>{t('docs.wb.subtitle')}</p>
        <div className="dwb-actions">
          <Button variant="primary" icon={Plus} onClick={onNewDoc}>{t('docs.create.doc')}</Button>
          <Button icon={FolderPlus} onClick={onNewFolder}>{t('docs.create.folder')}</Button>
          <Button icon={CalendarDays} onClick={onToday}>{t('docs.wb.today')}</Button>
          {onUploadHtml && (
            <Button icon={FileCode2} onClick={onUploadHtml}>{t('docs.html.upload')}</Button>
          )}
          {onImportObsidian && (
            <Button onClick={onImportObsidian}>
              <BrandIcon brand="obsidian" variant="mono" size={15} />
              <span>{t('docs.wb.importObsidian')}</span>
            </Button>
          )}
        </div>
      </section>

      <div className="dwb-brief">
        <span>{t('docs.wb.brief')}</span>
        <span>{t('docs.wb.counts', { dirs: folders.length + userFolders.length, docs: documentCount })}</span>
        {recent[0] && <button type="button" className="dwb-brief-link" onClick={() => onOpen(recent[0]!.node.path)}>{t('docs.wb.lastTouched', { title: recent[0].node.title, time: relTime(isoAgo(metaOf(recent[0]!).ago), lang) })}</button>}
      </div>

      <div className="dwb-grid">
        <section className="dwb-panel dwb-panel-folders">
          <div className="dwb-panel-head"><h2><LayoutGrid size={14} aria-hidden />{t('docs.wb.folders')}</h2><button type="button" className="dwb-head-link" onClick={() => onOpen('@all')}>{t('docs.wb.seeAll')}<ArrowRight size={12} aria-hidden /></button></div>
          <div className="dwb-folder-grid">
            {folders.map((f) => <FolderCard key={f.node.path} folder={f} metaOf={metaOf} onOpen={() => onOpen(f.node.path)} />)}
          </div>
        </section>

        <section className="dwb-panel dwb-panel-recent">
          <div className="dwb-panel-head"><h2><FileText size={14} aria-hidden />{t('docs.wb.recent')}</h2><button type="button" className="dwb-head-link" onClick={() => onOpen('@all')}>{t('docs.wb.seeAll')}<ArrowRight size={12} aria-hidden /></button></div>
          <ul className="dwb-list">
            {recent.map((f) => <DocLine key={f.node.path} f={f} metaOf={metaOf} onOpen={() => onOpen(f.node.path)} />)}
            {recent.length === 0 && <li className="dwb-empty">{t('docs.wb.noDocs')}</li>}
          </ul>
        </section>

        <section className="dwb-panel dwb-panel-mine">
          <div className="dwb-panel-head"><h2><Folder size={14} aria-hidden />{t('docs.wb.mine')}</h2><button type="button" className="dwb-head-btn" onClick={onNewFolder}>{t('docs.create.folder')}</button></div>
          {userFolders.length > 0
            ? <ul className="dwb-list">{userFolders.map((f) => <li key={f.node.path}><button type="button" className="dwb-row" onClick={() => onOpen(f.node.path)}><Folder size={14} aria-hidden /><span className="clamp-1 grow">{f.node.title}</span><span className="faint">{f.count}</span></button></li>)}</ul>
            : <button type="button" className="dwb-empty-action" onClick={onNewFolder}><FolderPlus size={16} aria-hidden /><span>{t('docs.wb.mineEmpty')}</span></button>}
        </section>

        <section className="dwb-panel dwb-panel-inbox">
          <div className="dwb-panel-head"><h2><AiMark size={14} aria-hidden />{t('docs.wb.inbox')}</h2><button type="button" className="dwb-head-link" onClick={() => onOpen('inbox')}>{t('docs.wb.seeAll')}<ArrowRight size={12} aria-hidden /></button></div>
          {inbox.length > 0 ? <ul className="dwb-list">{inbox.map((f) => <DocLine key={f.node.path} f={f} metaOf={metaOf} onOpen={() => onOpen(f.node.path)} />)}</ul> : <p className="dwb-empty">{t('docs.wb.inboxEmpty')}</p>}
        </section>

        {agentRecent.length > 0 && (
          <section className="dwb-panel dwb-panel-agent">
            <div className="dwb-panel-head"><h2><AiMark size={14} aria-hidden />{t('docs.wb.agentRecent')}</h2></div>
            <ul className="dwb-list">{agentRecent.map((f) => <DocLine key={f.node.path} f={f} metaOf={metaOf} onOpen={() => onOpen(f.node.path)} />)}</ul>
          </section>
        )}
      </div>
    </div>
  )
}

const isoAgo = (min: number): string => new Date(currentTime().getTime() - min * 60_000).toISOString()

function FolderCard({ folder, metaOf, onOpen }: { folder: WorkbenchFolder; metaOf: (f: Flat) => { by: 'human' | 'agent'; ago: number; agent?: string }; onOpen: () => void }) {
  const t = useT(); const lang = useLang()
  const Ic = typeIcon(folder.node.type)
  const meta = folder.recent ? metaOf(folder.recent) : undefined
  return (
    <button type="button" className="dwb-folder-card" onClick={onOpen} title={folder.node.path}>
      <span className="dwb-folder-top"><Ic size={16} strokeWidth={1.75} aria-hidden /><span className="clamp-1 grow">{folder.node.title}</span><ArrowUpRight size={13} className="dwb-folder-open" aria-hidden /></span>
      <span className="dwb-folder-count">{t('docs.wb.folderCount', { n: folder.count })}</span>
      {folder.recent ? <span className="dwb-folder-recent"><FileText size={11} aria-hidden /><span className="clamp-1">{folder.recent.node.title}</span>{meta && <span className="faint">{relTime(isoAgo(meta.ago), lang)}</span>}</span>
        : <span className="dwb-folder-recent faint">{t('docs.wb.folderEmpty')}</span>}
    </button>
  )
}

function DocLine({ f, metaOf, onOpen }: { f: Flat; metaOf: (f: Flat) => { by: 'human' | 'agent'; ago: number; agent?: string }; onOpen: () => void }) {
  const t = useT(); const lang = useLang()
  const Ic = typeIcon(f.node.type)
  const meta = metaOf(f)
  return (
    <li>
      <button type="button" className="dwb-row" onClick={onOpen} title={f.node.path}>
        <Ic size={14} aria-hidden />
        <span className="dwb-row-main"><span className="clamp-1">{f.node.title}</span><span className="dwb-row-sub clamp-1">{f.trail.map((x) => x.title).join(' / ') || t('docs.wb.rootLevel')}</span></span>
        <span className={cx('dwb-row-meta', meta.by === 'agent' && 'is-agent')}>{meta.by === 'agent' ? <><AiMark size={10} aria-hidden />{meta.agent ?? t('common.agent')}</> : <><UserRound size={10} aria-hidden />{t('common.you')}</>}<span className="faint">{relTime(isoAgo(meta.ago), lang)}</span></span>
      </button>
    </li>
  )
}
