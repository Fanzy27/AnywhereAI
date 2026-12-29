import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import {
  exitNativeFullscreen,
  getNativeFullscreenElement,
  hasHigherDialogAbove,
  hasOpenFloatingMenu,
  isNativeFullscreenSupported,
  requestNativeFullscreen,
} from '../src/lib/fullscreen.ts'

const here = dirname(fileURLToPath(import.meta.url))
const WEB_ROOT = resolve(here, '..')

test('fullscreen helpers: standard + webkit request/exit, policy rejection fallback, and dialog stacking order', async () => {
  // 1. Standard Fullscreen API
  let activeEl: Element | null = null
  const el = {
    requestFullscreen: async () => {
      activeEl = el as unknown as Element
    },
  } as unknown as Element
  const doc = {
    get fullscreenElement() { return activeEl },
    fullscreenEnabled: true,
    documentElement: el,
    exitFullscreen: async () => { activeEl = null },
  } as unknown as Document

  assert.equal(isNativeFullscreenSupported(el, doc), true)
  assert.equal(getNativeFullscreenElement(doc), null)
  assert.equal(await requestNativeFullscreen(el, doc), true)
  assert.equal(getNativeFullscreenElement(doc), el)
  assert.equal(await exitNativeFullscreen(doc), true)
  assert.equal(getNativeFullscreenElement(doc), null)
  // Exiting when not fullscreen is a safe no-op returning false
  assert.equal(await exitNativeFullscreen(doc), false)

  // 2. WebKit fallback (Safari)
  let webkitActive: Element | null = null
  const wkEl = {
    webkitRequestFullscreen: () => { webkitActive = wkEl as unknown as Element },
  } as unknown as Element
  const wkDoc = {
    get webkitFullscreenElement() { return webkitActive },
    webkitFullscreenEnabled: true,
    documentElement: wkEl,
    webkitExitFullscreen: () => { webkitActive = null },
  } as unknown as Document
  assert.equal(isNativeFullscreenSupported(wkEl, wkDoc), true)
  assert.equal(await requestNativeFullscreen(wkEl, wkDoc), true)
  assert.equal(getNativeFullscreenElement(wkDoc), wkEl)
  assert.equal(await exitNativeFullscreen(wkDoc), true)
  assert.equal(getNativeFullscreenElement(wkDoc), null)

  // 3. Denied / unsupported Fullscreen API degrades cleanly without throwing (CSS viewport fallback stays active)
  const blockedEl = {
    requestFullscreen: async () => { throw new Error('Permissions policy blocked fullscreen') },
  } as unknown as Element
  const blockedDoc = {
    fullscreenElement: null,
    fullscreenEnabled: true,
    documentElement: blockedEl,
    exitFullscreen: async () => { throw new Error('not active') },
  } as unknown as Document
  assert.equal(await requestNativeFullscreen(blockedEl, blockedDoc), false)

  const disabledDoc = {
    fullscreenElement: null,
    fullscreenEnabled: false,
    documentElement: el,
  } as unknown as Document
  assert.equal(isNativeFullscreenSupported(el, disabledDoc), false)
  assert.equal(await requestNativeFullscreen(el, disabledDoc), false)

  // Silent no-op fulfillment (fullscreenElement stays null) must report false instead of falsely claiming native ownership
  const silentNoopEl = {
    requestFullscreen: async () => {},
  } as unknown as Element
  const silentNoopDoc = {
    fullscreenElement: null,
    fullscreenEnabled: true,
    documentElement: silentNoopEl,
  } as unknown as Document
  assert.equal(await requestNativeFullscreen(silentNoopEl, silentNoopDoc), false)

  // 4. Dialog stacking & floating menu visibility checks for Escape safety
  const dlgA = { id: 'a' } as unknown as Element
  const dlgB = { id: 'b' } as unknown as Element
  const docNoDialogs = { querySelectorAll: () => [] } as unknown as Document
  const docOneDialog = { querySelectorAll: () => [dlgA] } as unknown as Document
  const docTwoDialogs = { querySelectorAll: () => [dlgA, dlgB] } as unknown as Document

  // Inspector (ownDialog = null): yields whenever ANY modal dialog is open above it
  assert.equal(hasHigherDialogAbove(null, docNoDialogs), false)
  assert.equal(hasHigherDialogAbove(null, docOneDialog), true)
  // Fullscreen Overlay (ownDialog = dlgA): intercepts Escape when topmost, yields when nested dialog dlgB is on top
  assert.equal(hasHigherDialogAbove(dlgA, docOneDialog), false)
  assert.equal(hasHigherDialogAbove(dlgA, docTwoDialogs), true)
  assert.equal(hasHigherDialogAbove(dlgB, docTwoDialogs), false)

  const visibleMenu = {
    hasAttribute: () => false,
    getAttribute: () => null,
    closest: () => null,
    getClientRects: () => [{ width: 120, height: 80 }],
  } as unknown as Element
  const hiddenMenu = {
    hasAttribute: (k: string) => k === 'hidden',
    getAttribute: () => null,
    closest: () => null,
    getClientRects: () => [],
  } as unknown as Element
  assert.equal(hasOpenFloatingMenu({ querySelectorAll: () => [] } as unknown as Document), false)
  assert.equal(hasOpenFloatingMenu({ querySelectorAll: () => [hiddenMenu] } as unknown as Document), false)
  assert.equal(hasOpenFloatingMenu({ querySelectorAll: () => [hiddenMenu, visibleMenu] } as unknown as Document), true)
})

