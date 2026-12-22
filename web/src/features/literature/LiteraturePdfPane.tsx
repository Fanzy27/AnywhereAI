/**
 * PDF Reader Pane for `community.literature`.
 *
 * Supports BOTH:
 *  1. Real local/Vault PDF binaries rendered via `pdfjs-dist` (`PdfViewer`) with live text-selection
 *     highlight/underline/note/quote-to-chat controls & exact page reveal;
 *  2. Structured academic pages (seeded papers or extracted PDF text) with per-paragraph highlight,
 *     underline, inline margin notes, quote-to-chat, and golden flash ring on `paper://` jumps.
 */
import { Suspense, lazy, useEffect, useRef, useState, type ChangeEvent } from 'react'
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  FileText,
  MessageSquareText,
  StickyNote,
  Underline,
  Upload,
  X,
} from 'lucide-react'
import { fetchVaultAssetBytes } from '../../lib/api/docAssets'
import type { AnnotationColor, AnnotationKind, LiteraturePaper, PaperAnnotation } from './types'

const PdfViewer = lazy(() => import('../inspector/viewers/PdfViewer'))

interface LiteraturePdfPaneProps {
  paper: LiteraturePaper
  lang: 'zh' | 'en'
  isPhone?: boolean
  readerPage: number
  revealSeq: number
  flashParaId: string | null
  pdfBytesCache: ReadonlyMap<string, Uint8Array>
  onCachePdfBytes: (assetPath: string, bytes: Uint8Array) => void
  onBack: () => void
  onSelectPage: (page: number) => void
  onUploadPdf: (file: File) => void
  onAnnotate: (input: {
    page: number
    paraId?: string
    kind: AnnotationKind
    color: AnnotationColor
    quote: string
    note?: string
  }) => void
  onQuoteToChat: (quote: { text: string; page: number; paraId?: string }) => void
}

