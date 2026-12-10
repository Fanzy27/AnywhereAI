/**
 * Lazy-loaded offline KaTeX math renderer for Docs Markdown (`$...$` inline & `$$...$$` display).
 * Dynamically imports `katex` and its bundled CSS on first use, caches the module synchronously
 * thereafter, and enforces `trust: false` + `throwOnError: false` for safe offline rendering.
 */
import { memo, useEffect, useMemo, useState } from 'react'

type KatexApi = {
  renderToString: (tex: string, opts?: Record<string, unknown>) => string
}

let katexCached: KatexApi | null = null
let katexLoading: Promise<KatexApi | null> | null = null

function loadKatex(): Promise<KatexApi | null> {
  if (katexCached) return Promise.resolve(katexCached)
  if (!katexLoading) {
    katexLoading = Promise.all([
      import('katex'),
      import('katex/dist/katex.min.css'),
    ])
      .then(([mod]) => {
        const api = (mod.default ?? mod) as unknown as KatexApi
        if (api && typeof api.renderToString === 'function') {
          katexCached = api
          return api
        }
        return null
      })
      .catch(() => null)
  }
  return katexLoading
}

function renderTex(api: KatexApi, expr: string, displayMode: boolean): string | null {
  try {
    return api.renderToString(expr, {
      displayMode,
      throwOnError: false,
      strict: 'ignore',
      trust: false,
      output: 'htmlAndMathml',
    })
  } catch {
    return null
  }
}

export const MathRender = memo(function MathRender({
  expr,
  display = false,
}: {
  expr: string
  display?: boolean
}) {
  const [api, setApi] = useState<KatexApi | null>(() => katexCached)

  useEffect(() => {
    if (api) return
    let alive = true
    void loadKatex().then((loaded) => {
      if (alive && loaded) setApi(loaded)
    })
    return () => { alive = false }
  }, [api])

  const html = useMemo(() => (api ? renderTex(api, expr, display) : null), [api, expr, display])

  if (!html) {
    return display ? (
      <div className="docs-math-display docs-math-fallback" data-preview="math">
        <code>{expr}</code>
      </div>
    ) : (
      <code className="docs-math-inline docs-math-fallback" data-preview="math">{expr}</code>
    )
  }

  if (display) {
    return (
      <div
        className="docs-math-display scroll-x"
        data-preview="math"
        // Safe: KaTeX runs with `trust: false` and escapes all untrusted input.
        dangerouslySetInnerHTML={{ __html: html }}
      />
    )
  }

  return (
    <span
      className="docs-math-inline"
      data-preview="math"
      dangerouslySetInnerHTML={{ __html: html }}
    />
  )
})
