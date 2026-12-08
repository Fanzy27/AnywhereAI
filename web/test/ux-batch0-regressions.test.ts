import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(here, '..')
const cacheRoot = join(webDir, 'node_modules', '.cache', 'ux-batch0-regressions-test')

const loadTs = async <T = Record<string, unknown>>(rel: string): Promise<T> => {
  const entry = resolve(here, rel)
  mkdirSync(cacheRoot, { recursive: true })
  const tmpDir = mkdtempSync(join(cacheRoot, 'mod-'))
  const outFile = join(tmpDir, 'bundle.mjs')
  try {
    await build({
      entryPoints: [entry],
      outfile: outFile,
      bundle: true,
      format: 'esm',
      platform: 'node',
      jsx: 'automatic',
      external: ['react', 'react-dom', 'react-dom/*', 'lucide-react', 'zustand', 'zod', 'qrcode'],
      logLevel: 'silent',
      define: { 'import.meta.env': '{}' },
      plugins: [{
        name: 'stub-css-and-assets',
        setup(b) {
          b.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: 'empty-css' }))
          b.onLoad({ filter: /.*/, namespace: 'empty-css' }, () => ({ contents: '', loader: 'js' }))
          b.onResolve({ filter: /\.svg(\?raw)?$/ }, (args) => ({ path: args.path, namespace: 'stub-svg' }))
          b.onLoad({ filter: /.*/, namespace: 'stub-svg' }, () => ({ contents: 'export default "<svg></svg>"', loader: 'js' }))
          b.onResolve({ filter: /\.md\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-md' }))
          b.onLoad({ filter: /.*/, namespace: 'stub-md' }, () => ({ contents: 'export default ""', loader: 'js' }))
          b.onLoad({ filter: /web[\\/]src[\\/]lib[\\/]i18n\.tsx$/ }, (args) => {
            const src = readFileSync(args.path, 'utf8').replace(/import\.meta\.glob\([^)]*\)/g, '{}')
            return { contents: src, loader: 'tsx' }
          })
        },
      }],
    })
    return (await import(pathToFileURL(outFile).href)) as T
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

test('A1 ContextMenu: clamps within viewport margins, flips on bottom-right overflow, and normalizes separators', async () => {
  const mod = await loadTs<typeof import('../src/ui/ContextMenu.tsx')>('../src/ui/ContextMenu.tsx')

  const normal = mod.computeContextMenuPosition({
    anchor: { kind: 'point', x: 120, y: 150 },
    menuWidth: 200,
    menuHeight: 160,
    viewportWidth: 1440,
    viewportHeight: 900,
  })
  assert.deepEqual(normal, { left: 120, top: 150 })

  const flipped = mod.computeContextMenuPosition({
    anchor: { kind: 'point', x: 1400, y: 870 },
    menuWidth: 220,
    menuHeight: 240,
    viewportWidth: 1440,
    viewportHeight: 900,
  })
  assert.ok(flipped.left + 220 <= 1440 - 8, 'menu right edge must stay within viewport margin')
  assert.ok(flipped.top + 240 <= 900 - 8, 'menu bottom edge must stay within viewport margin')
  assert.ok(flipped.left >= 8 && flipped.top >= 8)

  const rectFlippedUp = mod.computeContextMenuPosition({
    anchor: { kind: 'rect', rect: { left: 180, right: 208, top: 840, bottom: 868 } },
    menuWidth: 200,
    menuHeight: 180,
    viewportWidth: 1440,
    viewportHeight: 900,
  })
  assert.ok(rectFlippedUp.top + 180 <= 840, 'rect-anchored menu near bottom must flip upward above anchor')

  const cleaned = mod.normalizeContextMenuItems([
    { kind: 'separator' },
    { id: 'a', label: 'A', onSelect: () => {} },
    { kind: 'separator' },
    { kind: 'separator' },
    { id: 'b', label: 'B', onSelect: () => {} },
    { kind: 'separator' },
  ])
  assert.equal(cleaned.length, 3)
  assert.equal(cleaned[0]?.kind, undefined)
  assert.equal(cleaned[1]?.kind, 'separator')
  assert.equal(cleaned[2]?.kind, undefined)
})

