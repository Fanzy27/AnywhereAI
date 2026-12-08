/**
 * Unified Orca Multi-Format File Preview Dispatcher for the Right Sidebar.
 *
 * Supports:
 * - PDF (`pdfjs-dist`, lazy-loaded, range + direct bytes, zoom, page nav, find-in-PDF)
 * - Raster Images (PNG/JPG/GIF/WebP/AVIF/BMP/ICO) & SVG (Preview / Source toggle)
 * - Audio & Video (`<audio>` / `<video>` via authenticated blob URL)
 * - Markdown (Preview with interactive file links + Source toggle)
 * - CSV / TSV (RFC 4180 sortable/filterable table + Source toggle)
 * - Jupyter Notebook `.ipynb` (Markdown/Code/ANSI/Image/HTML/JSON cells + Source toggle)
 * - Mermaid Diagrams `.mmd` / `.mermaid` (lazy-loaded SVG diagram + Source toggle)
 * - HTML (sandboxed `<iframe sandbox="" srcDoc>` + Source toggle)
 * - JSON (interactive `JsonTree` + Source toggle)
 * - Code & Plain Text (`CodeBlock` with line numbers, wrap toggle, and line highlight/scroll when opened at `:line`)
 * - Non-previewable Binaries (metadata card + Download)
 */
import { Suspense, lazy, memo, useEffect, useMemo, useRef, type MouseEvent as ReactMouseEvent } from 'react'
import { Loader2 } from 'lucide-react'
import { CodeBlock, MarkdownDelegateProvider, MarkdownText } from '@deepseek-ai/dsh-client-ui-primitives'
import { languageForPath } from '@deepseek-ai/dsh-util-code-language'
import { useT } from '../../../lib/i18n'
import { dirnameOfPath, normalizeMarkdownFileLinks, resolveChatFilePath } from '../../chat/fileLinks'
import { normalizeMarkdownBareUrls } from '../../chat/urlLinks'
import { docPathFromHref, encodeInternalMarkdownLinks, linkifyDocRefs, workerSessionFromHref } from '../../chat/wikilinks'
import { openWorkerDrawer } from '../../../lib/api/reports'
import { isBinaryText } from '../model'
import { classifyFileKind, hasSourceToggle, type ViewerKind } from './fileKind'
import type { PdfRangeSource } from './PdfViewer'
import { ImageViewer } from './ImageViewer'
import { MediaViewer } from './MediaViewer'
import { CsvViewer } from './CsvViewer'
import { IpynbViewer } from './IpynbViewer'
import { HtmlViewer, type ResolvedLocalTextFile } from './HtmlViewer'
import { JsonViewer } from './JsonViewer'
import { BinaryViewer, type BinaryDownloadState } from './BinaryViewer'

const PdfViewer = lazy(() => import('./PdfViewer'))
const MermaidViewer = lazy(() => import('./MermaidViewer'))

const MAX_CODE_PREVIEW = 300_000

export interface RichFilePreviewProps {
  path: string
  text: string
  eof: boolean
  viewerKind?: ViewerKind
  mimeType?: string
  byteSize?: number
  blobUrl?: string
  pdfBytes?: Uint8Array
  pdfRange?: PdfRangeSource
  tooLarge?: boolean
  truncated?: boolean
  line?: number
  viewMode?: 'preview' | 'source'
  downloadState?: BinaryDownloadState
  onDownload?: () => void
  onRevealDownloaded?: () => void
  onOpenDownloaded?: () => void
  onOpenLinkedFile?: (req: { path: string; line?: number }) => void
  onOpenExternalUrl?: (url: string) => void
  resolveHtmlLocalImage?: (rawSrc: string) => Promise<string | null>
  resolveHtmlLocalText?: (rawRef: string, baseDir?: string) => Promise<ResolvedLocalTextFile | null>
  onShowSource?: () => void
}

