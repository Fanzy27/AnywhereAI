/**
 * Lazy-loaded Multimodal Docs Embeds (E3):
 * Reuses existing Inspector viewers (`MermaidViewer`, `SandboxedHtmlFrame`, `PdfViewer`,
 * `CsvViewer`, `MediaViewer`) inside bounded, responsive, offline-safe Docs cards.
 *
 * Every block consumes clicks for reading interaction (zoom Mermaid, scroll PDF/CSV, play audio/video,
 * interact with sandboxed HTML) and NEVER flips into raw Markdown textarea on click.
 */
import { Suspense, lazy, memo, useCallback, useEffect, useMemo, useState } from 'react'
import { ExternalLink, FileCode2, FileSpreadsheet, FileText, Film, Loader2, Music, RefreshCw, ShieldCheck, ShieldOff } from 'lucide-react'
import { useT } from '../../lib/i18n'
import { docBackend } from '../../lib/api'
import { fetchAttachmentBlobUrl } from '../../lib/api/attachments'
import { fetchDocAssetBlobUrl, fetchDocAssetDataUrl, invalidateDocAssetUrl } from '../../lib/api/docAssets'
import {
  classifyImageSource,
  findHtmlLocalImgRefs,
  hardenHtmlForSandbox,
  htmlHasScripts,
  mediaMimeFromPath,
  type DocsEmbedKind,
} from './docMedia'
import '../../features/inspector/workbench.css'

const LazyMermaidViewer = lazy(() => import('../../features/inspector/viewers/MermaidViewer'))
const LazyPdfViewer = lazy(() => import('../../features/inspector/viewers/PdfViewer'))
const LazyCsvViewer = lazy(() => import('../../features/inspector/viewers/CsvViewer').then((m) => ({ default: m.CsvViewer })))
const LazyMediaViewer = lazy(() => import('../../features/inspector/viewers/MediaViewer').then((m) => ({ default: m.MediaViewer })))
const LazySandboxedHtmlFrame = lazy(() =>
  import('../../features/inspector/viewers/SandboxedHtmlFrame').then((m) => ({ default: m.SandboxedHtmlFrame })),
)

