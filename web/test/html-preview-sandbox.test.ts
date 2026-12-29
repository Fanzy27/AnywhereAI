import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  findHtmlExternalResourceRefs,
  findHtmlInlineModuleImports,
  findHtmlLocalScriptRefs,
  findHtmlLocalStyleRefs,
  findJsRelativeImports,
  hardenHtmlForSandbox,
  inlineHtmlImgDataUrls,
  inlineHtmlLocalAssets,
  rebaseCssRelativeUrls,
  rewriteHtmlExternalLinks,
  rewriteJsRelativeImports,
} from '../src/pages/docs/docMedia.ts'

const WEB_ROOT = resolve(new URL('..', import.meta.url).pathname)

test('docMedia: rewriteHtmlExternalLinks & hardenHtmlForSandbox never corrupt <script> string literals', () => {
  const html = `<!doctype html>
<html>
<head><title>Prototype</title></head>
<body>
  <a href="https://docs.example.com/guide">External</a>
  <div id="app"></div>
  <script>
    const tpl = "<a href='https://example.com/item'>Item</a><img src='thumb.png'><base href='/x'>";
    document.getElementById('app').innerHTML = tpl;
  </script>
</body>
</html>`

  const rewritten = rewriteHtmlExternalLinks(html)
  assert.match(rewritten, /<a href="https:\/\/docs\.example\.com\/guide" target="_blank" rel="noopener noreferrer">/)
  // Script string literal MUST stay completely untouched (no unescaped double quotes injected!)
  assert.ok(
    rewritten.includes(`const tpl = "<a href='https://example.com/item'>Item</a><img src='thumb.png'><base href='/x'>";`),
    'rewriteHtmlExternalLinks must not touch <a href> inside <script>',
  )

  const hardened = hardenHtmlForSandbox(html, new Map([['thumb.png', 'data:image/png;base64,iVBORw0KGgo=']]))
  assert.ok(
    hardened.includes(`const tpl = "<a href='https://example.com/item'>Item</a><img src='thumb.png'><base href='/x'>";`),
    'hardenHtmlForSandbox must not mutate <img src> or <base> inside <script>',
  )
  assert.match(hardened, /http-equiv="Content-Security-Policy"/)
})

test('docMedia: discovers and inlines multi-file local stylesheets, scripts, and ES module graphs', () => {
  const html = `<!doctype html>
<html>
<head>
  <link rel="stylesheet" href="./styles/main.css" />
  <link rel="stylesheet" href="https://cdn.example.com/reset.css" />
  <script src="https://unpkg.com/react@18/umd/react.production.min.js"></script>
</head>
<body>
  <div id="root"></div>
  <script src="./legacy.js" defer></script>
  <script type="module" src="./app.js"></script>
  <script type="module">
    import { init } from './boot.js';
    init();
  </script>
</body>
</html>`

  assert.deepEqual(findHtmlLocalStyleRefs(html), ['./styles/main.css'])
  assert.deepEqual(findHtmlLocalScriptRefs(html), [
    { raw: './legacy.js', isModule: false },
    { raw: './app.js', isModule: true },
  ])
  assert.deepEqual(findHtmlExternalResourceRefs(html), [
    'https://cdn.example.com/reset.css',
    'https://unpkg.com/react@18/umd/react.production.min.js',
  ])
  assert.deepEqual(findHtmlInlineModuleImports(html), ['./boot.js'])

  const moduleSrc = `// https://example.com/docs comment
import { Panel } from './components/panel.js';
export { helper } from "../shared/helper.js";
const lazy = () => import('./lazy.js');
`
  assert.deepEqual(findJsRelativeImports(moduleSrc), [
    './components/panel.js',
    '../shared/helper.js',
    './lazy.js',
  ])
  const rewrittenMod = rewriteJsRelativeImports(moduleSrc, (spec) => `@aa-local/${spec.replace(/^\.\.?\//, '')}`)
  assert.ok(rewrittenMod.includes(`from '@aa-local/components/panel.js'`))
  assert.ok(rewrittenMod.includes(`from "@aa-local/shared/helper.js"`))
  assert.ok(rewrittenMod.includes(`import('@aa-local/lazy.js')`))

  const rebasedCss = rebaseCssRelativeUrls(
    `body { background: url("./bg.png"); } .a { background: url("https://cdn.example.com/x.png"); }`,
    (raw) => `/proto/styles/${raw.replace(/^\.\//, '')}`,
  )
  assert.ok(rebasedCss.includes(`url("/proto/styles/bg.png")`))
  assert.ok(rebasedCss.includes(`url("https://cdn.example.com/x.png")`))

  const bundled = inlineHtmlLocalAssets(html, {
    styles: new Map([['./styles/main.css', 'body { color: #111; } /* </style> */']]),
    scripts: new Map([
      ['./legacy.js', 'window.__legacy = "</script>";'],
      ['./app.js', `import { Panel } from '@aa-local/proto/panel.js'; window.__ok = Panel;`],
    ]),
    moduleMap: new Map([
      ['@aa-local/proto/panel.js', 'export const Panel = "PANEL_OK";'],
      ['@aa-local/proto/boot.js', 'export function init(){ window.__boot = true; }'],
    ]),
    rewriteInlineModule: (spec) => (spec === './boot.js' ? '@aa-local/proto/boot.js' : undefined),
  })

  assert.ok(bundled.includes('data-aa-inlined-href="./styles/main.css"'))
  assert.ok(bundled.includes('<\\/style>'), 'escaped </style inside inlined CSS')
  assert.ok(bundled.includes('data-aa-inlined-src="./legacy.js"'))
  assert.ok(bundled.includes('<\\/script>'), 'escaped </script inside inlined JS')
  assert.ok(bundled.includes('data-aa-local-importmap'), 'injects local blob importmap loader')
  assert.ok(bundled.includes(`import { init } from '@aa-local/proto/boot.js'`))
})

