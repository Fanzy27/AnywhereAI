import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  CHAT_DOCK_W,
  CHAT_EXPANDED_DEFAULT_W,
  CHAT_EXPANDED_MAX_W,
  CHAT_MORPH_START_W,
  CHAT_RAIL_W,
  computeDockMorphVars,
  mergedRailWidthFor,
  mergedTotalXFor,
  morphProgressForWidth,
  paneWidthForMergedTotalX,
  settleTargetWidth,
  stepSpring,
} from '../src/pages/chat/chatDockMorph.ts'
import zhChat from '../src/i18n/zh/chat.ts'
import enChat from '../src/i18n/en/chat.ts'

test('chatDockMorph keeps divider locked 1:1 to pointer while merging outer 50px rail', () => {
  assert.equal(morphProgressForWidth(CHAT_EXPANDED_DEFAULT_W), 0)
  assert.equal(morphProgressForWidth(CHAT_MORPH_START_W), 0)
  assert.equal(morphProgressForWidth(CHAT_DOCK_W), 1)
  assert.equal(mergedRailWidthFor(CHAT_EXPANDED_DEFAULT_W), CHAT_RAIL_W)
  assert.equal(mergedRailWidthFor(CHAT_DOCK_W), 0)
  assert.equal(mergedTotalXFor(CHAT_DOCK_W), CHAT_DOCK_W)
  assert.equal(mergedTotalXFor(CHAT_EXPANDED_DEFAULT_W), CHAT_RAIL_W + CHAT_EXPANDED_DEFAULT_W)

  // Every single pixel across the drag range [68..470] inverts cleanly to < 0.01px error
  let maxErr = 0
  let prevPaneW = 0
  for (let x = CHAT_DOCK_W; x <= CHAT_RAIL_W + CHAT_EXPANDED_MAX_W; x += 1) {
    const paneW = paneWidthForMergedTotalX(x)
    const reconstructedX = mergedTotalXFor(paneW)
    const err = Math.abs(reconstructedX - x)
    if (err > maxErr) maxErr = err
    assert.ok(paneW >= prevPaneW - 1e-6, `paneW must be monotonically non-decreasing at x=${x}`)
    prevPaneW = paneW
  }
  assert.ok(maxErr < 0.01, `expected < 0.01px cursor-lock error, got ${maxErr}`)
})

test('settleTargetWidth respects position and release flick velocity', () => {
  assert.deepEqual(settleTargetWidth(100, 0, 268), { targetW: CHAT_DOCK_W, collapsed: true })
  assert.deepEqual(settleTargetWidth(175, 0, 268), { targetW: 268, collapsed: false })
  // Fast leftward flick from 165px still collapses cleanly
  assert.deepEqual(settleTargetWidth(165, -700, 268), { targetW: CHAT_DOCK_W, collapsed: true })
  // Fast rightward flick from 115px still expands cleanly
  assert.deepEqual(settleTargetWidth(115, 700, 280), { targetW: 280, collapsed: false })
})

test('stepSpring converges smoothly to both collapsed and expanded targets without oscillation', () => {
  for (const [start, target] of [[268, CHAT_DOCK_W], [CHAT_DOCK_W, 268]] as const) {
    let pos = start
    let vel = 0
    let settled = false
    let steps = 0
    while (!settled && steps < 180) {
      const next = stepSpring(pos, vel, target, 1 / 60)
      pos = next.pos
      vel = next.vel
      settled = next.settled
      steps++
      assert.ok(pos >= CHAT_DOCK_W - 2 && pos <= 270, `spring stayed bounded without wild overshoot: ${pos}`)
    }
    assert.equal(settled, true, `spring settled cleanly (${start} -> ${target})`)
    assert.equal(pos, target)
    assert.ok(steps < 90, `spring converged promptly in ${steps} frames`)
  }
})

test('computeDockMorphVars produces clean expanded and docked endpoints', () => {
  const exp = computeDockMorphVars(268)
  assert.equal(exp.listW, '268.00px')
  assert.equal(exp.railW, '50.00px')
  assert.equal(exp.p, '0.0000')
  assert.equal(exp.textOpacity, '1.0000')
  assert.equal(exp.headerHeight, '50.00px')
  assert.equal(exp.dotOpacity, '0.0000')
  assert.equal(exp.compactFooterOpacity, '0.0000')

  const dock = computeDockMorphVars(CHAT_DOCK_W)
  assert.equal(dock.listW, '68.00px')
  assert.equal(dock.railW, '0.00px')
  assert.equal(dock.p, '1.0000')
  assert.equal(dock.textOpacity, '0.0000')
  assert.equal(dock.headerHeight, '0.00px')
  assert.equal(dock.dotOpacity, '1.0000')
  assert.equal(dock.compactFooterOpacity, '1.0000')
})

