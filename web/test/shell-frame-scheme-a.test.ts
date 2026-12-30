import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(__dirname, '..')
const repoRoot = resolve(webRoot, '..')

function read(rel: string): string {
  return readFileSync(resolve(repoRoot, rel), 'utf8')
}

test('Scheme A Cool Mist tokens are wired cleanly in Light and Dark modes', () => {
  const tokens = read('web/src/styles/tokens.css')
  const rootBlock = tokens.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? ''
  const darkBlock = tokens.match(/:root\[data-theme="dark"\]\s*\{([\s\S]*?)\n\}/)?.[1] ?? ''

  assert.match(rootBlock, /--bg:\s*#fafafa;/)
  assert.match(rootBlock, /--surface:\s*#ffffff;/)
  assert.match(rootBlock, /--surface-right:\s*#fcfcfd;/)
  assert.match(rootBlock, /--surface-2:\s*#f4f4f5;/)
  assert.match(rootBlock, /--tray-bg:\s*#f7f7f8;/)
  assert.match(rootBlock, /--line:\s*#e2e2e6;/)
  assert.match(rootBlock, /--line-inner:\s*#f0f0f2;/)
  assert.match(rootBlock, /--nav-active-bg:\s*#ffffff;/)
  assert.match(rootBlock, /--text:\s*#0a0a0b;/)
  assert.match(rootBlock, /--text-2:\s*#3f3f47;/)
  assert.match(rootBlock, /--settings-frame:\s*#fafafa;/)

  assert.match(darkBlock, /--bg:\s*#0e0e10;/)
  assert.match(darkBlock, /--surface:\s*#151518;/)
  assert.match(darkBlock, /--surface-right:\s*#121215;/)
  assert.match(darkBlock, /--line:\s*#25252b;/)
  assert.match(darkBlock, /--line-inner:\s*#202026;/)
  assert.match(darkBlock, /--nav-active-bg:\s*#1f1f24;/)
  assert.match(darkBlock, /--settings-frame:\s*#0e0e10;/)
  assert.match(darkBlock, /--settings-canvas:\s*#151518;/)
})

test('Chat, Docs, Inbox, Shell, Today, and Settings use unified Scheme A floating sheet & pill grammar', () => {
  const chatCss = read('web/src/pages/chat/chat.css')
  const docsCss = read('web/src/pages/docs/docs.css')
  const inboxCss = read('web/src/pages/inbox/inbox.css')
  const shellCss = read('web/src/styles/shell.css')
  const todayCss = read('web/src/pages/today/today.css')
  const settingsCss = read('web/src/pages/settings/settings.css')

  // Chat unifies outer shell and chat-list on --bg, with 12px rounded floating sheet and drawer/fullscreen exclusions
  assert.match(chatCss, /\.page\.chat:not\(\.chat-phone\)\s*\{\s*background:\s*var\(--bg\);/)
  assert.match(chatCss, /\.page\.chat:not\(\.chat-phone\)\s*>\s*\.chat-list\s*\{\s*background:\s*var\(--bg\);\s*border-right:\s*0;/)
  assert.match(chatCss, /\.page\.chat:not\(\.chat-phone\)\s*>\s*:is\(\.chat-conv,\s*\.chat-draft,\s*\.chat-no-selection\)\s*\{[\s\S]*?margin:\s*0 8px 8px 0;[\s\S]*?border-radius:\s*12px;[\s\S]*?border:\s*1px solid var\(--line\);/)
  assert.match(chatCss, /:not\(\.is-drawer-overlay\):not\(\.is-viewport-fullscreen\)/)
  assert.match(chatCss, /\.chat-list\[data-sidebar-style="rail"\]\s+\.chat-session-row\.is-sel[\s\S]*?background:\s*var\(--nav-active-bg/)
  assert.match(chatCss, /\.chat-list\s+\[data-bot-card="true"\]\.is-sel\s*\{[\s\S]*?background:\s*var\(--nav-active-bg/)
  assert.match(chatCss, /\.chat-list\[data-sidebar-style="rail"\]\s+\.chat-session-row\.is-sel\s*\+\s*\.chat-session-actions\s*\{[\s\S]*?var\(--nav-active-bg/)
  // Cards mode open project white card keeps subtle surface-2 active row instead of white-on-white
  assert.match(chatCss, /\.chat-list\[data-sidebar-style="cards"\]\s+\.chat-proj-item\.is-open\s+\.chat-session-row\.is-sel\s*\{[\s\S]*?background:\s*var\(--surface-2\);/)

  // Shell, Docs, Inbox, Today, Settings harmonize floating pills, trays, and 8px/12px inset sheets
  assert.match(shellCss, /border-right:\s*1px solid var\(--rail-sep/)
  assert.match(shellCss, /\.side-item\.active\s*\{[\s\S]*?var\(--nav-active-bg/)
  assert.match(docsCss, /\.docs-trow\.is-cur\s*\{[\s\S]*?var\(--nav-active-bg/)
  assert.match(inboxCss, /\.inbox-qrow-wrap\.is-sel\s*\{[\s\S]*?var\(--nav-active-bg/)
  assert.match(inboxCss, /\.inbox-split:has\(>\s*\.orca-sidebar:not\(\[aria-hidden="true"\]\):not\(\.orca-sidebar-expanded\):not\(\.is-drawer-overlay\):not\(\.is-viewport-fullscreen\)\)/)
  assert.match(todayCss, /\.tb-col\s*\{[\s\S]*?background:\s*var\(--tray-bg/)
  assert.match(settingsCss, /\.is-scheme-c\s+\.settings-nav-item\[aria-current="page"\]\s*\{[\s\S]*?var\(--nav-active-shadow/)
})

test('Startup chrome and theme-color defaults use Scheme A Cool Mist instead of stale #ededed', () => {
  const indexHtml = read('web/index.html')
  const shellTsx = read('web/src/shell/Shell.tsx')
  const nativeTs = read('web/src/lib/native.ts')
  const lookTsx = read('web/src/pages/settings/lookControls.tsx')
  const desktopMain = read('desktop/src/main.cjs')

  assert.match(indexHtml, /<meta name="theme-color" content="#fafafa" \/>/)
  assert.doesNotMatch(shellTsx, /#ededed/)
  assert.doesNotMatch(nativeTs, /#ededed/)
  assert.match(lookTsx, /id:\s*'ink'[\s\S]*?paperLight:\s*'#fafafa'[\s\S]*?paperDark:\s*'#0e0e10'/)
  assert.match(desktopMain, /let overlayTheme = \{ color: '#fafafa', symbolColor: '#0a0a0b' \}/)
})

test('Review hardening regressions: dark phone tokens, chat-draft/companion height, dark cards & kanban trays, and inset active pill rings', () => {
  const phoneCss = read('web/src/styles/phone.css')
  const chatCss = read('web/src/pages/chat/chat.css')
  const chatExtCss = read('web/src/features/chat/chat-ext.css')
  const docsCss = read('web/src/pages/docs/docs.css')
  const todayCss = read('web/src/pages/today/today.css')
  const shellCss = read('web/src/styles/shell.css')
  const dshThemeCss = read('web/src/features/chat/dsh-theme.css')

  // P0-1: Dark phone derives cell/frost/bubble/borders from Scheme A tokens (never inverted #131318 / #14141a on #151518)
  assert.doesNotMatch(phoneCss, /--ph-cell:\s*#131318/)
  assert.doesNotMatch(phoneCss, /#111115|#14141a|#1d1d24|#1a1a21/)
  assert.match(phoneCss, /:root:not\(\[data-theme="light"\]\):not\(\[data-theme="dark"\]\)\s+\.app-phone/)
  assert.match(phoneCss, /--ph-frost:\s*color-mix\(in srgb,\s*var\(--surface\) 88%,\s*transparent\);/)
  assert.match(phoneCss, /--ph-cell:\s*var\(--surface-card\);/)
  assert.match(phoneCss, /--ph-user-bubble:\s*var\(--surface-2\);/)

  // P1-1: .chat-draft and .chat-companion-slot override height: 100% so bottom 8px rounded corners never clip, and .is-left is framed
  assert.match(chatCss, /\.page\.chat:not\(\.chat-phone\)\s*>\s*:is\(\.chat-conv,\s*\.chat-draft,\s*\.chat-no-selection\)\s*\{\s*height:\s*auto;/)
  assert.match(chatCss, /\.page\.chat:not\(\.chat-phone\)\s*>\s*\.chat-companion-slot\.is-left\s*\{\s*height:\s*auto !important;/)
  assert.match(chatCss, /\.page\.chat:not\(\.chat-phone\)\s*>\s*\.chat-companion-slot\.is-right\s*\{\s*height:\s*auto !important;/)

  // P1-2: Dark cards-mode open project uses var(--surface-3) (visible on all 5 dark accents) & chat-ext hover/active match Scheme A
  assert.match(chatCss, /:root\[data-theme="dark"\]\s+\.chat-list\[data-sidebar-style="cards"\]\s+\.chat-proj-item\.is-open\s+\.chat-session-row\.is-sel\s*\{\s*background:\s*var\(--surface-3\);/)
  assert.match(chatExtCss, /\.chat-session-row\.is-sel\s*\+\s*\.chat-session-actions\s*\{\s*background:\s*linear-gradient\(90deg,\s*transparent 0,\s*var\(--nav-active-bg/)

  // P1-3: Dark Today Kanban .tb-col no longer overrides --tray-bg back to --surface-2
  assert.doesNotMatch(todayCss, /:root\[data-theme="dark"\]\s+\.tb-col\s*\{\s*background:\s*var\(--surface-2\);\s*\}/)

  // P1-4: Active pill ring uses inset box-shadow so overflow-x: hidden scroll containers never clip the left hairline
  assert.match(chatCss, /inset 0 0 0 1px var\(--nav-active-border/)
  assert.match(docsCss, /\.docs-side-qitem\.is-active\s*\{[\s\S]*?background:\s*var\(--nav-active-bg/)
  assert.match(docsCss, /\.docs-side-memory-btn\.is-cur\s*\{[\s\S]*?background:\s*var\(--nav-active-bg/)

  // P1-5: No invisible color-mix(--bg, --surface-card) hover/tray seams left in Docs
  assert.doesNotMatch(docsCss, /color-mix\(in srgb,\s*var\(--bg\)\s+\d+%,\s*var\(--surface-card\)\)/)

  // P2: Shell hides rail separator when secondary sidebar is collapsed without beating dock-morph specificity; dsh-theme drops hardcoded #070708
  assert.match(shellCss, /:where\(:has\(\.page-slot\[data-active="on"\]\s+:is\(\.chat-list,\s*\.docs-side,\s*\.inbox-rail\)\)\)\s*>\s*\.sidebar/)
  assert.doesNotMatch(dshThemeCss, /--dsw-alias-label-primary-inverted:\s*#070708/)
})
