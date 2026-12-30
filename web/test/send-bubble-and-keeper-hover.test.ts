import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')
const cacheRoot = join(webRoot, 'node_modules', '.cache', 'send-bubble-and-keeper-hover-test')

const loadInlineTsx = async <T = Record<string, unknown>>(contents: string): Promise<T> => {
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
      stdin: { contents, resolveDir: webRoot, loader: 'tsx', sourcefile: 'inline-ui-bug-fixes.tsx' },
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
            b.onLoad({ filter: /web[\\/]src[\\/].*\.(ts|tsx)$/ }, (args) => {
              const src = readFileSync(args.path, 'utf8')
              if (!src.includes('useSyncExternalStore')) return undefined
              const patched = src.replace(
                /import\s*\{([^}]*)\buseSyncExternalStore\b([^}]*)\}\s*from\s*['"]react['"]/,
                "import {$1useSyncExternalStore as __sbhOrigUseSync$2} from 'react'\nconst useSyncExternalStore = (<T,>(sub: () => () => void, snap: () => T, srv?: () => T) => __sbhOrigUseSync(sub, snap, srv ?? snap))",
              )
              return patched === src ? undefined : { contents: patched, loader: args.path.endsWith('.tsx') ? 'tsx' : 'ts' }
            })
          },
        },
      ],
    })
    return await import(pathToFileURL(outfile).href) as T
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('Bug 1: seeded attachment preview blob URL renders synchronously in echoed UserMsg with 0-frame image flash', async () => {
  const mod = await loadInlineTsx<{
    runAttachmentHandoff: () => {
      seeded: boolean
      rejectedNonBlob: boolean
      peeked: string | null
      isCached: boolean
      echoedHtml: string
      afterInvalidate: string | null
      afterInvalidateCached: boolean
    }
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import {
      clearAttachmentBlobCache,
      invalidateAttachmentBlobUrl,
      isAttachmentBlobUrlCached,
      peekAttachmentBlobUrl,
      seedAttachmentBlobUrl,
    } from './src/lib/api/attachments.ts'
    import { setHub } from './src/lib/api/hub.ts'
    import { UserMsg } from './src/features/orca-chat/OrcaMessageRow.tsx'
    import { StoreProvider } from './src/lib/store.tsx'
    import { I18nProvider } from './src/lib/i18n.tsx'

    export function runAttachmentHandoff() {
      clearAttachmentBlobCache()
      setHub({ url: 'http://127.0.0.1:9999', token: 'test-tok' })
      const previewUrl = 'blob:http://localhost:5199/seeded-preview-123'
      const rejectedNonBlob = seedAttachmentBlobUrl('att_1', 'https://example.com/a.png')
      const seeded = seedAttachmentBlobUrl('att_1', previewUrl)
      const peeked = peekAttachmentBlobUrl('att_1')
      const isCached = isAttachmentBlobUrlCached(previewUrl)

      // Echoed server user_message has ref + id, WITHOUT local preview — must render <img> on render #0!
      const echoedHtml = renderToStaticMarkup(
        <StoreProvider>
          <I18nProvider lang="zh">
            <UserMsg
              n={{
                k: 'user',
                id: 'u_img_1',
                from: 'you',
                text: '看这张图',
                at: 1796600000000,
                attachments: [{
                  id: 'att_1',
                  name: 'screenshot.png',
                  kind: 'image',
                  mediaType: 'image/png',
                  size: 128,
                  ref: '/api/v1/attachments/att_1',
                }],
              }}
            />
          </I18nProvider>
        </StoreProvider>,
      )

      invalidateAttachmentBlobUrl('att_1')
      const afterInvalidate = peekAttachmentBlobUrl('att_1')
      const afterInvalidateCached = isAttachmentBlobUrlCached(previewUrl)
      clearAttachmentBlobCache()
      return { seeded, rejectedNonBlob, peeked, isCached, echoedHtml, afterInvalidate, afterInvalidateCached }
    }
  `)

  const out = mod.runAttachmentHandoff()
  assert.equal(out.rejectedNonBlob, false, 'seedAttachmentBlobUrl must reject non-blob URLs')
  assert.equal(out.seeded, true, 'seedAttachmentBlobUrl must accept valid blob: preview URLs')
  assert.equal(out.peeked, 'blob:http://localhost:5199/seeded-preview-123')
  assert.equal(out.isCached, true)
  assert.ok(out.echoedHtml.includes('class="cx-att-chip cx-att-link is-image"'), 'echoed TranscriptAttachment must render .is-image immediately on initial render')
  assert.ok(out.echoedHtml.includes('src="blob:http://localhost:5199/seeded-preview-123"'), 'echoed TranscriptAttachment must reuse the seeded blob URL synchronously')
  assert.equal(out.afterInvalidate, null)
  assert.equal(out.afterInvalidateCached, false)
})

test('Bug 1: send bubble CSS and scroll-pinning contracts eliminate layout jumps, 1-frame clip lag, and virtualizer rollback', () => {
  const chatExt = readFileSync(join(webRoot, 'src/features/chat/chat-ext.css'), 'utf8')
  const transcript = readFileSync(join(webRoot, 'src/features/orca-chat/OrcaTranscript.tsx'), 'utf8')
  const composer = readFileSync(join(webRoot, 'src/features/chat/Composer.tsx'), 'utf8')
  const optimistic = readFileSync(join(webRoot, 'src/features/chat/OptimisticSend.tsx'), 'utf8')
  const messageRow = readFileSync(join(webRoot, 'src/features/orca-chat/OrcaMessageRow.tsx'), 'utf8')
  const chatPage = readFileSync(join(webRoot, 'src/pages/chat/index.tsx'), 'utf8')

  // 1) Bot PendingWorkHeader height (38px) & border-radius (var(--r-msg, 16px)) match .cx-bot-turn
  assert.ok(
    chatExt.includes('.page.chat .chat-msgs > .cx-turn-header[data-pending-working].is-bot-pending {')
      && chatExt.includes('min-height: 38px;')
      && chatExt.includes('border-radius: 4px var(--r-msg, 16px) var(--r-msg, 16px) var(--r-msg, 16px);'),
    'Bot PendingWorkHeader must match .cx-bot-turn outer height (38px) and border-radius (var(--r-msg, 16px))',
  )
  assert.equal(
    /\.is-bot-pending[\s\S]{0,600}18px/.test(chatExt),
    false,
    'Bot PendingWorkHeader and its stitched rules must not keep stale 18px border-radius',
  )

  // 2) Virtualized optimistic user bubble & pending header spacing match .cx-vrow (including bottom 12px spacing!)
  assert.ok(
    chatExt.includes('.page.chat .chat-msgs.is-virtual > .chat-msg-you[data-pending-send] { margin-top: 0 !important; padding-bottom: 16px; }')
      && chatExt.includes('.page.chat .chat-msgs.is-virtual > .chat-msg-you[data-pending-send]:has(> .cx-user-actions) { padding-bottom: 4px; }')
      && chatExt.includes('.page.chat .chat-msgs.is-virtual > .cx-vrow:has(> .chat-msg-you > .cx-user-actions) + .cx-turn-header[data-pending-working].is-bot-pending { margin-top: 0; }')
      && chatExt.includes('.page.chat .chat-msgs.is-virtual > .cx-turn-header[data-pending-working] { margin-bottom: 12px; }')
      && chatExt.includes('.page.chat .chat-msgs.is-virtual > .cx-turn-header[data-pending-working].is-bot-pending:has(+ .cx-vrow > .cx-bot-turn:not(.is-empty)) { margin-bottom: 0; }'),
    'Virtualized optimistic user bubble and PendingWorkHeader must align both top and bottom spacing with .cx-vrow',
  )

  // 3) Attachment link button preserves .cx-att-chip font-size and decodes cached image synchronously on remount
  assert.ok(chatExt.includes('button.cx-att-link { cursor: pointer; font-family: inherit; }'))
  assert.equal(chatExt.includes('button.cx-att-link { cursor: pointer; font: inherit; }'), false)
  assert.ok(
    optimistic.includes('decoding="sync"') && messageRow.includes('decoding="sync"'),
    'Optimistic and echoed attachment images must use decoding="sync" to avoid async decode blink on remount',
  )

  // 4) Pre-paint layout scroll pinning, pre-paint composer height reset, and TanStack Virtual tail adjustment guard
  assert.ok(
    transcript.includes('useLayoutEffect(() => { if (pendingSend) toBottom() }, [pendingSend?.at, toBottom])'),
    'pendingSend auto-scroll must run in useLayoutEffect before browser paint',
  )
  assert.ok(
    /useLayoutEffect\(\(\) => \{\s*const sc = scroller\.current[\s\S]*?if \(res\.newTailUser\) toBottom\(\)/.test(transcript),
    'newTailUser auto-scroll must run in useLayoutEffect before browser paint',
  )
  assert.ok(
    composer.includes('useLayoutEffect(fit, [text])'),
    'Composer textarea height reset on send must run in useLayoutEffect before browser paint',
  )
  assert.ok(
    transcript.includes('if (options.adjustments && stick.current && !touchActive.current && !smoothJumpingRef.current)'),
    'useVirtualizer scrollToFn must prevent anchorTo=end size adjustments from pulling scrollTop backward while pinned at tail',
  )
  assert.ok(
    chatPage.includes('seedAttachmentBlobUrl(att.id, att.preview)')
      && chatPage.includes('!isAttachmentBlobUrlCached(a.preview)'),
    'Live send must seed preview blob URLs into LRU cache and avoid revoking cached URLs on echo',
  )
})

test('Bug 2: left-sidebar project keeper cards and project rows use wrapper-scoped hover, uniform pointer cursor, non-interfering pills, and clean layers', () => {
  const chatCss = readFileSync(join(webRoot, 'src/pages/chat/chat.css'), 'utf8')
  const chatExt = readFileSync(join(webRoot, 'src/features/chat/chat-ext.css'), 'utf8')
  const chatPage = readFileSync(join(webRoot, 'src/pages/chat/index.tsx'), 'utf8')

  // 1) Projects tab Pinned Project Keeper hover is scoped to .chat-proj-keeper-wrap:hover (not button :hover)
  assert.equal(
    chatCss.includes('.chat-proj-keeper-card:not(.is-sel):hover'),
    false,
    'Hover styles must be scoped to .chat-proj-keeper-wrap:hover so hovering .chat-proj-keeper-more never drops card hover',
  )
  assert.ok(
    chatCss.includes('.chat-list[data-sidebar-style="rail"] .chat-proj-keeper-wrap:hover > .chat-proj-keeper-card:not(.is-sel)')
      && chatCss.includes(':root[data-theme="dark"] .chat-list[data-sidebar-style="rail"] .chat-proj-keeper-wrap:hover > .chat-proj-keeper-card:not(.is-sel)')
      && chatCss.includes('.chat-proj-keeper-wrap:hover > .chat-proj-keeper-card:not(.is-sel)')
      && chatCss.includes(':root[data-theme="dark"] .chat-proj-keeper-wrap:hover > .chat-proj-keeper-card:not(.is-sel)'),
    'Projects tab keeper card must preserve hover across rail/cards and light/dark themes',
  )

  // 2) Bot tab Project Keeper / Bot row hover bg + name font-weight scoped to .chat-bot-row-wrap:hover
  assert.ok(
    chatCss.includes('.chat-list .chat-bot-row-wrap:hover > [data-bot-card="true"]:not(.is-sel)')
      && chatCss.includes('.chat-list .chat-bot-row-wrap:hover > [data-bot-card="true"] .chat-bot-card-name'),
    'Bot tab keeper card background and name weight must remain stable while hovering .chat-bot-more-btn',
  )

  // 3) Uniform cursor: pointer and user-select: none on row wrappers so gaps/corners/jitter never flash cursor
  for (const selector of ['.chat-proj-row-wrap {', '.chat-bot-row-wrap {', '.chat-proj-keeper-wrap {', '.chat-wa-row {']) {
    const idx = chatCss.indexOf(selector)
    assert.ok(idx >= 0, `expected ${selector} in chat.css`)
    const block = chatCss.slice(idx, chatCss.indexOf('}', idx))
    assert.ok(block.includes('cursor: pointer;'), `${selector} must set cursor: pointer`)
    assert.ok(block.includes('user-select: none;'), `${selector} must set user-select: none`)
  }
  assert.ok(chatExt.includes('.chat-session-item {\n  cursor: pointer;\n}'))

  // 4) Morph transform layers on .chat-bot-tile / .chat-bot-card-body only activate while morphing or docked (not while expanded)
  assert.ok(
    chatCss.includes('.chat-list[data-dock-enabled="on"]:is([data-dock-morph="on"], [data-dock-mode="on"]) .chat-bot-tile {')
      && chatCss.includes('.chat-list[data-dock-enabled="on"]:is([data-dock-morph="on"], [data-dock-mode="on"]) .chat-bot-card-body {')
      && chatCss.includes('.chat-list[data-dock-mode="on"] .chat-bot-progress-pill {'),
    'Bot card morph transforms must be scoped to active morph/dock states and progress pill hidden in 68px dock mode',
  )

  // 5) Fading status pills/dots & hidden session action buttons must not intercept pointer hit-testing
  assert.ok(
    chatCss.includes('.chat-proj-keeper-pill {')
      && chatCss.slice(chatCss.indexOf('.chat-proj-keeper-pill {'), chatCss.indexOf('}', chatCss.indexOf('.chat-proj-keeper-pill {'))).includes('pointer-events: none;'),
    '.chat-proj-keeper-pill must have pointer-events: none',
  )
  assert.ok(
    chatCss.includes('.chat-bot-dot,\n.chat-bot-card-l1 .chat-state-unread {\n  pointer-events: none;'),
    '.chat-bot-dot and unread dot under .chat-bot-more-btn must have pointer-events: none',
  )
  assert.ok(
    chatExt.includes('.chat-session-actions .chat-session-act {\n  pointer-events: none;\n}')
      && chatExt.includes('.chat-session-item:hover .chat-session-actions .chat-session-act'),
    'Hidden session action buttons must stay pointer-events: none until hovered/focused/menu-open',
  )

  // 6) Dock tooltip shallow-equality guard & no conflicting native title on hidden-on-hover indicators
  assert.ok(
    chatPage.includes('prev && prev.title === title && prev.sub === sub && prev.left === left && prev.top === top ? prev : { title, sub, left, top }'),
    'showDockTipFor must skip no-op setDockTip state updates when hovering child SVG nodes',
  )
  assert.equal(
    chatPage.includes('className="chat-proj-keeper-pill is-pinned" title='),
    false,
    'Hidden-on-hover pinned pill must not carry a conflicting native title attribute',
  )
  assert.equal(
    chatPage.includes('className={cx(\'chat-bot-dot\', dotTone)} title='),
    false,
    'Hidden-on-hover bot status dot must not carry a conflicting native title attribute',
  )
})
