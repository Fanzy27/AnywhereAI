import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(here, '..')
const repoDir = resolve(webDir, '..')
const cacheRoot = join(webDir, 'node_modules', '.cache', 'mobile-qa-regressions-test')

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
            const src = readFileSync(args.path, 'utf8')
              .replace(/import\.meta\.glob\([^)]*\)/g, '{}')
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

test('W3 quietHours: malformed start/end never falsely activates, trims whitespace, validates IANA timezone, and evaluates cross-midnight & category bypass accurately', async () => {
  const qh = await loadTs<typeof import('../src/pages/settings/quietHours.ts') & {
    isValidTimezone?: (tz: string) => boolean
    isQuietWindowActive?: (cfg: { enabled: boolean; start: string; end: string; timezone: string }, atMs: number) => boolean
    shouldSilenceInQuietHours?: (cfg: { enabled: boolean; start: string; end: string; timezone: string; categories: Record<string, boolean> }, category: string, atMs: number) => boolean
  }>('../src/pages/settings/quietHours.ts')

  // Malformed start/end MUST return disabled/inactive rather than treating invalid input as 00:00
  assert.deepEqual(qh.describeQuietRange({ enabled: true, start: '25:00', end: '08:00' }), {
    kind: 'disabled',
    active: false,
    durationMinutes: 0,
  })
  assert.deepEqual(qh.describeQuietRange({ enabled: true, start: '', end: '08:00' }), {
    kind: 'disabled',
    active: false,
    durationMinutes: 0,
  })
  assert.deepEqual(qh.describeQuietRange({ enabled: true, start: '22:00', end: 'bad' }), {
    kind: 'disabled',
    active: false,
    durationMinutes: 0,
  })

  // normalizeQuietHours trims HH:MM whitespace and falls back on blank/invalid timezone
  const norm = qh.normalizeQuietHours({
    timezone: 'America/Los_Angeles',
    quietStart: ' 22:00 ',
    quietEnd: ' 08:00 ',
    quietHours: { timezone: 'Mars/Phobos', start: ' 22:00 ', end: ' 08:00 ' },
  }, 'Asia/Shanghai')
  assert.equal(norm.start, '22:00')
  assert.equal(norm.end, '08:00')
  assert.equal(norm.timezone, 'America/Los_Angeles', 'invalid quietHours.timezone must fall back to valid pro.timezone')

  const normFallback = qh.normalizeQuietHours({
    timezone: '   ',
    quietStart: '22:00',
    quietEnd: '08:00',
    quietHours: { timezone: '' },
  }, 'Asia/Shanghai')
  assert.equal(normFallback.timezone, 'Asia/Shanghai')

  // Pure client quiet-window evaluation across midnight, boundaries, equal range, timezones, and category bypass
  assert.equal(typeof qh.isQuietWindowActive, 'function', 'quietHours.ts exports isQuietWindowActive')
  assert.equal(typeof qh.shouldSilenceInQuietHours, 'function', 'quietHours.ts exports shouldSilenceInQuietHours')

  const crossCfg = {
    enabled: true,
    start: '22:00',
    end: '08:00',
    timezone: 'Asia/Shanghai',
    categories: { reports: true, proactive: true, approval: false, urgent: false },
  }
  // Exact boundary minutes in Asia/Shanghai (+08:00)
  const at = (isoPlus8: string) => Date.parse(isoPlus8)
  assert.equal(qh.isQuietWindowActive!(crossCfg, at('2026-12-03T21:59:00+08:00')), false, '21:59 is before quiet window')
  assert.equal(qh.isQuietWindowActive!(crossCfg, at('2026-12-03T22:00:00+08:00')), true, '22:00 starts quiet window')
  assert.equal(qh.isQuietWindowActive!(crossCfg, at('2026-12-04T00:00:00+08:00')), true, '00:00 is inside cross-midnight quiet window')
  assert.equal(qh.isQuietWindowActive!(crossCfg, at('2026-12-04T07:59:00+08:00')), true, '07:59 is still inside quiet window')
  assert.equal(qh.isQuietWindowActive!(crossCfg, at('2026-12-04T08:00:00+08:00')), false, '08:00 ends quiet window')

  // Equal start/end treated as inactive
  assert.equal(qh.isQuietWindowActive!({ ...crossCfg, start: '22:00', end: '22:00' }, at('2026-12-03T22:00:00+08:00')), false)

  // Same-day window 13:00-15:00
  const sameDay = { ...crossCfg, start: '13:00', end: '15:00' }
  assert.equal(qh.isQuietWindowActive!(sameDay, at('2026-12-03T12:59:00+08:00')), false)
  assert.equal(qh.isQuietWindowActive!(sameDay, at('2026-12-03T13:00:00+08:00')), true)
  assert.equal(qh.isQuietWindowActive!(sameDay, at('2026-12-03T14:59:00+08:00')), true)
  assert.equal(qh.isQuietWindowActive!(sameDay, at('2026-12-03T15:00:00+08:00')), false)

  // Timezone accuracy: 2026-12-04T04:00:00Z is 12:00 in Asia/Shanghai (awake), 23:00 in America/New_York (quiet!)
  const utcPoint = Date.parse('2026-12-04T04:00:00Z')
  assert.equal(qh.isQuietWindowActive!({ ...crossCfg, timezone: 'Asia/Shanghai' }, utcPoint), false)
  assert.equal(qh.isQuietWindowActive!({ ...crossCfg, timezone: 'America/New_York' }, utcPoint), true)

  // Category bypass: urgent (L1) & approval bypass by default; reports & proactive (L2) silenced
  const quietTime = at('2026-12-03T23:30:00+08:00')
  assert.equal(qh.shouldSilenceInQuietHours!(crossCfg, 'urgent', quietTime), false, 'urgent L1 bypasses quiet hours by default')
  assert.equal(qh.shouldSilenceInQuietHours!(crossCfg, 'approval', quietTime), false, 'approval bypasses quiet hours by default')
  assert.equal(qh.shouldSilenceInQuietHours!(crossCfg, 'reports', quietTime), true, 'reports L2 silenced during quiet hours')
  assert.equal(qh.shouldSilenceInQuietHours!(crossCfg, 'proactive', quietTime), true, 'proactive L2 silenced during quiet hours')
  assert.equal(qh.shouldSilenceInQuietHours!({ ...crossCfg, categories: { ...crossCfg.categories, urgent: true } }, 'urgent', quietTime), true)
})

