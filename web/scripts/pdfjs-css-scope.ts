/**
 * PostCSS scoping guard for `pdfjs-dist/web/pdf_viewer.css`.
 *
 * `pdfjs-dist`'s stylesheet targets Mozilla's full standalone PDF reader chrome and emits
 * unscoped global rules such as `.sidebar` (width: 239px, min-width: 180px, border-radius,
 * box-shadow, white background), `.dialog`, and `:root { color-scheme: light dark }`.
 * Because `PdfViewer` is lazy-loaded, importing `pdf_viewer.css` unscoped appends those rules
 * after `shell.css` and `tokens.css`, hijacking AnywhereAI's leftmost `<aside class="sidebar">`
 * rail and root `color-scheme` the moment any PDF is opened.
 *
 * Scoping every rule in `pdf_viewer.css` under `.orca-pdf-scroller` at build/dev time keeps
 * all PDF.js rendering layers (`.pdfViewer`, `.page`, `.canvasWrapper`, `.textLayer`,
 * `.annotationLayer`, `.xfaLayer`, `#hiddenCopyElement`) intact while making global CSS
 * leakage impossible even across future `pdfjs-dist` upgrades.
 */

export const PDFJS_VIEWER_CSS_RE = /[\\/]pdfjs-dist[\\/]web[\\/]pdf_viewer\.css(?:\?|$)/
export const PDFJS_CSS_SCOPE = '.orca-pdf-scroller'

/** Minimal structural subset of PostCSS AST nodes (avoids a direct `postcss` dependency). */
interface PostcssDeclLike {
  prop: string
  remove(): void
}
interface PostcssRuleLike {
  selectors: string[]
  parent?: { type?: string; name?: string }
  walkDecls(propFilter: string, cb: (decl: PostcssDeclLike) => void): void
}
interface PostcssRootLike {
  source?: { input?: { file?: string } }
  walkRules(cb: (rule: PostcssRuleLike) => void): void
}

export function isPdfjsViewerCss(filePath: string | undefined): boolean {
  return typeof filePath === 'string' && PDFJS_VIEWER_CSS_RE.test(filePath)
}

export function scopePdfjsSelector(selector: string, scope = PDFJS_CSS_SCOPE): string {
  const trimmed = selector.trim()
  if (!trimmed) return trimmed
  if (/(?:^|[\s,+>~(:]):root(?![\w-])/.test(trimmed)) {
    return trimmed.replace(/:root(?![\w-])/g, scope)
  }
  if (/^(?:html|body)(?![\w-])/.test(trimmed)) {
    return trimmed.replace(/^(?:html|body)(?![\w-])/, scope)
  }
  return `${scope} ${trimmed}`
}

export function scopePdfjsRoot(root: PostcssRootLike, scope = PDFJS_CSS_SCOPE): void {
  root.walkRules((rule) => {
    if (rule.parent?.type === 'atrule' && /keyframes$/i.test(rule.parent.name ?? '')) return
    const touchesRoot = rule.selectors.some((sel) => /:root(?![\w-])/.test(sel))
    rule.selectors = rule.selectors.map((sel) => scopePdfjsSelector(sel, scope))
    if (touchesRoot) {
      // Preserve the host app's explicit light/dark `color-scheme` rather than forcing `light dark`.
      rule.walkDecls('color-scheme', (decl) => decl.remove())
    }
  })
}

export function createScopePdfjsCssPlugin(scope = PDFJS_CSS_SCOPE) {
  return {
    postcssPlugin: 'anywhereai-scope-pdfjs-css',
    Once(root: PostcssRootLike, helpers?: { result?: { opts?: { from?: string } } }) {
      const from = root.source?.input?.file ?? helpers?.result?.opts?.from
      if (!isPdfjsViewerCss(from)) return
      scopePdfjsRoot(root, scope)
    },
  }
}