test('docMedia: inlineHtmlImgDataUrls still replaces real <img> and style attrs while skipping <script>', () => {
  const html = `<html><body><img src="./pic.png"><script>const x = "<img src='./pic.png'>";</script></body></html>`
  const out = inlineHtmlImgDataUrls(html, new Map([['./pic.png', 'data:image/png;base64,AAAA']]))
  assert.ok(out.includes('<img src="data:image/png;base64,AAAA">'))
  assert.ok(out.includes(`const x = "<img src='./pic.png'>";`))
})

test('html-sandbox.html & SandboxedHtmlFrame: resilient ping handshake, opaque-origin shims, diagnostics, and strict no allow-same-origin', () => {
  const runnerSrc = readFileSync(resolve(WEB_ROOT, 'public/html-sandbox.html'), 'utf8')
  const runnerNoComments = runnerSrc.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '')
  const frameSrc = readFileSync(resolve(WEB_ROOT, 'src/features/inspector/viewers/SandboxedHtmlFrame.tsx'), 'utf8')
  const frameNoComments = frameSrc.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '')

  assert.ok(runnerSrc.includes('aa-html-sandbox:ping'), 'runner must answer ping handshake')
  assert.ok(runnerSrc.includes('aa-html-sandbox:diagnostic'), 'runner must report diagnostics')
  assert.ok(runnerSrc.includes('aa-html-sandbox:escape'), 'runner must forward unhandled Escape to parent for CSS-fallback fullscreen exit')
  assert.ok(runnerSrc.includes('localStorage') && runnerSrc.includes('sessionStorage'), 'runner must shim opaque-origin Web Storage')
  assert.ok(runnerSrc.includes('securitypolicyviolation'), 'runner must capture CSP violations')
  assert.doesNotMatch(runnerNoComments, /allow-same-origin/, 'runner code must never use allow-same-origin')

  assert.doesNotMatch(frameNoComments, /allow-same-origin/, 'SandboxedHtmlFrame must NEVER use allow-same-origin')
  assert.ok(frameSrc.includes('aa-html-sandbox:ping'), 'SandboxedHtmlFrame must actively ping runner onLoad')
  assert.ok(frameSrc.includes('aa-html-sandbox:ack'), 'SandboxedHtmlFrame must accept immediate ack before synchronous document.write')
  assert.ok(frameSrc.includes('aa-html-sandbox:diagnostic'), 'SandboxedHtmlFrame must forward diagnostics')
  assert.ok(frameSrc.includes('aa-html-sandbox:escape'), 'SandboxedHtmlFrame must bridge sandboxed Escape to fullscreen controller')
  assert.ok(runnerSrc.includes('installPostRenderBridge'), 'runner must reinstall post-render bridge handling ping after document.open()')
  assert.ok(runnerSrc.includes('aa-html-sandbox:ack'), 'runner must send immediate ack before document.write')
})