test('Desktop merged single-rail icon dock wiring preserves Shell rail merge, all Bot icons, and clean copy', () => {
  const chatSrc = readFileSync(new URL('../src/pages/chat/index.tsx', import.meta.url), 'utf8')
  const shellCss = readFileSync(new URL('../src/styles/shell.css', import.meta.url), 'utf8')
  const chatCss = readFileSync(new URL('../src/pages/chat/chat.css', import.meta.url), 'utf8')

  assert.ok(shellCss.includes('.app-compact.app-desktop.app-chat:not(.is-rail-collapsed)'), 'shell.css merges outer 50px rail only on active desktop Chat')
  assert.ok(chatSrc.includes('expanded: keepersShowAll || dockMode || dockMorphing'), 'dock mode displays all project keeper icons without 6-item truncation')
  assert.ok(chatSrc.includes('data-testid="chat-dock-bots-overlay"'), 'collapsing from Projects tab reveals all Bot icons')
  assert.ok(chatSrc.includes('data-testid="chat-dock-hub-btn"'), 'merged dock surfaces bottom hub button for pages & Work Agents')
  assert.ok(chatCss.includes('.chat-list[data-dock-enabled="on"]'), 'chat.css implements continuous CSS-var dock morph')
  assert.match(chatCss, /\.chat-tab-bar\s*\{[^}]*position:\s*relative;[^}]*z-index:\s*\d+/s, '.chat-tab-bar establishes stacking layer above .chat-sessions-scroll')
  assert.match(chatCss, /\.chat-create-menu\s*\{[^}]*position:\s*fixed;[^}]*z-index:\s*60/s, '.chat-create-menu floats above sidebar content via fixed portal positioning')
  assert.ok(chatSrc.includes('createMenuPopoverRef') && chatSrc.includes('data-testid="bots-create-menu"'), 'bots create menu portals cleanly to document.body above sidebar list')
  assert.match(chatCss, /\.chat-list\[data-dock-morph="on"\]\s+\.chat-bots-empty-hint\s*\{[^}]*overflow:\s*hidden/s, 'empty Bot hint collapses smoothly during dock morph')
  assert.match(chatCss, /\.chat-list\[data-dock-mode="on"\]\s+\.chat-bots-empty-hint\s*\{[^}]*display:\s*none/s, 'empty Bot hint is hidden in collapsed 68px icon dock')
  assert.match(
    chatCss,
    /\.chat-list\[data-dock-morph="on"\]\s+\.chat-sessions-scroll,\s*\.chat-list\[data-dock-mode="on"\]\s+\.chat-sessions-scroll\s*\{[^}]*scrollbar-gutter:\s*auto;[^}]*scrollbar-width:\s*none;/s,
    'collapsed/morphing 68px dock drops scrollbar-gutter and hides classic scrollbars so bot tiles never shear on the right',
  )
  assert.match(
    chatCss,
    /\.chat-list\[data-dock-morph="on"\]\s+\.chat-sessions-scroll::-webkit-scrollbar,\s*\.chat-list\[data-dock-mode="on"\]\s+\.chat-sessions-scroll::-webkit-scrollbar\s*\{[^}]*display:\s*none;/s,
    'collapsed/morphing dock hides webkit scrollbar track width too',
  )
  assert.match(
    chatCss,
    /\.chat-list\[data-dock-mode="on"\]\s+\[data-bot-card="true"\]\s*\{[^}]*overflow:\s*visible;/s,
    'settled dock bot cards keep badges and scaled tiles unclipped',
  )
  assert.match(
    chatCss,
    /\.chat-list\[data-dock-enabled="on"\]\s+\[data-bot-card="true"\][\s\S]*?padding-left:\s*calc\(9px - 4px \* var\(--chat-dock-ease, 0\)\);[\s\S]*?padding-right:\s*calc\(9px - 4px \* var\(--chat-dock-ease, 0\)\);/,
    'docked 48px bot card uses symmetric 5px horizontal padding around the 36px tile (1+5+36+5+1=48)',
  )

  const dockKeys = Object.keys(zhChat).filter((k) => k.startsWith('chat.dock.'))
  assert.ok(dockKeys.length >= 6, 'chat.dock.* i18n keys added')
  for (const key of dockKeys) {
    assert.ok(enChat[key], `en translation exists for ${key}`)
    assert.equal(zhChat[key].includes('·'), false, `zh ${key} avoids middle dot`)
    assert.equal(enChat[key].includes('·'), false, `en ${key} avoids middle dot`)
  }
})