function baseNameOf(p: string): string {
  const clean = p.split(/[?#]/, 1)[0] ?? p
  const idx = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'))
  return idx >= 0 ? clean.slice(idx + 1) : clean
}

function triggerDownloadUrl(url: string, filename: string): void {
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
}

function LoadingBox({ label }: { label: string }) {
  return (
    <div className="docs-mm-state" role="status" aria-live="polite">
      <Loader2 size={16} className="spin" aria-hidden />
      <span>{label}</span>
    </div>
  )
}

function ErrorBox({ title, src, onRetry }: { title: string; src: string; onRetry?: () => void }) {
  const t = useT()
  return (
    <div className="docs-mm-state is-error" role="alert">
      <div className="docs-mm-err-copy">
        <strong>{title}</strong>
        <code>{src}</code>
      </div>
      {onRetry && (
        <button type="button" className="docs-fig-err-btn" onClick={onRetry}>
          <RefreshCw size={12} aria-hidden />
          <span>{t('docs.img.retry')}</span>
        </button>
      )}
    </div>
  )
}

/* ============================== Mermaid ============================== */
export const DocsMermaidBlock = memo(function DocsMermaidBlock({ text }: { text: string }) {
  const t = useT()
  return (
    <div className="docs-mm-card docs-mm-mermaid" data-preview="mermaid">
      <Suspense fallback={<LoadingBox label={t('docs.mm.loadingMermaid')} />}>
        <LazyMermaidViewer text={text} />
      </Suspense>
    </div>
  )
})

/* ============================== HTML Embed ============================== */
function candidateVaultPaths(rawSrc: string, docPath?: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const push = (p: string | null | undefined) => {
    const clean = p?.trim().replace(/^\/+|\/+$/g, '')
    if (clean && !seen.has(clean)) { seen.add(clean); out.push(clean) }
  }
  const source = classifyImageSource(rawSrc, docPath)
  if (source.kind === 'vault') push(source.path)
  if (docPath && docPath.includes('/') && !rawSrc.includes('/')) {
    push(`${docPath.slice(0, docPath.lastIndexOf('/'))}/${rawSrc}`)
  }
  push(rawSrc.replace(/^\.\//, ''))
  return out
}

const DocsHtmlEmbed = memo(function DocsHtmlEmbed({
  src,
  alt,
  height,
  docPath,
  resolveDoc,
  readDocBody,
  onOpenDoc,
}: {
  src: string
  alt: string
  height?: number
  docPath?: string
  resolveDoc?: (target: string) => { path: string; title: string } | null
  readDocBody?: (path: string) => string | undefined
  onOpenDoc?: (path: string) => void
}) {
  const t = useT()
  const [rawHtml, setRawHtml] = useState<string | null>(null)
  const [resolvedDocPath, setResolvedDocPath] = useState<string | null>(null)
  const [resolvedImgs, setResolvedImgs] = useState<ReadonlyMap<string, string>>(() => new Map())
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const [allowScripts, setAllowScripts] = useState(true)
  const [retrySeq, setRetrySeq] = useState(0)

  const filename = useMemo(() => alt.trim() || baseNameOf(src), [alt, src])
  const source = useMemo(() => classifyImageSource(src, docPath), [src, docPath])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setFailed(false)
    setRawHtml(null)
    setResolvedDocPath(null)

    const load = async () => {
      // 1. Prefer loaded Vault HTML document body (instant, works offline & in demo mode)
      const resolvedHit = resolveDoc?.(src)
      const candidates = [
        ...(resolvedHit ? [resolvedHit.path] : []),
        ...candidateVaultPaths(src, docPath),
      ]
      for (const p of candidates) {
        const local = readDocBody?.(p)
        if (local !== undefined) {
          if (!cancelled) {
            setRawHtml(local)
            setResolvedDocPath(p)
            setLoading(false)
          }
          return
        }
      }

      // 2. Try fetching as a Vault document from backend (on-demand)
      for (const p of candidates) {
        try {
          const remote = await docBackend().get(p)
          if (remote?.body !== undefined) {
            if (!cancelled) {
              setRawHtml(remote.body)
              setResolvedDocPath(remote.path)
              setLoading(false)
            }
            return
          }
        } catch { /* fall through */ }
      }

      // 3. Fallback: fetch via Vault asset or attachment API
      if (source.kind === 'vault' || source.kind === 'attachment') {
        const blobUrl = source.kind === 'attachment'
          ? await fetchAttachmentBlobUrl(source.id, source.ref)
          : await fetchDocAssetBlobUrl(source.path, source.fromDoc)
        const text = await fetch(blobUrl).then((r) => r.text())
        if (!cancelled) {
          setRawHtml(text)
          setLoading(false)
        }
        return
      }

      throw new Error('html source unavailable')
    }

    void load().catch(() => {
      if (!cancelled) {
        setFailed(true)
        setLoading(false)
      }
    })
    return () => { cancelled = true }
  }, [src, docPath, source, resolveDoc, readDocBody, retrySeq])

  const effectiveDocPath = resolvedDocPath ?? docPath
  const localImgRefs = useMemo(
    () => (rawHtml ? findHtmlLocalImgRefs(rawHtml, effectiveDocPath) : []),
    [rawHtml, effectiveDocPath],
  )
  const localImgKey = localImgRefs.join('\u0000')

  useEffect(() => {
    if (localImgRefs.length === 0) {
      setResolvedImgs((prev) => (prev.size === 0 ? prev : new Map()))
      return
    }
    let cancelled = false
    void Promise.all(
      localImgRefs.map(async (raw) => [raw, await fetchDocAssetDataUrl(raw, effectiveDocPath)] as const),
    ).then((pairs) => {
      if (cancelled) return
      const map = new Map<string, string>()
      for (const [raw, dataUrl] of pairs) {
        if (dataUrl) map.set(raw, dataUrl)
      }
      setResolvedImgs(map)
    })
    return () => { cancelled = true }
  }, [localImgKey, effectiveDocPath]) // eslint-disable-line react-hooks/exhaustive-deps

  const hardenedHtml = useMemo(
    () => (rawHtml ? hardenHtmlForSandbox(rawHtml, resolvedImgs) : ''),
    [rawHtml, resolvedImgs],
  )
  const hasScripts = useMemo(() => htmlHasScripts(rawHtml ?? ''), [rawHtml])

  const retry = useCallback(() => {
    if (source.kind === 'vault') invalidateDocAssetUrl(source.path)
    setRetrySeq((n) => n + 1)
  }, [source])

  const frameStyle = height ? { height: `${Math.max(180, Math.min(900, height))}px` } : undefined

  return (
    <div className="docs-mm-card docs-mm-html" data-preview="html-embed">
      <div className="docs-mm-head">
        <span className="docs-mm-head-title">
          <FileCode2 size={13} aria-hidden />
          <span className="clamp-1">{filename}</span>
        </span>
        <span className="docs-mm-head-acts">
          {hasScripts && (
            <button
              type="button"
              className="docs-mm-pill"
              onClick={() => setAllowScripts((v) => !v)}
              title={t(allowScripts ? 'docs.html.scriptsOnHint' : 'docs.html.scriptsOffHint')}
            >
              {allowScripts ? <ShieldCheck size={12} aria-hidden /> : <ShieldOff size={12} aria-hidden />}
              <span>{t(allowScripts ? 'docs.html.scriptsOn' : 'docs.html.scriptsOff')}</span>
            </button>
          )}
          {resolvedDocPath && onOpenDoc && (
            <button
              type="button"
              className="docs-mm-pill"
              onClick={() => onOpenDoc(resolvedDocPath)}
              title={t('docs.mm.openFull')}
            >
              <ExternalLink size={12} aria-hidden />
              <span>{t('docs.mm.openFull')}</span>
            </button>
          )}
        </span>
      </div>
      <div className="docs-mm-html-body" style={frameStyle}>
        {loading ? (
          <LoadingBox label={t('docs.mm.loading')} />
        ) : failed || !hardenedHtml ? (
          <ErrorBox title={t('docs.mm.failed')} src={src} onRetry={retry} />
        ) : (
          <Suspense fallback={<LoadingBox label={t('docs.mm.loading')} />}>
            <LazySandboxedHtmlFrame
              docKey={`embed:${resolvedDocPath ?? src}`}
              html={hardenedHtml}
              title={filename}
              allowScripts={allowScripts}
              className="docs-mm-html-frame"
            />
          </Suspense>
        )}
      </div>
    </div>
  )
})

/* ============================== PDF Embed ============================== */
const DocsPdfEmbed = memo(function DocsPdfEmbed({
  src,
  alt,
  height,
  docPath,
}: {
  src: string
  alt: string
  height?: number
  docPath?: string
}) {
  const t = useT()
  const source = useMemo(() => classifyImageSource(src, docPath), [src, docPath])
  const [bytes, setBytes] = useState<Uint8Array | null>(null)
  const [blobUrl, setBlobUrl] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const [retrySeq, setRetrySeq] = useState(0)
  const filename = useMemo(() => alt.trim() || baseNameOf(src), [alt, src])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setFailed(false)
    setBytes(null)
    setBlobUrl(null)

    const load = async () => {
      let url: string
      if (source.kind === 'vault') url = await fetchDocAssetBlobUrl(source.path, source.fromDoc)
      else if (source.kind === 'attachment') url = await fetchAttachmentBlobUrl(source.id, source.ref)
      else if (source.kind === 'external') url = source.url
      else throw new Error('invalid pdf source')

      const resp = await fetch(url)
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
      const buf = new Uint8Array(await resp.arrayBuffer())
      if (!cancelled) {
        setBlobUrl(url)
        setBytes(buf)
        setLoading(false)
      }
    }

    void load().catch(() => {
      if (!cancelled) {
        setFailed(true)
        setLoading(false)
      }
    })
    return () => { cancelled = true }
  }, [source, retrySeq])

  const retry = useCallback(() => {
    if (source.kind === 'vault') invalidateDocAssetUrl(source.path)
    setRetrySeq((n) => n + 1)
  }, [source])

  const bodyStyle = height ? { height: `${Math.max(240, Math.min(960, height))}px` } : undefined

  return (
    <div className="docs-mm-card docs-mm-pdf" data-preview="pdf-embed">
      <div className="docs-mm-head">
        <span className="docs-mm-head-title">
          <FileText size={13} aria-hidden />
          <span className="clamp-1">{filename}</span>
        </span>
      </div>
      <div className="docs-mm-pdf-body" style={bodyStyle}>
        {loading ? (
          <LoadingBox label={t('docs.mm.loading')} />
        ) : failed || !bytes ? (
          <ErrorBox title={t('docs.mm.failed')} src={src} onRetry={source.kind !== 'invalid' ? retry : undefined} />
        ) : (
          <Suspense fallback={<LoadingBox label={t('docs.mm.loading')} />}>
            <LazyPdfViewer
              filePath={src}
              bytes={bytes}
              byteSize={bytes.byteLength}
              onDownload={blobUrl ? () => triggerDownloadUrl(blobUrl, baseNameOf(src)) : undefined}
            />
          </Suspense>
        )}
      </div>
    </div>
  )
})