test('html-sandbox.html: large offline HTML with literal HTML closing tags inside JS strings preserves CSP/charset meta order and valid JS', () => {
  const runnerSrc = readFileSync(resolve(WEB_ROOT, 'public/html-sandbox.html'), 'utf8')
  const findFnMatch = runnerSrc.match(/function findFirstTagOutsideSkipped[\s\S]*?\n  \}/)
  const advFnMatch = runnerSrc.match(/function advancePastLeadingHeadMeta[\s\S]*?\n  \}/)
  const injFnMatch = runnerSrc.match(/function injectBootstrapShim[\s\S]*?\n  \}/)
  assert.ok(findFnMatch && advFnMatch && injFnMatch, 'runner helper functions must exist')

  const injectBootstrapShim = new Function(
    'html',
    'shim',
    `${findFnMatch[0]}\n${advFnMatch[0]}\n${injFnMatch[0]}\nreturn injectBootstrapShim(html, shim);`,
  ) as (html: string, shim: string) => string

  // Build a ~180KB self-contained offline HTML containing literal `<head>`, `</head>`, `</body>`, `<\/script>` inside JS strings.
  const bigPadding = 'const pad = ' + JSON.stringify('x'.repeat(175_000)) + ';'
  const rawHtml = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Large Self-Contained Demo</title>
  <style>body { font-family: system-ui; }</style>
</head>
<body>
  <header>AA 设置界面 v2</header>
  <main id="app"></main>
  <script>
    ${bigPadding}
    const sampleTpl = "<head><title>fake</title></head><body><div>hi</div></body><\\/script>";
    document.getElementById('app').textContent = sampleTpl.length > 0 ? 'OK' : 'FAIL';
  </script>
</body>
</html>`

  const hardened = hardenHtmlForSandbox(rawHtml)
  const shim = '<script data-aa-sandbox-shim>(function(){window.__SHIM_OK=true;})();</script>'
  const prepared = injectBootstrapShim(hardened, shim)

  const doctypeIdx = prepared.indexOf('<!doctype html>')
  const cspIdx = prepared.indexOf('http-equiv="Content-Security-Policy"')
  const charsetIdx = prepared.indexOf('charset="UTF-8"')
  const shimIdx = prepared.indexOf('data-aa-sandbox-shim')
  const authorScriptIdx = prepared.indexOf('const sampleTpl =')

  assert.equal(doctypeIdx, 0, 'doctype must stay at index 0 (no Quirks Mode)')
  assert.ok(cspIdx > 0 && charsetIdx > 0 && shimIdx > 0 && authorScriptIdx > 0)
  assert.ok(cspIdx < shimIdx, 'CSP meta must stay ahead of bootstrap shim')
  assert.ok(charsetIdx < shimIdx, 'charset meta must stay ahead of bootstrap shim')
  assert.ok(shimIdx < authorScriptIdx, 'bootstrap shim must run before author scripts')
  assert.ok(
    prepared.includes('const sampleTpl = "<head><title>fake</title></head><body><div>hi</div></body><\\/script>";'),
    'JS string containing literal HTML tags must remain completely untouched',
  )

  // Verify the author script still parses cleanly as valid JS
  const lastScriptOpen = prepared.lastIndexOf('<script>')
  const lastScriptClose = prepared.lastIndexOf('</script>')
  const extractedJs = prepared.slice(lastScriptOpen + '<script>'.length, lastScriptClose)
  assert.doesNotThrow(() => new Function(extractedJs))

  // Also test HTML without <head> preserves <!doctype html> at index 0
  const noHead = '<!doctype html><div id="x">hello</div><script>window.ok=1;</script>'
  const preparedNoHead = injectBootstrapShim(noHead, shim)
  assert.ok(preparedNoHead.startsWith('<!doctype html>'), 'doctype must remain first even without <head>')
})

test('SandboxedHtmlFrame & HtmlViewer: root-anchored runner URL, post-render ping response, and non-contradictory fallback state', async () => {
  const { resolveHtmlSandboxRunnerUrl } = await import('../src/kernel/docMedia.ts')
  assert.equal(
    resolveHtmlSandboxRunnerUrl('sb_1', { baseUrl: './', locationHref: 'http://127.0.0.1:18820/nested/route/#/chat' }),
    '/html-sandbox.html?sid=sb_1',
    'HTTP(S) runner URL must anchor to origin root even from nested paths',
  )
  assert.equal(
    resolveHtmlSandboxRunnerUrl('sb_2', { baseUrl: './', locationHref: 'file:///Applications/AnywhereAI/index.html' }),
    './html-sandbox.html?sid=sb_2',
    'file:// runner URL stays relative',
  )

  const htmlViewerSrc = readFileSync(resolve(WEB_ROOT, 'src/features/inspector/viewers/HtmlViewer.tsx'), 'utf8')
  assert.ok(htmlViewerSrc.includes('isRunnerFallback'), 'HtmlViewer must track runnerFallback state')
  assert.ok(htmlViewerSrc.includes("data-runner-state={isRunnerFallback ? 'fallback' : 'active'}"), 'HtmlViewer must expose honest runner state attribute')
  assert.ok(htmlViewerSrc.includes('html-runner-retry'), 'HtmlViewer must provide an explicit Retry button on fallback')
  assert.ok(!htmlViewerSrc.includes('orca-html-bar'), 'HtmlViewer must not render redundant interactive/zoom/duplicate-fullscreen bar')
  assert.ok(!htmlViewerSrc.includes('html-scripts-toggle'), 'HtmlViewer must not render redundant interactive toggle pill')
  assert.ok(!htmlViewerSrc.includes('html-zoom-reset'), 'HtmlViewer must not render redundant zoom controls')
  assert.ok(!htmlViewerSrc.includes('html-fullscreen-btn'), 'HtmlViewer must not render duplicate inner fullscreen button')

  // P2-2: Vault HtmlDocView must stay aligned with HtmlViewer (onDiagnostic / isRunnerFallback / retryNonce)
  const htmlDocViewSrc = readFileSync(resolve(WEB_ROOT, 'src/pages/docs/HtmlDocView.tsx'), 'utf8')
  assert.ok(htmlDocViewSrc.includes('isRunnerFallback'), 'HtmlDocView must track runnerFallback')
  assert.ok(htmlDocViewSrc.includes('retryNonce={retryNonce}'), 'HtmlDocView must pass retryNonce to SandboxedHtmlFrame')
  assert.ok(htmlDocViewSrc.includes('onDiagnostic={setDiag}'), 'HtmlDocView must wire onDiagnostic on SandboxedHtmlFrame')
  assert.ok(htmlDocViewSrc.includes('docs-html-runner-retry'), 'HtmlDocView must expose retry action on runner fallback')
})

test('docMedia (P1-5): findHtmlLocalImgRefs, inlineHtmlImgDataUrls <style>, and findHtmlExternalResourceRefs never touch <script> or comment literals', async () => {
  const {
    findHtmlLocalImgRefs,
    inlineHtmlImgDataUrls,
    findHtmlExternalResourceRefs,
  } = await import('../src/kernel/docMedia.ts')

  const dataPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const html = `<!doctype html>