export function LiteraturePdfPane({
  paper,
  lang,
  isPhone = false,
  readerPage,
  revealSeq,
  flashParaId,
  pdfBytesCache,
  onCachePdfBytes,
  onBack,
  onSelectPage,
  onUploadPdf,
  onAnnotate,
  onQuoteToChat,
}: LiteraturePdfPaneProps) {
  const fileInputRef = useRef<HTMLInputElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)

  const [renderMode, setRenderMode] = useState<'native' | 'text'>(() => (paper.pdfAssetPath ? 'native' : 'text'))
  const [pdfBytes, setPdfBytes] = useState<Uint8Array | null>(() =>
    paper.pdfAssetPath ? (pdfBytesCache.get(paper.pdfAssetPath) ?? null) : null,
  )
  const [pdfLoading, setPdfLoading] = useState(false)
  const [pdfError, setPdfError] = useState<string | null>(null)

  const [selPara, setSelPara] = useState<{ page: number; paraId: string; text: string } | null>(null)
  const [noteDraftParaId, setNoteDraftParaId] = useState<string | null>(null)
  const [noteDraftText, setNoteDraftText] = useState('')

  // Selection from real `PdfViewer` text layer
  const [nativeSel, setNativeSel] = useState<{ page: number; text: string } | null>(null)
  const [nativeNoteOpen, setNativeNoteOpen] = useState(false)
  const [nativeNoteText, setNativeNoteText] = useState('')

  // Sync render mode when switching papers or attaching a new PDF
  useEffect(() => {
    setSelPara(null)
    setNoteDraftParaId(null)
    setNoteDraftText('')
    setNativeSel(null)
    setNativeNoteOpen(false)
    setNativeNoteText('')
    setRenderMode(paper.pdfAssetPath ? 'native' : 'text')
  }, [paper.id, paper.pdfAssetPath])

  // Load Vault PDF binary bytes when `pdfAssetPath` is set
  useEffect(() => {
    const assetPath = paper.pdfAssetPath
    if (!assetPath) {
      setPdfBytes(null)
      setPdfError(null)
      setPdfLoading(false)
      return
    }
    const cached = pdfBytesCache.get(assetPath)
    if (cached) {
      setPdfBytes(cached)
      setPdfError(null)
      setPdfLoading(false)
      return
    }
    let alive = true
    setPdfLoading(true)
    setPdfError(null)
    void fetchVaultAssetBytes(assetPath)
      .then((bytes) => {
        if (!alive) return
        onCachePdfBytes(assetPath, bytes)
        setPdfBytes(bytes)
        setPdfLoading(false)
      })
      .catch((err) => {
        if (!alive) return
        setPdfError(err instanceof Error ? err.message : String(err))
        setPdfLoading(false)
      })
    return () => { alive = false }
  }, [paper.pdfAssetPath, pdfBytesCache, onCachePdfBytes])

  // Scroll to target page or paragraph when `revealSeq` increments
  useEffect(() => {
    if (renderMode !== 'text' || revealSeq === 0) return
    const container = scrollRef.current
    if (!container) return
    const targetEl = flashParaId
      ? container.querySelector<HTMLElement>(`[data-para-id="${CSS.escape(flashParaId)}"]`)
      : container.querySelector<HTMLElement>(`[data-page-num="${readerPage}"]`)
    if (targetEl && typeof targetEl.scrollIntoView === 'function') {
      targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }
  }, [renderMode, readerPage, revealSeq, flashParaId])

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (file) onUploadPdf(file)
  }

  const findAnnotationForPara = (paraId: string): PaperAnnotation | undefined =>
    paper.annotations.find((a) => a.paraId === paraId)

  const handleCommitInlineNote = (page: number, paraId: string, quote: string) => {
    const text = noteDraftText.trim()
    if (!text) return
    const existing = findAnnotationForPara(paraId)
    onAnnotate({
      page,
      paraId,
      kind: existing?.kind ?? 'highlight',
      color: existing?.color ?? 'yellow',
      quote,
      note: text,
    })
    setNoteDraftParaId(null)
    setNoteDraftText('')
    setSelPara(null)
  }

  const clearBrowserSelection = () => {
    try { window.getSelection()?.removeAllRanges() } catch { /* ignore */ }
  }

  const handleCommitNativeNote = () => {
    if (!nativeSel) return
    const text = nativeNoteText.trim()
    if (!text) return
    onAnnotate({
      page: nativeSel.page,
      kind: 'highlight',
      color: 'yellow',
      quote: nativeSel.text,
      note: text,
    })
    setNativeNoteOpen(false)
    setNativeNoteText('')
    setNativeSel(null)
    clearBrowserSelection()
  }

  return (
    <section className="lit-pdf-col" aria-label={lang === 'zh' ? 'PDF 阅读器' : 'PDF Reader'}>
      <input
        ref={fileInputRef}
        type="file"
        accept=".pdf,application/pdf"
        style={{ display: 'none' }}
        onChange={handleFileChange}
      />

      <div className="lit-pdf-bar">
        <div className="lit-pdf-bar-left">
          <button type="button" className="lit-btn lit-btn-sm lit-btn-ghost" onClick={onBack} data-testid="lit-back-to-list">
            <ArrowLeft size={14} />
            <span>{lang === 'zh' ? '文献列表' : 'Library'}</span>
          </button>
          <span className="lit-pdf-bar-title" title={paper.title}>
            {paper.title}
          </span>
        </div>

        <div className="lit-pdf-bar-right">
          {paper.pdfAssetPath ? (
            <div className="lit-top-switcher" style={{ marginRight: 4 }}>
              <button
                type="button"
                className={`lit-top-tab${renderMode === 'native' ? ' active' : ''}`}
                onClick={() => setRenderMode('native')}
              >
                PDF
              </button>
              <button
                type="button"
                className={`lit-top-tab${renderMode === 'text' ? ' active' : ''}`}
                onClick={() => setRenderMode('text')}
              >
                <FileText size={12} />
                <span>{lang === 'zh' ? '排版' : 'Text'}</span>
              </button>
            </div>
          ) : null}

          {renderMode === 'text' && (isPhone || paper.pages.length > 6 ? (
            <div className="lit-pg-stepper">
              <button
                type="button"
                className="lit-icon-btn"
                style={{ width: 22, height: 22 }}
                disabled={readerPage <= 1}
                onClick={() => onSelectPage(Math.max(1, readerPage - 1))}
                aria-label={lang === 'zh' ? '上一页' : 'Previous page'}
              >
                <ChevronLeft size={13} />
              </button>
              <span className="lit-pg-stepper-label">
                {readerPage} / {paper.pages.length}
              </span>
              <button
                type="button"
                className="lit-icon-btn"
                style={{ width: 22, height: 22 }}
                disabled={readerPage >= paper.pages.length}
                onClick={() => onSelectPage(Math.min(paper.pages.length, readerPage + 1))}
                aria-label={lang === 'zh' ? '下一页' : 'Next page'}
              >
                <ChevronRight size={13} />
              </button>
            </div>
          ) : (
            paper.pages.map((pg) => (
              <button
                key={pg.page}
                type="button"
                className={`lit-pg-pill${readerPage === pg.page ? ' active' : ''}`}
                onClick={() => onSelectPage(pg.page)}
              >
                p.{pg.page}
              </button>
            ))
          ))}

          <button
            type="button"
            className="lit-btn lit-btn-xs"
            onClick={() => fileInputRef.current?.click()}
            title={lang === 'zh' ? '上传或替换本地 PDF 文件（存入文档库）' : 'Attach or replace local PDF in Vault'}
          >
            <Upload size={12} />
            {!isPhone ? (
              <span>{paper.pdfAssetPath ? (lang === 'zh' ? '替换 PDF' : 'Replace PDF') : (lang === 'zh' ? '上传 PDF' : 'Upload PDF')}</span>
            ) : null}
          </button>
        </div>
      </div>

      {renderMode === 'native' && paper.pdfAssetPath ? (
        <div className="lit-pdf-native-host">
          {nativeSel ? (
            <div className="lit-pdf-sel-float">
              <div className="lit-annot-bar" style={{ margin: 0 }}>
                <button
                  type="button"
                  className="lit-annot-sw y"
                  title={lang === 'zh' ? '黄色高亮' : 'Yellow highlight'}
                  onClick={() => {
                    onAnnotate({ page: nativeSel.page, kind: 'highlight', color: 'yellow', quote: nativeSel.text })
                    setNativeSel(null)
                    clearBrowserSelection()
                  }}
                />
                <button
                  type="button"
                  className="lit-annot-sw g"
                  title={lang === 'zh' ? '绿色高亮' : 'Green highlight'}
                  onClick={() => {
                    onAnnotate({ page: nativeSel.page, kind: 'highlight', color: 'green', quote: nativeSel.text })
                    setNativeSel(null)
                    clearBrowserSelection()
                  }}
                />
                <button
                  type="button"
                  className="lit-annot-sw b"
                  title={lang === 'zh' ? '蓝色高亮' : 'Blue highlight'}
                  onClick={() => {
                    onAnnotate({ page: nativeSel.page, kind: 'highlight', color: 'blue', quote: nativeSel.text })
                    setNativeSel(null)
                    clearBrowserSelection()
                  }}
                />
                <span className="lit-annot-sep" />
                <button
                  type="button"
                  className="lit-annot-btn"
                  onClick={() => {
                    onAnnotate({ page: nativeSel.page, kind: 'underline', color: 'ul', quote: nativeSel.text })
                    setNativeSel(null)
                    clearBrowserSelection()
                  }}
                >
                  <Underline size={12} />
                  <span>{lang === 'zh' ? '划线' : 'Underline'}</span>
                </button>
                <button
                  type="button"
                  className="lit-annot-btn"
                  onClick={() => setNativeNoteOpen((v) => !v)}
                >
                  <StickyNote size={12} />
                  <span>{lang === 'zh' ? '批注' : 'Note'}</span>
                </button>
                <button
                  type="button"
                  className="lit-annot-btn"
                  onClick={() => {
                    onQuoteToChat({ text: nativeSel.text, page: nativeSel.page })
                    setNativeSel(null)
                  }}
                >
                  <MessageSquareText size={12} />
                  <span>{lang === 'zh' ? '引用提问' : 'Ask'}</span>
                </button>
                <button
                  type="button"
                  className="lit-annot-btn"
                  onClick={() => { setNativeSel(null); setNativeNoteOpen(false) }}
                  aria-label="Close"
                >
                  <X size={12} />
                </button>
              </div>
              {nativeNoteOpen ? (
                <div className="lit-inline-note-editor" style={{ margin: '6px 0 0', background: 'var(--surface-float)', boxShadow: 'var(--shadow-float)' }}>
                  <input
                    value={nativeNoteText}
                    onChange={(e) => setNativeNoteText(e.target.value)}
                    placeholder={lang === 'zh' ? '输入批注并按 Enter 保存…' : 'Type a margin note and press Enter…'}
                    autoFocus
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') handleCommitNativeNote()
                      if (e.key === 'Escape') setNativeNoteOpen(false)
                    }}
                  />
                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                    <button type="button" className="lit-btn lit-btn-xs lit-btn-ghost" onClick={() => setNativeNoteOpen(false)}>
                      {lang === 'zh' ? '取消' : 'Cancel'}
                    </button>
                    <button type="button" className="lit-btn lit-btn-xs lit-btn-primary" onClick={handleCommitNativeNote}>
                      {lang === 'zh' ? '保存批注' : 'Save'}
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}

          {pdfLoading ? (
            <div className="lit-empty">{lang === 'zh' ? '正在从文档库加载 PDF 原文…' : 'Loading PDF from Vault…'}</div>
          ) : pdfError ? (
            <div className="lit-empty">
              <span>{lang === 'zh' ? `PDF 加载失败：${pdfError}` : `Failed to load PDF: ${pdfError}`}</span>
              <button type="button" className="lit-btn lit-btn-sm" onClick={() => setRenderMode('text')}>
                {lang === 'zh' ? '切换至提取文本视图' : 'Switch to text view'}
              </button>
            </div>
          ) : pdfBytes ? (
            <Suspense fallback={<div className="lit-empty">{lang === 'zh' ? '正在初始化 PDF 引擎…' : 'Initializing PDF engine…'}</div>}>
              <PdfViewer
                filePath={paper.pdfFileName || `${paper.id}.pdf`}
                bytes={pdfBytes}
                byteSize={pdfBytes.byteLength}
                revealTarget={{ page: readerPage, seq: revealSeq }}
                onSelectionChange={(sel) => {
                  if (sel.text.trim()) {
                    setNativeSel({ page: sel.page, text: sel.text.trim() })
                    setNativeNoteOpen(false)
                  }
                }}
                onSelectionClear={() => {
                  setNativeSel(null)
                  setNativeNoteOpen(false)
                }}
              />
            </Suspense>
          ) : null}
        </div>
      ) : (
        <div className="lit-pdf-scroll" ref={scrollRef}>
          <div className="lit-pdf-pages">
            {paper.pages.map((pg) => (
              <article key={pg.page} className="lit-pdf-page" data-page-num={pg.page}>
                <span className="lit-pdf-pg-tag">p.{pg.page} / {paper.pages.length}</span>
                {pg.page === 1 ? (
                  <>
                    <h1 className="lit-pdf-title">{paper.title}</h1>
                    <div className="lit-pdf-auth">
                      {paper.authors} · {paper.venue}
                      {paper.arxiv ? ` · arXiv:${paper.arxiv}` : ''}
                      {paper.doi ? ` · DOI:${paper.doi}` : ''}
                    </div>
                  </>
                ) : null}
                <h2 className="lit-pdf-sec">{pg.heading}</h2>

                {pg.blocks.map((blk) => {
                  if (blk.type === 'eq') {
                    return <div key={blk.id} className="lit-pdf-eq">{blk.text}</div>
                  }
                  const ann = findAnnotationForPara(blk.id)
                  const isSel = selPara?.paraId === blk.id
                  const isFlash = flashParaId === blk.id
                  const isEditingNote = noteDraftParaId === blk.id
                  const cls = [
                    'lit-pdf-p',
                    ann?.kind === 'highlight' ? `hl-${ann.color}` : '',
                    ann?.kind === 'underline' ? 'is-ul' : '',
                    isSel ? 'is-sel' : '',
                    isFlash ? 'is-flash' : '',
                  ].filter(Boolean).join(' ')

                  return (
                    <div key={blk.id} className="lit-pdf-p-wrap" data-para-id={blk.id}>
                      {isSel ? (
                        <div className="lit-annot-bar" role="toolbar" aria-label={lang === 'zh' ? '段落标注工具条' : 'Paragraph annotation toolbar'}>
                          <button
                            type="button"
                            className="lit-annot-sw y"
                            title={lang === 'zh' ? '黄色高亮' : 'Yellow highlight'}
                            onClick={() => {
                              onAnnotate({ page: pg.page, paraId: blk.id, kind: 'highlight', color: 'yellow', quote: blk.text })
                              setSelPara(null)
                            }}
                          />
                          <button
                            type="button"
                            className="lit-annot-sw g"
                            title={lang === 'zh' ? '绿色高亮' : 'Green highlight'}
                            onClick={() => {
                              onAnnotate({ page: pg.page, paraId: blk.id, kind: 'highlight', color: 'green', quote: blk.text })
                              setSelPara(null)
                            }}
                          />
                          <button
                            type="button"
                            className="lit-annot-sw b"
                            title={lang === 'zh' ? '蓝色高亮' : 'Blue highlight'}
                            onClick={() => {
                              onAnnotate({ page: pg.page, paraId: blk.id, kind: 'highlight', color: 'blue', quote: blk.text })
                              setSelPara(null)
                            }}
                          />
                          <span className="lit-annot-sep" />
                          <button
                            type="button"
                            className="lit-annot-btn"
                            onClick={() => {
                              onAnnotate({ page: pg.page, paraId: blk.id, kind: 'underline', color: 'ul', quote: blk.text })
                              setSelPara(null)
                            }}
                          >
                            <Underline size={12} />
                            <span>{lang === 'zh' ? '划线' : 'Underline'}</span>
                          </button>
                          <button
                            type="button"
                            className="lit-annot-btn"
                            onClick={() => {
                              setNoteDraftParaId(blk.id)
                              setNoteDraftText(ann?.note ?? '')
                            }}
                          >
                            <StickyNote size={12} />
                            <span>{lang === 'zh' ? '批注' : 'Note'}</span>
                          </button>
                          <button
                            type="button"
                            className="lit-annot-btn"
                            onClick={() => {
                              onQuoteToChat({ text: blk.text, page: pg.page, paraId: blk.id })
                              setSelPara(null)
                            }}
                          >
                            <MessageSquareText size={12} />
                            <span>{lang === 'zh' ? '引用提问' : 'Ask'}</span>
                          </button>
                        </div>
                      ) : null}

                      <div
                        className={cls}
                        onClick={() => {
                          if (isSel) setSelPara(null)
                          else setSelPara({ page: pg.page, paraId: blk.id, text: blk.text })
                        }}
                      >
                        {blk.text}
                      </div>

                      {isEditingNote ? (
                        <div className="lit-inline-note-editor">
                          <input
                            value={noteDraftText}
                            onChange={(e) => setNoteDraftText(e.target.value)}
                            placeholder={lang === 'zh' ? '输入批注并按 Enter 保存到文档库…' : 'Type margin note and press Enter…'}
                            autoFocus
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') handleCommitInlineNote(pg.page, blk.id, blk.text)
                              if (e.key === 'Escape') setNoteDraftParaId(null)
                            }}
                          />
                          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                            <button type="button" className="lit-btn lit-btn-xs lit-btn-ghost" onClick={() => setNoteDraftParaId(null)}>
                              {lang === 'zh' ? '取消' : 'Cancel'}
                            </button>
                            <button type="button" className="lit-btn lit-btn-xs lit-btn-primary" onClick={() => handleCommitInlineNote(pg.page, blk.id, blk.text)}>
                              {lang === 'zh' ? '保存批注' : 'Save'}
                            </button>
                          </div>
                        </div>
                      ) : ann?.note ? (
                        <div
                          className="lit-inline-note-card"
                          onClick={() => {
                            setNoteDraftParaId(blk.id)
                            setNoteDraftText(ann.note)
                          }}
                          style={{ cursor: 'pointer' }}
                        >
                          <StickyNote size={13} style={{ marginTop: 2, color: 'var(--lit-pri-fg)', flexShrink: 0 }} />
                          <span>{ann.note}</span>
                        </div>
                      ) : null}
                    </div>
                  )
                })}
              </article>
            ))}
          </div>
        </div>
      )}
    </section>
  )
}
