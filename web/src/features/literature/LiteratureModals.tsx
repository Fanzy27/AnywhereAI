/**
 * Modals for `community.literature`:
 *  1. Import Modal (real `.pdf` drag-and-drop / file picker, `.bib` upload, arXiv ID / URL,
 *     DOI, BibTeX text with live Hub resolution + strict format error handling);
 *  2. New Dedicated Paper Document Modal (`精读笔记模板` vs `空白文档`);
 *  3. New Folder Modal.
 */
import { useEffect, useRef, useState, type ChangeEvent, type DragEvent } from 'react'
import { FilePlus2, FileText, Folder, Upload, X } from 'lucide-react'
import { AiMark } from '../../ui/icons'
import { callPluginApi } from '../../lib/api/plugins'
import { getHub } from '../../lib/api/hub'
import {
  bibtexEntriesToCandidates,
  classifyImportText,
  extractPdfMetadataAndPages,
  KNOWN_ARXIV_PRESETS,
  slugifyPaperId,
  validateUploadFile,
} from './bibtex'
import type { LiteratureImportCandidate, LiteraturePaper } from './types'

interface ImportModalProps {
  folders: readonly string[]
  defaultFolder: string
  lang: 'zh' | 'en'
  onClose: () => void
  onConfirmImport: (candidates: LiteratureImportCandidate[]) => Promise<void> | void
}