/* ============================== CSV / TSV Embed ============================== */
const DocsCsvEmbed = memo(function DocsCsvEmbed({
  src,
  alt,
  height,
  docPath,
  readDocBody,
}: {
  src: string
  alt: string
  height?: number
  docPath?: string
  readDocBody?: (path: string) => string | undefined
}) {
  const t = useT()
  const source = useMemo(() => classifyImageSource(src, docPath), [src, docPath])
  const [text, setText] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const [retrySeq, setRetrySeq] = useState(0)
  const filename = useMemo(() => alt.trim() || baseNameOf(src), [alt, src])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setFailed(false)
    setText(null)

    const load = async () => {
      for (const p of candidateVaultPaths(src, docPath)) {
        const local = readDocBody?.(p)
        if (local !== undefined) {
          if (!cancelled) { setText(local); setLoading(false) }
          return
        }
      }
      let url: string
      if (source.kind === 'vault') url = await fetchDocAssetBlobUrl(source.path, source.fromDoc)
      else if (source.kind === 'attachment') url = await fetchAttachmentBlobUrl(source.id, source.ref)
      else if (source.kind === 'external') url = source.url
      else throw new Error('invalid csv source')

      const resp = await fetch(url)
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
      const content = await resp.text()
      if (!cancelled) { setText(content); setLoading(false) }
    }

    void load().catch(() => {
      if (!cancelled) { setFailed(true); setLoading(false) }
    })
    return () => { cancelled = true }
  }, [src, docPath, source, readDocBody, retrySeq])

  const retry = useCallback(() => {
    if (source.kind === 'vault') invalidateDocAssetUrl(source.path)
    setRetrySeq((n) => n + 1)
  }, [source])

  const bodyStyle = height ? { height: `${Math.max(200, Math.min(720, height))}px` } : undefined

  return (
    <div className="docs-mm-card docs-mm-csv" data-preview="csv-embed">
      <div className="docs-mm-head">
        <span className="docs-mm-head-title">
          <FileSpreadsheet size={13} aria-hidden />
          <span className="clamp-1">{filename}</span>
        </span>
      </div>
      <div className="docs-mm-csv-body" style={bodyStyle}>
        {loading ? (
          <LoadingBox label={t('docs.mm.loading')} />
        ) : failed || text === null ? (
          <ErrorBox title={t('docs.mm.failed')} src={src} onRetry={source.kind !== 'invalid' ? retry : undefined} />
        ) : (
          <Suspense fallback={<LoadingBox label={t('docs.mm.loading')} />}>
            <LazyCsvViewer filePath={src} text={text} />
          </Suspense>
        )}
      </div>
    </div>
  )
})

