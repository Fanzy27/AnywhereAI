import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')
const cacheRoot = join(webRoot, 'node_modules', '.cache', 'typing-transcript-stability-test')

interface TextareaFitState {
  lastHeight: string
  prevTextLen: number
  prevValue?: string
  prevWidth?: number
  prevMaxHeight?: number
}

interface ComposerPopupLayout {
  placement: 'above' | 'below'
  maxHeight: number
}

type FitFn = (
  el: { value: string; style: { height: string }; scrollHeight: number; clientHeight: number; scrollTop: number; clientWidth?: number },
  lockEl: { style: { minHeight: string }; getBoundingClientRect: () => { height: number } } | null,
  state: TextareaFitState,
  maxHeight: number,
) => void

type PopupLayoutFn = (input: {
  composerTop: number
  composerBottom: number
  ceilingTop: number
  floorBottom: number
  desiredMaxHeight: number
  gap?: number
  minHeight?: number
}) => ComposerPopupLayout

async function loadFitHelper(): Promise<{
  fitTextareaWithoutLayoutCollapse: FitFn
  computeComposerPopupLayout: PopupLayoutFn
}> {
  const g = globalThis as Record<string, unknown>
  if (!g.localStorage) {
    const map = new Map<string, string>()
    g.localStorage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => { map.set(k, String(v)) },
      removeItem: (k: string) => { map.delete(k) },
      clear: () => { map.clear() },
      get length() { return map.size },
      key: (i: number) => [...map.keys()][i] ?? null,
    }
  }
  if (!g.matchMedia) {
    g.matchMedia = () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} })
  }
  if (!g.navigator) g.navigator = { language: 'zh-CN', languages: ['zh-CN'] }
  if (!g.window) {
    g.window = {
      localStorage: g.localStorage,
      matchMedia: g.matchMedia,
      navigator: g.navigator,
      location: { hash: '', search: '', pathname: '/' },
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
      setInterval: () => 0,
      clearInterval: () => {},
      setTimeout: () => 0,
      clearTimeout: () => {},
    }
  }
  if (!g.document) {
    g.document = { body: {}, activeElement: null, visibilityState: 'visible', addEventListener: () => {}, removeEventListener: () => {}, querySelector: () => null }
  }

  mkdirSync(cacheRoot, { recursive: true })
  const dir = mkdtempSync(join(cacheRoot, 'run-'))
  const outfile = join(dir, 'bundle.mjs')
  try {
    await build({
      stdin: {
        contents: `export { fitTextareaWithoutLayoutCollapse, computeComposerPopupLayout } from './src/features/chat/Composer.tsx'`,
        resolveDir: webRoot,
        loader: 'tsx',
        sourcefile: 'load-composer-fit.tsx',
      },
      bundle: true,
      format: 'esm',
      platform: 'node',
      outfile,
      jsx: 'automatic',
      external: ['react', 'react-dom', 'react-dom/*', 'lucide-react', 'zustand', 'zod', 'qrcode', '@tanstack/react-virtual', 'shiki', 'shiki/*', '@shikijs/langs', '@shikijs/langs/*'],
      logLevel: 'silent',
      define: { 'import.meta.env': '{}' },
      plugins: [
        {
          name: 'stub-web-assets',
          setup(b) {
            b.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: 'empty-css' }))
            b.onLoad({ filter: /.*/, namespace: 'empty-css' }, () => ({ contents: '', loader: 'js' }))
            b.onResolve({ filter: /\.svg\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-svg' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-svg' }, () => ({ contents: 'export default "<svg viewBox=\\"0 0 16 16\\"></svg>"', loader: 'js' }))
            b.onResolve({ filter: /\.md\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-md' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-md' }, () => ({ contents: 'export default ""', loader: 'js' }))
            b.onLoad({ filter: /web[\\/]src[\\/]lib[\\/]i18n\.tsx$/ }, (args) => {
              let src = readFileSync(args.path, 'utf8')
              const namespaces = ['chat', 'common', 'live', 'projects', 'settings', 'todoLaunch']
              const block = (lang: 'zh' | 'en', varName: string) =>
                namespaces.map((ns) => `import ${lang}_${ns} from '../i18n/${lang}/${ns}.ts'`).join('\n')
                + `\nconst ${varName}: Record<string, Record<string, string>> = {\n`
                + namespaces.map((ns) => `  '../i18n/${lang}/${ns}.ts': ${lang}_${ns},`).join('\n')
                + '\n}'
              src = block('zh', 'zhFiles') + '\n' + block('en', 'enFiles') + '\n' + src
              src = src.replace(/const zhFiles = import\.meta\.glob[^\n]+/, '// inlined')
              src = src.replace(/const enFiles = import\.meta\.glob[^\n]+/, '// inlined')
              return { contents: src, loader: 'tsx' }
            })
          },
        },
      ],
    })
    return await import(pathToFileURL(outfile).href) as {
      fitTextareaWithoutLayoutCollapse: FitFn
      computeComposerPopupLayout: PopupLayoutFn
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function makeFakeTextarea(opts: { singleLineH: number; baseDockChromeH: number; width?: number }) {
  let contentH = opts.singleLineH
  let width = opts.width ?? 760
  let heightStyle = ''
  let lockMinHeight = ''
  let unlockedCollapseObserved = false
  let minDockHeightObserved = opts.baseDockChromeH + opts.singleLineH
  const history: string[] = []

  const effectiveTaHeight = () => {
    if (width === 0) return 0
    if (!heightStyle || heightStyle === 'auto') return opts.singleLineH
    const parsed = parseFloat(heightStyle)
    return Number.isFinite(parsed) ? Math.max(opts.singleLineH, parsed) : opts.singleLineH
  }
  const effectiveDockHeight = () => {
    const natural = opts.baseDockChromeH + effectiveTaHeight()
    const locked = lockMinHeight ? parseFloat(lockMinHeight) : 0
    return Math.max(natural, Number.isFinite(locked) ? locked : 0)
  }

  const lockEl = {
    style: {
      get minHeight() { return lockMinHeight },
      set minHeight(v: string) {
        lockMinHeight = v
        history.push(`lock:${v}`)
      },
    },
    getBoundingClientRect: () => ({ height: effectiveDockHeight() }),
  }

  const el = {
    value: '',
    scrollTop: 0,
    style: {
      get height() { return heightStyle },
      set height(v: string) {
        heightStyle = v
        history.push(`ta:${v}`)
      },
    },
    get clientWidth() {
      return width
    },
    get clientHeight() {
      return effectiveTaHeight()
    },
    get scrollHeight() {
      // Simulate Chromium synchronous reflow during scrollHeight read:
      // if textarea collapsed to 'auto' without lockEl holding dock height, dock shrinks!
      if (width === 0) return 0
      const dockH = effectiveDockHeight()
      if (dockH < minDockHeightObserved) minDockHeightObserved = dockH
      if (heightStyle === 'auto' && !lockMinHeight) unlockedCollapseObserved = true
      return Math.max(effectiveTaHeight(), contentH)
    },
  }

  return {
    el,
    lockEl,
    setContentHeight(h: number) { contentH = h },
    setWidth(w: number) { width = w },
    resetObserved() {
      unlockedCollapseObserved = false
      minDockHeightObserved = effectiveDockHeight()
      history.length = 0
    },
    get unlockedCollapseObserved() { return unlockedCollapseObserved },
    get minDockHeightObserved() { return minDockHeightObserved },
    get history() { return history },
  }
}

test('fitTextareaWithoutLayoutCollapse locks composer dock height on Chinese IME commits and Backspace so .chat-scroll never clamps', async () => {
  const { fitTextareaWithoutLayoutCollapse } = await loadFitHelper()
  const fake = makeFakeTextarea({ singleLineH: 32, baseDockChromeH: 79 })
  const state: TextareaFitState = { lastHeight: '', prevTextLen: 0 }

  // 1) Single-line typing: zero style writes, zero lock mutations
  fake.el.value = '你好世界'
  fake.setContentHeight(32)
  fake.resetObserved()
  fitTextareaWithoutLayoutCollapse(fake.el, fake.lockEl, state, 152)
  assert.equal(fake.el.style.height, '')
  assert.equal(state.lastHeight, '')
  assert.deepEqual(fake.history, [])

  // 2) Grow to 3 lines (72px): sets height directly without collapsing to 'auto'
  fake.el.value = '第一行\n第二行\n第三行wodazi'
  fake.setContentHeight(72)
  fake.resetObserved()
  fitTextareaWithoutLayoutCollapse(fake.el, fake.lockEl, state, 152)
  assert.equal(fake.el.style.height, '72px')
  assert.equal(state.lastHeight, '72px')
  assert.equal(fake.unlockedCollapseObserved, false)
  assert.deepEqual(fake.history, ['ta:72px'])

  // 3) Chinese IME commit on line 3 ("wodazi" -> "我打字", value.length shrinks while height stays 72px):
  //    lockEl MUST hold 151px during 'auto' reflow so dock height NEVER drops below 151px!
  fake.el.value = '第一行\n第二行\n第三行我打字'
  fake.setContentHeight(72)
  fake.resetObserved()
  fitTextareaWithoutLayoutCollapse(fake.el, fake.lockEl, state, 152)
  assert.equal(fake.el.style.height, '72px')
  assert.equal(fake.lockEl.style.minHeight, '', 'lock minHeight must be restored synchronously')
  assert.equal(fake.unlockedCollapseObserved, false, 'must never read scrollHeight with unlocked height:auto')
  assert.equal(fake.minDockHeightObserved, 151, 'composer dock height must stay locked at 151px throughout shrink check')

  // 4) Genuine shrink from 3 lines (72px) -> 2 lines (51px): no intermediate collapse to 32px!
  fake.el.value = '第一行\n第二行'
  fake.setContentHeight(51)
  fake.resetObserved()
  fitTextareaWithoutLayoutCollapse(fake.el, fake.lockEl, state, 152)
  assert.equal(fake.el.style.height, '51px')
  assert.equal(state.lastHeight, '51px')
  assert.equal(fake.lockEl.style.minHeight, '')
  assert.equal(fake.unlockedCollapseObserved, false)
  assert.equal(fake.minDockHeightObserved, 151, 'must stay locked during measurement before cleanly releasing to 51px')

  // 5) Same-length wide->narrow replacement (still 2 lines -> fits 1 line): resets to CSS default ''
  fake.el.value = '1234567'
  fake.setContentHeight(32)
  fake.resetObserved()
  fitTextareaWithoutLayoutCollapse(fake.el, fake.lockEl, state, 152)
  assert.equal(fake.el.style.height, '')
  assert.equal(state.lastHeight, '')
  assert.equal(fake.lockEl.style.minHeight, '')
  assert.equal(fake.unlockedCollapseObserved, false)

  // 6) Tall scrollable draft (>152px cap): preserves internal textarea scrollTop and respects maxHeight
  fake.el.value = 'a\nb\nc\nd\ne\nf\ng\nh\ni\nj\nk'
  fake.setContentHeight(220)
  fitTextareaWithoutLayoutCollapse(fake.el, fake.lockEl, state, 152)
  assert.equal(fake.el.style.height, '152px')
  fake.el.scrollTop = 48
  fake.el.value = 'a\nb\nc\nd\ne\nf\ng\nh\ni\nj'
  fake.setContentHeight(200)
  fake.resetObserved()
  fitTextareaWithoutLayoutCollapse(fake.el, fake.lockEl, state, 152)
  assert.equal(fake.el.style.height, '152px')
  assert.equal(fake.el.scrollTop, 48, 'internal textarea scrollTop must be preserved across shrink check')
  assert.equal(fake.minDockHeightObserved, 79 + 152, 'composer dock height must stay locked at 231px (no 120px collapse)')

  // 7) Phone maxHeight cap (132px) & clearing value resets cleanly
  fake.el.value = '1\n2\n3\n4\n5\n6\n7'
  fake.setContentHeight(190)
  fitTextareaWithoutLayoutCollapse(fake.el, fake.lockEl, state, 132)
  assert.equal(fake.el.style.height, '132px')

  fake.el.value = ''
  fitTextareaWithoutLayoutCollapse(fake.el, fake.lockEl, state, 132)
  assert.equal(fake.el.style.height, '')
  assert.equal(state.lastHeight, '')
  assert.equal(state.prevTextLen, 0)
  // 8) Replacing shorter multi-line text ("\n\n\n\n\n", len=5) with LONGER single-line text ("hello world 12345", len=17)
  //    MUST shrink back to single-line without leaving textarea stuck tall, and still lock dock during measurement
  fake.el.value = '\n\n\n\n\n'
  fake.setContentHeight(134)
  fitTextareaWithoutLayoutCollapse(fake.el, fake.lockEl, state, 152)
  assert.equal(fake.el.style.height, '134px')

  fake.el.value = 'hello world 12345'
  fake.setContentHeight(32)
  fake.resetObserved()
  fitTextareaWithoutLayoutCollapse(fake.el, fake.lockEl, state, 152)
  assert.equal(fake.el.style.height, '', 'longer single-line replacement over shorter multiline text must shrink back to single line')
  assert.equal(state.lastHeight, '')
  assert.equal(fake.unlockedCollapseObserved, false)
  assert.equal(fake.minDockHeightObserved, 79 + 134, 'dock height must remain locked during shrink check')

  // 9) Horizontal width resize (window resize / inspector drag): grows on narrow and shrinks on widen without collapse
  fake.el.value = 'wrapped paragraph across narrow and wide panes'
  fake.setWidth(760)
  fake.setContentHeight(51)
  fitTextareaWithoutLayoutCollapse(fake.el, fake.lockEl, state, 152)
  assert.equal(fake.el.style.height, '51px')

  fake.setWidth(390)
  fake.setContentHeight(93)
  fake.resetObserved()
  fitTextareaWithoutLayoutCollapse(fake.el, fake.lockEl, state, 152)
  assert.equal(fake.el.style.height, '93px', 'narrowing width must expand textarea height')
  assert.equal(fake.unlockedCollapseObserved, false)

  fake.setWidth(760)
  fake.setContentHeight(51)
  fake.resetObserved()
  fitTextareaWithoutLayoutCollapse(fake.el, fake.lockEl, state, 152)
  assert.equal(fake.el.style.height, '51px', 'widening width back must shrink textarea height')
  assert.equal(fake.unlockedCollapseObserved, false)
  assert.equal(fake.minDockHeightObserved, 79 + 93)

  // 10) Hidden/unlaid-out element (clientWidth===0 && clientHeight===0) must preserve height state
  fake.setWidth(0)
  fake.resetObserved()
  fitTextareaWithoutLayoutCollapse(fake.el, fake.lockEl, state, 152)
  assert.equal(fake.el.style.height, '51px', 'hidden tab must not wipe inline height')
  assert.deepEqual(fake.history, [])

  // 11) Remounted DOM element with cleared inline style re-syncs cleanly
  fake.setWidth(760)
  fake.el.style.height = ''
  fake.setContentHeight(72)
  fitTextareaWithoutLayoutCollapse(fake.el, fake.lockEl, state, 152)
  assert.equal(fake.el.style.height, '72px')
})

test('computeComposerPopupLayout bounds floating @/slash popups on short desktop, centered draft, and mobile keyboard viewports', async () => {
  const { computeComposerPopupLayout } = await loadFitHelper()

  // Normal desktop (1280x800): keeps full natural height above composer
  assert.deepEqual(
    computeComposerPopupLayout({ composerTop: 650, composerBottom: 780, ceilingTop: 46, floorBottom: 792, desiredMaxHeight: 336 }),
    { placement: 'above', maxHeight: 336 },
  )

  // Short desktop (1280x500 + review bar + quotes + 4 lines): clamps to exact available space above composer (zero top clip)
  assert.deepEqual(
    computeComposerPopupLayout({ composerTop: 269, composerBottom: 492, ceilingTop: 46, floorBottom: 492, desiredMaxHeight: 336 }),
    { placement: 'above', maxHeight: 219 },
  )

  // Centered blank draft page (1280x640): clamps cleanly below draft top border
  assert.deepEqual(
    computeComposerPopupLayout({ composerTop: 311, composerBottom: 410, ceilingTop: 46, floorBottom: 632, desiredMaxHeight: 336 }),
    { placement: 'above', maxHeight: 261 },
  )

  // Cramped draft page with tall banners above and ample room below: flips below composer
  assert.deepEqual(
    computeComposerPopupLayout({ composerTop: 150, composerBottom: 245, ceilingTop: 46, floorBottom: 632, desiredMaxHeight: 336 }),
    { placement: 'below', maxHeight: 336 },
  )

  // Mobile 390px + 420px soft keyboard + review bar + quotes + 3 lines: stays below top navigation bar
  assert.deepEqual(
    computeComposerPopupLayout({ composerTop: 214, composerBottom: 412, ceilingTop: 52, floorBottom: 412, desiredMaxHeight: 300 }),
    { placement: 'above', maxHeight: 158 },
  )
})

test('typing stability contracts: floating @/slash popups, symmetric scroller ResizeObserver, and memoized Transcript slots', () => {
  const composerSrc = readFileSync(join(webRoot, 'src/features/chat/Composer.tsx'), 'utf8')
  const chatExtCss = readFileSync(join(webRoot, 'src/features/chat/chat-ext.css'), 'utf8')
  const chatDraftCss = readFileSync(join(webRoot, 'src/features/chat/chat-draft.css'), 'utf8')
  const transcriptSrc = readFileSync(join(webRoot, 'src/features/orca-chat/OrcaTranscript.tsx'), 'utf8')
  const chatPageSrc = readFileSync(join(webRoot, 'src/pages/chat/index.tsx'), 'utf8')

  // 1) Composer wires fitTextareaWithoutLayoutCollapse, width-only ResizeObserver, bounded popup layout, and local option scroll
  assert.ok(composerSrc.includes('export function fitTextareaWithoutLayoutCollapse('))
  assert.ok(composerSrc.includes('export function computeComposerPopupLayout('))
  assert.ok(composerSrc.includes('fitTextareaWithoutLayoutCollapse(el, lockEl, fitStateRef.current, phone ? 132 : 152)'))
  assert.ok(composerSrc.includes('useLayoutEffect(fit, [text])'))
  assert.ok(composerSrc.includes('scrollOptionIntoView(list, el)'))
  assert.equal(composerSrc.includes("?.scrollIntoView?.({ block: 'nearest' })"), false, 'popup navigation must not use scrollIntoView which can scroll ancestor containers')

  // 2) Slash / @ mention menu floats absolutely above composer, supports downward flip, respects --ph-vvh, and sits below .chat-box popovers (N Comments/Model/Mode)
  assert.match(
    chatExtCss,
    /\.cx-composer > \.cx-slash \{[^}]*position:\s*absolute;[^}]*bottom:\s*calc\(100% \+ 4px\);[^}]*z-index:\s*40;/,
    '.cx-composer > .cx-slash must float above the composer with position: absolute so opening/filtering never shifts .chat-scroll',
  )
  assert.match(
    chatExtCss,
    /\.cx-composer > \.cx-slash\.is-below \{[^}]*bottom:\s*auto;[^}]*top:\s*calc\(100% \+ 4px\);/,
    '.cx-composer > .cx-slash.is-below must support downward placement when cramped above',
  )
  assert.match(
    chatExtCss,
    /\.cx-composer \.chat-box:not\(\.ph-field\)\{[^}]*z-index:\s*45;/,
    '.chat-box stacking context must sit above .cx-slash (40) so N Comments / Model / Mode / + popovers are never buried behind @/slash menus',
  )
  assert.ok(
    chatExtCss.includes('calc(var(--ph-vvh, 100dvh) * 0.48)'),
    'mobile @ mention menu CSS fallback must respect --ph-vvh soft-keyboard viewport height',
  )
  assert.ok(
    chatDraftCss.includes('.chat-draft .chat-composer { position: relative;'),
    '.chat-draft .chat-composer must establish a relative containing block for floating .cx-slash',
  )

  // 3) OrcaTranscript scroller ResizeObserver anchors symmetrically and onScroll ignores pre-RO height-change clamps
  assert.ok(
    transcriptSrc.includes('if (lastScrollerHeightRef.current > 0 && Math.abs(geo.clientHeight - lastScrollerHeightRef.current) > 0.5) return'),
    'OrcaTranscript onScroll must ignore browser clamp events emitted before ResizeObserver reconciles clientHeight',
  )
  assert.ok(
    transcriptSrc.includes('if (Math.abs(deltaH) <= 0.5 || restoringRef.current || restoringOlderRef.current) return')
      && transcriptSrc.includes('const baseTop = (deltaH < 0 && view.current) ? view.current.scrollTop : sc.scrollTop'),
    'OrcaTranscript scroller ResizeObserver must anchor symmetrically without double-subtracting browser clamps',
  )

  // 4) ChatPage & Conversation memoize Transcript slots, callbacks, and annotation context so 300ms draft flushes never defeat React.memo(OrcaTranscript)
  assert.ok(
    chatPageSrc.includes('onResult={handleConvResult}')
      && chatPageSrc.includes('onForkMessage={handleConvForkMessage}')
      && chatPageSrc.includes('const { updateDraft: updateSessionDraft } = runs')
      && chatPageSrc.includes('const transcriptLoadingEl = useMemo(')
      && chatPageSrc.includes('const transcriptEmptyEl = useMemo(')
      && chatPageSrc.includes('loading={transcriptLoadingEl}')
      && chatPageSrc.includes('empty={transcriptEmptyEl}'),
    'ChatPage & Conversation must keep Transcript props and ReviewAnnotationContext stable across 300ms draft flushes',
  )
})
