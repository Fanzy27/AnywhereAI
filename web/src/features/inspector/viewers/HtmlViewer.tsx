/**
 * Sandboxed HTML file preview for Inspector sidebar, Inbox Acceptance Cards (desktop & mobile), and Vault doc modals.
 * - Renders interactively inside a strictly isolated sandbox (`allow-scripts allow-popups allow-popups-to-escape-sandbox`,
 *   NEVER `allow-same-origin`) backed by `/html-sandbox.html` + strict CSP (`connect-src 'none'`, `img-src data: blob:`,
 *   `frame-src 'none'`, `object-src 'none'`, `form-action 'none'`), so scripts & controls work immediately while external network,
 *   parent DOM, credentials, and arbitrary local file reads are blocked.
 * - Bundles sibling local `<link rel="stylesheet">`, `<script src>`, and transitive relative ES modules (`import ... from './...'`)
 *   plus local images (`<img>` & CSS `url(...)`) so multi-file interactive prototypes (`index.html` + `styles.css` + `app.js`) render cleanly.
 * - Surfaces actionable diagnostics only when external CDN scripts/styles are blocked by the offline sandbox, runner fallback occurs,
 *   or page scripts fail — keeping normal interactive viewing clean and full-bleed without redundant toolbars.
 * - Caches resolved local image `data:` URLs across tab switches so reopening an HTML file renders in 0ms without re-fetching.
 */
import { memo, useCallback, useEffect, useMemo, useState } from 'react'
import { AlertTriangle, Code2, Loader2, RotateCw, X } from 'lucide-react'
import { useT } from '../../../lib/i18n'
import { dirnameOfPath, resolveChatFilePath } from '../../chat/fileLinks'
import { baseName } from '../model'
import {
  extractHtmlTitle,
  findHtmlExternalResourceRefs,
  findHtmlInlineModuleImports,
  findHtmlLocalImgRefs,
  findHtmlLocalScriptRefs,
  findHtmlLocalStyleRefs,
  findJsRelativeImports,
  hardenHtmlForSandbox,
  inlineHtmlLocalAssets,
  rebaseCssRelativeUrls,
  rewriteJsRelativeImports,
} from '../../../kernel/docMedia'
import { SandboxedHtmlFrame, type HtmlSandboxDiagnostic } from './SandboxedHtmlFrame'

const MAX_INLINE_IMGS = 20
const MAX_INLINE_TEXT_ASSETS = 24
const MAX_INLINE_TEXT_TOTAL_BYTES = 2 * 1024 * 1024
const MAX_IMG_CACHE = 80

const resolvedImgCache = new Map<string, string>()

function cacheImgGet(filePath: string, rawSrc: string): string | undefined {
  const k = `${filePath}\u0000${rawSrc}`
  const v = resolvedImgCache.get(k)
  if (v !== undefined) {
    resolvedImgCache.delete(k)
    resolvedImgCache.set(k, v)
  }
  return v
}

function cacheImgSet(filePath: string, rawSrc: string, dataUrl: string): void {
  const k = `${filePath}\u0000${rawSrc}`
  resolvedImgCache.delete(k)
  resolvedImgCache.set(k, dataUrl)
  if (resolvedImgCache.size > MAX_IMG_CACHE) {
    const oldest = resolvedImgCache.keys().next().value
    if (oldest !== undefined) resolvedImgCache.delete(oldest)
  }
}

function readCachedImgs(filePath: string, refs: readonly string[]): { map: Map<string, string>; allCached: boolean } {
  const map = new Map<string, string>()
  let allCached = true
  for (const raw of refs) {
    const hit = cacheImgGet(filePath, raw)
    if (hit) map.set(raw, hit)
    else allCached = false
  }
  return { map, allCached }
}

function stripQueryHash(raw: string): string {
  return raw.split('#')[0]!.split('?')[0]!.trim()
}

function hostOfUrl(raw: string): string {
  try {
    return new URL(raw).host || raw
  } catch {
    return raw
  }
}

function virtualModuleSpec(resolvedPath: string): string {
  return `@aa-local/${resolvedPath.replace(/^\/+/, '')}`
}

export interface ResolvedLocalTextFile {
  path: string
  text: string
}

