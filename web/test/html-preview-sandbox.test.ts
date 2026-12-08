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
  assert.ok(runnerSrc.includes('localStorage') && runnerSrc.includes('sessionStorage'), 'runner must shim opaque-origin Web Storage')
  assert.ok(runnerSrc.includes('securitypolicyviolation'), 'runner must capture CSP violations')
  assert.doesNotMatch(runnerNoComments, /allow-same-origin/, 'runner code must never use allow-same-origin')

  assert.doesNotMatch(frameNoComments, /allow-same-origin/, 'SandboxedHtmlFrame must NEVER use allow-same-origin')
  assert.ok(frameSrc.includes('aa-html-sandbox:ping'), 'SandboxedHtmlFrame must actively ping runner onLoad')
  assert.ok(frameSrc.includes('aa-html-sandbox:diagnostic'), 'SandboxedHtmlFrame must forward diagnostics')
})