export function LiteratureImportModal({
  folders,
  defaultFolder,
  lang,
  onClose,
  onConfirmImport,
}: ImportModalProps) {
  const fileRef = useRef<HTMLInputElement>(null)
  const fallbackFolder = defaultFolder || folders[0] || (lang === 'en' ? 'General' : '未分类')
  const folderOptions = folders.length > 0
    ? (folders.includes(fallbackFolder) ? folders : [fallbackFolder, ...folders])
    : [fallbackFolder]
  const [textInput, setTextInput] = useState('')
  const [targetFolder, setTargetFolder] = useState(fallbackFolder)
  const [busy, setBusy] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [candidates, setCandidates] = useState<LiteratureImportCandidate[] | null>(null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  const handleFile = async (file: File) => {
    setErrorMsg(null)
    setCandidates(null)
    const check = validateUploadFile(file, lang)
    if (!check.ok) {
      setErrorMsg(check.error.message)
      return
    }
    setBusy(true)
    try {
      if (check.kind === 'bib') {
        const raw = await file.text()
        const parsed = bibtexEntriesToCandidates(raw, targetFolder)
        if (parsed.length === 0) {
          setErrorMsg(
            lang === 'zh'
              ? `未能从「${file.name}」解析到有效的 BibTeX 条目，请确认文件包含 @article{...} 与 title 字段。`
              : `No valid BibTeX entries found in "${file.name}".`,
          )
          return
        }
        setCandidates(parsed)
      } else {
        const buf = await file.arrayBuffer()
        const bytes = new Uint8Array(buf)
        const isPdf = bytes.length >= 5 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d
        if (!isPdf) {
          setErrorMsg(
            lang === 'zh'
              ? `文件「${file.name}」不是有效的 PDF 文件（缺少 %PDF- 文件头）。`
              : `"${file.name}" is not a valid PDF binary (missing %PDF- signature).`,
          )
          return
        }
        const extracted = await extractPdfMetadataAndPages(bytes, file.name, targetFolder)
        extracted.pdfFile = file
        setCandidates([extracted])
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (file) void handleFile(file)
  }

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault()
    setDragOver(false)
    const file = e.dataTransfer.files?.[0]
    if (file) void handleFile(file)
  }

  const handleResolveText = async () => {
    setErrorMsg(null)
    setCandidates(null)
    const classified = classifyImportText(textInput, lang)
    if (!classified.ok) {
      setErrorMsg(classified.error.message)
      return
    }
    if (classified.kind === 'bibtex') {
      const parsed = bibtexEntriesToCandidates(classified.raw, targetFolder)
      setCandidates(parsed)
      return
    }

    setBusy(true)
    try {
      // Live Hub: call sidecar `/import/resolve` for real arXiv Atom / Crossref DOI resolution
      if (getHub()) {
        try {
          const res = await callPluginApi<{
            ok?: boolean
            paper?: {
              id: string
              title: string
              authors: string
              year: string | number
              venue: string
              arxiv?: string
              doi?: string
              abstract?: string
            }
          }>('community.literature', 'import/resolve', {
            method: 'POST',
            body: { input: textInput.trim() },
            timeoutMs: 15_000,
          })
          if (res?.paper?.title) {
            const p = res.paper
            const yearNum = Number.parseInt(String(p.year), 10) || new Date().getFullYear()
            const abs = p.abstract?.trim() || `${p.title} (${p.venue}).`
            setCandidates([{
              id: slugifyPaperId(p.id || p.title),
              title: p.title,
              authors: p.authors || 'Unknown Authors',
              venue: p.venue || (classified.kind === 'arxiv' ? `arXiv ${yearNum}` : `DOI ${yearNum}`),
              year: yearNum,
              ...(p.arxiv ? { arxiv: p.arxiv } : classified.kind === 'arxiv' ? { arxiv: classified.arxivId } : {}),
              ...(p.doi ? { doi: p.doi } : classified.kind === 'doi' ? { doi: classified.doi } : {}),
              folder: targetFolder,
              tldr: [abs.slice(0, 200) + (abs.length > 200 ? '…' : '')],
              pages: [{
                page: 1,
                heading: '1. Abstract',
                blocks: [{ id: `${slugifyPaperId(p.id || p.title)}-p1-1`, type: 'p', text: abs }],
              }],
              sourceKind: classified.kind,
            }])
            return
          }
        } catch {
          // Fall through cleanly to offline preset / stub candidate below
        }
      }

      if (classified.kind === 'arxiv') {
        const cleanId = classified.arxivId.replace(/v\d+$/i, '')
        const preset = KNOWN_ARXIV_PRESETS[cleanId]
        if (preset) {
          setCandidates([{ ...preset, folder: targetFolder, sourceKind: 'arxiv' }])
          return
        }
        const id = slugifyPaperId(`arxiv-${cleanId}`)
        const parsedArxivYear = Number.parseInt(`20${cleanId.slice(0, 2)}`, 10)
        const arxivYear = Number.isFinite(parsedArxivYear) && parsedArxivYear >= 2007 && parsedArxivYear <= 2099
          ? parsedArxivYear
          : new Date().getFullYear()
        setCandidates([{
          id,
          title: `arXiv:${cleanId}`,
          authors: 'arXiv Preprint',
          venue: `arXiv ${arxivYear}`,
          year: arxivYear,
          arxiv: cleanId,
          folder: targetFolder,
          tldr: [
            lang === 'zh'
              ? `已按 arXiv:${cleanId} 建立文献条目（离线模式）。连接中枢或上传本地 PDF 后可自动补齐完整全文与要点。`
              : `Created entry for arXiv:${cleanId} (offline mode). Connect Hub or attach the local PDF to index full text.`,
          ],
          pages: [{
            page: 1,
            heading: '1. Overview',
            blocks: [{ id: `${id}-p1-1`, type: 'p', text: `arXiv identifier ${cleanId}. Upload the local PDF file to read and annotate full pages.` }],
          }],
          sourceKind: 'arxiv',
        }])
        return
      }

      // DOI offline fallback
      const id = slugifyPaperId(`doi-${classified.doi}`)
      setCandidates([{
        id,
        title: `DOI ${classified.doi}`,
        authors: 'DOI Record',
        venue: `DOI ${new Date().getFullYear()}`,
        year: new Date().getFullYear(),
        doi: classified.doi,
        folder: targetFolder,
        tldr: [
          lang === 'zh'
            ? `已按 DOI:${classified.doi} 建立文献条目，可随后上传 PDF 附件并在右侧建立专属论文文档。`
            : `Created entry for DOI:${classified.doi}. Attach a PDF anytime to read and annotate.`,
        ],
        pages: [{
          page: 1,
          heading: '1. Overview',
          blocks: [{ id: `${id}-p1-1`, type: 'p', text: `DOI reference ${classified.doi}.` }],
        }],
        sourceKind: 'doi',
      }])
    } finally {
      setBusy(false)
    }
  }

  const handleConfirm = async () => {
    if (!candidates || candidates.length === 0 || busy) return
    setBusy(true)
    try {
      const normalized = candidates.map((c) => ({ ...c, folder: targetFolder }))
      await onConfirmImport(normalized)
      onClose()
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="lit-scrim" onClick={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div className="lit-modal" role="dialog" aria-modal="true" aria-label={lang === 'zh' ? '导入论文' : 'Import Paper'}>
        <input
          ref={fileRef}
          type="file"
          accept=".pdf,.bib,.bibtex,application/pdf"
          style={{ display: 'none' }}
          onChange={handleFileChange}
        />

        <div className="lit-modal-head">
          <span>{lang === 'zh' ? '导入论文' : 'Import Paper'}</span>
          <button type="button" className="lit-icon-btn" onClick={onClose} aria-label="Close">
            <X size={16} />
          </button>
        </div>

        <div className="lit-modal-body">
          <div
            className={`lit-drop-zone${dragOver ? ' is-drag' : ''}`}
            onClick={() => fileRef.current?.click()}
            onDragOver={(e) => { e.preventDefault(); setDragOver(true) }}
            onDragLeave={() => setDragOver(false)}
            onDrop={handleDrop}
          >
            <Upload size={20} style={{ color: 'var(--lit-pri-fg)' }} />
            <div style={{ fontSize: 'var(--fs-ui)', fontWeight: 600 }}>
              {lang === 'zh' ? '点击或拖入本地 PDF / .bib 文件' : 'Click or drop a local .pdf or .bib file'}
            </div>
            <div style={{ fontSize: 'var(--fs-xs)', color: 'var(--text-3)' }}>
              {lang === 'zh'
                ? 'PDF 将存入文档库并自动提取全文页码，其他格式将给出明确提示'
                : 'PDFs are stored in your Vault with automatic text extraction'}
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <label style={{ fontSize: 'var(--fs-xs)', fontWeight: 600, color: 'var(--text-2)' }}>
              {lang === 'zh' ? '或粘贴 arXiv ID / 链接、DOI、BibTeX' : 'Or paste arXiv ID / URL, DOI, or BibTeX'}
            </label>
            <textarea
              className="lit-modal-textarea"
              value={textInput}
              onChange={(e) => setTextInput(e.target.value)}
              placeholder={lang === 'zh' ? '例如：2501.12948、10.48550/arXiv.2508.11408 或 @article{...}' : 'e.g. 2501.12948, 10.48550/..., or @article{...}'}
            />
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <Folder size={13} style={{ color: 'var(--text-3)' }} />
                <select
                  value={targetFolder}
                  onChange={(e) => setTargetFolder(e.target.value)}
                  className="lit-btn lit-btn-xs"
                  aria-label={lang === 'zh' ? '目标文件夹' : 'Target folder'}
                >
                  {folderOptions.map((f) => <option key={f} value={f}>{f}</option>)}
                </select>
              </div>
              <button
                type="button"
                className="lit-btn lit-btn-sm lit-btn-primary"
                disabled={busy || !textInput.trim()}
                onClick={() => void handleResolveText()}
              >
                {busy ? (lang === 'zh' ? '解析中…' : 'Resolving…') : (lang === 'zh' ? '解析元数据' : 'Resolve')}
              </button>
            </div>
          </div>

          {errorMsg ? (
            <div className="lit-err-box" role="alert" data-testid="lit-import-error">
              {errorMsg}
            </div>
          ) : null}

          {candidates && candidates.length > 0 ? (
            <div className="lit-agent-card">
              <div className="lit-agent-card-h">
                <span className="lit-agent-tag">
                  <AiMark size={13} />
                  <span>
                    {candidates.length === 1
                      ? (lang === 'zh' ? '解析完成 · 准备入库' : 'Resolved · Ready to Import')
                      : (lang === 'zh' ? `已解析 ${candidates.length} 篇论文` : `Resolved ${candidates.length} Papers`)}
                  </span>
                </span>
              </div>
              {candidates.slice(0, 3).map((c) => (
                <div key={c.id} style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                  <div style={{ fontWeight: 600, fontSize: 'var(--fs-ui)', color: 'var(--text)' }}>{c.title}</div>
                  <div style={{ fontSize: 'var(--fs-xs)', color: 'var(--text-2)' }}>
                    {c.authors} · {c.venue}{c.arxiv ? ` · arXiv:${c.arxiv}` : ''}
                  </div>
                </div>
              ))}
              {candidates.length > 3 ? (
                <div style={{ fontSize: 'var(--fs-xs)', color: 'var(--text-3)' }}>
                  +{candidates.length - 3} {lang === 'zh' ? '篇更多条目' : 'more entries'}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="lit-modal-foot">
          <button type="button" className="lit-btn lit-btn-sm lit-btn-ghost" onClick={onClose}>
            {lang === 'zh' ? '取消' : 'Cancel'}
          </button>
          <button
            type="button"
            className="lit-btn lit-btn-sm lit-btn-primary"
            disabled={!candidates || candidates.length === 0 || busy}
            onClick={() => void handleConfirm()}
          >
            {lang === 'zh' ? '加入文献库' : 'Add to Library'}
          </button>
        </div>
      </div>
    </div>
  )
}

interface NewPaperDocModalProps {
  paper: LiteraturePaper
  lang: 'zh' | 'en'
  onClose: () => void
  onCreate: (title: string, tpl: 'template' | 'blank') => void
}

export function LiteratureNewDocModal({ paper, lang, onClose, onCreate }: NewPaperDocModalProps) {
  const defaultTitle = `${paper.title.split(':')[0]!.slice(0, 28)} · ${lang === 'zh' ? '精读笔记' : 'Reading Notes'}`
  const [title, setTitle] = useState(defaultTitle)
  const [tpl, setTpl] = useState<'template' | 'blank'>('template')

  useEffect(() => { setTitle(defaultTitle) }, [defaultTitle])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  const submit = () => {
    const clean = title.trim()
    if (!clean) return
    onCreate(clean, tpl)
    onClose()
  }

  return (
    <div className="lit-scrim" onClick={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div className="lit-modal" role="dialog" aria-modal="true" aria-label={lang === 'zh' ? '新建论文专属文档' : 'New Dedicated Paper Doc'}>
        <div className="lit-modal-head">
          <span>{lang === 'zh' ? '新建论文专属文档' : 'New Dedicated Paper Doc'}</span>
          <button type="button" className="lit-icon-btn" onClick={onClose} aria-label="Close">
            <X size={16} />
          </button>
        </div>
        <div className="lit-modal-body">
          <div style={{ fontSize: 'var(--fs-sm)', color: 'var(--text-2)', lineHeight: 1.55 }}>
            {lang === 'zh'
              ? `文档将创建在文档库（knowledge/papers/）并与「${paper.title.split(':')[0]}」建立双向关联，像 Zotero 子条目一样挂载在论文下方。`
              : `Created inside your Vault (knowledge/papers/) and bi-directionally linked to "${paper.title.split(':')[0]}".`}
          </div>
          <input
            className="lit-modal-input"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={lang === 'zh' ? '输入文档标题…' : 'Document title…'}
            autoFocus
            onKeyDown={(e) => { if (e.key === 'Enter') submit() }}
          />
          <div className="lit-tpl-grid">
            <button
              type="button"
              className={`lit-tpl-opt${tpl === 'template' ? ' active' : ''}`}
              onClick={() => setTpl('template')}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, fontSize: 'var(--fs-sm)' }}>
                <FilePlus2 size={14} style={{ color: 'var(--lit-pri-fg)' }} />
                <span>{lang === 'zh' ? '精读笔记模板' : 'Reading Template'}</span>
              </div>
              <div style={{ fontSize: 'var(--fs-xs)', color: 'var(--text-3)' }}>
                {lang === 'zh' ? '自动带入元信息、核心要点与已有划线批注' : 'Pre-fills metadata, takeaways, and highlights'}
              </div>
            </button>
            <button
              type="button"
              className={`lit-tpl-opt${tpl === 'blank' ? ' active' : ''}`}
              onClick={() => setTpl('blank')}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, fontSize: 'var(--fs-sm)' }}>
                <FileText size={14} style={{ color: 'var(--text-2)' }} />
                <span>{lang === 'zh' ? '空白文档' : 'Blank Document'}</span>
              </div>
              <div style={{ fontSize: 'var(--fs-xs)', color: 'var(--text-3)' }}>
                {lang === 'zh' ? '仅写入论文回链，自由撰写实验记录' : 'Only includes paper backlink for freeform writing'}
              </div>
            </button>
          </div>
        </div>
        <div className="lit-modal-foot">
          <button type="button" className="lit-btn lit-btn-sm lit-btn-ghost" onClick={onClose}>
            {lang === 'zh' ? '取消' : 'Cancel'}
          </button>
          <button type="button" className="lit-btn lit-btn-sm lit-btn-primary" disabled={!title.trim()} onClick={submit}>
            {lang === 'zh' ? '创建文档' : 'Create Doc'}
          </button>
        </div>
      </div>
    </div>
  )
}

interface NewFolderModalProps {
  lang: 'zh' | 'en'
  onClose: () => void
  onCreate: (name: string) => void
}

export function LiteratureNewFolderModal({ lang, onClose, onCreate }: NewFolderModalProps) {
  const [name, setName] = useState('')
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])
  const submit = () => {
    const clean = name.trim()
    if (!clean) return
    onCreate(clean)
    onClose()
  }
  return (
    <div className="lit-scrim" onClick={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div className="lit-modal" style={{ width: 380 }} role="dialog" aria-modal="true" aria-label={lang === 'zh' ? '新建文件夹' : 'New Folder'}>
        <div className="lit-modal-head">
          <span>{lang === 'zh' ? '新建文件夹' : 'New Folder'}</span>
          <button type="button" className="lit-icon-btn" onClick={onClose} aria-label="Close">
            <X size={16} />
          </button>
        </div>
        <div className="lit-modal-body">
          <input
            className="lit-modal-input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={lang === 'zh' ? '例如：Reasoning & Eval' : 'e.g. Reasoning & Eval'}
            autoFocus
            onKeyDown={(e) => { if (e.key === 'Enter') submit() }}
          />
        </div>
        <div className="lit-modal-foot">
          <button type="button" className="lit-btn lit-btn-sm lit-btn-ghost" onClick={onClose}>
            {lang === 'zh' ? '取消' : 'Cancel'}
          </button>
          <button type="button" className="lit-btn lit-btn-sm lit-btn-primary" disabled={!name.trim()} onClick={submit}>
            {lang === 'zh' ? '创建' : 'Create'}
          </button>
        </div>
      </div>
    </div>
  )
}