async function bundleLocalHtmlTextAssets(
  html: string,
  filePath: string,
  resolveLocalText: (rawRef: string, baseDir?: string) => Promise<ResolvedLocalTextFile | null>,
): Promise<{ html: string; missing: string[] }> {
  const styleRefs = findHtmlLocalStyleRefs(html)
  const scriptRefs = findHtmlLocalScriptRefs(html)
  const inlineModImports = findHtmlInlineModuleImports(html)
  if (styleRefs.length === 0 && scriptRefs.length === 0 && inlineModImports.length === 0) {
    return { html, missing: [] }
  }

  const rootDir = dirnameOfPath(filePath)
  const styles = new Map<string, string>()
  const scripts = new Map<string, string>()
  const moduleMap = new Map<string, string>()
  const missing: string[] = []
  let totalBytes = 0
  let count = 0

  const fetchTextBounded = async (rawRef: string, baseDir?: string): Promise<ResolvedLocalTextFile | null> => {
    if (count >= MAX_INLINE_TEXT_ASSETS || totalBytes >= MAX_INLINE_TEXT_TOTAL_BYTES) return null
    const clean = stripQueryHash(rawRef)
    if (!clean) return null
    const hit = await resolveLocalText(clean, baseDir).catch(() => null)
    if (!hit) return null
    if (totalBytes + hit.text.length > MAX_INLINE_TEXT_TOTAL_BYTES) return null
    count += 1
    totalBytes += hit.text.length
    return hit
  }

  // 1) Resolve local `<link rel="stylesheet">` files and rebase their relative CSS `url(...)` paths to the HTML file's dir.
  await Promise.all(
    styleRefs.slice(0, MAX_INLINE_TEXT_ASSETS).map(async (rawHref) => {
      const hit = await fetchTextBounded(rawHref, rootDir)
      if (!hit) {
        missing.push(rawHref)
        return
      }
      const cssDir = dirnameOfPath(hit.path)
      const rebased = cssDir && cssDir !== rootDir
        ? rebaseCssRelativeUrls(hit.text, (rawUrl) => {
            const cleanUrl = stripQueryHash(rawUrl)
            if (!cleanUrl || cleanUrl.startsWith('/')) return rawUrl
            return resolveChatFilePath(cleanUrl, { baseDir: cssDir }).path
          })
        : hit.text
      styles.set(rawHref, rebased)
    }),
  )

  // 2) Resolve local `<script src>` files (classic & ES modules) and BFS any transitive local ES module imports.
  const visitedModules = new Set<string>()
  const resolveModuleSpec = async (rawSpec: string, importerDir?: string): Promise<string | undefined> => {
    const clean = stripQueryHash(rawSpec)
    if (!clean) return undefined
    const guessPath = resolveChatFilePath(clean, { baseDir: importerDir }).path
    const vSpec = virtualModuleSpec(guessPath)
    if (visitedModules.has(guessPath)) return vSpec
    let hit = await fetchTextBounded(clean, importerDir)
    if (!hit && !/\.[A-Za-z0-9]+$/.test(clean)) {
      hit = await fetchTextBounded(`${clean}.js`, importerDir)
    }
    if (!hit) {
      missing.push(rawSpec)
      return undefined
    }
    const finalPath = hit.path
    const finalSpec = virtualModuleSpec(finalPath)
    if (visitedModules.has(finalPath)) return finalSpec
    visitedModules.add(finalPath)
    const modDir = dirnameOfPath(finalPath)
    const childSpecs = findJsRelativeImports(hit.text)
    const childMap = new Map<string, string>()
    for (const child of childSpecs) {
      const mapped = await resolveModuleSpec(child, modDir)
      if (mapped) childMap.set(child, mapped)
    }
    const rewritten = childMap.size > 0
      ? rewriteJsRelativeImports(hit.text, (s) => childMap.get(s))
      : hit.text
    moduleMap.set(finalSpec, rewritten)
    return finalSpec
  }

  for (const ref of scriptRefs.slice(0, MAX_INLINE_TEXT_ASSETS)) {
    const hit = await fetchTextBounded(ref.raw, rootDir)
    if (!hit) {
      missing.push(ref.raw)
      continue
    }
    if (ref.isModule) {
      const modDir = dirnameOfPath(hit.path)
      const childSpecs = findJsRelativeImports(hit.text)
      const childMap = new Map<string, string>()
      for (const child of childSpecs) {
        const mapped = await resolveModuleSpec(child, modDir)
        if (mapped) childMap.set(child, mapped)
      }
      scripts.set(
        ref.raw,
        childMap.size > 0 ? rewriteJsRelativeImports(hit.text, (s) => childMap.get(s)) : hit.text,
      )
    } else {
      scripts.set(ref.raw, hit.text)
    }
  }

  // 3) Resolve relative imports referenced directly inside inline `<script type="module">` blocks.
  const inlineMap = new Map<string, string>()
  for (const spec of inlineModImports) {
    const mapped = await resolveModuleSpec(spec, rootDir)
    if (mapped) inlineMap.set(spec, mapped)
  }

  const assembled = inlineHtmlLocalAssets(html, {
    styles,
    scripts,
    moduleMap,
    ...(inlineMap.size > 0 ? { rewriteInlineModule: (s) => inlineMap.get(s) } : {}),
  })
  return { html: assembled, missing }
}