/* ============================== Audio / Video Media Embed ============================== */
const DocsMediaEmbed = memo(function DocsMediaEmbed({
  src,
  alt,
  kind,
  docPath,
}: {
  src: string
  alt: string
  kind: 'audio' | 'video'
  docPath?: string
}) {
  const t = useT()
  const source = useMemo(() => classifyImageSource(src, docPath), [src, docPath])
  const [blobUrl, setBlobUrl] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const [retrySeq, setRetrySeq] = useState(0)
  const filename = useMemo(() => alt.trim() || baseNameOf(src), [alt, src])
  const mimeType = useMemo(() => mediaMimeFromPath(src), [src])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setFailed(false)
    setBlobUrl(null)

    const load = async () => {
      let url: string
      if (source.kind === 'vault') url = await fetchDocAssetBlobUrl(source.path, source.fromDoc)
      else if (source.kind === 'attachment') url = await fetchAttachmentBlobUrl(source.id, source.ref)
      else if (source.kind === 'external') url = source.url
      else throw new Error('invalid media source')
      if (!cancelled) {
        setBlobUrl(url)
        setLoading(false)
      }
    }

    void load().catch(() => {
      if (!cancelled) {
        setFailed(true)
        setLoading(false)
      }
    })
    return () => { cancelled = true }
  }, [source, retrySeq])

  const retry = useCallback(() => {
    if (source.kind === 'vault') invalidateDocAssetUrl(source.path)
    setRetrySeq((n) => n + 1)
  }, [source])

  return (
    <div className="docs-mm-card docs-mm-media" data-preview="media-embed" data-media-kind={kind}>
      <div className="docs-mm-head">
        <span className="docs-mm-head-title">
          {kind === 'audio' ? <Music size={13} aria-hidden /> : <Film size={13} aria-hidden />}
          <span className="clamp-1">{filename}</span>
        </span>
      </div>
      <div className="docs-mm-media-body">
        {loading ? (
          <LoadingBox label={t('docs.mm.loading')} />
        ) : failed || !blobUrl ? (
          <ErrorBox title={t('docs.mm.failed')} src={src} onRetry={source.kind !== 'invalid' ? retry : undefined} />
        ) : (
          <Suspense fallback={<LoadingBox label={t('docs.mm.loading')} />}>
            <LazyMediaViewer
              filePath={src}
              blobUrl={blobUrl}
              kind={kind}
              mimeType={mimeType}
              onDownload={() => triggerDownloadUrl(blobUrl, baseNameOf(src))}
            />
          </Suspense>
        )}
      </div>
    </div>
  )
})

/* ============================== Unified Embed Dispatcher ============================== */
export const DocsEmbedBlock = memo(function DocsEmbedBlock({
  kind,
  src,
  alt,
  height,
  docPath,
  resolveDoc,
  readDocBody,
  onOpenDoc,
}: {
  kind: DocsEmbedKind
  src: string
  alt: string
  height?: number
  docPath?: string
  resolveDoc?: (target: string) => { path: string; title: string } | null
  readDocBody?: (path: string) => string | undefined
  onOpenDoc?: (path: string) => void
}) {
  if (kind === 'html') {
    return (
      <DocsHtmlEmbed
        src={src}
        alt={alt}
        height={height}
        docPath={docPath}
        resolveDoc={resolveDoc}
        readDocBody={readDocBody}
        onOpenDoc={onOpenDoc}
      />
    )
  }
  if (kind === 'pdf') return <DocsPdfEmbed src={src} alt={alt} height={height} docPath={docPath} />
  if (kind === 'csv') return <DocsCsvEmbed src={src} alt={alt} height={height} docPath={docPath} readDocBody={readDocBody} />
  return <DocsMediaEmbed src={src} alt={alt} kind={kind} docPath={docPath} />
})