test('W4 shell/phone.ts: computeNativeKeyboardViewport guards non-finite values and clamps extraInset so sheets stay on-screen', async () => {
  const ph = await loadTs<typeof import('../src/shell/phone.ts')>('../src/shell/phone.ts')

  // Extreme keyboard height on short viewport must clamp extraInset to match viewportHeight floor (200px)
  const short = ph.computeNativeKeyboardViewport({ innerHeight: 500, baseHeight: 500, keyboardHeight: 420 })
  assert.equal(short.viewportHeight, 200)
  assert.equal(short.extraInset, 300, 'extraInset must not exceed innerHeight - 200 or sheets get pushed off-screen')
  assert.equal(short.open, true)

  // Non-finite inputs degrade safely without producing NaN CSS values
  const nanCase = ph.computeNativeKeyboardViewport({ innerHeight: Number.NaN, baseHeight: 844, keyboardHeight: Number.NaN })
  assert.equal(Number.isFinite(nanCase.viewportHeight), true)
  assert.equal(Number.isFinite(nanCase.extraInset), true)
  assert.equal(nanCase.open, false)
})

test('W2 MobileOnboarding: bare loopback hosts rejected, deep-link subscription consumes pending code, and no duplicate role=alert behind manual sheet', async () => {
  const src = readFileSync(resolve(webDir, 'src/pages/settings/MobileOnboarding.tsx'), 'utf8')

  // Check subscription consumes pending connect code to prevent leaking to Settings > Server later
  assert.match(
    src,
    /subscribePendingConnectCode\(\(next\)\s*=>\s*\{[\s\S]*?consumePendingConnectCode\(\)/,
    'MobileOnboarding subscribePendingConnectCode must consume pending code so it does not leak to Settings > Server later',
  )

  // Background detected-card error banner must not duplicate role="alert" while manual sheet is open
  assert.match(
    src,
    /parsedUrlIssue\s*&&\s*error\s*===\s*''\s*&&\s*sheet\s*!==\s*'manual'/,
    'MobileOnboarding background detected card must suppress duplicate role=alert while manual sheet is open',
  )

  // Verify validateMobileTargetUrl catches bare loopback host:port (without scheme) as well as full URLs
  const mod = await loadTs<typeof import('../src/pages/settings/MobileOnboarding.tsx')>('../src/pages/settings/MobileOnboarding.tsx')
  assert.equal(mod.validateMobileTargetUrl('localhost:8787', true), 'E_LOOPBACK_URL')
  assert.equal(mod.validateMobileTargetUrl('127.0.0.1:8787', false), 'E_LOOPBACK_URL')
  assert.equal(mod.validateMobileTargetUrl('[::1]:8787', true), 'E_LOOPBACK_URL')
  assert.equal(mod.validateMobileTargetUrl('http://hub.example.com', true), 'E_MOBILE_HTTPS_REQUIRED')
  assert.equal(mod.validateMobileTargetUrl('https://hub.example.com', true), null)
})

test('W1 Widgets.tsx: preview switcher omits disabled categories, reset syncs to native bridge, and refresh error avoids duplicate alert banner', () => {
  const src = readFileSync(resolve(webDir, 'src/pages/settings/Widgets.tsx'), 'utf8')

  // Preview Segmented must iterate activeConfig.enabledCategories (not all WIDGET_CATEGORIES)
  assert.doesNotMatch(
    src,
    /options=\{WIDGET_CATEGORIES\.map\(\(c\)\s*=>\s*\(\{\s*value:\s*c,\s*label:\s*t\(`settings\.widgets\.catShort\.\$\{c\}`\)/,
    'Widgets preview switcher must only display activeConfig.enabledCategories so users never click disabled tabs that snap back',
  )

  // handleReset must sync reset config to native bridge
  const resetStart = src.indexOf('const handleReset')
  const resetSlice = src.slice(resetStart, resetStart + 650)
  assert.ok(resetSlice.includes('syncWidgetToNative'), 'handleReset must sync reset widget config to native bridge')

  // Manual refresh error banner must not duplicate refresh_failed / permission_auth_denied diagnostic banner
  assert.match(
    src,
    /if\s*\(refreshError\s*&&\s*!health\.diagnostics\.some\(/,
    'Widgets.tsx must avoid stacking duplicate red error banners when health.diagnostics already surfaced refresh error',
  )
})

test('M5 Native Android/iOS Shell & Widget Contracts: manifest hardening, UTC ISO timestamps, deep-link validation, and disconnected credential wipe', () => {
  const manifest = readFileSync(resolve(repoDir, 'mobile/android/app/src/main/AndroidManifest.xml'), 'utf8')
  assert.ok(manifest.includes('android:host="pair"'), 'AndroidManifest must accept anywhereai://pair deep links for parity with iOS & parseConnectionCode')
  assert.ok(manifest.includes('android:usesCleartextTraffic="false"'), 'AndroidManifest must explicitly disable cleartext traffic down to minSdk 23')
  assert.ok(manifest.includes('android.hardware.camera') && manifest.includes('android:required="false"'), 'AndroidManifest must mark camera hardware optional so camera-less devices are not excluded')

  // Phase 3 retired the ~1,208-line legacy mobile Markdown parsers in favor of structured JSON APIs
  assert.equal(existsSync(resolve(repoDir, 'mobile/android/app/src/main/java/app/anywhereai/mobile/widget/WidgetMarkdownParser.java')), false, 'Android WidgetMarkdownParser.java must be retired')
  assert.equal(existsSync(resolve(repoDir, 'mobile/ios/App/WidgetShared/WidgetMarkdownParser.swift')), false, 'iOS WidgetMarkdownParser.swift must be retired')

  const androidModels = readFileSync(resolve(repoDir, 'mobile/android/app/src/main/java/app/anywhereai/mobile/widget/WidgetModels.java'), 'utf8')
  assert.ok(androidModels.includes('TimeZone.getTimeZone("UTC")'), 'WidgetModels.formatIsoUtc must explicitly use UTC timezone before appending Z')
  assert.ok(androidModels.includes('buildFromStructuredApi'), 'WidgetModels must build snapshots from structured JSON APIs')

  const androidFetcher = readFileSync(resolve(repoDir, 'mobile/android/app/src/main/java/app/anywhereai/mobile/widget/WidgetHubFetcher.java'), 'utf8')
  assert.ok(androidFetcher.includes('/api/v1/daily/summary') && androidFetcher.includes('/api/v1/hitl/pending'), 'Android WidgetHubFetcher must consume structured daily & Kernel HITL JSON APIs')

  const androidProvider = readFileSync(resolve(repoDir, 'mobile/android/app/src/main/java/app/anywhereai/mobile/widget/BaseAnywhereWidgetProvider.java'), 'utf8')
  assert.ok(androidProvider.includes('sanitizeWidgetDeepLink'), 'BaseAnywhereWidgetProvider must validate ACTION_OPEN_DEEP_LINK payloads against allow-list')

  const androidPlugin = readFileSync(resolve(repoDir, 'mobile/android/app/src/main/java/app/anywhereai/mobile/widget/AnywhereWidgetPlugin.java'), 'utf8')
  assert.match(androidPlugin, /WidgetStore\.clearCredentials\(app\)/, 'Android AnywhereWidgetPlugin.syncSnapshot must wipe credentials when disconnected')
  assert.ok(androidPlugin.includes('!isLiveMode') || androidPlugin.includes('disconnected') || androidPlugin.includes('hubObj == null'), 'Android syncSnapshot handles disconnected null hub credential cleanup')

  const iosPlugin = readFileSync(resolve(repoDir, 'mobile/ios/App/App/AnywhereWidgetPlugin.swift'), 'utf8')
  assert.match(iosPlugin, /else if[\s\S]*clearCredentials\(\)/, 'iOS AnywhereWidgetPlugin.syncSnapshot must wipe credentials when disconnected with null hub')

  const iosWidgets = readFileSync(resolve(repoDir, 'mobile/ios/App/AnywhereAIWidgetExtension/AnywhereAIWidgets.swift'), 'utf8')
  assert.ok(iosWidgets.includes('Link(destination:'), 'iOS Medium/Large widget rows must wrap items in Link(destination:) for per-row deep links')
  assert.ok(iosWidgets.includes('WidgetHubFetcher.isAuthError(activeErrorCode)'), 'iOS widget defaultDeepLink must route auth errors to settings&param=server')

  const phoneCss = readFileSync(resolve(webDir, 'src/styles/phone.css'), 'utf8')
  assert.ok(phoneCss.includes('.strip-action.strip-notif'), 'phone.css must ensure ≥44px touch target for top-bar notification pill')
  assert.ok(phoneCss.includes('.mobile-detected-clear'), 'phone.css must ensure ≥44px touch target for MobileOnboarding clear button')
})
