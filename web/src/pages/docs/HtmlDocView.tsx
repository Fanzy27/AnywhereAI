/**
 * Full-bleed HTML document viewer and source/split editor for `.html` / `.htm` Vault documents.
 * Renders untrusted HTML inside a sandboxed `<iframe srcDoc={...}>` (NEVER combining `allow-same-origin`
 * with `allow-scripts`), inlines authenticated Vault/attachment `<img>` references as `data:` URIs,
 * preserves internal `#anchor` links, and offers an explicit opt-in toggle for interactive scripts.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ClipboardEvent as ReactClipboardEvent, type DragEvent as ReactDragEvent, type ReactNode } from 'react'
import { Columns2, Download, Eye, FileCode2, Loader2, Maximize2, Minimize2, RotateCw, ShieldCheck, ShieldOff, X } from 'lucide-react'
import { AlertTriangle, Check } from '../../ui/icons'
import { useActivePage } from '../../lib/active'
import { useTrueFullscreen } from '../../lib/fullscreen'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { Segmented, cx } from '../../ui'
import { docSync } from '../../features/live/docSync'
import { extractFilesFromDataTransfer, inferAttachmentMediaType, isImageFile } from '../../lib/api/attachments'
import { fetchDocAssetDataUrl, uploadDocAsset } from '../../lib/api/docAssets'
import { SandboxedHtmlFrame, type HtmlSandboxDiagnostic, type HtmlScrollHeadingTarget } from '../../features/inspector/viewers/SandboxedHtmlFrame'
import { merge3 } from './liveEdit'
import {
  extractHtmlTitle,
  findHtmlLocalImgRefs,
  hardenHtmlForSandbox,
  htmlHasScripts,
} from './docMedia'

const DEBOUNCE_MS = 800
const PREVIEW_DEBOUNCE_MS = 220

export type HtmlViewMode = 'preview' | 'split' | 'source'

export interface HtmlDocViewProps {
  path: string
  body: string
  onSave: (next: string) => void
  readOnly?: boolean
  live?: boolean
  phone?: boolean
  scrollHeading?: HtmlScrollHeadingTarget | null
}

function escapeHtmlAttr(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export function HtmlDocView({ path, body, onSave, readOnly, live, phone, scrollHeading = null }: HtmlDocViewProps) {
  const t = useT()
  const activePage = useActivePage()
  const { toast } = useStore()
  const [draft, setDraftState] = useState(body)
  const [previewHtml, setPreviewHtml] = useState(body)
  const [mode, setMode] = useState<HtmlViewMode>('preview')
  const [allowScripts, setAllowScripts] = useState(true)
  const [retryNonce, setRetryNonce] = useState(0)
  const [diag, setDiag] = useState<HtmlSandboxDiagnostic | null>(null)
  const [diagDismissed, setDiagDismissed] = useState(false)
  const [fullscreen, setFullscreen] = useState(false)
  const [status, setStatus] = useState<'saved' | 'pending' | 'conflict'>('saved')
  const [uploading, setUploading] = useState(false)
  const [resolvedImgs, setResolvedImgs] = useState<ReadonlyMap<string, string>>(() => new Map())
  const [imgsReady, setImgsReady] = useState<boolean>(() => findHtmlLocalImgRefs(body, path).length === 0)

  const draftRef = useRef(body)
  const baseRef = useRef(body)
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const previewTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const taRef = useRef<HTMLTextAreaElement>(null)
  const onSaveRef = useRef(onSave); onSaveRef.current = onSave

  const sync = useSyncExternalStore(docSync.subscribe, () => docSync.state)
  const conflict = live && !!sync.conflicts?.some((c) => c.path === path)
  const unsynced = live && sync.unsynced.includes(path)
  const stuck = unsynced && !conflict && status === 'saved' && !docSync.inFlight(path)

  const effectiveMode: HtmlViewMode = readOnly ? 'preview' : (phone && mode === 'split' ? 'source' : mode)
  const hasScripts = useMemo(() => htmlHasScripts(draft), [draft])
  const docTitle = useMemo(() => extractHtmlTitle(draft, path), [draft, path])

  const setDraft = useCallback((next: string) => {
    draftRef.current = next
    setDraftState(next)
  }, [])

  const flush = useCallback(() => {
    if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = undefined }
    const next = draftRef.current
    if (next === baseRef.current) { setStatus('saved'); return }
    if (live && docSync.hasConflict(path)) { setStatus('conflict'); return }
    baseRef.current = next
    onSaveRef.current(next)
    setStatus('saved')
  }, [live, path])

  const schedule = useCallback(() => {
    setStatus('pending')
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(flush, DEBOUNCE_MS)
  }, [flush])

  const change = useCallback((next: string, immediate = false) => {
    setDraft(next)
    if (immediate) flush(); else schedule()
  }, [setDraft, flush, schedule])

  useEffect(() => {
    const hide = () => { if (document.visibilityState === 'hidden') flush() }
    window.addEventListener('pagehide', flush)
    document.addEventListener('visibilitychange', hide)
    return () => {
      window.removeEventListener('pagehide', flush)
      document.removeEventListener('visibilitychange', hide)
      flush()
    }
  }, [flush])

  useEffect(() => { if (!conflict && status === 'conflict') schedule() }, [conflict, status, schedule])

  const docFs = useTrueFullscreen({
    active: fullscreen,
    onChange: setFullscreen,
    enabled: activePage,
    // Prevent shrunk desktop windows (<720px on a >=720px monitor) from crossing the docs-phone breakpoint and remounting HtmlDocView.
    allowNative: !phone || typeof window === 'undefined' || window.screen.width < 720,
  })

  // Remote body update (another device, agent, or disk vault edit)
  useLayoutEffect(() => {
    if (body === baseRef.current || body === draftRef.current) { baseRef.current = body; return }
    const mine = draftRef.current
    const merged = mine === baseRef.current ? body : merge3(baseRef.current, mine, body)
    if (merged === null) {
      baseRef.current = mine
      if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = undefined }
      if (live) { docSync.holdConflict(path, mine, body, { baseBody: baseRef.current }); setStatus('conflict') } else { onSaveRef.current(mine); setStatus('saved') }
      return
    }
    baseRef.current = body
    setDraft(merged)
    setPreviewHtml(merged)
    if (merged !== body) schedule(); else setStatus('saved')
  }, [body, live, path, setDraft, schedule])

  // Debounce live preview updates during split editing so typing stays fluid
  useEffect(() => {
    if (effectiveMode === 'source') return
    if (draft === previewHtml) return
    if (previewTimerRef.current) clearTimeout(previewTimerRef.current)
    previewTimerRef.current = setTimeout(() => {
      previewTimerRef.current = undefined
      setPreviewHtml(draft)
    }, effectiveMode === 'split' ? PREVIEW_DEBOUNCE_MS : 0)
    return () => {
      if (previewTimerRef.current) { clearTimeout(previewTimerRef.current); previewTimerRef.current = undefined }
    }
  }, [draft, effectiveMode, previewHtml])

  // Resolve local Vault/attachment <img src="..."> inside the HTML doc to data: URIs for the opaque sandbox
  const localImgRefs = useMemo(() => findHtmlLocalImgRefs(previewHtml, path), [previewHtml, path])
  const localImgKey = localImgRefs.join('\u0000')

  useEffect(() => {
    if (localImgRefs.length === 0) {
      setResolvedImgs((prev) => (prev.size === 0 ? prev : new Map()))
      setImgsReady(true)
      return
    }
    let cancelled = false
    void Promise.all(
      localImgRefs.map(async (raw) => [raw, await fetchDocAssetDataUrl(raw, path)] as const),
    ).then((pairs) => {
      if (cancelled) return
      const map = new Map<string, string>()
      for (const [raw, dataUrl] of pairs) {
        if (dataUrl) map.set(raw, dataUrl)
      }
      setResolvedImgs(map)
      setImgsReady(true)
    })
    return () => { cancelled = true }
  }, [localImgKey, path]) // eslint-disable-line react-hooks/exhaustive-deps

  const hardenedHtml = useMemo(
    () => hardenHtmlForSandbox(previewHtml, resolvedImgs),
    [previewHtml, resolvedImgs],
  )

  useEffect(() => {
    setDiag(null)
    setDiagDismissed(false)
  }, [path, previewHtml, allowScripts, retryNonce])

  const retryRunner = useCallback(() => {
    setDiag(null)
    setDiagDismissed(false)
    setAllowScripts(true)
    setRetryNonce((n) => n + 1)
  }, [])

  const isRunnerFallback = Boolean(hasScripts && allowScripts && diag?.runnerFallback)
  const diagnosticSummary = useMemo(() => {
    if (diagDismissed || !diag) return null
    if (diag.runnerFallback) return t('wb.html.diagRunnerFallback')
    const runtimeErr = diag.errors[0]
    if (runtimeErr) return t('wb.html.diagScriptError', { error: runtimeErr.slice(0, 140) })
    return null
  }, [diagDismissed, diag, t])

  // Upload images pasted/dropped into HTML source editor
  const insertHtmlImages = useCallback(async (rawFiles: File[]) => {
    if (readOnly) return
    const images = rawFiles.filter((f) => isImageFile(f) && inferAttachmentMediaType(f) !== 'image/svg+xml')
    if (images.length === 0) return
    setUploading(true)
    const tags: string[] = []
    try {
      for (const file of images) {
        try {
          const uploaded = await uploadDocAsset(file, { docPath: path })
          const alt = (file.name || 'image').replace(/\.[^.\/\\]+$/, '').trim() || 'image'
          tags.push(`<img src="${escapeHtmlAttr(uploaded.path)}" alt="${escapeHtmlAttr(alt)}" />`)
        } catch (err) {
          toast(t('docs.img.uploadFailed', { reason: err instanceof Error ? err.message : String(err) }), { tone: 'danger' })
        }
      }
    } finally {
      setUploading(false)
    }
    if (tags.length === 0) return
    const ta = taRef.current
    const cur = draftRef.current
    const s = ta ? ta.selectionStart : cur.length
    const en = ta ? ta.selectionEnd : cur.length
    const inserted = tags.join('\n')
    const next = cur.slice(0, s) + inserted + cur.slice(en)
    change(next, true)
  }, [readOnly, path, toast, t, change])

  const onSourcePaste = useCallback((e: ReactClipboardEvent<HTMLTextAreaElement>) => {
    const files = extractFilesFromDataTransfer(e.clipboardData).filter((f) => isImageFile(f) && inferAttachmentMediaType(f) !== 'image/svg+xml')
    if (files.length === 0) return
    e.preventDefault()
    void insertHtmlImages(files)
  }, [insertHtmlImages])

  const onSourceDrop = useCallback((e: ReactDragEvent<HTMLTextAreaElement>) => {
    const files = extractFilesFromDataTransfer(e.dataTransfer).filter((f) => isImageFile(f) && inferAttachmentMediaType(f) !== 'image/svg+xml')
    if (files.length === 0) return
    e.preventDefault()
    void insertHtmlImages(files)
  }, [insertHtmlImages])

  const downloadHtml = () => {
    const blob = new Blob([draftRef.current], { type: 'text/html;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const name = path.includes('/') ? path.slice(path.lastIndexOf('/') + 1) : path
    const a = document.createElement('a')
    a.href = url
    a.download = /\.html?$/i.test(name) ? name : `${name}.html`
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  const shown = uploading ? 'uploading' : status === 'conflict' || conflict ? 'conflict' : status === 'pending' ? 'pending' : stuck ? 'unsynced' : unsynced ? 'syncing' : 'saved'
  const statusText = shown === 'uploading' ? t('docs.img.uploading') : t(`docs.live.${shown}`)
  const statusTone = shown === 'conflict' || shown === 'unsynced' ? 'warn' : shown === 'uploading' || shown === 'pending' || shown === 'syncing' ? 'busy' : 'ok'
  const statusIcon = statusTone === 'warn' ? <AlertTriangle size={12} aria-hidden /> : statusTone === 'busy' ? <Loader2 size={12} className="spin" aria-hidden /> : <Check size={12} aria-hidden />

  const modeOptions: { value: HtmlViewMode; label: ReactNode }[] = phone
    ? [
        { value: 'preview', label: <><Eye size={13} aria-hidden /><span>{t('docs.html.preview')}</span></> },
        { value: 'source', label: <><FileCode2 size={13} aria-hidden /><span>{t('docs.html.source')}</span></> },
      ]
    : [
        { value: 'preview', label: <><Eye size={13} aria-hidden /><span>{t('docs.html.preview')}</span></> },
        { value: 'split', label: <><Columns2 size={13} aria-hidden /><span>{t('docs.html.split')}</span></> },
        { value: 'source', label: <><FileCode2 size={13} aria-hidden /><span>{t('docs.html.source')}</span></> },
      ]

  return (
    <div className={cx('docs-html-stage', fullscreen && 'is-fullscreen')} data-testid="html-doc-view">
      <div className="docs-html-bar">
        {!readOnly && (
          <Segmented<HtmlViewMode>
            label={t('docs.html.modeLabel')}
            value={effectiveMode}
            onChange={(m) => {
              if (m === 'preview') setPreviewHtml(draftRef.current)
              setMode(m)
            }}
            options={modeOptions}
          />
        )}
        {hasScripts && (
          <button
            type="button"
            className={cx('docs-html-script-btn', isRunnerFallback ? 'is-warn' : (allowScripts && 'is-on'))}
            aria-pressed={allowScripts && !isRunnerFallback}
            data-testid="docs-html-scripts-toggle"
            data-runner-state={isRunnerFallback ? 'fallback' : (allowScripts ? 'active' : 'off')}
            onClick={() => {
              if (isRunnerFallback) retryRunner()
              else setAllowScripts((v) => !v)
            }}
            title={t(
              isRunnerFallback
                ? 'wb.html.scriptsFallbackHint'
                : (allowScripts ? 'docs.html.scriptsOnHint' : 'docs.html.scriptsOffHint'),
            )}
          >
            {isRunnerFallback
              ? <AlertTriangle size={13} aria-hidden />
              : allowScripts
                ? <ShieldCheck size={13} aria-hidden />
                : <ShieldOff size={13} aria-hidden />}
            <span>{t(isRunnerFallback ? 'wb.html.scriptsFallback' : (allowScripts ? 'docs.html.scriptsOn' : 'docs.html.scriptsOff'))}</span>
          </button>
        )}
        <span className="grow" />
        {!readOnly && (
          shown === 'unsynced' || shown === 'conflict' ? (
            <button type="button" className="docs-html-status is-warn" data-status={shown} title={t('docs.live.conflictHint')} onClick={() => { void docSync.reopenConflicts() }}>
              {statusIcon}<span>{statusText}</span>
            </button>
          ) : (
            <span className={cx('docs-html-status', `is-${statusTone}`)} role="status" aria-live="polite" data-status={shown}>
              {statusIcon}<span>{statusText}</span>
            </span>
          )
        )}
        <button type="button" className="docs-html-icbtn" onClick={downloadHtml} title={t('docs.html.download')} aria-label={t('docs.html.download')}>
          <Download size={14} aria-hidden />
        </button>
        <button
          type="button"
          className="docs-html-icbtn"
          onClick={docFs.toggle}
          aria-pressed={fullscreen}
          title={t(fullscreen ? 'docs.html.exitFullscreen' : 'docs.html.fullscreen')}
          aria-label={t(fullscreen ? 'docs.html.exitFullscreen' : 'docs.html.fullscreen')}
        >
          {fullscreen ? <Minimize2 size={14} aria-hidden /> : <Maximize2 size={14} aria-hidden />}
        </button>
      </div>

      {diagnosticSummary && (
        <div className="docs-html-diag" role="status" data-testid="docs-html-diagnostic">
          <AlertTriangle size={13} className="docs-html-diag-ic" aria-hidden />
          <span className="docs-html-diag-msg">{diagnosticSummary}</span>
          {isRunnerFallback && (
            <button type="button" className="docs-html-diag-btn" data-testid="docs-html-runner-retry" onClick={retryRunner}>
              <RotateCw size={12} aria-hidden />
              <span>{t('wb.html.retryRunner')}</span>
            </button>
          )}
          {!readOnly && effectiveMode === 'preview' && (
            <button type="button" className="docs-html-diag-btn" onClick={() => setMode('source')}>
              <FileCode2 size={12} aria-hidden />
              <span>{t('wb.preview.showSource')}</span>
            </button>
          )}
          <button
            type="button"
            className="docs-html-diag-x"
            onClick={() => setDiagDismissed(true)}
            aria-label={t('wb.preview.close')}
            title={t('wb.preview.close')}
          >
            <X size={12} aria-hidden />
          </button>
        </div>
      )}

      <div className={cx('docs-html-body', effectiveMode === 'split' && 'is-split')}>
        {(effectiveMode === 'source' || effectiveMode === 'split') && !readOnly && (
          <div className="docs-html-src-wrap">
            <textarea
              ref={taRef}
              className="docs-html-src"
              value={draft}
              spellCheck={false}
              aria-label={t('docs.html.sourceLabel')}
              onChange={(e) => change(e.target.value)}
              onBlur={flush}
              onPaste={onSourcePaste}
              onDrop={onSourceDrop}
              onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') { e.preventDefault(); flush() } }}
            />
          </div>
        )}
        {(effectiveMode === 'preview' || effectiveMode === 'split') && (
          <div className="docs-html-frame-wrap">
            {imgsReady ? (
              <SandboxedHtmlFrame
                docKey={path}
                html={hardenedHtml}
                title={docTitle}
                allowScripts={hasScripts && allowScripts}
                retryNonce={retryNonce}
                scrollHeading={scrollHeading}
                onDiagnostic={setDiag}
                className="docs-html-frame"
              />
            ) : (
              <div className="docs-html-loading" role="status">
                <Loader2 size={16} className="spin" aria-hidden />
                <span>{t('docs.img.loading')}</span>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