function CodePreviewWithLine({
  path,
  text,
  eof,
  line,
  kind,
  truncated,
}: {
  path: string
  text: string
  eof: boolean
  line?: number
  kind: 'code' | 'text'
  truncated?: boolean
}) {
  const t = useT()
  const wrapRef = useRef<HTMLDivElement>(null)
  const clipped = truncated || text.length > MAX_CODE_PREVIEW
  const shown = text.length > MAX_CODE_PREVIEW ? text.slice(0, MAX_CODE_PREVIEW) : text

  // Scroll to and highlight the requested 1-based line inside `CodeBlock`'s rendered line rows.
  useEffect(() => {
    const root = wrapRef.current
    if (!root) return
    for (const prev of root.querySelectorAll('.orca-line-target')) {
      prev.classList.remove('orca-line-target')
    }
    if (!line || line < 1) return
    const timer = window.setTimeout(() => {
      const rows = root.querySelectorAll<HTMLElement>('.line, [data-line], pre code > span')
      const target = rows[line - 1]
      if (target) {
        target.classList.add('orca-line-target')
        target.scrollIntoView({ block: 'center', behavior: 'smooth' })
      }
    }, 60)
    return () => window.clearTimeout(timer)
  }, [line, path, shown])

  return (
    <div ref={wrapRef} className="cx-file-code-wrap orca-fe-code-wrap" data-preview={kind}>
      {(kind === 'text' || clipped) && (
        <p className="orca-fe-notice">{clipped ? t('insp.files.previewTruncated') : t('insp.files.plainNote')}</p>
      )}
      <CodeBlock
        code={shown}
        lang={languageForPath(path)}
        streaming={!eof}
        lineNumbers
        copyLabel={t('cx.copy')}
        copiedLabel={t('cx.copied')}
        className="cx-file-code"
        toolbarLabels={{
          codeLabel: t('insp.files.codeLabel'),
          wrapLabel: t('insp.files.wrap'),
          unwrapLabel: t('insp.files.unwrap'),
        }}
      />
    </div>
  )
}

