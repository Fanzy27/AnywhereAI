import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(__dirname, '..')

function parseColor(str: string, bgRgb: [number, number, number] = [255, 255, 255]): [number, number, number] | null {
  const s = str.trim()
  if (s.startsWith('#')) {
    let hex = s.slice(1)
    if (hex.length === 3) hex = hex.split('').map((c) => c + c).join('')
    if (hex.length === 6) {
      return [
        parseInt(hex.slice(0, 2), 16),
        parseInt(hex.slice(2, 4), 16),
        parseInt(hex.slice(4, 6), 16),
      ]
    }
  }
  const m = s.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/)
  if (m) {
    const r = Number(m[1]), g = Number(m[2]), b = Number(m[3])
    const a = m[4] !== undefined ? Number(m[4]) : 1
    return [
      Math.round(r * a + bgRgb[0] * (1 - a)),
      Math.round(g * a + bgRgb[1] * (1 - a)),
      Math.round(b * a + bgRgb[2] * (1 - a)),
    ]
  }
  return null
}

function relLum([r, g, b]: [number, number, number]): number {
  const f = (c: number) => {
    const s = c / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b)
}

function contrastRatio(fg: [number, number, number], bg: [number, number, number]): number {
  const l1 = relLum(fg)
  const l2 = relLum(bg)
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

test('tokens.css semantic foreground/background pairs meet WCAG 2.1 AA across all 5 accents in light and dark themes', () => {
  const css = readFileSync(resolve(webDir, 'src/styles/tokens.css'), 'utf8')
  const blocks = parseTokenBlocks(css)
  const accents = ['ink', 'terracotta', 'sage', 'cobalt', 'iris'] as const
  const themes = ['light', 'dark'] as const

  const failures: string[] = []
  for (const theme of themes) {
    for (const accent of accents) {
      const vars: Record<string, string> = { ...(blocks[':root'] ?? {}) }
      if (theme === 'dark') Object.assign(vars, blocks[':root[data-theme="dark"]'] ?? {})
      if (accent !== 'ink') {
        Object.assign(vars, blocks[`:root[data-accent="${accent}"]`] ?? {})
        if (theme === 'dark') Object.assign(vars, blocks[`:root[data-theme="dark"][data-accent="${accent}"]`] ?? {})
      }
      const resolveColor = (token: string, bg: [number, number, number]): [number, number, number] | null => {
        if (token.startsWith('#')) return parseColor(token, bg)
        let v = vars[token]
        if (!v) return null
        const ref = v.match(/^var\((--[a-z0-9-]+)\)$/)
        if (ref) v = vars[ref[1]!]
        return v ? parseColor(v, bg) : null
      }

      const baseBg = resolveColor('--surface', [255, 255, 255])!
      const pairs: [string, string, number][] = [
        ['--text', '--bg', 4.5],
        ['--text', '--surface', 4.5],
        ['--text', '--surface-card', 4.5],
        ['--text', '--surface-2', 4.5],
        ['--text', '--surface-3', 4.5],
        ['--text-2', '--bg', 4.5],
        ['--text-2', '--surface', 4.5],
        ['--text-2', '--surface-card', 4.5],
        ['--text-2', '--surface-2', 4.5],
        ['--text-2', '--surface-3', 4.5],
        ['--text-3', '--bg', 4.5],
        ['--text-3', '--surface', 4.5],
        ['--text-3', '--surface-card', 4.5],
        ['--text-3', '--surface-float', 4.5],
        ['--text-3', '--surface-2', 4.5],
        ['--text-3', '--surface-3', 4.5],
        ['--on-accent', '--accent', 4.5],
        ['--on-accent', '--accent-hover', 4.5],
        ['--accent', '--accent-soft', 4.5],
        ['--accent', '--surface-card', 3.0],
        ['--ok', '--surface-card', 4.5],
        ['--ok', '--surface-2', 4.5],
        ['--ok', '--ok-soft', 4.5],
        ['--warn', '--surface-card', 4.5],
        ['--warn', '--surface-2', 4.5],
        ['--warn', '--warn-soft', 4.5],
        ['--danger', '--surface-card', 4.5],
        ['--danger', '--danger-soft', 4.5],
        ['--on-danger', '--danger', 4.5],
        ['--agent', '--surface-card', 4.5],
        ['--agent', '--surface-2', 4.5],
        ['--agent', '--agent-soft', 4.5],
        ['--info', '--surface-card', 4.5],
        ['--info', '--info-soft', 4.5],
        ['--terra-ink', '--terra-soft', 4.5],
        ['--diff-add-text', '--diff-add-bg', 4.5],
        ['--diff-del-text', '--diff-del-bg', 4.5],
        ['--code-fg', '--code-bg', 4.5],
      ]

      for (const [fgK, bgK, minRatio] of pairs) {
        const bg = resolveColor(bgK, baseBg)
        const fg = resolveColor(fgK, bg ?? baseBg)
        assert.ok(bg && fg, `Missing color token in ${theme}/${accent}: ${fgK} on ${bgK}`)
        const r = contrastRatio(fg, bg)
        if (r < minRatio) {
          failures.push(`[${theme}/${accent}] ${fgK}(${vars[fgK] ?? fgK}) on ${bgK}(${vars[bgK] ?? bgK}) = ${r.toFixed(2)}:1 < ${minRatio}:1`)
        }
      }
    }
  }
  assert.deepEqual(failures, [], `WCAG AA token contrast failures:\n${failures.join('\n')}`)
})

test('ui.css alert badge, danger toast, and primary kbd avoid low-contrast hardcoded colors across themes', () => {
  const tokensCss = readFileSync(resolve(webDir, 'src/styles/tokens.css'), 'utf8')
  const uiCss = readFileSync(resolve(webDir, 'src/styles/ui.css'), 'utf8')
  const blocks = parseTokenBlocks(tokensCss)

  // .badge-alert in light mode must NOT use low-contrast white on --terra (#d97757 = 3.12:1)
  assert.doesNotMatch(uiCss, /\.badge-alert\s*\{\s*background:\s*var\(--terra\)\s*;\s*color:\s*#fff(?:fff)?\s*;/i)
  assert.match(uiCss, /:root\[data-theme="dark"\]\s*\.badge-alert\s*\{/, 'Dark mode must explicitly style .badge-alert with high-contrast text')

  // Verify light --terra-ink with #ffffff passes WCAG AA
  const lightTerraInk = parseColor(blocks[':root']!['--terra-ink']!)!
  assert.ok(contrastRatio([255, 255, 255], lightTerraInk) >= 4.5, 'Light alert badge contrast must be >= 4.5:1')

  // .btn-primary .kbd must derive border/bg from --on-accent (not hardcoded white rgba) for dark pastel accents
  assert.doesNotMatch(uiCss, /\.btn-primary\s+\.kbd\s*\{[^}]*rgba\(\s*255\s*,\s*255\s*,\s*255/)

  // .toast-danger must use var(--on-danger) rather than hardcoded #fff
  assert.match(uiCss, /\.toast-danger\s*\{[^}]*color:\s*var\(--on-danger\)/)
})

test('ui.css DateField and TimeField popovers support internal scrolling on short viewports', () => {
  const uiCss = readFileSync(resolve(webDir, 'src/styles/ui.css'), 'utf8')
  const calBlock = uiCss.match(/\.ui-cal\s*\{([^}]+)\}/)?.[1] ?? ''
  const timeBlock = uiCss.match(/\.ui-time-body\s*\{([^}]+)\}/)?.[1] ?? ''
  const sheetBodyBlock = uiCss.match(/\.sheet-body\s*\{([^}]+)\}/)?.[1] ?? ''

  assert.match(calBlock, /overflow-y:\s*auto/, '.ui-cal must scroll when DateField popover is height-constrained')
  assert.match(calBlock, /min-height:\s*0/, '.ui-cal must allow flex shrinking')
  assert.match(timeBlock, /overflow-y:\s*auto/, '.ui-time-body must scroll when TimeField popover is height-constrained')
  assert.match(timeBlock, /min-height:\s*0/, '.ui-time-body must allow flex shrinking')
  assert.match(sheetBodyBlock, /min-height:\s*0/, '.sheet-body must allow flex shrinking inside max-height modals')
})

test('Shell.tsx dynamically syncs <meta name="theme-color"> with active accent/theme CSS tokens', () => {
  const shellTsx = readFileSync(resolve(webDir, 'src/shell/Shell.tsx'), 'utf8')
  assert.match(shellTsx, /meta\[name="theme-color"\]/, 'Shell.tsx must sync theme-color meta tag')
  assert.match(shellTsx, /MutationObserver/, 'Shell.tsx must observe data-theme and data-accent mutations for theme-color sync')
  assert.match(shellTsx, /getPropertyValue\(['"]--bg['"]\)/, 'theme-color sync must read computed --bg token')
  assert.match(shellTsx, /getPropertyValue\(['"]--surface['"]\)/, 'theme-color sync must read computed --surface token for dark phone')
})

test('IME guard module protects against isComposing, keyCode 229, Process key, and macOS WebKit post-compositionend race', async () => {
  const mod = await import('../src/ui/ime.ts')
  let now = 1000
  const guard = mod.createImeGuard({ now: () => now, graceMs: 60 })

  // Plain Enter when idle -> NOT ignored
  assert.equal(guard.shouldIgnore({ key: 'Enter', isComposing: false, keyCode: 13 }), false)
  // Direct IME flags -> ignored
  assert.equal(guard.shouldIgnore({ key: 'Enter', isComposing: true, keyCode: 13 }), true)
  assert.equal(guard.shouldIgnore({ key: 'Enter', nativeEvent: { isComposing: true }, keyCode: 13 }), true)
  assert.equal(guard.shouldIgnore({ key: 'Enter', isComposing: false, keyCode: 229 }), true)
  assert.equal(guard.shouldIgnore({ key: 'Process', isComposing: false, keyCode: 0 }), true)

  // Composition lifecycle + macOS WebKit compositionend -> immediate Enter race
  guard.onCompositionStart()
  assert.equal(guard.shouldIgnore({ key: 'Enter', isComposing: false, keyCode: 13 }), true)
  assert.equal(guard.shouldIgnore({ key: 'Escape', isComposing: false, keyCode: 27 }), true)

  now = 1200
  guard.onCompositionEnd()
  // 0ms after compositionend -> still ignored (Safari/WebKit race)
  assert.equal(guard.shouldIgnore({ key: 'Enter', isComposing: false, keyCode: 13 }), true)
  // 40ms after compositionend -> still ignored
  now = 1240
  assert.equal(guard.shouldIgnore({ key: 'Enter', isComposing: false, keyCode: 13 }), true)
  // 80ms after compositionend -> grace window expired, normal Enter allowed
  now = 1280
  assert.equal(guard.shouldIgnore({ key: 'Enter', isComposing: false, keyCode: 13 }), false)
})

test('IME guard auto-clears stale composing state if composing input unmounts without firing compositionend or blur', async () => {
  const mod = await import('../src/ui/ime.ts')
  let now = 2000
  const guard = mod.createImeGuard({ now: () => now, graceMs: 60 })
  const target = { isConnected: true }

  guard.onCompositionStart(target)
  assert.equal(guard.isActive(), true)
  assert.equal(guard.shouldIgnore({ key: 'Escape', isComposing: false, keyCode: 27 }), true)

  // Simulate DOM unmount mid-composition without compositionend or blur
  target.isConnected = false
  assert.equal(guard.isActive(), false, 'detached composing target must clear stale composing state')
  assert.equal(guard.shouldIgnore({ key: 'Escape', isComposing: false, keyCode: 27 }), false)
  assert.equal(guard.shouldIgnore({ key: 'Enter', isComposing: false, keyCode: 13 }), false)
  // Direct IME flags on a subsequent event must still be respected
  assert.equal(guard.shouldIgnore({ key: 'Enter', isComposing: true, keyCode: 13 }), true)

  // Verify global tracker passes ev.target into onCompositionStart
  const imeSrc = readFileSync(resolve(webDir, 'src/ui/ime.ts'), 'utf8')
  assert.match(imeSrc, /addEventListener\('compositionstart',\s*\(\s*e\w*\s*\)\s*=>\s*\{\s*globalGuard\.onCompositionStart\(e\w*\.target\)/)
})

test('Shell.tsx, ui/index.tsx, and ui/Pickers.tsx wire IME guards, reactive viewport media, focus trap, and shortcut hygiene', () => {
  const shellTsx = readFileSync(resolve(webDir, 'src/shell/Shell.tsx'), 'utf8')
  const uiTsx = readFileSync(resolve(webDir, 'src/ui/index.tsx'), 'utf8')
  const pickersTsx = readFileSync(resolve(webDir, 'src/ui/Pickers.tsx'), 'utf8')

  // Shell.tsx shortcut hygiene + IME guards
  assert.match(shellTsx, /!e\.altKey\s*&&\s*!e\.shiftKey\s*&&\s*e\.key\.toLowerCase\(\)\s*===\s*'j'/, 'Cmd/Ctrl+J must not hijack Ctrl+Shift+J DevTools')
  assert.match(shellTsx, /tag\s*===\s*'SELECT'/, 'Shell single-key shortcuts must ignore focused <select>')
  assert.match(shellTsx, /isImeEvent\(/, 'Shell global keydown must guard IME composition')
  assert.match(shellTsx, /onCompositionStart=/, 'CaptureSheet textarea must track compositionstart for WebKit race')
  assert.match(shellTsx, /onCompositionEnd=/, 'CaptureSheet textarea must track compositionend for WebKit race')

  // ui/index.tsx Overlay IME Escape + focus trap + reactive phone media
  assert.match(uiTsx, /isImeEvent\(e\)/, 'Overlay Escape handler must ignore IME composition Escape')
  assert.match(uiTsx, /!el\.contains\(active\)\s*\|\|\s*active\s*===\s*el/, 'useFocusTrap must handle Shift+Tab when dialog root itself is focused')
  assert.match(uiTsx, /addEventListener\(\s*['"]change['"]/, 'Overlay must reactively subscribe to phone breakpoint changes')

  // ui/Pickers.tsx IME guards + reactive phone media + disabled-safe search activeIndex
  assert.match(pickersTsx, /isImeEvent\(e\)/, 'Pickers Escape/list handlers must guard IME composition')
  assert.match(pickersTsx, /onCompositionStart=/, 'SelectField search input must track compositionstart')
  assert.match(pickersTsx, /onCompositionEnd=/, 'SelectField search input must track compositionend')
  assert.match(pickersTsx, /addEventListener\(\s*['"]change['"]/, 'PickerSurface must reactively subscribe to phone breakpoint changes')
})

test('Shell.tsx strictly sanitizes SW aa:navigate hashes and handles aa:push-subscription-changed', () => {
  const shellTsx = readFileSync(resolve(webDir, 'src/shell/Shell.tsx'), 'utf8')

  // Must NOT use loose startsWith('#') check for SW navigation messages
  assert.doesNotMatch(shellTsx, /data\.hash\.startsWith\(\s*['"]#['"]\s*\)/, 'Shell SW aa:navigate must not rely on loose startsWith("#")')
  assert.match(shellTsx, /sanitizeSwNavigateHash\(data\.hash\)/, 'Shell SW aa:navigate must sanitize hash via sanitizeSwNavigateHash')
  assert.match(shellTsx, /data\?\.type\s*===\s*['"]aa:push-subscription-changed['"]/, 'Shell SW listener must handle aa:push-subscription-changed')
  assert.match(shellTsx, /aa:push-subscription-changed[\s\S]{0,240}syncExistingWebPushSubscription\(\)/, 'aa:push-subscription-changed must resync granted Web Push subscription')

  // Extract the exact regex defined in Shell.tsx and test valid & malicious payloads against it
  const reMatch = shellTsx.match(/^const\s+SAFE_SW_NAVIGATE_HASH_RE\s*=\s*\/(.+)\/\s*$/m)
  assert.ok(reMatch?.[1], 'Shell.tsx must define SAFE_SW_NAVIGATE_HASH_RE')
  const safeRe = new RegExp(reMatch[1])

  const allowed = [
    '#/',
    '#/inbox',
    '#/inbox/in_2',
    '#/chat/ses_abc123?tab=files',
    '#/docs/projects/paper-a',
    '#/settings/notifications',
    `#/${'a'.repeat(480)}`,
  ]
  for (const h of allowed) {
    assert.equal(safeRe.test(h), true, `Expected valid hash to be allowed: ${h}`)
  }

  const blocked = [
    '',
    '#',
    '#inbox',
    '#//evil.com/phish',
    '#/\\evil.com',
    'https://evil.com/#/inbox',
    'javascript:alert(1)',
    '#/inbox\nmalicious',
    '#/inbox with space',
    '#/inbox\x00null',
    '#/inbox\x7fdel',
    ' #/inbox',
    '#/inbox ',
    `#/${'a'.repeat(481)}`,
  ]
  for (const h of blocked) {
    assert.equal(safeRe.test(h), false, `Expected unsafe hash to be rejected: ${JSON.stringify(h)}`)
  }
})
