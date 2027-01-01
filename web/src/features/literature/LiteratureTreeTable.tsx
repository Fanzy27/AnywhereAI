/**
 * AnywhereAI Literature Tree-Table — Approved Scheme D (`静谧横格极简表 · Quiet Hairline Sheet`).
 *
 * Adapts Zotero's ultra-dense 32px tree-table ergonomics directly to AnywhereAI's
 * silver-porcelain / Obsidian-frame monochrome-first design language:
 *  - High-density 32px single-row layout (15–20+ papers per screen) with whisper-thin 1px horizontal hairlines
 *  - Clean transparent sortable column headers (Title / Creator / Year / Attachments) — zero heavy gray bars
 *  - Restrained monochrome linear icons + crisp typographic `PDF` micro-pill badge
 *  - Subtle wash active selection + 2.5px left indicator bar (high-legibility ink, never harsh color blocks)
 *  - Expandable Vault note & `Full Text PDF` child rows with delicate L-shaped tree connectors
 *  - Full keyboard navigation (`↑`/`↓`/`←`/`→`/`Enter`/`Escape`) & zero-clutter multi-select batch bar
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react'
import {
  Bookmark,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  File,
  FileText,
  Folder,
  FolderInput,
  Paperclip,
  Plus,
  Sparkles,
  X,
} from 'lucide-react'
import { useT } from '../../lib/i18n'
import type { CitationStyle, DedicatedPaperDoc, LiteraturePaper } from './types'
import {
  buildLiteratureTreeRows,
  formatCreatorDisplay,
  paperRowKey,
  type LiteratureSortKey,
  type LiteratureSortState,
  type LiteratureTreeRow,
} from './paneLayout'

export interface LiteratureTreeTableProps {
  papers: readonly LiteraturePaper[]
  /** Total unfiltered paper count in the library (used to distinguish an empty library from an empty filter result). */
  totalPaperCount?: number
  docsByPaper: ReadonlyMap<string, readonly DedicatedPaperDoc[]>
  folders: readonly string[]
  selectedPaperId: string | null
  selectedRowKey: string | null
  expandedPapers: Readonly<Record<string, boolean>>
  checkedIds: readonly string[]
  sort: LiteratureSortState
  defaultCitationStyle: CitationStyle
  isPhone: boolean
  isLoading: boolean
  lang: 'zh' | 'en'
  onSortColumn: (col: Exclude<LiteratureSortKey, 'default'>) => void
  onSelectPaper: (paperId: string, opts?: { openPhoneSidebar?: boolean }) => void
  onSelectNoteChild: (paper: LiteraturePaper, doc: DedicatedPaperDoc, opts?: { focusEditor?: boolean; openPhoneSidebar?: boolean }) => void
  onSelectPdfChild: (paper: LiteraturePaper) => void
  onOpenReader: (paper: LiteraturePaper) => void
  onToggleExpand: (paperId: string, force?: boolean) => void
  onToggleStar: (paper: LiteraturePaper) => void
  onSetCheckedIds: (next: string[]) => void
  onBatchCompare: () => void
  onBatchCopyBibtex: () => void
  onBatchMoveFolder: (folderName: string) => void
  onOpenImportModal: () => void
}

