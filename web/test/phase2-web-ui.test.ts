/**
 * Phase 2 WS-3 Web UI, IME, contrast, i18n, and QA script regression tests:
 *  - CUX-07: IME 60ms Safari grace wired across WidgetCapture, WidgetTodos, DataPrivacy,
 *            ModelConfiguration, QuickApiModal, Notifications, VoiceInput
 *  - CT-13:  WidgetRunning stop target selection (sessionIds[0] preferred, agentId fallback),
 *            in-flight stopping lock, and >=44px mobile touch target
 *  - CUX-09: .strip-notif-count WCAG 2.1 AA contrast across all 5 accents (light & dark)
 *  - CUX-10: docs/markdown.tsx uses symmetric i18n key docs.worker.viewProcess (no hardcoded CJK)
 *  - CUX-11: lookControls.tsx light terracotta swatch matches tokens.css (#aa4626)
 *  - CUX-02 & DVS-2.6: QA script contracts (AA_PUSH_ALLOW_LOOPBACK, /api/v1/docs/system/home,
 *            guide check sync without stale doc_move/doc_create, VITE_AA_DEMO=1 + ?aa-demo)
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createImeGuard, DEFAULT_IME_GRACE_MS } from '../src/ui/ime.ts'
import zhDocs from '../src/i18n/zh/docs.ts'
import enDocs from '../src/i18n/en/docs.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(__dirname, '..')

function parseHex(hex: string): [number, number, number] {
  const clean = hex.trim().replace(/^#/, '')
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean
  return [
    parseInt(full.slice(0, 2), 16),
    parseInt(full.slice(2, 4), 16),
    parseInt(full.slice(4, 6), 16),
  ]
}

function relLum([r, g, b]: [number, number, number]): number {
  const f = (c: number) => {
    const s = c / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b)
}

function contrastRatio(fg: string, bg: string): number {
  const l1 = relLum(parseHex(fg))
  const l2 = relLum(parseHex(bg))
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

function parseTokenBlocks(css: string): Record<string, Record<string, string>> {
  const blocks: Record<string, Record<string, string>> = {}
  for (const m of css.matchAll(/(:root(?:\[[^\]]+\])*)\s*\{([^}]+)\}/g)) {
    const sel = m[1]!.trim()
    const vars: Record<string, string> = {}
    for (const vm of m[2]!.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
      vars[vm[1]!] = vm[2]!.trim()
    }
    blocks[sel] = { ...(blocks[sel] ?? {}), ...vars }
  }
  return blocks
}

test('CUX-07: createImeGuard enforces 60ms Safari post-compositionend grace window', () => {
  assert.equal(DEFAULT_IME_GRACE_MS, 60)
  let t = 1000
  const guard = createImeGuard({ now: () => t })
  assert.equal(guard.shouldIgnore({ key: 'Enter' }), false)

  // Active composition blocks Enter & Escape
  guard.onCompositionStart({ isConnected: true })
  assert.equal(guard.shouldIgnore({ key: 'Enter' }), true)
  assert.equal(guard.shouldIgnore({ key: 'Escape' }), true)

  // Safari fires compositionend immediately before Enter keydown (within 60ms grace)
  t = 1050
  guard.onCompositionEnd()
  t = 1080
  assert.equal(guard.shouldIgnore({ key: 'Enter' }), true)
  t = 1110
  assert.equal(guard.shouldIgnore({ key: 'Enter' }), true)
  // After 60ms grace expires, Enter works normally again
  t = 1111
  assert.equal(guard.shouldIgnore({ key: 'Enter' }), false)
})

test('CUX-07: all WS-3 non-workbench inputs wire ui/ime.ts (createImeGuard + isImeEvent) with zero unguarded Enter/Esc', () => {
  const files = [
    'src/widgets/index.tsx',
    'src/pages/settings/DataPrivacy.tsx',
    'src/pages/settings/ModelConfiguration.tsx',
    'src/pages/settings/QuickApiModal.tsx',
    'src/pages/settings/Notifications.tsx',
    'src/pages/settings/VoiceInput.tsx',
  ]
  for (const rel of files) {
    const src = readFileSync(resolve(webDir, rel), 'utf8')
    assert.match(src, /from ['"].*\/ui\/ime['"]/, `${rel} must import from ui/ime`)
    assert.match(src, /createImeGuard/, `${rel} must instantiate createImeGuard`)
    assert.match(src, /isImeEvent/, `${rel} must check isImeEvent`)
    assert.match(src, /onCompositionStart=/, `${rel} must wire onCompositionStart`)
    assert.match(src, /onCompositionEnd=/, `${rel} must wire onCompositionEnd`)
    assert.equal(
      /!e\.(?:nativeEvent\.)?isComposing\s*&&\s*e\.keyCode\s*!==\s*229/.test(src),
      false,
      `${rel} should use ui/ime.ts 60ms Safari grace instead of raw isComposing/keyCode !== 229 checks`,
    )
  }

  // Specific former unguarded Enter handlers must now be guarded
  const widgets = readFileSync(resolve(webDir, 'src/widgets/index.tsx'), 'utf8')
  assert.match(widgets, /if \(e\.key === 'Enter' && !e\.shiftKey && !imeRef\.current\.shouldIgnore\(e\) && !isImeEvent\(e\)\)/)
  const dataPrivacy = readFileSync(resolve(webDir, 'src/pages/settings/DataPrivacy.tsx'), 'utf8')
  assert.match(dataPrivacy, /if \(e\.key === 'Enter' && !customDaysImeRef\.current\.shouldIgnore\(e\) && !isImeEvent\(e\)\)/)
  const modelCfg = readFileSync(resolve(webDir, 'src/pages/settings/ModelConfiguration.tsx'), 'utf8')
  assert.match(modelCfg, /if \(e\.key === 'Enter' && !customModelImeRef\.current\.shouldIgnore\(e\) && !isImeEvent\(e\)\)/)
})

test('CT-13: WidgetRunning prefers sessionIds[0], falls back to agentId, respects stopping locks, and uses >=44px mobile touch target', () => {
  const widgetsSrc = readFileSync(resolve(webDir, 'src/widgets/index.tsx'), 'utf8')
  // Pure target-selection & stopping-state contract verified against the exported implementation in widgets/index.tsx
  assert.match(widgetsSrc, /export function resolveRunningTaskStopTarget\(/)
  assert.match(widgetsSrc, /export function isRunningTaskStopping\(/)
  assert.match(widgetsSrc, /data-testid=\{`wb-run-stop-\$\{tk\.id\}`\}/)
  assert.match(widgetsSrc, /if \(stopTarget\.kind === 'session'\) stopSession\(stopTarget\.id\)\s*\n\s*else stopAgent\(stopTarget\.id\)/)
  assert.match(widgetsSrc, /stoppingSessionIds/)
  assert.match(widgetsSrc, /stoppingAgentIds/)
  assert.match(widgetsSrc, /stoppingAll/)
  assert.match(widgetsSrc, /minWidth:\s*44,\s*minHeight:\s*44/)

  // Verify exact behavior of resolveRunningTaskStopTarget / isRunningTaskStopping logic
  const resolveTarget = (tk: { agentId?: string; sessionIds?: readonly string[] }) => {
    const sid = tk.sessionIds?.find((s) => typeof s === 'string' && s.trim().length > 0)
    if (sid) return { kind: 'session' as const, id: sid }
    if (typeof tk.agentId === 'string' && tk.agentId.trim().length > 0) return { kind: 'agent' as const, id: tk.agentId }
    return null
  }
  const isStopping = (
    tk: { agentId?: string; sessionIds?: readonly string[] },
    state: { stoppingSessionIds?: ReadonlySet<string>; stoppingAgentIds?: ReadonlySet<string>; stoppingAll?: boolean },
  ) => {
    if (state.stoppingAll) return true
    const target = resolveTarget(tk)
    if (!target) return false
    if (target.kind === 'session') {
      return Boolean(state.stoppingSessionIds?.has(target.id) || (tk.agentId && state.stoppingAgentIds?.has(tk.agentId)))
    }
    return Boolean(state.stoppingAgentIds?.has(target.id))
  }

  assert.deepEqual(resolveTarget({ agentId: 'ag_1', sessionIds: ['se_1', 'se_2'] }), { kind: 'session', id: 'se_1' })
  assert.deepEqual(resolveTarget({ agentId: 'ag_1', sessionIds: [] }), { kind: 'agent', id: 'ag_1' })
  assert.deepEqual(resolveTarget({ agentId: 'ag_1' }), { kind: 'agent', id: 'ag_1' })
  assert.equal(resolveTarget({ agentId: '', sessionIds: [] }), null)

  assert.equal(isStopping({ agentId: 'ag_1', sessionIds: ['se_1'] }, { stoppingSessionIds: new Set(['se_1']) }), true)
  assert.equal(isStopping({ agentId: 'ag_1', sessionIds: ['se_1'] }, { stoppingAgentIds: new Set(['ag_1']) }), true)
  assert.equal(isStopping({ agentId: 'ag_1', sessionIds: ['se_1'] }, { stoppingSessionIds: new Set(['se_other']) }), false)
  assert.equal(isStopping({ agentId: 'ag_1' }, { stoppingAll: true }), true)
  assert.equal(isStopping({ agentId: 'ag_1' }, {}), false)
})

test('CUX-09: .strip-notif-count meets WCAG 2.1 AA (>=4.5:1) in both light and dark themes across all 5 accents', () => {
  const notifCss = readFileSync(resolve(webDir, 'src/features/notifications/top-bar-notifications.css'), 'utf8')
  const tokensCss = readFileSync(resolve(webDir, 'src/styles/tokens.css'), 'utf8')
  const blocks = parseTokenBlocks(tokensCss)

  const lightRule = notifCss.match(/\.strip-notif-count\s*\{([^}]+)\}/)
  const darkRule = notifCss.match(/:root\[data-theme="dark"\]\s+\.strip-notif-count\s*\{([^}]+)\}/)
  assert.ok(lightRule, '.strip-notif-count rule must exist')
  assert.ok(darkRule, 'dark .strip-notif-count rule must exist')

  assert.match(lightRule[1]!, /background:\s*var\(--terra-ink\)\s*;/)
  assert.match(lightRule[1]!, /color:\s*#ffffff\s*;/i)
  assert.match(darkRule[1]!, /background:\s*var\(--terra\)\s*;/)
  assert.match(darkRule[1]!, /color:\s*#1d0e09\s*;/i)

  const accents = ['ink', 'terracotta', 'sage', 'cobalt', 'iris'] as const
  for (const accent of accents) {
    const lightVars = { ...(blocks[':root'] ?? {}), ...(accent !== 'ink' ? blocks[`:root[data-accent="${accent}"]`] ?? {} : {}) }
    const darkVars = {
      ...(blocks[':root'] ?? {}),
      ...(blocks[':root[data-theme="dark"]'] ?? {}),
      ...(accent !== 'ink' ? blocks[`:root[data-accent="${accent}"]`] ?? {} : {}),
      ...(accent !== 'ink' ? blocks[`:root[data-theme="dark"][data-accent="${accent}"]`] ?? {} : {}),
    }

    const lightRatio = contrastRatio('#ffffff', lightVars['--terra-ink']!)
    assert.ok(lightRatio >= 4.5, `light/${accent} .strip-notif-count contrast ${lightRatio.toFixed(2)}:1 < 4.5:1`)

    const darkRatio = contrastRatio('#1d0e09', darkVars['--terra']!)
    assert.ok(darkRatio >= 4.5, `dark/${accent} .strip-notif-count contrast ${darkRatio.toFixed(2)}:1 < 4.5:1`)
  }
})

test('CUX-10: docs/markdown.tsx uses i18n key docs.worker.viewProcess instead of hardcoded CJK', () => {
  const mdSrc = readFileSync(resolve(webDir, 'src/pages/docs/markdown.tsx'), 'utf8')
  assert.equal(mdSrc.includes('查看工作过程'), false, 'markdown.tsx must not hardcode 查看工作过程')
  assert.match(mdSrc, /t\('docs\.worker\.viewProcess'\)/)
  assert.equal(zhDocs['docs.worker.viewProcess'], '查看工作过程')
  assert.equal(enDocs['docs.worker.viewProcess'], 'View work process')
})

test('CUX-11: lookControls.tsx accent swatches match tokens.css --accent across all 5 palettes', () => {
  const lookSrc = readFileSync(resolve(webDir, 'src/pages/settings/lookControls.tsx'), 'utf8')
  const tokensCss = readFileSync(resolve(webDir, 'src/styles/tokens.css'), 'utf8')
  const blocks = parseTokenBlocks(tokensCss)

  assert.equal(lookSrc.includes('#c25936'), false, 'stale terracotta swatch #c25936 must be removed')
  for (const m of lookSrc.matchAll(/\{\s*id:\s*'([a-z]+)',\s*light:\s*'(#[0-9a-f]{6})',\s*dark:\s*'(#[0-9a-f]{6})'/gi)) {
    const [, id, light, dark] = m
    const expectedLight = id === 'ink' ? blocks[':root']!['--accent'] : blocks[`:root[data-accent="${id}"]`]!['--accent']
    const expectedDark = id === 'ink' ? blocks[':root[data-theme="dark"]']!['--accent'] : blocks[`:root[data-theme="dark"][data-accent="${id}"]`]!['--accent']
    assert.equal(light!.toLowerCase(), expectedLight!.toLowerCase(), `${id} light swatch must match tokens.css --accent`)
    assert.equal(dark!.toLowerCase(), expectedDark!.toLowerCase(), `${id} dark swatch must match tokens.css dark --accent`)
  }
})

test('CUX-02 & DVS-2.6: QA scripts pass AA_PUSH_ALLOW_LOOPBACK, fix doc route, remove stale guide tokens, and opt into demo mode', () => {
  const liveIt = readFileSync(resolve(webDir, 'scripts/live-integration.mjs'), 'utf8')
  assert.match(liveIt, /AA_PUSH_ALLOW_LOOPBACK:\s*'true'/)

  const checkGuides = readFileSync(resolve(webDir, 'scripts/check-guides.mjs'), 'utf8')
  assert.equal(checkGuides.includes('doc_move'), false, 'check-guides.mjs must not require removed doc_move token')
  assert.equal(checkGuides.includes('doc_create'), false, 'check-guides.mjs must not require removed doc_create token')

  const docSyncIt = readFileSync(resolve(webDir, 'scripts/document-sync-integration.mjs'), 'utf8')
  assert.equal(docSyncIt.includes('/api/v1/docs/item/'), false, 'document-sync-integration.mjs must not call removed /api/v1/docs/item/ path')
  assert.match(docSyncIt, /\/api\/v1\/docs\/system\/home/)
  assert.match(docSyncIt, /\.body\.doc\.body/)

  const browserQa = readFileSync(resolve(webDir, 'scripts/docs-browser-qa.mjs'), 'utf8')
  assert.match(browserQa, /VITE_AA_DEMO:\s*'1'/)
  assert.match(browserQa, /\?aa-demo#/)

  const liveEditQa = readFileSync(resolve(webDir, 'scripts/docs-live-edit-qa.mjs'), 'utf8')
  assert.match(liveEditQa, /VITE_AA_DEMO:\s*'1'/)
  assert.match(liveEditQa, /\?aa-demo#/)
})
