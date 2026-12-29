/**
 * Unit & regression tests for the minimalist single-line Inspector file preview header:
 *  - Path breadcrumb segmentation, rooted relative trails, Windows paths, and narrow ellipsis collapsing
 *  - Cross-platform OS reveal labels (`在“访达”中显示` / `在资源管理器中显示` / `在文件管理器中显示`)
 *  - Minimalist 3-icon right action cluster (`⋮` More menu, `↻` Refresh, `☰` Directory tree toggle)
 *  - Zero capability loss (copy path, download, search, OS reveal, source toggle, copy content, fullscreen, tab ops)
 *  - Preserved true-fullscreen wiring and Escape / outside-click safety
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import zhWorkbench from '../src/i18n/zh/workbench.ts'
import enWorkbench from '../src/i18n/en/workbench.ts'
import { buildFileBreadcrumbs, resolvePreviewSearchMode, showRevealLabelKeyForOs } from '../src/features/inspector/fileBreadcrumb.ts'
import { hasOpenPreviewFindBar } from '../src/lib/fullscreen.ts'

const here = dirname(fileURLToPath(import.meta.url))
const WEB_ROOT = resolve(here, '..')

test('buildFileBreadcrumbs: builds rooted clickable ancestor trails and collapses deep paths cleanly', () => {
  // 1. Rooted POSIX trail matching screenshot: ideas › hica_v2 › hica_paper › acl_latex.pdf
  const rooted = buildFileBreadcrumbs('/Users/alice/ideas/hica_v2/hica_paper/acl_latex.pdf', {
    rootPath: '/Users/alice/ideas',
    maxAncestors: 3,
  })
  assert.equal(rooted.fileName, 'acl_latex.pdf')
  assert.deepEqual(
    rooted.ancestors.map((a) => ({ label: a.label, path: a.path, clickable: a.clickable })),
    [
      { label: 'ideas', path: '/Users/alice/ideas', clickable: true },
      { label: 'hica_v2', path: '/Users/alice/ideas/hica_v2', clickable: true },
      { label: 'hica_paper', path: '/Users/alice/ideas/hica_v2/hica_paper', clickable: true },
    ],
  )

  // 2. Deep rooted path collapses middle folders into clickable ellipsis
  const deepRooted = buildFileBreadcrumbs('/Users/alice/ideas/a/b/c/d/acl_latex.pdf', {
    rootPath: '/Users/alice/ideas',
    maxAncestors: 3,
  })
  assert.deepEqual(
    deepRooted.ancestors.map((a) => a.label),
    ['ideas', '…', 'c', 'd'],
  )
  assert.equal(deepRooted.ancestors[1]?.isEllipsis, true)
  assert.equal(deepRooted.ancestors[1]?.path, '/Users/alice/ideas/a/b')

  // 2b. Ultra-narrow maxAncestors=1 collapses to […, leafDir]
  const ultraNarrow = buildFileBreadcrumbs('/Users/alice/ideas/a/b/c/acl_latex.pdf', {
    rootPath: '/Users/alice/ideas',
    maxAncestors: 1,
  })
  assert.deepEqual(ultraNarrow.ancestors.map((a) => a.label), ['…', 'c'])
  assert.equal(ultraNarrow.ancestors[0]?.path, '/Users/alice/ideas/a/b')
  assert.equal(ultraNarrow.ancestors[1]?.path, '/Users/alice/ideas/a/b/c')

  // 3. Narrow compact mode (maxAncestors: 2) on deep unrooted POSIX path
  const compactUnrooted = buildFileBreadcrumbs('/Users/alice/data/AnywhereAI/preview-demo/settings-v2-demo/index.html', {
    maxAncestors: 2,
  })
  assert.equal(compactUnrooted.fileName, 'index.html')
  assert.deepEqual(compactUnrooted.ancestors.map((a) => a.label), ['…', 'preview-demo', 'settings-v2-demo'])
  assert.equal(compactUnrooted.ancestors[0]?.isEllipsis, true)
  assert.equal(compactUnrooted.ancestors[0]?.path, '/Users/alice/data/AnywhereAI')
  assert.equal(compactUnrooted.ancestors[2]?.path, '/Users/alice/data/AnywhereAI/preview-demo/settings-v2-demo')

  // 4. Windows paths preserve consistent backslash separators (zero mixed `/` + `\`) and case-insensitive root matching
  const win = buildFileBreadcrumbs('C:\\Users\\Alice\\Ideas\\hica_v2\\acl_latex.pdf', {
    rootPath: 'c:/users/alice/ideas',
    maxAncestors: 3,
  })
  assert.equal(win.fileName, 'acl_latex.pdf')
  assert.deepEqual(win.ancestors.map((a) => a.label), ['Ideas', 'hica_v2'])
  assert.equal(win.ancestors[0]?.path, 'C:\\Users\\Alice\\Ideas')
  assert.equal(win.ancestors[1]?.path, 'C:\\Users\\Alice\\Ideas\\hica_v2')

  // 4b. Windows drive root (`C:\` and `C:/`) and files directly at root (`/`, `C:\`, `~`)
  const winDriveRoot = buildFileBreadcrumbs('C:\\My Docs\\report (final) #1.pdf', {
    rootPath: 'C:/',
    maxAncestors: 3,
  })
  assert.equal(winDriveRoot.fileName, 'report (final) #1.pdf')
  assert.deepEqual(winDriveRoot.ancestors.map((a) => ({ label: a.label, path: a.path })), [
    { label: 'C:\\', path: 'C:\\' },
    { label: 'My Docs', path: 'C:\\My Docs' },
  ])

  const directPosixRoot = buildFileBreadcrumbs('/acl_latex.pdf')
  assert.deepEqual(directPosixRoot.ancestors.map((a) => ({ label: a.label, path: a.path, clickable: a.clickable })), [
    { label: '/', path: '/', clickable: true },
  ])
  const directWinRoot = buildFileBreadcrumbs('C:\\acl_latex.pdf')
  assert.deepEqual(directWinRoot.ancestors.map((a) => ({ label: a.label, path: a.path, clickable: a.clickable })), [
    { label: 'C:\\', path: 'C:\\', clickable: true },
  ])
  const directHomeRoot = buildFileBreadcrumbs('~/acl_latex.pdf')
  assert.deepEqual(directHomeRoot.ancestors.map((a) => ({ label: a.label, path: a.path, clickable: a.clickable })), [
    { label: '~', path: '~', clickable: true },
  ])

  // 5. Tilde paths resolve clickable parent directories
  const tilde = buildFileBreadcrumbs('~/ideas/hica_v2/acl_latex.pdf', { maxAncestors: 3 })
  assert.deepEqual(tilde.ancestors.map((a) => a.path), ['~/ideas', '~/ideas/hica_v2'])
  assert.equal(tilde.ancestors[0]?.clickable, true)

  // 6. Traversal `..` segments normalize before root matching (never emit clickable `..` escape under root)
  const escaped = buildFileBreadcrumbs('/Users/alice/ideas/../secret/key.txt', {
    rootPath: '/Users/alice/ideas',
    maxAncestors: 3,
  })
  assert.equal(escaped.fileName, 'key.txt')
  assert.equal(escaped.ancestors.some((a) => a.label === '..' || a.path.includes('..')), false)
  assert.deepEqual(escaped.ancestors.map((a) => a.label), ['Users', 'alice', 'secret'])
  assert.equal(escaped.ancestors[2]?.path, '/Users/alice/secret')

  // 6b. Dot segments `.` collapse cleanly under rootPath
  const dotted = buildFileBreadcrumbs('/Users/alice/ideas/./hica_v2/./acl_latex.pdf', {
    rootPath: '/Users/alice/ideas',
    maxAncestors: 3,
  })
  assert.deepEqual(dotted.ancestors.map((a) => a.label), ['ideas', 'hica_v2'])

  // 6c. UNC paths (`//server/share/...` and `\\server\share\...`) fail closed (non-clickable, never turned into local `/`)
  const uncPosix = buildFileBreadcrumbs('//evil-server/share/docs/file.pdf')
  assert.equal(uncPosix.fileName, 'file.pdf')
  assert.equal(uncPosix.ancestors.every((a) => !a.clickable && a.path === ''), true)
  const uncWin = buildFileBreadcrumbs('\\\\evil-server\\share\\docs\\file.pdf')
  assert.equal(uncWin.fileName, 'file.pdf')
  assert.equal(uncWin.ancestors.every((a) => !a.clickable && a.path === ''), true)

  // 6d. Clean relative paths resolve against concrete rootPath when not attachment-only; leading `..` stays non-clickable
  const relRooted = buildFileBreadcrumbs('hica_v2/hica_paper/acl_latex.pdf', { rootPath: '/Users/alice/ideas' })
  assert.deepEqual(relRooted.ancestors.map((a) => ({ label: a.label, path: a.path, clickable: a.clickable })), [
    { label: 'ideas', path: '/Users/alice/ideas', clickable: true },
    { label: 'hica_v2', path: '/Users/alice/ideas/hica_v2', clickable: true },
    { label: 'hica_paper', path: '/Users/alice/ideas/hica_v2/hica_paper', clickable: true },
  ])
  const relEscape = buildFileBreadcrumbs('../outside/secret.txt', { rootPath: '/Users/alice/ideas' })
  assert.equal(relEscape.ancestors.every((a) => !a.clickable), true)

  // 7. Attachment-only files mark ancestors non-clickable even when rootPath is provided
  const att = buildFileBreadcrumbs('exports/acl_latex.pdf', { rootPath: '/Users/alice/ideas', attachmentOnly: true })
  assert.equal(att.fileName, 'acl_latex.pdf')
  assert.equal(att.ancestors[0]?.clickable, false)
})

test('resolvePreviewSearchMode: routes searchable types cleanly and disables non-text / unloaded / oversized files', () => {
  // PDF with loaded bytes or range -> pdf; unloaded / tooLarge -> none
  assert.equal(resolvePreviewSearchMode({ kind: 'pdf', viewMode: 'preview', canToggleSource: false, hasText: false, hasPdfContent: true }), 'pdf')
  assert.equal(resolvePreviewSearchMode({ kind: 'pdf', viewMode: 'preview', canToggleSource: false, hasText: false, hasPdfContent: false }), 'none')
  assert.equal(resolvePreviewSearchMode({ kind: 'pdf', viewMode: 'preview', canToggleSource: false, hasText: false, hasPdfContent: true, tooLarge: true }), 'none')

  // CSV -> csv in preview mode, text in source mode
  assert.equal(resolvePreviewSearchMode({ kind: 'csv', viewMode: 'preview', canToggleSource: true, hasText: true, hasPdfContent: false }), 'csv')
  assert.equal(resolvePreviewSearchMode({ kind: 'csv', viewMode: 'source', canToggleSource: true, hasText: true, hasPdfContent: false }), 'text')

  // Code / Text -> text (disabled when empty or binary-sniffed)
  assert.equal(resolvePreviewSearchMode({ kind: 'code', viewMode: 'preview', canToggleSource: false, hasText: true, hasPdfContent: false }), 'text')
  assert.equal(resolvePreviewSearchMode({ kind: 'text', viewMode: 'preview', canToggleSource: false, hasText: false, hasPdfContent: false }), 'none')
  assert.equal(resolvePreviewSearchMode({ kind: 'text', viewMode: 'preview', canToggleSource: false, hasText: true, hasPdfContent: false, binaryText: true }), 'none')

  // Dual-mode rich formats (Markdown, JSON, HTML, IPYNB, Mermaid, SVG) -> switch to source so line highlights work, or direct text if already in source
  for (const kind of ['markdown', 'json', 'html', 'ipynb', 'mermaid', 'svg'] as const) {
    assert.equal(resolvePreviewSearchMode({ kind, viewMode: 'preview', canToggleSource: true, hasText: true, hasPdfContent: false }), 'text-via-source')
    assert.equal(resolvePreviewSearchMode({ kind, viewMode: 'source', canToggleSource: true, hasText: true, hasPdfContent: false }), 'text')
  }

  // Non-text binary / media formats -> disabled (`none`)
  for (const kind of ['image', 'audio', 'video', 'binary'] as const) {
    assert.equal(resolvePreviewSearchMode({ kind, viewMode: 'preview', canToggleSource: false, hasText: false, hasPdfContent: false }), 'none')
  }
})

test('hasOpenPreviewFindBar: yields fullscreen Escape when inline text or PDF find bar is visible', () => {
  const visible = {
    hasAttribute: () => false,
    getAttribute: () => null,
    closest: () => null,
    getClientRects: () => [{ width: 220, height: 32 }],
  } as unknown as Element
  const hidden = {
    hasAttribute: (k: string) => k === 'hidden',
    getAttribute: () => null,
    closest: () => null,
    getClientRects: () => [],
  } as unknown as Element

  assert.equal(hasOpenPreviewFindBar({ querySelectorAll: () => [] } as unknown as Document), false)
  assert.equal(hasOpenPreviewFindBar({ querySelectorAll: () => [hidden] } as unknown as Document), false)
  assert.equal(hasOpenPreviewFindBar({ querySelectorAll: () => [hidden, visible] } as unknown as Document), true)
})

test('showRevealLabelKeyForOs: provides symmetric screenshot-aligned zh/en labels across macOS, Windows, and Linux', () => {
  const macKey = showRevealLabelKeyForOs('darwin')
  const winKey = showRevealLabelKeyForOs('win32')
  const linKey = showRevealLabelKeyForOs('linux')

  assert.equal(zhWorkbench[macKey], '在“访达”中显示')
  assert.equal(enWorkbench[macKey], 'Show in Finder')
  assert.equal(zhWorkbench[winKey], '在资源管理器中显示')
  assert.equal(enWorkbench[winKey], 'Show in File Explorer')
  assert.equal(zhWorkbench[linKey], '在文件管理器中显示')
  assert.equal(enWorkbench[linKey], 'Show in File Manager')
  assert.ok(zhWorkbench['wb.preview.searchUnavailable'])
  assert.ok(enWorkbench['wb.preview.searchUnavailable'])
})

test('FilesTab SSR & wiring: minimalist single-line breadcrumb + 3-icon preview bar with zero capability loss', async () => {
  const cacheRoot = join(WEB_ROOT, 'node_modules', '.cache')
  mkdirSync(cacheRoot, { recursive: true })
  const dir = mkdtempSync(join(cacheRoot, 'aa-files-bar-test-'))
  try {
    const outFile = join(dir, 'bundle.mjs')
    await build({
      stdin: {
        contents: `
          import React from 'react'
          import { renderToStaticMarkup } from 'react-dom/server'
          import { FilesTab } from './src/features/inspector/FilesTab'
          export function renderPreviewBar(opts) {
            const file = {
              path: '/Users/alice/ideas/hica_v2/hica_paper/acl_latex.pdf',
              text: '',
              eof: true,
              at: 1,
              source: 'browser',
              mimeType: 'application/pdf',
              byteSize: 204800,
            }
            const store = {
              visible: true,
              tab: 'files',
              expanded: false,
              cacheKey: 'k1',
              files: [file],
              presented: [],
              changes: [],
              subagents: [],
              activePath: file.path,
              activeDiffPath: null,
              activeAcceptanceId: null,
              subagentReq: null,
              acceptanceReq: null,
              infoReq: 0,
              pendingDir: null,
              openFile: () => {},
              openPresented: () => {},
              reloadFile: () => {},
              closeFile: () => {},
              setActiveFile: () => {},
              listDirectory: async () => ({ ok: true, path: '/Users/alice/ideas', entries: [] }),
              downloadFile: async () => ({ ok: true, name: 'acl_latex.pdf' }),
              closePanel: () => {},
              setExpanded: () => {},
              openUrl: () => {},
            }
            return renderToStaticMarkup(
              React.createElement(FilesTab, {
                store,
                cwd: '/Users/alice/ideas',
                deviceId: 'dev_local',
                sessionId: 'ses_1',
                visible: true,
                entry: { view: 'file', fileKey: file.path, path: file.path },
                canGoBack: Boolean(opts?.canGoBack),
                canGoForward: false,
                treeOpen: false,
              })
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
      external: ['react', 'react-dom', 'react-dom/server', 'lucide-react', '@tanstack/react-virtual', '@deepseek-ai/dsh-client-ui-primitives', '@deepseek-ai/dsh-util-code-language', 'pdfjs-dist'],
      plugins: [
        {
          name: 'stub-css-and-store',
          setup(b) {
            b.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: 'css-stub' }))
            b.onLoad({ filter: /.*/, namespace: 'css-stub' }, () => ({ contents: '', loader: 'js' }))
            b.onResolve({ filter: /\.svg(\?.*)?$/ }, (args) => ({ path: args.path, namespace: 'svg-stub' }))
            b.onLoad({ filter: /.*/, namespace: 'svg-stub' }, () => ({ contents: 'export default ""', loader: 'js' }))
            b.onResolve({ filter: /(?:\/lib\/i18n|^\.\/i18n)$/ }, (args) => ({ path: args.path, namespace: 'i18n-stub' }))
            b.onLoad({ filter: /.*/, namespace: 'i18n-stub' }, () => ({
              contents: 'export function useT() { return (k) => k }; export function useLang() { return "zh" }',
              loader: 'js',
            }))
            b.onResolve({ filter: /(?:\/lib\/store|^\.\/store)$/ }, (args) => ({ path: args.path, namespace: 'store-stub' }))
            b.onLoad({ filter: /.*/, namespace: 'store-stub' }, () => ({
              contents: 'export function useStore() { return { toast: () => {}, devices: [] } }; export function useOptionalStoreBox() { return null }',
              loader: 'js',
            }))
            b.onResolve({ filter: /\/viewers\/RichFilePreview$/ }, (args) => ({ path: args.path, namespace: 'rfp-stub' }))
            b.onLoad({ filter: /.*/, namespace: 'rfp-stub' }, () => ({
              contents: 'import React from "react"; export function RichFilePreview() { return React.createElement("div", { "data-testid": "stub-preview" }) }',
              loader: 'js',
            }))
            b.onResolve({ filter: /\/ChangesTab$/ }, (args) => ({ path: args.path, namespace: 'chg-stub' }))
            b.onLoad({ filter: /.*/, namespace: 'chg-stub' }, () => ({
              contents: 'export function ChangesTab() { return null }',
              loader: 'js',
            }))
            b.onResolve({ filter: /^\.\.\/\.\.\/ui$/ }, (args) => ({ path: args.path, namespace: 'ui-stub' }))
            b.onLoad({ filter: /.*/, namespace: 'ui-stub' }, () => ({
              contents: 'export const cx = (...a) => a.filter(Boolean).join(" ")',
              loader: 'js',
            }))
          },
        },
      ],
    })

    const mod = await import(pathToFileURL(outFile).href)
    const directHtml: string = mod.renderPreviewBar({ canGoBack: false })

    // Breadcrumb structure: ideas › hica_v2 › hica_paper › [PDF icon] acl_latex.pdf
    assert.ok(directHtml.includes('data-testid="files-breadcrumbs"'), 'renders breadcrumb nav')
    assert.ok(directHtml.includes('>ideas</button>'), 'renders clickable root ancestor segment')
    assert.ok(directHtml.includes('>hica_v2</button>'), 'renders clickable intermediate ancestor segment')
    assert.ok(directHtml.includes('>hica_paper</button>'), 'renders clickable leaf directory segment')
    assert.ok(directHtml.includes('data-testid="files-breadcrumb-current"'), 'renders highlighted current file node')
    assert.ok(directHtml.includes('is-pdf'), 'renders semantic red PDF icon for .pdf files')
    assert.ok(directHtml.includes('acl_latex.pdf'), 'renders current file name')

    // Minimalist right-side cluster: ONLY 3 icons (⋮ More, ↻ Refresh, ☰ Tree toggle); no cluttered inline download/copy/reveal buttons
    const rightStart = directHtml.indexOf('class="aa-files-bar-right"')
    const rightEnd = directHtml.indexOf('</div></div><div class="aa-files-stage"', rightStart)
    const rightSlice = directHtml.slice(rightStart, rightEnd > rightStart ? rightEnd : rightStart + 1600)
    const rightButtons = rightSlice.match(/<button\b/g) ?? []
    assert.equal(rightButtons.length, 3, `expected exactly 3 right-side toolbar buttons (More, Refresh, Tree), got ${rightButtons.length}`)
    assert.ok(rightSlice.includes('data-testid="files-preview-more-btn"'), 'has ⋮ More menu button')
    assert.ok(rightSlice.includes('data-testid="files-preview-refresh-btn"'), 'has ↻ Refresh button')
    assert.ok(rightSlice.includes('data-testid="files-toggle-tree"'), 'has ☰ Tree toggle button')

    // File preview keeps left bar flush-left (matching minimalist breadcrumb header without arrow clutter)
    assert.ok(!directHtml.includes('data-testid="files-nav-back"'), 'omits Back button on minimalist file preview header')
    const withHistoryHtml: string = mod.renderPreviewBar({ canGoBack: true })
    assert.ok(!withHistoryHtml.includes('data-testid="files-nav-back"'), 'keeps file preview bar flush-left even when tab has hub behind it')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  // Source invariants: zero capability loss, Escape/anchorEl menu hygiene, PDF/CSV search forwarding, and untouched true fullscreen
  const filesSrc = readFileSync(resolve(WEB_ROOT, 'src/features/inspector/FilesTab.tsx'), 'utf8')
  const menuSrc = readFileSync(resolve(WEB_ROOT, 'src/features/inspector/FileContextMenu.tsx'), 'utf8')
  const pdfSrc = readFileSync(resolve(WEB_ROOT, 'src/features/inspector/viewers/PdfViewer.tsx'), 'utf8')
  const csvSrc = readFileSync(resolve(WEB_ROOT, 'src/features/inspector/viewers/CsvViewer.tsx'), 'utf8')

  const menuFnStart = filesSrc.indexOf('function buildPreviewOverflowMenuItems(')
  const menuFnEnd = filesSrc.indexOf('\nexport interface DirCacheEntry', menuFnStart)
  assert.ok(menuFnStart > 0 && menuFnEnd > menuFnStart, 'locates buildPreviewOverflowMenuItems slice')
  const overflowMenuSrc = filesSrc.slice(menuFnStart, menuFnEnd)

  for (const id of ["'copy-path'", "'download'", "'search'", "'reveal'", "'toggle-source'", "'copy-content'", "'open-newtab'"]) {
    assert.ok(overflowMenuSrc.includes(id), `preview overflow menu must retain capability ${id}`)
  }
  for (const removed of ["'toggle-fullscreen'", "'close-tab'", "'close-others'"]) {
    assert.ok(!overflowMenuSrc.includes(removed), `preview overflow menu must NOT include removed item ${removed}`)
  }
  assert.ok(menuSrc.includes('menu.anchorEl?.contains(target)'), 'FileContextMenu must ignore pointerdown on anchorEl to support clean toggle')
  assert.ok(menuSrc.includes("menu.align === 'right'"), 'FileContextMenu must support right-aligned viewport-clamped popover positioning')
  assert.ok(menuSrc.includes('ev.stopImmediatePropagation()'), 'FileContextMenu Escape must stop propagation so outer drawer/fullscreen stays open')
  assert.ok(menuSrc.includes("window.addEventListener('scroll', onScroll, true)"), 'FileContextMenu must dismiss on external container scroll')
  assert.ok(overflowMenuSrc.includes('Boolean(file.attachmentId && !file.deviceId)'), 'overflow menu must fail-closed for Hub-hosted attachments without falling back to session deviceId')
  assert.ok(filesSrc.includes('activeFileForeignDevice'), 'FilesTab must disable breadcrumb tree jumps and baseDir inheritance for foreign-device files')
  assert.ok(filesSrc.includes('is-ellipsis-group'), 'FilesTab must protect ellipsis breadcrumb group from shrinking its chevron')
  assert.ok(pdfSrc.includes('findTriggerTick'), 'PdfViewer must wire external findTriggerTick from overflow menu Search')
  assert.ok(pdfSrc.includes("window.addEventListener('keydown', onEscape, true)"), 'PdfViewer Find-in-PDF must intercept Escape in capture phase without leaking to Overlay/fullscreen')
  assert.ok(csvSrc.includes('findTriggerTick'), 'CsvViewer must wire external findTriggerTick from overflow menu Search')
})