export function LiteratureTreeTable({
  papers,
  totalPaperCount,
  docsByPaper,
  folders,
  selectedPaperId,
  selectedRowKey,
  expandedPapers,
  checkedIds,
  sort,
  defaultCitationStyle,
  isPhone,
  isLoading,
  lang,
  onSortColumn,
  onSelectPaper,
  onSelectNoteChild,
  onSelectPdfChild,
  onOpenReader,
  onToggleExpand,
  onToggleStar,
  onSetCheckedIds,
  onBatchCompare,
  onBatchCopyBibtex,
  onBatchMoveFolder,
  onOpenImportModal,
}: LiteratureTreeTableProps) {
  const t = useT()
  const bodyRef = useRef<HTMLDivElement>(null)
  const anchorPaperIdRef = useRef<string | null>(selectedPaperId)
  const [moveMenuOpen, setMoveMenuOpen] = useState(false)

  const rows = useMemo(
    () => buildLiteratureTreeRows(papers, docsByPaper, expandedPapers),
    [papers, docsByPaper, expandedPapers],
  )

  const checkedSet = useMemo(() => new Set(checkedIds), [checkedIds])
  const hasMatchingRow = Boolean(selectedRowKey && rows.some((r) => r.key === selectedRowKey))
  const effectiveSelectedKey = hasMatchingRow
    ? selectedRowKey
    : (selectedPaperId ? paperRowKey(selectedPaperId) : null)

  useEffect(() => {
    if (checkedIds.length === 0) setMoveMenuOpen(false)
  }, [checkedIds.length])

  useEffect(() => {
    if (!moveMenuOpen) return
    const onDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null
      if (!target) return
      if (target.closest('.lit-batch-move-pop, [data-testid="lit-batch-move-btn"]')) return
      setMoveMenuOpen(false)
    }
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') setMoveMenuOpen(false)
    }
    document.addEventListener('pointerdown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [moveMenuOpen])

  const toggleCheckPaper = (paperId: string) => {
    anchorPaperIdRef.current = paperId
    if (checkedSet.has(paperId)) {
      onSetCheckedIds(checkedIds.filter((x) => x !== paperId))
    } else {
      onSetCheckedIds([...checkedIds, paperId])
    }
  }

  const handlePaperRowClick = (e: MouseEvent<HTMLDivElement>, paper: LiteraturePaper) => {
    const isModifier = e.metaKey || e.ctrlKey
    if (e.shiftKey) {
      e.preventDefault()
      const anchor = anchorPaperIdRef.current ?? selectedPaperId ?? paper.id
      const idxA = papers.findIndex((p) => p.id === anchor)
      const idxB = papers.findIndex((p) => p.id === paper.id)
      if (idxA >= 0 && idxB >= 0) {
        const lo = Math.min(idxA, idxB)
        const hi = Math.max(idxA, idxB)
        const rangeIds = papers.slice(lo, hi + 1).map((p) => p.id)
        const merged = isModifier
          ? Array.from(new Set([...checkedIds, ...rangeIds]))
          : rangeIds
        onSetCheckedIds(merged)
      }
      onSelectPaper(paper.id, { openPhoneSidebar: false })
      return
    }

    if (isModifier) {
      e.preventDefault()
      if (checkedIds.length === 0 && selectedPaperId && selectedPaperId !== paper.id) {
        onSetCheckedIds([selectedPaperId, paper.id])
      } else {
        toggleCheckPaper(paper.id)
      }
      anchorPaperIdRef.current = paper.id
      onSelectPaper(paper.id, { openPhoneSidebar: false })
      return
    }

    anchorPaperIdRef.current = paper.id
    onSelectPaper(paper.id, { openPhoneSidebar: isPhone })
  }

  const activateRowByKeyboard = (row: LiteratureTreeRow) => {
    if (row.kind === 'paper') {
      anchorPaperIdRef.current = row.paper.id
      onSelectPaper(row.paper.id, { openPhoneSidebar: false })
    } else if (row.kind === 'note') {
      onSelectNoteChild(row.paper, row.doc, { focusEditor: false, openPhoneSidebar: false })
    } else {
      onSelectPdfChild(row.paper)
    }
    const container = bodyRef.current
    if (container) {
      const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(row.key)
        : row.key.replace(/"/g, '\\"')
      const el = container.querySelector<HTMLElement>(`[data-row-key="${escaped}"]`)
      el?.scrollIntoView?.({ block: 'nearest' })
    }
  }

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing) return
    const targetEl = e.target as HTMLElement | null
    const tag = targetEl?.tagName
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || targetEl?.isContentEditable) return
    if ((e.key === 'Enter' || e.key === ' ') && targetEl?.closest('button')) return
    if (rows.length === 0) return

    const curIdx = rows.findIndex((r) => r.key === effectiveSelectedKey)
    const curRow = curIdx >= 0 ? rows[curIdx]! : rows[0]!

    if (e.key === 'ArrowDown') {
      e.preventDefault()
      const next = rows[Math.min(rows.length - 1, (curIdx < 0 ? 0 : curIdx + 1))]
      if (next) activateRowByKeyboard(next)
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      const prev = rows[Math.max(0, (curIdx <= 0 ? 0 : curIdx - 1))]
      if (prev) activateRowByKeyboard(prev)
      return
    }
    if (e.key === 'ArrowRight') {
      if (curRow.kind === 'paper' && curRow.hasChildren) {
        e.preventDefault()
        if (!curRow.isExpanded) {
          onToggleExpand(curRow.paper.id, true)
        } else {
          const next = rows[curIdx + 1]
          if (next && next.paper.id === curRow.paper.id) {
            activateRowByKeyboard(next)
          }
        }
      }
      return
    }
    if (e.key === 'ArrowLeft') {
      if (curRow.kind === 'paper' && curRow.isExpanded) {
        e.preventDefault()
        onToggleExpand(curRow.paper.id, false)
      } else if (curRow.kind !== 'paper') {
        e.preventDefault()
        const parent = rows.find((r) => r.kind === 'paper' && r.paper.id === curRow.paper.id)
        if (parent) activateRowByKeyboard(parent)
      }
      return
    }
    if (e.key === 'Enter') {
      e.preventDefault()
      if (curRow.kind === 'note') {
        onSelectNoteChild(curRow.paper, curRow.doc, { focusEditor: true, openPhoneSidebar: isPhone })
      } else {
        onOpenReader(curRow.paper)
      }
      return
    }
    if (e.key === 'Escape' && checkedIds.length > 0) {
      e.preventDefault()
      onSetCheckedIds([])
    }
  }

  const renderSortIcon = (col: Exclude<LiteratureSortKey, 'default'>) => {
    if (sort.key !== col) return null
    return sort.dir === 'asc'
      ? <ChevronUp size={12} className="lit-tt-sort-ic" aria-hidden="true" />
      : <ChevronDown size={12} className="lit-tt-sort-ic" aria-hidden="true" />
  }

  const ariaSortOf = (col: Exclude<LiteratureSortKey, 'default'>): 'ascending' | 'descending' | 'none' => {
    if (sort.key !== col) return 'none'
    return sort.dir === 'asc' ? 'ascending' : 'descending'
  }

  const allChecked = papers.length > 0 && papers.every((p) => checkedSet.has(p.id))

  return (
    <div className="lit-tt-wrap" data-testid="lit-tree-table">
      {/* Quiet Transparent Column Header (No heavy gray bars or rigid vertical pipes) */}
      <div className="lit-tt-head" role="row">
        <div
          className={`lit-tt-th lit-tt-th-title${sort.key === 'title' ? ' is-sorted' : ''}`}
          role="columnheader"
          aria-sort={ariaSortOf('title')}
        >
          <span className="lit-tt-head-cb-slot">
            {checkedIds.length > 0 ? (
              <button
                type="button"
                className={`lit-check${allChecked ? ' on' : ''}`}
                aria-label={allChecked ? 'Clear selection' : 'Select all'}
                onClick={(e) => {
                  e.stopPropagation()
                  onSetCheckedIds(allChecked ? [] : papers.map((p) => p.id))
                }}
              >
                {allChecked ? <Check size={10} strokeWidth={2.8} /> : null}
              </button>
            ) : null}
          </span>
          <button
            type="button"
            className="lit-tt-sort-btn"
            data-testid="lit-sort-title"
            onClick={() => onSortColumn('title')}
          >
            <span>{t('lit.colTitle')}</span>
            {renderSortIcon('title')}
          </button>
        </div>

        <div
          className={`lit-tt-th lit-tt-th-author${sort.key === 'authors' ? ' is-sorted' : ''}`}
          role="columnheader"
          aria-sort={ariaSortOf('authors')}
        >
          <button
            type="button"
            className="lit-tt-sort-btn"
            data-testid="lit-sort-authors"
            onClick={() => onSortColumn('authors')}
          >
            <span>{t('lit.colAuthors')}</span>
            {renderSortIcon('authors')}
          </button>
        </div>

        <div
          className={`lit-tt-th lit-tt-th-year${sort.key === 'year' ? ' is-sorted' : ''}`}
          role="columnheader"
          aria-sort={ariaSortOf('year')}
        >
          <button
            type="button"
            className="lit-tt-sort-btn"
            data-testid="lit-sort-year"
            onClick={() => onSortColumn('year')}
          >
            <span>{t('lit.colYear')}</span>
            {renderSortIcon('year')}
          </button>
        </div>

        <div
          className="lit-tt-th lit-tt-th-att"
          role="columnheader"
          title={t('lit.colAttachment')}
          aria-label={t('lit.colAttachment')}
        >
          <Paperclip size={12} strokeWidth={1.9} />
        </div>
      </div>

      {/* Scrollable Quiet Hairline Tree-Table Rows */}
      <div
        ref={bodyRef}
        className="lit-tt-body"
        role="treegrid"
        aria-label={t('lit.title')}
        tabIndex={0}
        onKeyDown={handleKeyDown}
      >
        {isLoading && papers.length === 0 ? (
          <div className="lit-empty">
            <span>{lang === 'zh' ? '正在从文档库同步文献…' : 'Syncing literature from Vault…'}</span>
          </div>
        ) : rows.length === 0 ? (
          <div className="lit-empty">
            <span>
              {totalPaperCount === 0
                ? (lang === 'zh' ? '文献库为空，导入 PDF / arXiv / DOI / BibTeX 开始整理' : 'Your library is empty — import a PDF, arXiv ID, DOI, or BibTeX to get started')
                : (lang === 'zh' ? '当前筛选下没有匹配的论文' : 'No matching papers in this view')}
            </span>
            <button type="button" className="lit-btn lit-btn-sm lit-btn-primary" onClick={onOpenImportModal}>
              <Plus size={14} />
              <span>{t('lit.importBtn')}</span>
            </button>
          </div>
        ) : (
          rows.map((row, idx) => {
            const isSelectedRow = effectiveSelectedKey === row.key
            const prevKind = idx > 0 ? rows[idx - 1]!.kind : null
            const hasPrevSibling = prevKind === 'note' || prevKind === 'pdf'

            if (row.kind === 'paper') {
              const p = row.paper
              const isChk = checkedSet.has(p.id)
              const creatorLabel = formatCreatorDisplay(p.authors)

              return (
                <div
                  key={row.key}
                  role="row"
                  aria-level={1}
                  aria-expanded={row.hasChildren ? row.isExpanded : undefined}
                  aria-selected={isSelectedRow}
                  data-row-key={row.key}
                  data-testid={`lit-paper-row-${p.id}`}
                  className={[
                    'lit-tt-row',
                    'is-paper',
                    isSelectedRow ? 'is-sel' : '',
                    isChk ? 'is-chk' : '',
                    p.unread ? 'is-unread' : '',
                  ].filter(Boolean).join(' ')}
                  onClick={(e) => handlePaperRowClick(e, p)}
                  onDoubleClick={(e) => {
                    if ((e.target as HTMLElement | null)?.closest('button, .lit-tt-cb-slot')) return
                    onOpenReader(p)
                  }}
                >
                  <div className="lit-tt-cell lit-tt-col-title" role="gridcell">
                    <span
                      className="lit-tt-cb-slot"
                      onClick={(e) => {
                        e.stopPropagation()
                        toggleCheckPaper(p.id)
                      }}
                      onDoubleClick={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        className={`lit-check${isChk ? ' on' : ''}`}
                        aria-label={isChk ? 'Unselect' : 'Select'}
                        aria-pressed={isChk}
                      >
                        {isChk ? <Check size={10} strokeWidth={2.8} /> : null}
                      </button>
                    </span>

                    <span className="lit-tt-exp-slot">
                      {row.hasChildren ? (
                        <button
                          type="button"
                          className="lit-tt-exp-btn"
                          data-testid={`lit-expand-${p.id}`}
                          aria-label={row.isExpanded ? t('lit.collapseItem') : t('lit.expandItem')}
                          onClick={(e) => {
                            e.stopPropagation()
                            onToggleExpand(p.id)
                          }}
                          onDoubleClick={(e) => e.stopPropagation()}
                        >
                          {row.isExpanded ? <ChevronDown size={13} strokeWidth={2} /> : <ChevronRight size={13} strokeWidth={2} />}
                        </button>
                      ) : null}
                    </span>

                    <FileText size={14} strokeWidth={1.65} className="lit-tt-item-ic" aria-hidden="true" />

                    {p.unread ? <span className="lit-unread-dot" aria-label={t('lit.unread')} /> : null}

                    <span className="lit-tt-title-text" title={p.title}>
                      {p.title}
                    </span>

                    <button
                      type="button"
                      className={`lit-tt-star-btn${p.starred ? ' on' : ''}`}
                      aria-label={p.starred ? 'Unstar' : 'Star'}
                      onClick={(e) => {
                        e.stopPropagation()
                        onToggleStar(p)
                      }}
                      onDoubleClick={(e) => e.stopPropagation()}
                    >
                      <Bookmark size={12} fill={p.starred ? 'currentColor' : 'none'} />
                    </button>
                  </div>

                  <div className="lit-tt-cell lit-tt-col-author" role="gridcell" title={p.authors}>
                    <span className="lit-tt-ellipsis">{creatorLabel}</span>
                  </div>

                  <div className="lit-tt-cell lit-tt-col-year" role="gridcell">
                    {p.year}
                  </div>

                  <div className="lit-tt-cell lit-tt-col-att" role="gridcell">
                    {row.hasPdf ? (
                      <span
                        className="lit-pdf-pill"
                        data-testid={`lit-att-pdf-${p.id}`}
                        title={p.pdfFileName || t('lit.fullTextPdf')}
                      >
                        PDF
                      </span>
                    ) : null}
                  </div>
                </div>
              )
            }

            if (row.kind === 'note') {
              const doc = row.doc
              return (
                <div
                  key={row.key}
                  role="row"
                  aria-level={2}
                  aria-selected={isSelectedRow}
                  data-row-key={row.key}
                  data-parent-paper-id={row.paper.id}
                  data-testid={`lit-child-note-${doc.path}`}
                  className={[
                    'lit-tt-row',
                    'is-child',
                    'is-child-note',
                    hasPrevSibling ? 'has-prev-sibling' : '',
                    isSelectedRow ? 'is-sel' : '',
                  ].filter(Boolean).join(' ')}
                  onClick={() => onSelectNoteChild(row.paper, doc, { focusEditor: false, openPhoneSidebar: isPhone })}
                  onDoubleClick={() => onSelectNoteChild(row.paper, doc, { focusEditor: true, openPhoneSidebar: isPhone })}
                >
                  <div className="lit-tt-cell lit-tt-col-child" role="gridcell">
                    <File size={13.5} strokeWidth={1.7} className="lit-tt-note-ic" aria-hidden="true" />
                    <span className="lit-tt-title-text" title={doc.title}>
                      {doc.title}
                    </span>
                  </div>
                  <div className="lit-tt-cell lit-tt-col-author lit-tt-child-kind" role="gridcell">
                    {t('lit.vaultNoteLabel')}
                  </div>
                  <div className="lit-tt-cell lit-tt-col-year" role="gridcell" />
                  <div className="lit-tt-cell lit-tt-col-att" role="gridcell" />
                </div>
              )
            }

            // `row.kind === 'pdf'`
            const p = row.paper
            return (
              <div
                key={row.key}
                role="row"
                aria-level={2}
                aria-selected={isSelectedRow}
                data-row-key={row.key}
                data-parent-paper-id={p.id}
                data-testid={`lit-child-pdf-${p.id}`}
                className={[
                  'lit-tt-row',
                  'is-child',
                  'is-child-pdf',
                  hasPrevSibling ? 'has-prev-sibling' : '',
                  isSelectedRow ? 'is-sel' : '',
                ].filter(Boolean).join(' ')}
                onClick={() => {
                  if (isPhone) {
                    onOpenReader(p)
                  } else {
                    onSelectPdfChild(p)
                  }
                }}
                onDoubleClick={() => onOpenReader(p)}
              >
                <div className="lit-tt-cell lit-tt-col-child" role="gridcell">
                  <FileText size={13.5} strokeWidth={1.75} className="lit-tt-pdf-ic" aria-hidden="true" />
                  <span className="lit-tt-title-text" title={p.pdfFileName || t('lit.fullTextPdf')}>
                    {t('lit.fullTextPdf')}
                  </span>
                </div>
                <div className="lit-tt-cell lit-tt-col-author lit-tt-child-kind" role="gridcell">
                  {t('lit.pdfAttachmentLabel')}
                </div>
                <div className="lit-tt-cell lit-tt-col-year" role="gridcell" />
                <div className="lit-tt-cell lit-tt-col-att" role="gridcell" />
              </div>
            )
          })
        )}
      </div>

      {/* Minimal Floating Rounded Multi-Select Batch Bar */}
      {checkedIds.length > 0 ? (
        <div className="lit-batch-bar" role="toolbar" data-testid="lit-batch-bar">
          <span className="lit-batch-count">{t('lit.batchSelected', { n: checkedIds.length })}</span>
          {checkedIds.length >= 2 ? (
            <button type="button" className="lit-batch-btn is-hi" onClick={onBatchCompare}>
              <Sparkles size={12} />
              <span>{t('lit.batchCompare')}</span>
            </button>
          ) : null}
          <button type="button" className="lit-batch-btn" onClick={onBatchCopyBibtex}>
            <Copy size={12} />
            <span>{defaultCitationStyle.toUpperCase()}</span>
          </button>

          <div className="lit-batch-move-wrap">
            <button
              type="button"
              className="lit-batch-btn"
              data-testid="lit-batch-move-btn"
              onClick={() => setMoveMenuOpen((v) => !v)}
            >
              <FolderInput size={12} />
              <span>{t('lit.batchMoveFolder')}</span>
            </button>
            {moveMenuOpen ? (
              <div className="lit-batch-move-pop" role="menu">
                {folders.map((folderName) => (
                  <button
                    key={folderName}
                    type="button"
                    className="lit-pop-item"
                    onClick={() => {
                      onBatchMoveFolder(folderName)
                      setMoveMenuOpen(false)
                    }}
                  >
                    <Folder size={13} />
                    <span>{folderName}</span>
                  </button>
                ))}
              </div>
            ) : null}
          </div>

          <button
            type="button"
            className="lit-icon-btn"
            style={{ width: 22, height: 22 }}
            onClick={() => onSetCheckedIds([])}
            aria-label="Clear"
          >
            <X size={13} />
          </button>
        </div>
      ) : null}
    </div>
  )
}