export const HtmlViewer = memo(function HtmlViewer({
  filePath,
  text,
  resolveLocalImage,
  resolveLocalText,
  onShowSource,
}: {
  filePath: string
  text: string
  resolveLocalImage?: (rawSrc: string) => Promise<string | null>
  resolveLocalText?: (rawRef: string, baseDir?: string) => Promise<ResolvedLocalTextFile | null>
  onShowSource?: () => void
}) {
  const t = useT()
  // Interactive scripts run inside our strictly locked-down opaque CSP sandbox (never `allow-same-origin`).
  const [retryNonce, setRetryNonce] = useState(0)
  const [diag, setDiag] = useState<HtmlSandboxDiagnostic | null>(null)
  const [diagDismissed, setDiagDismissed] = useState(false)

  const needsLocalTextBundle = useMemo(
    () =>
      Boolean(resolveLocalText) && (
        findHtmlLocalStyleRefs(text).length > 0
        || findHtmlLocalScriptRefs(text).length > 0
        || findHtmlInlineModuleImports(text).length > 0
      ),
    [text, resolveLocalText],
  )
  const [bundledHtml, setBundledHtml] = useState<string>(text)
  const [textAssetsReady, setTextAssetsReady] = useState<boolean>(() => !needsLocalTextBundle)
  const [missingLocalAssets, setMissingLocalAssets] = useState<string[]>([])

  useEffect(() => {
    setDiag(null)
    setDiagDismissed(false)
  }, [filePath, text, retryNonce])

  useEffect(() => {
    if (!resolveLocalText || !needsLocalTextBundle) {
      setBundledHtml(text)
      setMissingLocalAssets([])
      setTextAssetsReady(true)
      return
    }
    let cancelled = false
    setTextAssetsReady(false)
    void bundleLocalHtmlTextAssets(text, filePath, resolveLocalText).then((res) => {
      if (cancelled) return
      setBundledHtml(res.html)
      setMissingLocalAssets(res.missing)
      setTextAssetsReady(true)
    })
    return () => { cancelled = true }
  }, [text, filePath, resolveLocalText, needsLocalTextBundle])

  const localRefs = useMemo(
    () => (resolveLocalImage && textAssetsReady ? findHtmlLocalImgRefs(bundledHtml, filePath).slice(0, MAX_INLINE_IMGS) : []),
    [bundledHtml, filePath, resolveLocalImage, textAssetsReady],
  )
  const localRefKey = localRefs.join('\u0000')

  const initialCache = useMemo(
    () => (localRefs.length === 0 ? { map: new Map<string, string>(), allCached: true } : readCachedImgs(filePath, localRefs)),
    [filePath, localRefKey], // eslint-disable-line react-hooks/exhaustive-deps
  )

  const [resolvedImgs, setResolvedImgs] = useState<ReadonlyMap<string, string>>(() => initialCache.map)
  const [imgsReady, setImgsReady] = useState<boolean>(() => initialCache.allCached)

  useEffect(() => {
    if (!textAssetsReady) return
    if (!resolveLocalImage || localRefs.length === 0) {
      setResolvedImgs((prev) => (prev.size === 0 ? prev : new Map()))
      setImgsReady(true)
      return
    }
    const { map: cached, allCached } = readCachedImgs(filePath, localRefs)
    if (allCached) {
      setResolvedImgs(cached)
      setImgsReady(true)
      return
    }
    let cancelled = false
    setImgsReady(false)
    const missing = localRefs.filter((r) => !cached.has(r))
    void Promise.all(
      missing.map(async (raw) => [raw, await resolveLocalImage(raw).catch(() => null)] as const),
    ).then((pairs) => {
      if (cancelled) return
      const next = new Map(cached)
      for (const [raw, dataUrl] of pairs) {
        if (dataUrl) {
          cacheImgSet(filePath, raw, dataUrl)
          next.set(raw, dataUrl)
        }
      }
      setResolvedImgs(next)
      setImgsReady(true)
    })
    return () => { cancelled = true }
  }, [localRefKey, filePath, resolveLocalImage, textAssetsReady]) // eslint-disable-line react-hooks/exhaustive-deps

  const externalRefs = useMemo(() => findHtmlExternalResourceRefs(bundledHtml), [bundledHtml])
  const title = useMemo(() => extractHtmlTitle(bundledHtml, filePath) || baseName(filePath), [bundledHtml, filePath])
  const hardenedHtml = useMemo(
    () => hardenHtmlForSandbox(bundledHtml, resolvedImgs),
    [bundledHtml, resolvedImgs],
  )
  const ready = textAssetsReady && imgsReady

  const handleDiagnostic = useCallback((next: HtmlSandboxDiagnostic) => {
    setDiag(next)
  }, [])

  const retryRunner = useCallback(() => {
    setDiag(null)
    setDiagDismissed(false)
    setRetryNonce((n) => n + 1)
  }, [])

  const isRunnerFallback = Boolean(diag?.runnerFallback)

  const diagnosticSummary = useMemo(() => {
    if (diagDismissed) return null
    const externalHosts = [...new Set([
      ...externalRefs.map(hostOfUrl),
      ...(diag?.cspBlocked ?? [])
        .filter((b) => /^https?:\/\//i.test(b.uri) && (/script|style/i.test(b.directive)))
        .map((b) => hostOfUrl(b.uri)),
    ])]
    const hasBlockedFrames = Boolean(diag?.cspBlocked.some((b) => /frame-src/i.test(b.directive)))
    // A blocked external `<link>` (e.g. Google Fonts) shouldn't alarm the user if the page still rendered cleanly;
    // real JS errors, failed `<script>` tags, or an empty body always trigger the diagnostic bar.
    const runtimeErr = diag?.errors?.find((e) => !/^Failed to load <link>:/i.test(e))
    const hasHardProblem = Boolean(
      diag?.runnerFallback
      || missingLocalAssets.length > 0
      || (diag?.emptyBody && (externalHosts.length > 0 || hasBlockedFrames || runtimeErr))
      || runtimeErr,
    )
    if (!hasHardProblem) return null
    if (diag?.runnerFallback) {
      return t('wb.html.diagRunnerFallback')
    }
    if (externalHosts.length > 0 && (diag?.emptyBody || runtimeErr)) {
      return t('wb.html.diagExternalBlocked', { hosts: externalHosts.slice(0, 3).join(', ') })
    }
    if (missingLocalAssets.length > 0) {
      return t('wb.html.diagMissingAssets', { assets: missingLocalAssets.slice(0, 3).join(', ') })
    }
    if (hasBlockedFrames && diag?.emptyBody) {
      return t('wb.html.diagFrameBlocked')
    }
    if (runtimeErr) {
      return t('wb.html.diagScriptError', { error: runtimeErr.slice(0, 140) })
    }
    return null
  }, [diagDismissed, externalRefs, diag, missingLocalAssets, t])

  return (
    <div
      className="orca-html-shell"
      data-preview="html"
      data-runner-state={isRunnerFallback ? 'fallback' : 'active'}
      data-testid="orca-html-preview"
    >
      {diagnosticSummary && (
        <div className="orca-html-diag" role="status" data-testid="html-preview-diagnostic">
          <AlertTriangle size={13} className="orca-html-diag-ic" aria-hidden />
          <span className="orca-html-diag-msg">{diagnosticSummary}</span>
          {isRunnerFallback && (
            <button type="button" className="orca-html-diag-btn" data-testid="html-runner-retry" onClick={retryRunner}>
              <RotateCw size={12} aria-hidden />
              <span>{t('wb.html.retryRunner')}</span>
            </button>
          )}
          {onShowSource && (
            <button type="button" className="orca-html-diag-btn" onClick={onShowSource}>
              <Code2 size={12} aria-hidden />
              <span>{t('wb.preview.showSource')}</span>
            </button>
          )}
          <button
            type="button"
            className="orca-html-diag-x"
            onClick={() => setDiagDismissed(true)}
            aria-label={t('common.close')}
          >
            <X size={12} aria-hidden />
          </button>
        </div>
      )}
      <div className="orca-html-stage">
        {ready ? (
          <SandboxedHtmlFrame
            docKey={filePath}
            html={hardenedHtml}
            title={title}
            allowScripts
            retryNonce={retryNonce}
            onDiagnostic={handleDiagnostic}
            className="orca-html-frame"
          />
        ) : (
          <div className="orca-pane-empty" role="status">
            <Loader2 size={15} className="cx-spin" aria-hidden />
            <span>{t('docs.img.loading')}</span>
          </div>
        )}
      </div>
    </div>
  )
})
