/**
 * Docs Start Page (Plan C · Hybrid):
 * Calm, clutter-free knowledge start page without duplicating the left sidebar directory tree.
 * Highlights pinned documents (up to 3 cards) + a clean tabbed stream of recent & Agent updates.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { FileCode2, FolderPlus, LayoutGrid, MoreHorizontal, Pin, Sparkles, UserRound } from 'lucide-react'
import { CalendarDays, Plus, Search, AiMark } from '../../ui/icons'
import type { DocNode } from '../../data/types'
import { useLang, useT } from '../../lib/i18n'
import { currentTime } from '../../lib/clock'
import { relTime } from '../../lib/format'
import { BrandIcon, cx } from '../../ui'
import { useListLongPress } from '../../ui/useLongPress'
import { formatShortcut } from '../../lib/platform'
import { typeIcon } from './parts'
import type { Flat } from './parts'

export interface WorkbenchFolder {
  node: DocNode
  count: number
  /** Latest document under this folder (already sorted by the page). */
  recent?: Flat
}

export function Workbench({
  files,
  metaOf,
  isPinned,
  onOpen,
  onNewDoc,
  onNewFolder,
  onToday,
  onQuickSwitch,
  onImportObsidian,
  onUploadHtml,
  onOpenCleanup,
  onContextMenu,
  onLongPress,
}: {
  folders: WorkbenchFolder[]
  userFolders: WorkbenchFolder[]
  files: Flat[]
  metaOf: (f: Flat) => { by: 'human' | 'agent'; ago: number; agent?: string }
  isPinned?: (f: Flat) => boolean
  onOpen: (path: string) => void
  onNewDoc: () => void
  onNewFolder: () => void
  onToday: () => void
  onQuickSwitch?: () => void
  onImportObsidian?: () => void
  onUploadHtml?: () => void
  onOpenCleanup?: () => void
  onContextMenu?: (e: React.MouseEvent, node: DocNode) => void
  onLongPress?: (x: number, y: number, node: DocNode) => void
}) {
  const t = useT()
  const lang = useLang()
  const [tab, setTab] = useState<'recent' | 'agent'>('recent')
  const [moreOpen, setMoreOpen] = useState(false)
  const moreRef = useRef<HTMLDivElement>(null)
  const lpHandlers = useListLongPress<DocNode>(
    (node, pt) => onLongPress?.(pt.x, pt.y, node),
    { disabled: !onLongPress },
  )

  useEffect(() => {
    if (!moreOpen) return
    const onDown = (e: MouseEvent) => {
      if (moreRef.current && !moreRef.current.contains(e.target as Node)) setMoreOpen(false)
    }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setMoreOpen(false) }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [moreOpen])

  const docs = useMemo(() => files.filter((f) => f.node.type !== 'folder'), [files])
  const pinnedDocs = useMemo(
    () => (isPinned ? docs.filter(isPinned).sort((a, b) => metaOf(a).ago - metaOf(b).ago).slice(0, 3) : []),
    [docs, isPinned, metaOf],
  )
  const recent = useMemo(
    () => [...docs].sort((a, b) => metaOf(a).ago - metaOf(b).ago).slice(0, 12),
    [docs, metaOf],
  )
  const agentRecent = useMemo(
    () => docs.filter((f) => metaOf(f).by === 'agent').sort((a, b) => metaOf(a).ago - metaOf(b).ago).slice(0, 12),
    [docs, metaOf],
  )
  const list = tab === 'agent' ? agentRecent : recent
  const day = currentTime()
  const dateText = day.toLocaleDateString(lang === 'zh' ? 'zh-CN' : 'en-US', { month: 'long', day: 'numeric', weekday: 'long' })

  return (
    <div className="docs-start" data-testid="docs-workbench">
      <header className="docs-start-head">
        <div className="docs-start-copy">
          <div className="docs-start-eyebrow">{dateText} · {t('docs.wb.startEyebrow')}</div>
          <h1>{t('docs.wb.startTitle')}</h1>
        </div>
        <div className="docs-start-actions">
          <button type="button" className="docs-start-pill is-primary" onClick={onNewDoc}>
            <Plus size={14} aria-hidden />
            <span>{t('docs.create.doc')}</span>
          </button>
          <button type="button" className="docs-start-pill" onClick={onToday}>
            <CalendarDays size={14} aria-hidden />
            <span>{t('docs.wb.today')}</span>
          </button>
          {onQuickSwitch && (
            <button type="button" className="docs-start-pill" onClick={onQuickSwitch}>
              <Search size={13} aria-hidden />
              <span>{t('docs.nav.quickSwitch')}</span>
              <kbd className="docs-start-kbd">{formatShortcut('Mod+O')}</kbd>
            </button>
          )}
          <div className="docs-start-more-wrap" ref={moreRef}>
            <button
              type="button"
              className={cx('docs-start-pill is-icon', moreOpen && 'is-open')}
              aria-label={t('docs.wb.more')}
              aria-expanded={moreOpen}
              onClick={() => setMoreOpen((v) => !v)}
            >
              <MoreHorizontal size={15} aria-hidden />
            </button>
            {moreOpen && (
              <div className="docs-start-more-menu" role="menu">
                <button type="button" role="menuitem" onClick={() => { setMoreOpen(false); onNewFolder() }}>
                  <FolderPlus size={14} aria-hidden />
                  <span>{t('docs.create.folder')}</span>
                </button>
                {onUploadHtml && (
                  <button type="button" role="menuitem" onClick={() => { setMoreOpen(false); onUploadHtml() }}>
                    <FileCode2 size={14} aria-hidden />
                    <span>{t('docs.html.upload')}</span>
                  </button>
                )}
                {onImportObsidian && (
                  <button type="button" role="menuitem" onClick={() => { setMoreOpen(false); onImportObsidian() }}>
                    <BrandIcon brand="obsidian" variant="mono" size={14} />
                    <span>{t('docs.wb.importObsidian')}</span>
                  </button>
                )}
                {onOpenCleanup && (
                  <button type="button" role="menuitem" onClick={() => { setMoreOpen(false); onOpenCleanup() }}>
                    <Sparkles size={14} aria-hidden />
                    <span>{t('docs.cleanup.entry')}</span>
                  </button>
                )}
                <div className="docs-ctxsep" role="separator" />
                <button type="button" role="menuitem" onClick={() => { setMoreOpen(false); onOpen('@all') }}>
                  <LayoutGrid size={14} aria-hidden />
                  <span>{t('docs.wb.allFiles')}</span>
                </button>
              </div>
            )}
          </div>
        </div>
      </header>

      {pinnedDocs.length > 0 && (
        <section className="docs-start-sec" aria-label={t('docs.wb.pinnedSection')}>
          <div className="docs-start-sec-h">
            <Pin size={12} aria-hidden />
            <span>{t('docs.wb.pinnedSection')}</span>
          </div>
          <div className="docs-start-pin-grid">
            {pinnedDocs.map((f) => {
              const m = metaOf(f)
              const crumb = f.trail.map((x) => x.title).join(' / ') || t('docs.wb.rootLevel')
              return (
                <button
                  key={f.node.path}
                  type="button"
                  className="docs-start-pin-card"
                  onClick={() => onOpen(f.node.path)}
                  onContextMenu={onContextMenu ? (e) => { e.preventDefault(); e.stopPropagation(); onContextMenu(e, f.node) } : undefined}
                  title={f.node.path}
                  {...(onLongPress ? lpHandlers.bind(f.node) : {})}
                >
                  <span className="docs-start-pin-top">
                    <span className="clamp-1">{crumb}</span>
                    <span>{relTime(isoAgo(m.ago), lang)}</span>
                  </span>
                  <span className="docs-start-pin-title clamp-2">{f.node.title}</span>
                  <span className={cx('docs-start-pin-who', m.by === 'agent' && 'is-agent')}>
                    {m.by === 'agent' ? <><AiMark size={11} aria-hidden />{m.agent ?? t('common.agent')}</> : <><UserRound size={11} aria-hidden />{t('common.you')}</>}
                  </span>
                </button>
              )
            })}
          </div>
        </section>
      )}

      <section className="docs-start-sec" aria-label={t('docs.wb.recent')}>
        <div className="docs-start-tabs-bar">
          <div className="docs-start-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'recent'}
              className={cx('docs-start-tab', tab === 'recent' && 'is-active')}
              onClick={() => setTab('recent')}
            >
              {t('docs.wb.tabRecent')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'agent'}
              className={cx('docs-start-tab', tab === 'agent' && 'is-active')}
              onClick={() => setTab('agent')}
            >
              {t('docs.wb.tabAgent')}
              {agentRecent.length > 0 && <span className="docs-start-tab-n">{agentRecent.length}</span>}
            </button>
          </div>
          <button type="button" className="docs-start-all-link" onClick={() => onOpen('@all')}>
            {t('docs.wb.seeAll')}
          </button>
        </div>

        <ul className="docs-start-list">
          {list.map((f) => {
            const Ic = typeIcon(f.node.type)
            const m = metaOf(f)
            const crumb = f.trail.map((x) => x.title).join(' / ') || t('docs.wb.rootLevel')
            return (
              <li key={f.node.path}>
                <button
                  type="button"
                  className="docs-start-row"
                  onClick={() => onOpen(f.node.path)}
                  onContextMenu={onContextMenu ? (e) => { e.preventDefault(); e.stopPropagation(); onContextMenu(e, f.node) } : undefined}
                  title={f.node.path}
                  {...(onLongPress ? lpHandlers.bind(f.node) : {})}
                >
                  <span className="docs-start-row-ic"><Ic size={14} aria-hidden /></span>
                  <span className="docs-start-row-main">
                    <span className="docs-start-row-title clamp-1">{f.node.title}</span>
                    <span className="docs-start-row-sub clamp-1">{crumb}</span>
                  </span>
                  <span className={cx('docs-start-row-meta', m.by === 'agent' && 'is-agent')}>
                    {m.by === 'agent' ? <><AiMark size={11} aria-hidden /><span>{m.agent ?? t('common.agent')}</span></> : <span>{t('common.you')}</span>}
                    <span className="docs-start-dot" aria-hidden>·</span>
                    <span className="docs-start-ago">{relTime(isoAgo(m.ago), lang)}</span>
                  </span>
                </button>
              </li>
            )
          })}
          {list.length === 0 && (
            <li className="docs-start-empty">{t('docs.wb.noDocs')}</li>
          )}
        </ul>
      </section>
    </div>
  )
}

const isoAgo = (min: number): string => new Date(currentTime().getTime() - min * 60_000).toISOString()