test('CHAT-02 autoscroll: touch-drag upward (>4px) immediately detaches auto-follow when content exists above', async () => {
  const mod = await loadTs<typeof import('../src/features/chat/engine/autoscroll.ts')>('../src/features/chat/engine/autoscroll.ts')
  const atBottom = { scrollTop: 1200, scrollHeight: 2000, clientHeight: 800 }
  const noAbove = { scrollTop: 0, scrollHeight: 800, clientHeight: 800 }

  assert.equal(mod.readerGestureLeavesEnd({ kind: 'touch-drag', deltaY: 8 }, atBottom), true)
  assert.equal(mod.readerGestureLeavesEnd({ kind: 'touch-drag', deltaY: 2 }, atBottom), false)
  assert.equal(mod.readerGestureLeavesEnd({ kind: 'touch-drag', deltaY: -12 }, atBottom), false)
  assert.equal(mod.readerGestureLeavesEnd({ kind: 'touch-drag', deltaY: 20 }, noAbove), false)
})

test('INB-02 mobileInboxModel: computeMobileEligibleKeys never leaks eligible items from hidden tabs', async () => {
  const mod = await loadTs<typeof import('../src/pages/inbox/mobileInboxModel.ts')>('../src/pages/inbox/mobileInboxModel.ts')
  const items = [
    { key: 'dec-1', group: 'decisions', kindLabel: '审批', icon: 'shield', tone: 'terra', title: 'Approve', blocking: true, batchEligible: false, sortTs: 4 },
    { key: 'acc-1', group: 'acceptances', kindLabel: '验收', icon: 'check', tone: 'agent', title: 'Accept', blocking: true, batchEligible: false, sortTs: 3 },
    { key: 'prop-1', group: 'proposals', kindLabel: '建议', icon: 'spark', tone: 'ok', title: 'Patch', blocking: false, batchEligible: true, sortTs: 2 },
    { key: 'cand-1', group: 'candidates', kindLabel: '候选', icon: 'file', tone: 'ok', title: 'Doc', blocking: false, batchEligible: true, sortTs: 1 },
  ] as unknown as Parameters<typeof mod.computeMobileEligibleKeys>[0]

  assert.deepEqual(mod.computeMobileEligibleKeys(items, 'cards', 'decisions'), [])
  assert.deepEqual(mod.computeMobileEligibleKeys(items, 'cards', 'acceptances'), [])
  assert.deepEqual(mod.computeMobileEligibleKeys(items, 'cards', 'completed'), [])
  assert.deepEqual(mod.computeMobileEligibleKeys(items, 'cards', 'proposals'), ['prop-1'])
  assert.deepEqual(mod.computeMobileEligibleKeys(items, 'cards', 'candidates'), ['cand-1'])
  assert.deepEqual(mod.computeMobileEligibleKeys(items, 'cards', 'all'), ['prop-1', 'cand-1'])
})

test('BOT-03 Agents: classifyAgentManageRow maps project keepers to projectKeeper action instead of delete', async () => {
  const mod = await loadTs<typeof import('../src/pages/settings/Agents.tsx')>('../src/pages/settings/Agents.tsx')
  const projectRow = mod.classifyAgentManageRow(
    { id: 'bot_proj_1', kind: 'server-bot', name: 'Project Keeper', deviceId: null, projectId: 'proj_1' },
    { projectBotIds: new Set(['bot_proj_1']), projectId: 'proj_1' },
  )
  assert.equal(projectRow.action, 'projectKeeper')

  const customBotRow = mod.classifyAgentManageRow(
    { id: 'bot_custom_1', kind: 'server-bot', name: 'Research Bot', deviceId: null },
    { projectBotIds: new Set(['bot_proj_1']) },
  )
  assert.equal(customBotRow.action, 'delete')
})

