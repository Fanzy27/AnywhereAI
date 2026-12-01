import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  PDFJS_CSS_SCOPE,
  isPdfjsViewerCss,
  scopePdfjsRoot,
  scopePdfjsSelector,
} from '../scripts/pdfjs-css-scope.ts'

const here = fileURLToPath(new URL('.', import.meta.url))
const webRoot = resolve(here, '..')
const require = createRequire(resolve(webRoot, 'package.json'))

describe('PDF.js CSS scoping & viewer layout isolation', () => {
  it('matches only pdfjs-dist/web/pdf_viewer.css paths', () => {
    assert.equal(isPdfjsViewerCss('/repo/node_modules/pdfjs-dist/web/pdf_viewer.css'), true)
    assert.equal(isPdfjsViewerCss('C:\\repo\\node_modules\\pdfjs-dist\\web\\pdf_viewer.css?used'), true)
    assert.equal(isPdfjsViewerCss('/repo/src/styles/shell.css'), false)
    assert.equal(isPdfjsViewerCss(undefined), false)
  })

  it('scopes global selectors under .orca-pdf-scroller and maps :root/html/body onto the scope root', () => {
    assert.equal(scopePdfjsSelector('.sidebar'), `${PDFJS_CSS_SCOPE} .sidebar`)
    assert.equal(scopePdfjsSelector('.dialog'), `${PDFJS_CSS_SCOPE} .dialog`)
    assert.equal(scopePdfjsSelector('.pdfViewer .page'), `${PDFJS_CSS_SCOPE} .pdfViewer .page`)
    assert.equal(scopePdfjsSelector(':root'), PDFJS_CSS_SCOPE)
    assert.equal(scopePdfjsSelector(':root *'), `${PDFJS_CSS_SCOPE} *`)
    assert.equal(scopePdfjsSelector('html'), PDFJS_CSS_SCOPE)
    assert.equal(scopePdfjsSelector('body'), PDFJS_CSS_SCOPE)
    assert.equal(
      scopePdfjsSelector(':is(.pdfViewer .canvasWrapper) canvas'),
      `${PDFJS_CSS_SCOPE} :is(.pdfViewer .canvasWrapper) canvas`,
    )
  })

  it('eliminates global .sidebar / :root leakage from the real pdfjs-dist/web/pdf_viewer.css', () => {
    const postcss = require('postcss') as { parse(css: string): { walkRules: (cb: (r: any) => void) => void; toString(): string } }
    const cssPath = require.resolve('pdfjs-dist/web/pdf_viewer.css')
    const raw = readFileSync(cssPath, 'utf8')
    const root = postcss.parse(raw)
    scopePdfjsRoot(root as any)

    const selectors: string[] = []
    let leakedColorScheme = false
    root.walkRules((rule: { selectors: string[]; parent?: { type?: string; name?: string }; walkDecls: (p: string, cb: () => void) => void }) => {
      if (rule.parent?.type === 'atrule' && /keyframes$/i.test(rule.parent.name ?? '')) return
      for (const s of rule.selectors) selectors.push(s.trim())
      if (rule.selectors.some((s) => s.trim() === PDFJS_CSS_SCOPE)) {
        rule.walkDecls('color-scheme', () => { leakedColorScheme = true })
      }
    })

    assert.ok(selectors.length > 100, 'expected pdf_viewer.css to contain viewer rules')
    assert.equal(leakedColorScheme, false, 'root color-scheme from pdf_viewer.css must be stripped')
    for (const sel of selectors) {
      assert.ok(
        sel.startsWith(PDFJS_CSS_SCOPE),
        `every pdf_viewer.css selector must be scoped under ${PDFJS_CSS_SCOPE}, found: ${sel}`,
      )
      assert.ok(!/:root(?![\w-])/.test(sel), `unexpected unscoped :root in selector: ${sel}`)
    }
    assert.ok(selectors.includes(`${PDFJS_CSS_SCOPE} .pdfViewer .page`), 'must keep scoped .pdfViewer .page rule')
    assert.ok(selectors.includes(`${PDFJS_CSS_SCOPE} .textLayer`), 'must keep scoped .textLayer rule')
    assert.ok(selectors.includes(`${PDFJS_CSS_SCOPE} .annotationLayer`), 'must keep scoped .annotationLayer rule')
  })

  it('isolates PDF.js .page from shell .page rules and enforces min-width containment', () => {
    const workbenchCss = readFileSync(resolve(webRoot, 'src/features/inspector/workbench.css'), 'utf8')
    const pdfPageBlock = workbenchCss.match(/\.orca-pdf-shell\s+\.orca-pdf-scroller\s+\.pdfViewer\s+\.page[\s\S]*?\{([\s\S]*?)\}/)
    assert.ok(pdfPageBlock, 'workbench.css must explicitly isolate .orca-pdf-shell .orca-pdf-scroller .pdfViewer .page')
    const body = pdfPageBlock[1]!
    assert.match(body, /max-width:\s*none/)
    assert.match(body, /padding:\s*0/)
    assert.match(body, /display:\s*block/)
    assert.match(body, /gap:\s*0/)

    const shellCss = readFileSync(resolve(webRoot, 'src/styles/shell.css'), 'utf8')
    assert.match(shellCss, /\.app\s*\{[^}]*minmax\(0,\s*1fr\)/)
    assert.match(shellCss, /\.app-compact\s*\{[^}]*minmax\(0,\s*1fr\)/)
  })
})