<html>
<head>
  <style>.real-hero { background: url(real.png); }</style>
  <!-- <img src="comment-only.png"><style>.c{background:url(comment-css.png)}</style><link rel="stylesheet" href="https://cdn.comment.example/x.css"> -->
  <link rel="stylesheet" href="https://cdn.real.example/theme.css">
</head>
<body>
  <img src="real.png" />
  <template><img src="tpl-only.png" /><style>.t{background:url(tpl-css.png)}</style></template>
  <script>
    const snippet = "<style>.fake{background:url(real.png);color:url(script-only.png)}</style>";
    const tag = "<img src=\\"script-img.png\\" /><link rel=\\"stylesheet\\" href=\\"https://cdn.script.example/fake.css\\">";
    window.__check = snippet.length + tag.length;
  </script>
  <script src="https://cdn.real.example/lib.js"></script>
</body>
</html>`

  const localRefs = findHtmlLocalImgRefs(html)
  assert.deepEqual(localRefs, ['real.png'], 'only real <img>/<style> local refs should be collected (never comment/template/script literals)')

  const inlined = inlineHtmlImgDataUrls(html, new Map([['real.png', dataPng], ['script-only.png', dataPng]]))
  assert.ok(inlined.includes(`.real-hero { background: url("${dataPng}"); }`), 'real <style> url() must be inlined')
  assert.ok(inlined.includes(`<img src="${dataPng}" />`), 'real <img> src must be inlined')
  assert.ok(
    inlined.includes('const snippet = "<style>.fake{background:url(real.png);color:url(script-only.png)}</style>";'),
    '<script> string containing <style>url(...)</style> must stay byte-identical (no bare double quotes injected)',
  )

  // Verify the inline script still parses cleanly as valid JS
  const scriptStart = inlined.indexOf('<script>\n')
  const scriptEnd = inlined.indexOf('</script>', scriptStart)
  const jsBody = inlined.slice(scriptStart + '<script>\n'.length, scriptEnd)
  assert.doesNotThrow(() => new Function(jsBody), 'inline <script> must remain syntactically valid JS after image inlining')

  const externalRefs = findHtmlExternalResourceRefs(html)
  assert.deepEqual(
    externalRefs.sort(),
    ['https://cdn.real.example/lib.js', 'https://cdn.real.example/theme.css'],
    'external ref scan must skip <link> literals inside <script> and comments',
  )
})