test('HtmlViewer SSR render: removes redundant interactive/zoom/duplicate-fullscreen bar while preserving opaque sandbox iframe', async () => {
  const cacheRoot = join(WEB_ROOT, 'node_modules', '.cache')
  mkdirSync(cacheRoot, { recursive: true })
  const dir = mkdtempSync(join(cacheRoot, 'aa-html-viewer-test-'))
  try {
    const outFile = join(dir, 'bundle.mjs')
    await build({
      stdin: {
        contents: `
          import React from 'react'
          import { renderToStaticMarkup } from 'react-dom/server'
          import { HtmlViewer } from './src/features/inspector/viewers/HtmlViewer'
          export function renderViewer(html) {
            return renderToStaticMarkup(
              React.createElement(HtmlViewer, { filePath: '/demo/ui-upgrade.html', text: html })
            )
          }
        `,
        resolveDir: WEB_ROOT,
        loader: 'ts',
      },
      bundle: true,
      format: 'esm',
      platform: 'node',
      outfile: outFile,
      external: ['react', 'react-dom', 'react-dom/server', 'lucide-react'],
      plugins: [
        {
          name: 'ignore-css-and-stub-i18n',
          setup(b) {
            b.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: 'css-stub' }))
            b.onLoad({ filter: /.*/, namespace: 'css-stub' }, () => ({ contents: '', loader: 'js' }))
            b.onResolve({ filter: /\/lib\/i18n$/ }, (args) => ({ path: args.path, namespace: 'i18n-stub' }))
            b.onLoad({ filter: /.*/, namespace: 'i18n-stub' }, () => ({
              contents: 'export function useT() { return (k) => k }; export function useLang() { return "zh" }',
              loader: 'js',
            }))
          },
        },
      ],
    })

    const mod = await import(pathToFileURL(outFile).href)
    const markup: string = mod.renderViewer(
      '<!doctype html><html><body><h1>Demo</h1><script>window.__ok = true;</script></body></html>',
    )

    // Redundant bar, status pill, zoom group, and inner duplicate fullscreen button are completely gone
    assert.ok(!markup.includes('orca-html-bar'), 'must not render .orca-html-bar')
    assert.ok(!markup.includes('html-scripts-toggle'), 'must not render interactive toggle pill')
    assert.ok(!markup.includes('交互已启用'), 'must not render redundant "交互已启用" label')
    assert.ok(!markup.includes('html-zoom-'), 'must not render redundant zoom controls')
    assert.ok(!markup.includes('html-fullscreen-btn'), 'must not render duplicate inner fullscreen button')

    // Full-bleed sandboxed iframe remains strictly isolated (NEVER allow-same-origin)
    assert.ok(markup.includes('data-testid="orca-html-preview"'), 'keeps preview container testid')
    assert.ok(markup.includes('class="orca-html-stage"'), 'keeps full-bleed stage container')
    assert.ok(markup.includes('<iframe'), 'renders SandboxedHtmlFrame iframe')
    assert.ok(
      markup.includes('sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"'),
      'iframe keeps strict sandbox policy',
    )
    assert.ok(!markup.includes('allow-same-origin'), 'iframe MUST NEVER combine allow-same-origin')
    assert.ok(markup.includes('html-sandbox.html?sid='), 'iframe uses isolated /html-sandbox.html runner')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('all HTML preview surfaces wire top-right true fullscreen without redundant inner bars or Escape conflicts', () => {
  const inspectorSrc = readFileSync(resolve(WEB_ROOT, 'src/features/inspector/Inspector.tsx'), 'utf8')
  const inboxSrc = readFileSync(resolve(WEB_ROOT, 'src/pages/inbox/index.tsx'), 'utf8')
  const acceptanceSrc = readFileSync(resolve(WEB_ROOT, 'src/features/inspector/AcceptanceTab.tsx'), 'utf8')
  const quickPreviewSrc = readFileSync(resolve(WEB_ROOT, 'src/features/docs/DocQuickPreviewSheet.tsx'), 'utf8')
  const chatSrc = readFileSync(resolve(WEB_ROOT, 'src/pages/chat/index.tsx'), 'utf8')
  const phoneFilesSrc = readFileSync(resolve(WEB_ROOT, 'src/pages/chat/PhoneFilesDrawer.tsx'), 'utf8')
  const htmlDocSrc = readFileSync(resolve(WEB_ROOT, 'src/pages/docs/HtmlDocView.tsx'), 'utf8')
  const wbCss = readFileSync(resolve(WEB_ROOT, 'src/features/inspector/workbench.css'), 'utf8')
  const docsCss = readFileSync(resolve(WEB_ROOT, 'src/pages/docs/docs.css'), 'utf8')

  // Inspector enables viewport + native fullscreen in BOTH Inbox and Chat (and narrow drawer mode) while preserving inspectorSurface
  assert.ok(inspectorSrc.includes("const inspectorSurface: 'chat' | 'inbox' = fullscreenOverlay ? 'inbox' : 'chat'"))
  assert.ok(inspectorSrc.includes('const isViewportFullscreen = expanded && store.visible'))
  assert.ok(inspectorSrc.includes('useTrueFullscreen('))
  assert.ok(inspectorSrc.includes('onClick={inspectorFs.toggle}'))
  assert.ok(inspectorSrc.includes('onClick={inspectorFs.enter}'))

  // Inbox mobile file modal + HTML doc preview modal both use useTrueFullscreen & disable drag in fullscreen
  assert.ok(inboxSrc.includes('useTrueFullscreen('))
  assert.ok(inboxSrc.includes('draggable={!modalFileFullscreen}'))
  assert.ok(inboxSrc.includes('draggable={!previewDocFullscreen}'))
  assert.ok(inboxSrc.includes('data-testid="inbox-doc-preview-fullscreen"'))
  assert.ok(!inboxSrc.includes('extraActions='), 'Inbox previewDoc must move Docs button to Overlay headerActions instead of HtmlViewer')

  // Chat AcceptanceTab HTML doc preview modal uses useTrueFullscreen & moves Docs button to headerActions
  assert.ok(acceptanceSrc.includes('useTrueFullscreen('))
  assert.ok(acceptanceSrc.includes('draggable={!previewDocFullscreen}'))
  assert.ok(acceptanceSrc.includes('data-testid="acceptance-doc-preview-fullscreen"'))
  assert.ok(!acceptanceSrc.includes('extraActions='), 'AcceptanceTab previewDoc must not pass extraActions to HtmlViewer')

  // DocQuickPreviewSheet imports workbench.css and wires top-right HTML fullscreen
  assert.ok(quickPreviewSrc.includes("import '../inspector/workbench.css'"))
  assert.ok(quickPreviewSrc.includes('useTrueFullscreen('))
  assert.ok(quickPreviewSrc.includes('data-testid="dqp-html-fullscreen"'))

  // Chat narrow modal + PhoneFilesDrawer + Vault HtmlDocView all wire useTrueFullscreen
  assert.ok(chatSrc.includes('data-testid="chat-modal-preview-fullscreen"'))
  assert.ok(phoneFilesSrc.includes('data-testid="phone-files-fullscreen"'))
  assert.ok(htmlDocSrc.includes('useTrueFullscreen('))

  // CSS removes obsolete .orca-html-bar / .orca-html-zoom and covers Chat + Inbox + Overlay fullscreen cleanly
  assert.ok(!wbCss.includes('.orca-html-bar {'), 'workbench.css must remove obsolete .orca-html-bar rules')
  assert.ok(!wbCss.includes('.orca-html-zoom {'), 'workbench.css must remove obsolete .orca-html-zoom rules')
  assert.ok(wbCss.includes('body:has(.orca-preview-overlay.is-fullscreen) .topstrip'), 'must neutralize Electron topstrip drag region for portaled fullscreen overlays')
  assert.ok(wbCss.includes('.page.chat:not(.chat-phone) > .orca-sidebar.is-viewport-fullscreen'), 'must apply viewport fullscreen for Chat Inspector')
  assert.ok(docsCss.includes('.page-slot:has(.docs-html-stage.is-fullscreen)'), 'docs.css must reset page-slot containing block during fullscreen')
  assert.ok(docsCss.includes('.swipe-back-inline:has(.docs-html-stage.is-fullscreen)'), 'docs.css must neutralize mobile SwipeBackLayer will-change containing block during fullscreen')

  // Adversarial review regressions: layering (never trap overlays/toasts behind z-index 960), safe-area, touch drag lock, iframe trust/focus scoping, and breakpoint handoff
  const uiSrc = readFileSync(resolve(WEB_ROOT, 'src/ui/index.tsx'), 'utf8')
  const useInspSrc = readFileSync(resolve(WEB_ROOT, 'src/features/inspector/useInspector.ts'), 'utf8')
  const fsSrc = readFileSync(resolve(WEB_ROOT, 'src/lib/fullscreen.ts'), 'utf8')
  const frameSrc = readFileSync(resolve(WEB_ROOT, 'src/features/inspector/viewers/SandboxedHtmlFrame.tsx'), 'utf8')
  const runnerSrc = readFileSync(resolve(WEB_ROOT, 'public/html-sandbox.html'), 'utf8')
  const enWb = readFileSync(resolve(WEB_ROOT, 'src/i18n/en/workbench.ts'), 'utf8')
  const zhWb = readFileSync(resolve(WEB_ROOT, 'src/i18n/zh/workbench.ts'), 'utf8')

  assert.ok(!wbCss.includes('z-index: 960'), 'fullscreen surfaces must not sit at z-index 960 above Toasts (95) / ContextMenu (90)')
  assert.ok(!docsCss.includes('z-index: 960'), 'docs HTML fullscreen must not sit at z-index 960 above Toasts / overlays')
  assert.ok(wbCss.includes('body:has(.is-viewport-fullscreen, .docs-html-stage.is-fullscreen) > .scrim'), 'stacked overlays opened over fullscreen must promote cleanly above fullscreen')
  assert.ok(wbCss.includes('padding: 0 0 var(--safe-bottom, 0px) 0 !important'), 'mobile fullscreen sheet must preserve bottom safe-area inset')
  assert.ok(wbCss.includes('.ph-files-drawer-body:has(> .aa-files-shell)'), 'PhoneFilesDrawer must stretch FilesTab flex height in non-fullscreen mode')

  assert.ok(uiSrc.includes('const canDragSheet = shown && useSheet && draggable'), 'Overlay must disable mobile sheet swipe-down drag when draggable={false}')
  assert.ok(useInspSrc.includes('promotedFromDrawerRef'), 'useInspector must preserve fullscreen state when native fullscreen widens a <1100px drawer across the wide breakpoint')
  assert.ok(!useInspSrc.includes('and (max-width: ${INSPECTOR_MIN_WIDTH - 1}px)'), 'useDrawerCapable must not split the 1100px breakpoint across two media queries (prevents torn wide=false && drawerCapable=false wipe)')
  assert.ok(inboxSrc.includes('if (desktop && !modalFileFullscreenRef.current)'), 'Inbox modal preview must not close when native fullscreen widens across desktop breakpoint')
  assert.ok(inboxSrc.includes('const modalActiveFile = modalFileOpen && inspector.activePath'), 'Inbox modalActiveFile must not flicker-unmount during native fullscreen exit resize')
  assert.ok(chatSrc.includes('if (!modalFileFullscreenRef.current) setModalFileOpenState(false)'), 'Chat modal preview must not close when native fullscreen widens across sidebar breakpoint')
  assert.ok(chatSrc.includes('const modalActiveFile = modalFileOpen && inspector.activePath'), 'Chat modalActiveFile must not flicker-unmount during native fullscreen exit resize')
  assert.ok(chatSrc.includes('inspector.drawerMode && inspector.visible && !inspector.expanded && !phone'), 'Chat must hide drawer scrim while Inspector is fullscreen')
  assert.ok(phoneFilesSrc.includes('useActivePage()') && phoneFilesSrc.includes('enabled: activePage'), 'PhoneFilesDrawer must bind useTrueFullscreen to activePage')

  assert.ok(runnerSrc.includes('!ev.isTrusted'), 'html-sandbox.html must ignore synthetic JS Escape events')
  assert.ok(frameSrc.includes('document.activeElement === frame'), 'SandboxedHtmlFrame must only honor Escape from the currently focused visible iframe')
  assert.ok(fsSrc.includes('.cx-terminal-search, .xterm'), 'useTrueFullscreen must yield Escape to integrated xterm terminals')
  assert.ok(fsSrc.includes('hasOpenFloatingMenu()'), 'useTrueFullscreen must yield Escape to open floating menus')
  assert.ok(fsSrc.includes('fullscreenerror') && fsSrc.includes('webkitfullscreenerror'), 'useTrueFullscreen must handle fullscreen errors without desync')

  assert.ok(!enWb.includes('wb.preview.zoomReset') && !zhWb.includes('wb.preview.zoomReset'), 'dead HTML zoom i18n keys must be cleaned up')
  assert.ok(!enWb.includes('wb.panel.restore') && !zhWb.includes('wb.panel.restore'), 'dead panel restore i18n key must be cleaned up')
})
