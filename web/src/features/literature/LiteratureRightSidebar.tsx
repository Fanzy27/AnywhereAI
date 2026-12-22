/**
 * Persistent Right Sidebar for `community.literature` — ALWAYS available in both
 * 3-Pane Library View (without opening PDF) and PDF Reader View.
 *
 * Visual Fidelity (Approved Style 3 · 暖纸陶土):
 *  - Warm Terracotta primary CTA (`阅读 PDF`)
 *  - Warm Ivory academic abstract card (`#f8f5ef` / `#e9e2d7`, hairline header divider, Quiet Cat `AiMark`)
 *  - Generous 42px floating right circles (`Info`, `NotebookPen`, `Bot`) by default,
 *    or switchable to Top-Right Segmented Tabs (`概览 | 笔记 | 会话`).
 */
import { useEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode } from 'react'
import {
  ArrowUp,
  ArrowUpRight,
  BookOpen,
  Bot,
  ChevronDown,
  Copy,
  FilePlus2,
  FileText,
  Folder,
  Info,
  MessageSquareText,
  MoreHorizontal,
  NotebookPen,
  Paperclip,
  Plus,
  Trash2,
  Upload,
  X,
} from 'lucide-react'
import { AiMark } from '../../ui/icons'
import { createImeGuard, isImeEvent, type ImeGuard } from '../../ui/ime'
import { useComposerHistory } from '../chat/useComposerHistory'
import { useT } from '../../lib/i18n'
import type {
  CitationStyle,
  DedicatedPaperDoc,
  LiteratureChatScope,
  LiteraturePaper,
  LiteratureSideMode,
  LiteratureSwitcherPosition,
  LiteratureViewMode,
  PaperChatMessage,
} from './types'
import { paperItemVaultPath } from './vaultStore'

interface LiteratureRightSidebarProps {
  paper: LiteraturePaper | null
  allPapers: readonly LiteraturePaper[]
  folders: readonly string[]
  paperDocs: readonly DedicatedPaperDoc[]
  activePaperDocPath: string | null
  sideMode: LiteratureSideMode
  litView: LiteratureViewMode
  switcherPos: LiteratureSwitcherPosition
  isPhone?: boolean
  focusNoteEditorSeq?: number
  chatScope: LiteratureChatScope
  chatMessages: readonly PaperChatMessage[]
  chatBusy: boolean
  composer: string
  mentionedIds: readonly string[]
  attachedQuote: { paperId: string; text: string; page: number; paraId?: string } | null
  lang: 'zh' | 'en'
  onSetSideMode: (mode: LiteratureSideMode) => void
  onSetSwitcherPos: (pos: LiteratureSwitcherPosition) => void
  onSetChatScope: (scope: LiteratureChatScope) => void
  onOpenReader: () => void
  onOpenNewDocModal: () => void
  onSelectPaperDoc: (docPath: string) => void
  onUpdatePaperDocBody: (docPath: string, nextBody: string) => void
  onOpenDocInVault: (docPath: string) => void
  onMoveFolder: (paperId: string, folder: string) => void
  onCopyCitation: (paper: LiteraturePaper, style: CitationStyle) => void
  onUploadPdfForPaper: (paperId: string, file: File) => void
  onDeletePaper: (paperId: string) => void
  onJumpCitation: (paperId: string, page: number, paraId?: string) => void
  onDeleteAnnotation: (paperId: string, annId: string) => void
  onQuoteToChat: (quote: { paperId: string; text: string; page: number; paraId?: string }) => void
  onClearQuote: () => void
  onComposerChange: (val: string) => void
  onToggleMention: (paperId: string) => void
  onSendChat: (overridePrompt?: string) => void
  onWriteAnswerToDoc: (msg: PaperChatMessage) => void
}