export const RichFilePreview = memo(function RichFilePreview({
  path,
  text,
  eof,
  viewerKind,
  mimeType,
  byteSize,
  blobUrl,
  pdfBytes,
  pdfRange,
  tooLarge = false,
  truncated = false,
  line,
  viewMode = 'preview',
  downloadState,
  onDownload,
  onRevealDownloaded,
  onOpenDownloaded,
  onOpenLinkedFile,
  onOpenExternalUrl,
  resolveHtmlLocalImage,
  resolveHtmlLocalText,
  onShowSource,
}: RichFilePreviewProps) {
  const t = useT()
  const labels = useMemo(
    () => ({ code: { copyLabel: t('cx.copy'), copiedLabel: t('cx.copied') }, footnotes: t('cx.footnotes') }),
    [t],
  )
  const classified = useMemo(() => classifyFileKind(path, mimeType), [path, mimeType])
  const effectiveKind: ViewerKind = viewerKind ?? classified.kind
  const effectiveMime = mimeType ?? classified.mimeType
  const showSource = viewMode === 'source' && hasSourceToggle(effectiveKind)
  const binaryProps = { filePath: path, mimeType: effectiveMime, byteSize, downloadState, onDownload, onReveal: onRevealDownloaded, onOpenLocal: onOpenDownloaded }

  // Oversized file guard
  if (tooLarge) {
    return <BinaryViewer {...binaryProps} tooLarge />
  }

  // PDF (Orca PDF.js viewer)
  if (effectiveKind === 'pdf') {
    if (!pdfBytes && !pdfRange) {
      if (!eof) return <div className="orca-pane-empty"><Loader2 size={15} className="cx-spin" aria-hidden /><span>{t('insp.files.loading')}</span></div>
      return <BinaryViewer {...binaryProps} />
    }
    return (
      <Suspense fallback={<div className="orca-pane-empty"><Loader2 size={15} className="cx-spin" aria-hidden /><span>{t('insp.files.loading')}</span></div>}>
        <PdfViewer filePath={path} bytes={pdfBytes} rangeSource={pdfRange} byteSize={byteSize} onDownload={onDownload} />
      </Suspense>
    )
  }

  // Raster Images
  if (effectiveKind === 'image') {
    if (!blobUrl && !eof) {
      return <div className="orca-pane-empty"><Loader2 size={15} className="cx-spin" aria-hidden /><span>{t('insp.files.loading')}</span></div>
    }
    if (!blobUrl) {
      return <BinaryViewer {...binaryProps} />
    }
    return <ImageViewer filePath={path} blobUrl={blobUrl} byteSize={byteSize} onDownload={onDownload} />
  }

  // Audio & Video
  if (effectiveKind === 'audio' || effectiveKind === 'video') {
    if (!blobUrl && !eof) {
      return <div className="orca-pane-empty"><Loader2 size={15} className="cx-spin" aria-hidden /><span>{t('insp.files.loading')}</span></div>
    }
    if (!blobUrl) {
      return <BinaryViewer {...binaryProps} />
    }
    return <MediaViewer filePath={path} blobUrl={blobUrl} kind={effectiveKind} mimeType={effectiveMime} byteSize={byteSize} onDownload={onDownload} />
  }

  // Known non-previewable binary
  if (effectiveKind === 'binary') {
    return <BinaryViewer {...binaryProps} />
  }

  // Text-based viewers below
  if (!text) {
    return <div className="orca-pane-empty">{eof ? t('insp.files.emptyContent') : t('insp.files.loading')}</div>
  }
  if (isBinaryText(text)) {
    return <BinaryViewer {...binaryProps} />
  }

  // Explicit Source mode for dual-mode formats (Markdown, SVG, CSV, IPYNB, Mermaid, HTML, JSON)
  if (showSource) {
    return <CodePreviewWithLine path={path} text={text} eof={eof} line={line} kind="code" truncated={truncated} />
  }

  if (effectiveKind === 'svg') {
    return <ImageViewer filePath={path} svgSource={text} byteSize={byteSize} onDownload={onDownload} />
  }

  if (effectiveKind === 'csv') {
    return <CsvViewer filePath={path} text={text} />
  }

  if (effectiveKind === 'ipynb') {
    return <IpynbViewer text={text} />
  }

  if (effectiveKind === 'mermaid') {
    return (
      <Suspense fallback={<div className="orca-pane-empty"><Loader2 size={15} className="cx-spin" aria-hidden /><span>{t('insp.files.loading')}</span></div>}>
        <MermaidViewer text={text} />
      </Suspense>
    )
  }

  if (effectiveKind === 'html') {
    return (
      <HtmlViewer
        filePath={path}
        text={text}
        resolveLocalImage={resolveHtmlLocalImage}
        resolveLocalText={resolveHtmlLocalText}
        onShowSource={onShowSource}
      />
    )
  }

  if (effectiveKind === 'json') {
    return <JsonViewer filePath={path} text={text} />
  }

  if (effectiveKind === 'markdown') {
    const clipped = truncated || text.length > MAX_CODE_PREVIEW
    const rawShown = text.length > MAX_CODE_PREVIEW ? text.slice(0, MAX_CODE_PREVIEW) : text
    const shown = normalizeMarkdownBareUrls(normalizeMarkdownFileLinks(encodeInternalMarkdownLinks(linkifyDocRefs(rawShown))))
    const baseDir = dirnameOfPath(path)
    const handleMdOpenFile = onOpenLinkedFile
      ? (targetPath: string, options?: { line?: number }) => {
          const resolved = resolveChatFilePath(targetPath, { baseDir })
          onOpenLinkedFile({ path: resolved.path, ...(options?.line ?? resolved.line ? { line: options?.line ?? resolved.line } : {}) })
        }
      : undefined
    const handleMdClick = (e: ReactMouseEvent<HTMLDivElement>) => {
      if (e.defaultPrevented) return
      const anchor = (e.target as HTMLElement | null)?.closest?.('a') as HTMLAnchorElement | null
      const href = anchor?.getAttribute('href') ?? null
      if (!href) return
      const workerId = workerSessionFromHref(href)
      if (workerId !== undefined) {
        e.preventDefault()
        openWorkerDrawer(workerId, { title: anchor?.textContent?.trim() || undefined })
        return
      }
      const docPath = docPathFromHref(href)
      if (docPath !== undefined) {
        e.preventDefault()
        const encoded = docPath.split('/').map((s) => encodeURIComponent(s)).join('/')
        window.location.hash = `#/docs/${encoded}`
      }
    }
    return (
      <div className="cx-file-md orca-fe-md" data-preview="markdown" onClick={handleMdClick}>
        <MarkdownDelegateProvider openFile={handleMdOpenFile} openExternalLink={onOpenExternalUrl}>
          <MarkdownText text={shown} streaming={!eof} labels={labels} />
        </MarkdownDelegateProvider>
        {clipped && <p className="orca-fe-notice">{t('insp.files.previewTruncated')}</p>}
      </div>
    )
  }

  return (
    <CodePreviewWithLine
      path={path}
      text={text}
      eof={eof}
      line={line}
      kind={effectiveKind === 'code' ? 'code' : 'text'}
      truncated={truncated}
    />
  )
})