test('SHELL-02 router: malformed percent-encoded hash never throws', async () => {
  const mod = await loadTs<typeof import('../src/lib/router.tsx')>('../src/lib/router.tsx')
  assert.doesNotThrow(() => mod.parseHashRoute('#/docs/%ZZ/bad%E0%A4%A'))
  const parsed = mod.parseHashRoute('#/docs/%ZZ')
  assert.equal(parsed.page, 'docs')
  assert.equal(parsed.param, '%ZZ')
})

test('SHELL-03 & NOTIF-01 native: direct chat root returns null to minimize, docs root returns settings, and quiet hours silences notifyNow', async () => {
  const prevWin = (globalThis as Record<string, unknown>).window
  const prevNotif = (globalThis as Record<string, unknown>).Notification
  let notifiedCount = 0
  ;(globalThis as Record<string, unknown>).window = {
    aaNative: {
      notify: async () => { notifiedCount += 1; return true },
    },
  }
  try {
    const mod = await loadTs<typeof import('../src/lib/native.ts')>('../src/lib/native.ts')
    assert.equal(mod.resolvePhoneBackHash('#/chat/se_chief', { directChatRoot: true }), null)
    assert.equal(mod.resolvePhoneBackHash('#/chat/se_chief', { directChatRoot: false }), '#/chat')
    assert.equal(mod.resolvePhoneBackHash('#/docs'), '#/settings')

    // All-day quiet window silences proactive notifications while allowing urgent bypass
    mod.setActiveQuietHours({
      enabled: true,
      start: '00:00',
      end: '23:59',
      timezone: 'UTC',
      categories: { reports: true, proactive: true, approval: true, urgent: false },
      onEnd: 'discard',
    })
    const fixedNoonUtc = Date.UTC(2026, 11, 7, 12, 0, 0)
    const silenced = await mod.notifyNow('Title', 'Body', { category: 'proactive', nowMs: fixedNoonUtc })
    assert.equal(silenced, false)
    assert.equal(notifiedCount, 0)

    const allowedUrgent = await mod.notifyNow('Urgent', 'Now', { category: 'urgent', nowMs: fixedNoonUtc })
    assert.equal(allowedUrgent, true)
    assert.equal(notifiedCount, 1)

    mod.setActiveQuietHours(null)
  } finally {
    ;(globalThis as Record<string, unknown>).window = prevWin
    ;(globalThis as Record<string, unknown>).Notification = prevNotif
  }
})

test('CHAT-04 & §8 static guards: Escape never denies approval, OrcaJumpToLatest avoids duplicate count, and phone.css keeps .mob-b-quick-ok absolute', () => {
  const decisionSrc = readFileSync(resolve(webDir, 'src/features/chat/decisionCards.tsx'), 'utf8')
  const escIdx = decisionSrc.indexOf("event.key === 'Escape'")
  assert.ok(escIdx > 0, 'ApprovalPrompt should handle Escape safely')
  const escBlock = decisionSrc.slice(escIdx, escIdx + 360)
  assert.ok(!escBlock.includes("choose(") && !escBlock.includes("'deny'"), 'Escape key inside ApprovalPrompt must NEVER trigger deny')

  const jumpSrc = readFileSync(resolve(webDir, 'src/features/orca-chat/OrcaJumpToLatest.tsx'), 'utf8')
  assert.ok(jumpSrc.includes("<span>{t('cx.jump')}</span>") && !jumpSrc.includes('<span>{label}</span>'), 'OrcaJumpToLatest must not render both numbered label and numeric badge')

  const phoneCss = readFileSync(resolve(webDir, 'src/styles/phone.css'), 'utf8')
  assert.match(phoneCss, /\.app-phone\s+\.mob-b-quick-ok\s*\{[^}]*position:\s*absolute/, 'phone.css must preserve position: absolute on .mob-b-quick-ok')
})