export function LiteratureRightSidebar({
  paper,
  allPapers,
  folders,
  paperDocs,
  activePaperDocPath,
  sideMode,
  litView,
  switcherPos,
  isPhone = false,
  focusNoteEditorSeq = 0,
  chatScope,
  chatMessages,
  chatBusy,
  composer,
  mentionedIds,
  attachedQuote,
  lang,
  onSetSideMode,
  onSetSwitcherPos,
  onSetChatScope,
  onOpenReader,
  onOpenNewDocModal,
  onSelectPaperDoc,
  onUpdatePaperDocBody,
  onOpenDocInVault,
  onMoveFolder,
  onCopyCitation,
  onUploadPdfForPaper,
  onDeletePaper,
  onJumpCitation,
  onDeleteAnnotation,
  onQuoteToChat,
  onClearQuote,
  onComposerChange,
  onToggleMention,
  onSendChat,
  onWriteAnswerToDoc,
}: LiteratureRightSidebarProps) {
  const t = useT()
  const [openMenu, setOpenMenu] = useState<'more' | 'folder' | 'mention' | null>(null)
  const sidebarRef = useRef<HTMLElement>(null)
  const pdfUploadRef = useRef<HTMLInputElement>(null)
  const chatScrollRef = useRef<HTMLDivElement>(null)
  const noteTextareaRef = useRef<HTMLTextAreaElement>(null)
  const chatTextareaRef = useRef<HTMLTextAreaElement>(null)
  const chatImeRef = useRef<ImeGuard>(createImeGuard())
  const litSentHistory = useMemo(
    () => chatMessages.filter((m) => m.role === 'you').map((m) => m.text),
    [chatMessages],
  )
  const litHistory = useComposerHistory({
    sessionKey: `${chatScope}:${paper?.id ?? 'library'}`,
    externalHistory: litSentHistory,
    value: composer,
    textareaRef: chatTextareaRef,
    popupOpen: openMenu !== null,
    imeGuard: chatImeRef.current,
    onApplyText: (nextText) => onComposerChange(nextText),
  })

  const activeDoc = paperDocs.find((d) => d.path === activePaperDocPath) ?? paperDocs[0] ?? null

  // P1-1: Buffered draft state with 700ms debounce + flush-on-blur/switch/unmount for dedicated paper doc editing
  const [draftDocPath, setDraftDocPath] = useState<string | null>(activeDoc?.path ?? null)
  const [draftBody, setDraftBody] = useState<string>(activeDoc?.body ?? '')
  const [draftDirty, setDraftDirty] = useState(false)
  const draftStateRef = useRef<{ path: string | null; body: string; dirty: boolean }>({
    path: activeDoc?.path ?? null,
    body: activeDoc?.body ?? '',
    dirty: false,
  })
  const saveTimerRef = useRef<number | null>(null)
  const onUpdateRef = useRef(onUpdatePaperDocBody)
  onUpdateRef.current = onUpdatePaperDocBody

  const flushDraftNow = () => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current)
      saveTimerRef.current = null
    }
    const cur = draftStateRef.current
    if (cur.dirty && cur.path) {
      cur.dirty = false
      setDraftDirty(false)
      onUpdateRef.current(cur.path, cur.body)
    }
  }

  // Sync local buffer when activeDoc changes (flushing any dirty edits on the previous doc first)
  useEffect(() => {
    const nextPath = activeDoc?.path ?? null
    const nextBody = activeDoc?.body ?? ''
    if (draftStateRef.current.path !== nextPath) {
      flushDraftNow()
      draftStateRef.current = { path: nextPath, body: nextBody, dirty: false }
      setDraftDocPath(nextPath)
      setDraftBody(nextBody)
      setDraftDirty(false)
    } else if (!draftStateRef.current.dirty && draftStateRef.current.body !== nextBody) {
      draftStateRef.current.body = nextBody
      setDraftBody(nextBody)
    }
  }, [activeDoc?.path, activeDoc?.body])

  useEffect(() => () => { flushDraftNow() }, [])

  const handleDraftChange = (nextVal: string) => {
    setDraftBody(nextVal)
    setDraftDirty(true)
    draftStateRef.current = { path: draftDocPath, body: nextVal, dirty: true }
    if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current)
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null
      flushDraftNow()
    }, 700)
  }

  useEffect(() => {
    setOpenMenu(null)
  }, [paper?.id, sideMode])

  // P2-3: Close open popovers on outside click or Escape
  useEffect(() => {
    if (!openMenu) return
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null
      if (!target) return
      if (target.closest('.lit-more-pop, .lit-folder-pop, .lit-pop-menu, [data-lit-menu-trigger="true"]')) return
      setOpenMenu(null)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpenMenu(null)
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [openMenu])

  useEffect(() => {
    if (sideMode !== 'notes' || focusNoteEditorSeq === 0) return
    const raf = requestAnimationFrame(() => {
      const el = noteTextareaRef.current
      if (!el) return
      el.focus()
      const end = el.value.length
      try { el.setSelectionRange(end, end) } catch { /* ignore */ }
    })
    return () => cancelAnimationFrame(raf)
  }, [sideMode, focusNoteEditorSeq, activeDoc?.path])

  useEffect(() => {
    if (sideMode !== 'ai') return
    const el = chatScrollRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [sideMode, chatMessages.length, chatBusy])

  const effectiveSwitcherPos: LiteratureSwitcherPosition = isPhone ? 'top' : switcherPos
  const shortPaperTitle = paper ? paper.title.split(':')[0]!.trim() : ''

  // P1-2: Safe inline renderer turning `paper://<id>#p=<page>` (bare, parenthesized, or backtick-wrapped), `**bold**`, and `` `code` `` into crisp UI
  const renderRichChatText = (text: string): ReactNode[] => {
    const tokenRe = /(?:（|\()?\s*`?paper:\/\/([a-zA-Z0-9._-]+)(?:#p=(\d+))?`?\s*(?:）|\))?|\*\*([^*]+)\*\*|`([^`]+)`/g
    const out: ReactNode[] = []
    let last = 0
    let idx = 0
    for (const m of text.matchAll(tokenRe)) {
      const start = m.index ?? 0
      if (start > last) out.push(text.slice(last, start))
      if (m[1]) {
        const pid = m[1]
        const pg = Math.max(1, Number.parseInt(m[2] ?? '1', 10) || 1)
        const target = allPapers.find((x) => x.id === pid)
        const paraId = (target?.pages.find((pObj) => pObj.page === pg) ?? target?.pages[0])?.blocks.find((b) => b.type === 'p')?.id
        out.push(
          <button
            key={`c-${idx++}`}
            type="button"
            className="lit-cite-inline"
            onClick={() => onJumpCitation(pid, pg, paraId)}
            title={target ? `${target.title} · p.${pg}` : `p.${pg}`}
          >
            p.{pg}
          </button>,
        )
      } else if (m[3]) {
        out.push(<strong key={`b-${idx++}`}>{m[3]}</strong>)
      } else if (m[4]) {
        out.push(<code key={`k-${idx++}`} className="lit-inline-code">{m[4]}</code>)
      }
      last = start + m[0].length
    }
    if (last < text.length) out.push(text.slice(last))
    return out
  }

  const modeHeading = sideMode === 'info'
    ? t('lit.overview')
    : sideMode === 'notes'
      ? t('lit.notesAndHighlights')
      : t('lit.chat')

  const handlePdfInput = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (file && paper) onUploadPdfForPaper(paper.id, file)
  }

  const quickHints = chatScope === 'library'
    ? (lang === 'zh'
        ? ['对比库里 RL 论文的异同', '哪些论文讨论了策略熵坍缩？', '梳理 Agent 架构核心思路']
        : ['Compare RL papers in my library', 'Which papers discuss entropy collapse?', 'Summarize Agent architecture ideas'])
    : (lang === 'zh'
        ? ['拆解核心公式与伪代码', '与同方向基线方法对比', '总结实验结论与局限']
        : ['Walk through key formula & pseudocode', 'Compare with strongest baselines', 'Summarize findings & limitations'])

  return (
    <aside
      ref={sidebarRef}
      className={`lit-right${effectiveSwitcherPos === 'circles' ? ' has-circles' : ''}`}
      data-testid="lit-right-sidebar"
      aria-label={modeHeading}
    >
      <input
        ref={pdfUploadRef}
        type="file"
        accept=".pdf,application/pdf"
        style={{ display: 'none' }}
        onChange={handlePdfInput}
      />

      {/* Right Sidebar Header */}
      <div className="lit-right-head">
        {effectiveSwitcherPos === 'top' ? (
          <div className="lit-top-switcher" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={sideMode === 'info'}
              className={`lit-top-tab${sideMode === 'info' ? ' active' : ''}`}
              onClick={() => onSetSideMode('info')}
            >
              <Info size={13} />
              <span>{t('lit.tabOverview')}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={sideMode === 'notes'}
              className={`lit-top-tab${sideMode === 'notes' ? ' active' : ''}`}
              onClick={() => onSetSideMode('notes')}
            >
              <NotebookPen size={13} />
              <span>{t('lit.tabNotes')}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={sideMode === 'ai'}
              className={`lit-top-tab${sideMode === 'ai' ? ' active' : ''}`}
              onClick={() => onSetSideMode('ai')}
            >
              <Bot size={13} />
              <span>{t('lit.tabChat')}</span>
            </button>
          </div>
        ) : (
          <span className="lit-right-title">{modeHeading}</span>
        )}

        <div className="lit-right-head-acts">
          <button
            type="button"
            className="lit-icon-btn"
            aria-label={t('common.more')}
            data-testid="lit-more-btn"
            data-lit-menu-trigger="true"
            onClick={() => setOpenMenu((m) => (m === 'more' ? null : 'more'))}
          >
            <MoreHorizontal size={16} />
          </button>
        </div>

        {openMenu === 'more' && paper ? (
          <div className="lit-more-pop" role="menu">
            <button type="button" className="lit-pop-item" onClick={() => { onCopyCitation(paper, 'bibtex'); setOpenMenu(null) }}>
              <Copy size={13} />
              <span>{t('lit.copyBibtex')}</span>
            </button>
            <button type="button" className="lit-pop-item" onClick={() => { onCopyCitation(paper, 'apa'); setOpenMenu(null) }}>
              <Copy size={13} />
              <span>{t('lit.copyApa')}</span>
            </button>
            <button type="button" className="lit-pop-item" onClick={() => { onCopyCitation(paper, 'ieee'); setOpenMenu(null) }}>
              <Copy size={13} />
              <span>{t('lit.copyIeee')}</span>
            </button>
            <button type="button" className="lit-pop-item" onClick={() => { setOpenMenu(null); pdfUploadRef.current?.click() }}>
              <Upload size={13} />
              <span>{t('lit.uploadPdf')}</span>
            </button>
            <button type="button" className="lit-pop-item" onClick={() => { onOpenNewDocModal(); setOpenMenu(null) }}>
              <FilePlus2 size={13} />
              <span>{t('lit.newDoc')}</span>
            </button>
            <button
              type="button"
              className="lit-pop-item"
              onClick={() => {
                onSetSwitcherPos(switcherPos === 'circles' ? 'top' : 'circles')
                setOpenMenu(null)
              }}
            >
              <Info size={13} />
              <span>{switcherPos === 'circles' ? t('lit.switchTop') : t('lit.switchCircles')}</span>
            </button>
            <div className="lit-more-sep" />
            <button
              type="button"
              className="lit-pop-item is-muted"
              onClick={() => {
                onOpenDocInVault(paperItemVaultPath(paper.id))
                setOpenMenu(null)
              }}
            >
              <FileText size={13} />
              <span>{t('lit.viewRawVault')}</span>
            </button>
            <button
              type="button"
              className="lit-pop-item is-danger"
              onClick={() => {
                onDeletePaper(paper.id)
                setOpenMenu(null)
              }}
            >
              <Trash2 size={13} />
              <span>{t('lit.deletePaper')}</span>
            </button>
          </div>
        ) : null}
      </div>

      {/* Mode 1: Paper Overview (`论文概览`) */}
      {sideMode === 'info' ? (
        paper ? (
          <div className="lit-right-scroll">
            <div>
              <h2 className="lit-paper-h">{paper.title}</h2>
              <div className="lit-paper-sub" style={{ marginTop: 6 }}>
                <div>{paper.authors}</div>
                <div style={{ marginTop: 2 }}>
                  {paper.venue}
                  {paper.arxiv ? ` · arXiv:${paper.arxiv}` : ''}
                  {paper.doi ? ` · DOI:${paper.doi}` : ''}
                </div>
              </div>
            </div>

            <div className="lit-action-row">
              {litView !== 'reader' ? (
                <button
                  type="button"
                  className="lit-btn lit-btn-sm lit-btn-primary"
                  data-testid="lit-read-pdf-btn"
                  onClick={onOpenReader}
                >
                  <BookOpen size={14} />
                  <span>{t('lit.readPdf')}</span>
                </button>
              ) : null}
              <button
                type="button"
                className="lit-btn lit-btn-sm"
                data-testid="lit-new-doc-btn"
                onClick={onOpenNewDocModal}
              >
                <FilePlus2 size={14} />
                <span>{t('lit.newDoc')}</span>
              </button>

              <div className="lit-folder-dd-wrap">
                <button
                  type="button"
                  className="lit-btn lit-btn-sm"
                  data-lit-menu-trigger="true"
                  onClick={() => setOpenMenu((m) => (m === 'folder' ? null : 'folder'))}
                >
                  <Folder size={13} />
                  <span>{paper.folder}</span>
                  <ChevronDown size={13} />
                </button>
                {openMenu === 'folder' ? (
                  <div className="lit-folder-pop" role="menu">
                    {folders.map((f) => (
                      <button
                        key={f}
                        type="button"
                        className="lit-pop-item"
                        onClick={() => {
                          onMoveFolder(paper.id, f)
                          setOpenMenu(null)
                        }}
                      >
                        <Folder size={13} />
                        <span style={{ flex: 1 }}>{f}</span>
                        {f === paper.folder ? <span style={{ color: 'var(--lit-pri-fg)', fontWeight: 600 }}>✓</span> : null}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            </div>

            {/* Approved Style 3 Warm Ivory Summary Card (NO Purple Curved Left Border!) */}
            {paper.tldr.length > 0 ? (
              <div className="lit-agent-card" data-testid="lit-summary-card">
                <div className="lit-agent-card-h">
                  <span className="lit-agent-tag">
                    <AiMark size={13} />
                    <span>{t('lit.keyTakeaways')}</span>
                  </span>
                </div>
                <ul className="lit-summary-ul">
                  {paper.tldr.map((pt, idx) => (
                    <li key={idx}>{pt}</li>
                  ))}
                </ul>
              </div>
            ) : null}

            {/* Dedicated Paper Docs (Stored in `anywhere.docs`) */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div className="lit-sec-row-h">
                <span>{t('lit.paperDocs')} ({paperDocs.length})</span>
                <button type="button" className="lit-btn lit-btn-xs lit-btn-ghost" onClick={onOpenNewDocModal}>
                  <Plus size={12} />
                  <span>{lang === 'zh' ? '新建' : 'New'}</span>
                </button>
              </div>
              {paperDocs.length > 0 ? (
                <div className="lit-pdoc-list">
                  {paperDocs.map((doc) => (
                    <div key={doc.path} className="lit-pdoc-card">
                      <FileText size={15} style={{ color: 'var(--text-2)', flexShrink: 0 }} />
                      <button
                        type="button"
                        className="lit-pdoc-main"
                        onClick={() => {
                          onSelectPaperDoc(doc.path)
                          onSetSideMode('notes')
                        }}
                      >
                        <div className="lit-pdoc-title">{doc.title}</div>
                        <div className="lit-pdoc-sub">
                          {lang === 'zh' ? '文档库 · 论文笔记' : 'Docs Vault · Paper Note'}
                        </div>
                      </button>
                      <button
                        type="button"
                        className="lit-icon-btn"
                        title={t('lit.openInDocs')}
                        onClick={() => onOpenDocInVault(doc.path)}
                      >
                        <ArrowUpRight size={14} />
                      </button>
                    </div>
                  ))}
                </div>
              ) : (
                <div style={{ fontSize: 'var(--fs-sm)', color: 'var(--text-3)', lineHeight: 1.55 }}>
                  {t('lit.noPaperDocs')}
                </div>
              )}
            </div>

            {/* PDF Highlights & Notes */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div className="lit-sec-row-h">
                <span>{t('lit.highlights')} ({paper.annotations.length})</span>
              </div>
              {paper.annotations.length > 0 ? (
                paper.annotations.map((ann) => (
                  <div key={ann.id} className={`lit-hl-row sw-${ann.color}`}>
                    <div
                      className="lit-hl-quote"
                      onClick={() => onJumpCitation(paper.id, ann.page, ann.paraId)}
                    >
                      “{ann.quote}”
                    </div>
                    {ann.note ? <div className="lit-hl-comment">{ann.note}</div> : null}
                    <div className="lit-hl-foot">
                      <span>p.{ann.page}</span>
                      <div style={{ display: 'flex', gap: 4 }}>
                        <button
                          type="button"
                          className="lit-btn lit-btn-xs lit-btn-ghost"
                          onClick={() => onQuoteToChat({ paperId: paper.id, text: ann.quote, page: ann.page, paraId: ann.paraId })}
                        >
                          {lang === 'zh' ? '引用提问' : 'Ask'}
                        </button>
                      </div>
                    </div>
                  </div>
                ))
              ) : (
                <div style={{ fontSize: 'var(--fs-sm)', color: 'var(--text-3)', lineHeight: 1.55 }}>
                  {t('lit.noHighlights')}
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className="lit-empty">{lang === 'zh' ? '在左侧选择一篇论文查看概览' : 'Select a paper to view details'}</div>
        )
      ) : null}

      {/* Mode 2: Dedicated Paper Docs & Highlights (`文档与标注`) */}
      {sideMode === 'notes' ? (
        paper ? (
          <div className="lit-right-scroll">
            <div className="lit-sec-row-h">
              <span>{t('lit.paperDocs')} ({paperDocs.length})</span>
              <button type="button" className="lit-btn lit-btn-xs lit-btn-primary" onClick={onOpenNewDocModal}>
                <FilePlus2 size={12} />
                <span>{t('lit.newDoc')}</span>
              </button>
            </div>

            {paperDocs.length > 0 ? (
              <div className="lit-pdoc-list">
                {paperDocs.map((doc) => (
                  <div key={doc.path} className={`lit-pdoc-card${activeDoc?.path === doc.path ? ' is-cur' : ''}`}>
                    <FileText size={14} style={{ color: 'var(--text-2)', flexShrink: 0 }} />
                    <button
                      type="button"
                      className="lit-pdoc-main"
                      onClick={() => onSelectPaperDoc(doc.path)}
                    >
                      <div className="lit-pdoc-title">{doc.title}</div>
                      <div className="lit-pdoc-sub">{lang === 'zh' ? '文档库 · 论文笔记' : 'Docs Vault · Paper Note'}</div>
                    </button>
                    <button
                      type="button"
                      className="lit-icon-btn"
                      title={t('lit.openInDocs')}
                      onClick={() => onOpenDocInVault(doc.path)}
                    >
                      <ArrowUpRight size={14} />
                    </button>
                  </div>
                ))}
              </div>
            ) : (
              <div style={{ fontSize: 'var(--fs-sm)', color: 'var(--text-3)', lineHeight: 1.55 }}>
                {t('lit.noPaperDocs')}
              </div>
            )}

            {activeDoc ? (
              <div className="lit-pdoc-editor-box">
                <div className="lit-pdoc-editor-head">
                  <span style={{ fontSize: 'var(--fs-sm)', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {activeDoc.title}
                  </span>
                  <button
                    type="button"
                    className="lit-btn lit-btn-xs"
                    onClick={() => onOpenDocInVault(activeDoc.path)}
                  >
                    <ArrowUpRight size={12} />
                    <span>{t('lit.openInDocs')}</span>
                  </button>
                </div>
                <textarea
                  ref={noteTextareaRef}
                  className="lit-notes-textarea"
                  data-testid="lit-note-editor-textarea"
                  value={draftBody}
                  onChange={(e) => handleDraftChange(e.target.value)}
                  onBlur={() => flushDraftNow()}
                  aria-label={activeDoc.title}
                />
                <span style={{ fontSize: 'var(--fs-xs)', color: 'var(--text-3)' }}>
                  {draftDirty
                    ? (lang === 'zh' ? '保存中…' : 'Saving…')
                    : (lang === 'zh' ? '已自动同步至文档库' : 'Synced to Docs Vault')}
                </span>
              </div>
            ) : null}

            <div className="lit-sec-row-h" style={{ marginTop: 4 }}>
              <span>{t('lit.highlights')} ({paper.annotations.length})</span>
            </div>

            {paper.annotations.length > 0 ? (
              paper.annotations.map((ann) => (
                <div key={ann.id} className={`lit-hl-row sw-${ann.color}`}>
                  <div className="lit-hl-quote" onClick={() => onJumpCitation(paper.id, ann.page, ann.paraId)}>
                    “{ann.quote}”
                  </div>
                  {ann.note ? <div className="lit-hl-comment">{ann.note}</div> : null}
                  <div className="lit-hl-foot">
                    <span>p.{ann.page}</span>
                    <div style={{ display: 'flex', gap: 4 }}>
                      <button
                        type="button"
                        className="lit-btn lit-btn-xs lit-btn-ghost"
                        onClick={() => onQuoteToChat({ paperId: paper.id, text: ann.quote, page: ann.page, paraId: ann.paraId })}
                      >
                        <MessageSquareText size={11} />
                        <span>{lang === 'zh' ? '提问' : 'Ask'}</span>
                      </button>
                      <button
                        type="button"
                        className="lit-btn lit-btn-xs lit-btn-ghost"
                        onClick={() => onDeleteAnnotation(paper.id, ann.id)}
                        title={t('common.delete')}
                      >
                        <Trash2 size={11} />
                      </button>
                    </div>
                  </div>
                </div>
              ))
            ) : (
              <div style={{ fontSize: 'var(--fs-sm)', color: 'var(--text-3)', lineHeight: 1.55 }}>
                {t('lit.noHighlights')}
              </div>
            )}
          </div>
        ) : (
          <div className="lit-empty">{lang === 'zh' ? '请先选择一篇论文' : 'Select a paper first'}</div>
        )
      ) : null}

      {/* Mode 3: Persistent Chat (`会话`, works WITHOUT opening PDF!) */}
      {sideMode === 'ai' ? (
        <div className="lit-ai-pane">
          <div className="lit-ai-scope-bar">
            <div className="lit-scope-seg" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={chatScope === 'paper'}
                className={`lit-scope-btn${chatScope === 'paper' ? ' active' : ''}`}
                onClick={() => onSetChatScope('paper')}
                title={paper?.title}
              >
                {paper ? t('lit.scopeCurrent', { title: shortPaperTitle }) : (lang === 'zh' ? '当前论文' : 'Current')}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={chatScope === 'library'}
                className={`lit-scope-btn${chatScope === 'library' ? ' active' : ''}`}
                onClick={() => onSetChatScope('library')}
              >
                {t('lit.scopeLibrary')}
              </button>
            </div>
          </div>

          <div className="lit-ai-scroll" ref={chatScrollRef}>
            {chatMessages.length === 0 ? (
              <div className="lit-ai-calm-empty">
                <h3 className="lit-ai-calm-h">
                  <AiMark size={16} />
                  <span>{chatScope === 'library' ? t('lit.emptyChatLibTitle') : t('lit.emptyChatTitle')}</span>
                </h3>
                <p className="lit-ai-calm-sub">{t('lit.emptyChatSub')}</p>
                <div className="lit-ai-inline-hints">
                  {quickHints.map((hint) => (
                    <button
                      key={hint}
                      type="button"
                      className="lit-hint-pill"
                      onClick={() => onSendChat(hint)}
                    >
                      {hint}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              chatMessages.map((msg) => (
                <div key={msg.id} className={`lit-chat-msg ${msg.role}`}>
                  {msg.role === 'you' ? (
                    <div className="lit-chat-you-bubble">
                      {msg.quote ? (
                        <div className="lit-quote-snippet">
                          [p.{msg.quote.page}] “{msg.quote.text.slice(0, 120)}{msg.quote.text.length > 120 ? '…' : ''}”
                        </div>
                      ) : null}
                      <div>{msg.text}</div>
                    </div>
                  ) : (
                    <>
                      <div className="lit-chat-ai-body" title={msg.modelLabel ? `Model: ${msg.modelLabel}` : undefined}>
                        <div>{renderRichChatText(msg.text)}</div>
                        {msg.table ? (
                          <table className="lit-cmp-table">
                            <thead>
                              <tr>
                                {msg.table.headers.map((h, i) => <th key={i}>{h}</th>)}
                              </tr>
                            </thead>
                            <tbody>
                              {msg.table.rows.map((row, ri) => (
                                <tr key={ri}>
                                  {row.map((cell, ci) => <td key={ci}>{cell}</td>)}
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        ) : null}
                        {msg.code ? <pre className="lit-code-box">{msg.code}</pre> : null}
                      </div>

                      <div className="lit-chat-msg-meta">
                        {msg.citations?.map((c, idx) => (
                          <button
                            key={`${c.paperId}-${c.page}-${idx}`}
                            type="button"
                            className="lit-cite-chip"
                            onClick={() => onJumpCitation(c.paperId, c.page, c.paraId)}
                          >
                            {c.label}
                          </button>
                        ))}
                        {paper ? (
                          <button
                            type="button"
                            className="lit-btn lit-btn-xs lit-btn-ghost"
                            onClick={() => onWriteAnswerToDoc(msg)}
                          >
                            <Plus size={11} />
                            <span>{t('lit.writeToDoc')}</span>
                          </button>
                        ) : null}
                      </div>
                    </>
                  )}
                </div>
              ))
            )}
            {chatBusy ? (
              <div className="lit-chat-msg ai">
                <div className="lit-chat-ai-body" style={{ color: 'var(--text-3)' }}>
                  {lang === 'zh' ? '正在结合论文上下文思考…' : 'Reasoning over paper context…'}
                </div>
              </div>
            ) : null}
          </div>

          <div className="lit-composer-wrap">
            {openMenu === 'mention' ? (
              <div className="lit-pop-menu" role="menu">
                <div className="lit-pop-head">
                  <span>{lang === 'zh' ? '选择加入对比的论文' : 'Mention papers for comparison'}</span>
                  <button type="button" className="lit-icon-btn" onClick={() => setOpenMenu(null)}>
                    <X size={13} />
                  </button>
                </div>
                <div style={{ maxHeight: 200, overflowY: 'auto' }}>
                  {allPapers
                    .filter((item) => item.id !== paper?.id)
                    .map((item) => {
                      const active = mentionedIds.includes(item.id)
                      return (
                        <button
                          key={item.id}
                          type="button"
                          className="lit-pop-item"
                          onClick={() => onToggleMention(item.id)}
                        >
                          <BookOpen size={13} style={{ flexShrink: 0, color: active ? 'var(--lit-pri-fg)' : 'var(--text-3)' }} />
                          <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {item.title}
                          </span>
                          {active ? <span style={{ color: 'var(--lit-pri-fg)', fontWeight: 600 }}>✓</span> : null}
                        </button>
                      )
                    })}
                </div>
              </div>
            ) : null}

            <div className="lit-composer-box">
              {(attachedQuote || mentionedIds.length > 0) ? (
                <div className="lit-composer-chips">
                  {attachedQuote ? (
                    <span className="lit-ctx-chip">
                      <span>p.{attachedQuote.page} {lang === 'zh' ? '引用' : 'Quote'}</span>
                      <button type="button" onClick={onClearQuote} aria-label="Remove quote" style={{ border: 0, background: 'none', color: 'inherit', cursor: 'pointer', display: 'inline-flex' }}>
                        <X size={11} />
                      </button>
                    </span>
                  ) : null}
                  {mentionedIds.map((id) => {
                    const mp = allPapers.find((x) => x.id === id)
                    if (!mp) return null
                    return (
                      <span key={id} className="lit-ctx-chip">
                        <span>@{mp.title.split(':')[0]!.slice(0, 14)}</span>
                        <button type="button" onClick={() => onToggleMention(id)} aria-label="Remove mention" style={{ border: 0, background: 'none', color: 'inherit', cursor: 'pointer', display: 'inline-flex' }}>
                          <X size={11} />
                        </button>
                      </span>
                    )
                  })}
                </div>
              ) : null}

              <textarea
                ref={chatTextareaRef}
                value={composer}
                onChange={(e) => {
                  const val = e.target.value
                  litHistory.onUserEdit()
                  onComposerChange(val)
                  if (val.endsWith('@')) setOpenMenu('mention')
                }}
                onMouseDown={() => litHistory.onPointerInteract()}
                onCompositionStart={(e) => chatImeRef.current.onCompositionStart(e.currentTarget)}
                onCompositionEnd={() => chatImeRef.current.onCompositionEnd()}
                onBlur={() => chatImeRef.current.reset()}
                placeholder={t('lit.composerPlaceholder')}
                rows={2}
                onKeyDown={(e) => {
                  if (isImeEvent(e) || chatImeRef.current.shouldIgnore(e)) return
                  if (litHistory.onKeyDown(e)) return
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault()
                    if (composer.trim() && !chatBusy) {
                      litHistory.recordSent(composer)
                      onSendChat()
                    }
                  }
                }}
              />

              <div className="lit-composer-foot">
                <div className="lit-composer-left">
                  <button
                    type="button"
                    className="lit-pill-btn"
                    data-lit-menu-trigger="true"
                    onClick={() => setOpenMenu((m) => (m === 'mention' ? null : 'mention'))}
                    title={lang === 'zh' ? '引入其他论文对比' : 'Mention other papers'}
                  >
                    <Paperclip size={13} />
                    <span>@</span>
                  </button>
                </div>
                <button
                  type="button"
                  className={`lit-send-btn${composer.trim() && !chatBusy ? ' ready' : ''}`}
                  disabled={!composer.trim() || chatBusy}
                  onClick={() => {
                    if (composer.trim() && !chatBusy) {
                      litHistory.recordSent(composer)
                      onSendChat()
                    }
                  }}
                  aria-label={lang === 'zh' ? '发送' : 'Send'}
                >
                  <ArrowUp size={15} />
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {/* Default Placement (Desktop): Generous 42px Individual Floating Circles (20px Crisp Icons) */}
      {effectiveSwitcherPos === 'circles' ? (
        <div className="lit-side-circles" role="tablist" aria-label={lang === 'zh' ? '侧边栏视图切换' : 'Sidebar mode switcher'}>
          <button
            type="button"
            role="tab"
            aria-selected={sideMode === 'info'}
            className={`lit-circle-btn${sideMode === 'info' ? ' active' : ''}`}
            data-testid="lit-circle-info"
            onClick={() => onSetSideMode('info')}
          >
            <Info size={20} strokeWidth={1.85} />
            <span className="lit-circle-tip">{t('lit.overview')}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={sideMode === 'notes'}
            className={`lit-circle-btn${sideMode === 'notes' ? ' active' : ''}`}
            data-testid="lit-circle-notes"
            onClick={() => onSetSideMode('notes')}
          >
            <NotebookPen size={20} strokeWidth={1.85} />
            <span className="lit-circle-tip">{t('lit.notesAndHighlights')}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={sideMode === 'ai'}
            className={`lit-circle-btn${sideMode === 'ai' ? ' active' : ''}`}
            data-testid="lit-circle-ai"
            onClick={() => onSetSideMode('ai')}
          >
            <Bot size={20} strokeWidth={1.85} />
            <span className="lit-circle-tip">{t('lit.chat')}</span>
          </button>
        </div>
      ) : null}
    </aside>
  )
}
