import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build, type Plugin } from 'esbuild'
import zhCommon from '../src/i18n/zh/common.ts'
import enCommon from '../src/i18n/en/common.ts'
import zhToday from '../src/i18n/zh/today.ts'
import enToday from '../src/i18n/en/today.ts'
import zhInbox from '../src/i18n/zh/inbox.ts'
import enInbox from '../src/i18n/en/inbox.ts'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')
const cacheRoot = resolve(webRoot, 'node_modules/.cache/nav-inbox-redesign-test')
const readSrc = (rel: string) => readFileSync(resolve(webRoot, rel), 'utf8')

const assetStubPlugin: Plugin = {
  name: 'asset-stub',
  setup(b) {
    b.onResolve({ filter: /\.(?:css|svg|png|jpe?g|webp|woff2?)(?:\?.*)?$/ }, (args) => ({
      path: args.path,
      namespace: 'asset-stub',
    }))
    b.onLoad({ filter: /.*/, namespace: 'asset-stub' }, () => ({
      contents: 'export default ""',
      loader: 'js',
    }))
    b.onLoad({ filter: /[\\/]src[\\/]lib[\\/]i18n\.tsx$/ }, () => ({
      contents: 'export const useT = () => (k) => k; export const useLang = () => "zh"; export const tr = (k) => k; export const translate = (_l, k) => k; export const setGlobalLang = () => {}; export const getGlobalLang = () => "zh"; export const I18nProvider = ({ children }) => children;',
      loader: 'js',
    }))
    b.onLoad({ filter: /[\\/]src[\\/]lib[\\/]pagePreload\.ts$/ }, () => ({
      contents: 'export const prefetchPage = () => {}; export const preloadAllPages = () => {}; export const loadPage = () => () => null;',
      loader: 'js',
    }))
    b.onResolve({ filter: /^@xterm\// }, (args) => ({
      path: args.path,
      namespace: 'xterm-stub',
    }))
    b.onLoad({ filter: /.*/, namespace: 'xterm-stub' }, () => ({
      contents: 'export class Terminal {}; export class FitAddon {}; export class WebLinksAddon {}; export default {};',
      loader: 'js',
    }))
  },
}

async function loadBundled<T = Record<string, unknown>>(contents: string): Promise<T> {
  mkdirSync(cacheRoot, { recursive: true })
  const dir = mkdtempSync(join(cacheRoot, 'run-'))
  const outfile = join(dir, 'bundle.mjs')
  try {
    await build({
      stdin: { contents, resolveDir: webRoot, loader: 'tsx' },
      bundle: true,
      format: 'esm',
      outfile,
      platform: 'node',
      jsx: 'automatic',
      logLevel: 'silent',
      external: ['react', 'react-dom', 'react-dom/*', 'lucide-react', 'zustand', 'zod', 'qrcode'],
      define: { 'import.meta.env': '{}' },
      plugins: [assetStubPlugin],
    })
    return (await import(pathToFileURL(outfile).href)) as T
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('Phase 1 router defaults to chat, orders PAGES 1-4 as chat/inbox/today/docs, and preserves all deep links', async () => {
  const router = await loadBundled<{
    PAGES: string[]
    parseRoute: (hash: string) => { page: string; param?: string }
  }>(`export { PAGES, parseRoute } from './src/lib/router.tsx'`)

  assert.deepEqual(router.PAGES.slice(0, 4), ['chat', 'inbox', 'today', 'docs'])
  for (const p of ['chat', 'inbox', 'today', 'docs', 'calendar', 'sources', 'console', 'settings']) {
    assert.ok(router.PAGES.includes(p), `PAGES must include ${p}`)
  }

  // Bare root & unknown hashes default to chat
  assert.deepEqual(router.parseRoute(''), { page: 'chat', param: undefined })
  assert.deepEqual(router.parseRoute('#'), { page: 'chat', param: undefined })
  assert.deepEqual(router.parseRoute('#/'), { page: 'chat', param: undefined })
  assert.deepEqual(router.parseRoute('#/nonexistent'), { page: 'chat', param: undefined })

  // Deep links remain 100% intact
  assert.deepEqual(router.parseRoute('#/today'), { page: 'today', param: undefined })
  assert.deepEqual(router.parseRoute('#/today/calendar'), { page: 'today', param: 'calendar' })
  assert.deepEqual(router.parseRoute('#/calendar'), { page: 'calendar', param: undefined })
  assert.deepEqual(router.parseRoute('#/calendar/sync'), { page: 'calendar', param: 'sync' })
  assert.deepEqual(router.parseRoute('#/inbox/in_2'), { page: 'inbox', param: 'in_2' })
  assert.deepEqual(router.parseRoute('#/docs/projects/paper-a'), { page: 'docs', param: 'projects/paper-a' })
  assert.deepEqual(router.parseRoute('#/sources'), { page: 'sources', param: undefined })
  assert.deepEqual(router.parseRoute('#/settings/server'), { page: 'settings', param: 'server' })
})

test('Phase 1 Shell NAV removes standalone calendar, maps shortcuts 1-4 cleanly, and keeps phone tabs intact', async () => {
  const ph = await loadBundled<{
    phoneTabsFor: (layout?: 'roster' | 'direct') => string[]
    phoneTabOf: (page: string, layout?: 'roster' | 'direct') => string
    phoneBackOf: (page: string, param?: string) => { page: string; label: string } | null
  }>(`export { phoneTabsFor, phoneTabOf, phoneBackOf } from './src/shell/phone.ts'`)

  const shellSrc = readSrc('src/shell/Shell.tsx')
  const navMatch = shellSrc.match(/export const NAV[\s\S]*?=\s*\[([\s\S]*?)\]/)
  assert.ok(navMatch?.[1], 'Shell.tsx must export NAV array')
  const navIds = [...navMatch[1].matchAll(/id:\s*'([a-z]+)'/g)].map((m) => m[1])
  assert.deepEqual(navIds, ['chat', 'inbox', 'today', 'docs', 'plugins', 'settings'])

  // Phone primary tabs must all resolve inside NAV without missing entries
  for (const layout of ['roster', 'direct'] as const) {
    for (const tabId of ph.phoneTabsFor(layout)) {
      assert.ok(navIds.includes(tabId), `phone tab "${tabId}" (${layout}) must exist in Shell NAV`)
    }
  }
  assert.equal(ph.phoneTabOf('calendar', 'roster'), 'more')
  assert.deepEqual(ph.phoneBackOf('calendar'), { page: 'settings', label: 'nav.more' })

  // Desktop numeric shortcuts map strictly to visible core nav entries (1..visibleCoreNav.length, <= 4)
  assert.match(shellSrc, /if \(idx >= 1 && idx <= visibleCoreNav\.length\) navGo\(visibleCoreNav\[idx - 1\]!\.id\)/)

  // App.tsx keeps desktop/tablet bare launch on chat while preserving phone roster landing on today
  const appSrc = readSrc('src/App.tsx')
  assert.match(appSrc, /if \(bp !== 'phone' \|\| prefs\.mobileLayoutStyle !== 'roster'\) return/)
  assert.match(appSrc, /go\('today', undefined, \{ replace: true \}\)/)
})

test('Today merges Todo Board & Calendar via desktop/tablet Focus|Board|Calendar switcher, lazy-loads Calendar, and restores dismissible desktop StarterChecklist (TODAY-01)', () => {
  const todaySrc = readSrc('src/pages/today/index.tsx')
  const todayCss = readSrc('src/pages/today/today.css')

  // Lazy-loads existing calendar page inside Suspense
  assert.match(todaySrc, /const EmbeddedCalendar = lazy\(\(\) => import\('\.\.\/calendar'\)\)/)
  assert.match(todaySrc, /<Suspense[\s\S]*<EmbeddedCalendar param=\{calendarParam\} go=\{go\} \/>/)

  // Desktop switcher offers focus, board & calendar tabs
  assert.match(todaySrc, /data-testid="today-view-switcher"/)
  assert.match(todaySrc, /data-testid="today-view-focus"[\s\S]*t\('today\.view\.focus'\)/)
  assert.match(todaySrc, /data-testid="today-view-board"[\s\S]*t\('today\.view\.board'\)/)
  assert.match(todaySrc, /data-testid="today-view-calendar"[\s\S]*t\('today\.view\.calendar'\)/)

  // Desktop openCal / go('calendar') switches to inline Calendar tab
  assert.match(todaySrc, /if \(targetPage === 'calendar'\) \{[\s\S]*setDesktopView\('calendar'\)/)

  // Batch 3 (TODAY-01): Desktop Focus restores dismissible StarterChecklist
  const desktopSplitIdx = todaySrc.indexOf('// ---- Desktop / Tablet layout')
  assert.ok(desktopSplitIdx > 0)
  const desktopSection = todaySrc.slice(desktopSplitIdx)
  assert.equal(desktopSection.includes('<StarterChecklist'), true, 'desktop Today restores dismissible StarterChecklist (TODAY-01)')

  // CSS defines switcher and embedded calendar layout rules
  assert.match(todayCss, /\.wb-view-seg\b/)
  assert.match(todayCss, /\.wb-page-cal\b/)
  assert.match(todayCss, /\.wb-cal-embed\b/)
})

test('Phase 4 Inbox desktop rail uses Scheme B (view switcher dropdown + dynamic type chips + eyebrow cards) while keeping MobileInboxView intact', async () => {
  const inboxMod = await loadBundled<{
    liveFilterForGroup: (group: string) => 'approve' | 'accept' | 'completed'
    matchesLiveFilter: (filter: 'all' | 'approve' | 'accept' | 'completed', group: 'decisions' | 'acceptances' | 'proposals' | 'candidates') => boolean
  }>(`export { liveFilterForGroup, matchesLiveFilter } from './src/pages/inbox/index.tsx'`)
  const collabMod = await loadBundled<{
    computeDesktopTypeChips: (
      counts: Record<'decisions' | 'acceptances' | 'proposals' | 'candidates', number>,
      activeFilter?: 'all' | 'decisions' | 'acceptances' | 'proposals' | 'candidates',
    ) => { visible: boolean; chips: { id: string; count: number }[] }
  }>(`export { computeDesktopTypeChips } from './src/pages/inbox/inboxCollabModel.ts'`)

  // Deep-link group mapping stays intact
  assert.equal(inboxMod.liveFilterForGroup('decisions'), 'approve')
  assert.equal(inboxMod.liveFilterForGroup('acceptances'), 'accept')
  assert.equal(inboxMod.liveFilterForGroup('proposals'), 'accept')
  assert.equal(inboxMod.liveFilterForGroup('candidates'), 'accept')
  assert.equal(inboxMod.liveFilterForGroup('completed'), 'completed')

  // Active filter predicates
  for (const g of ['decisions', 'acceptances', 'proposals', 'candidates'] as const) {
    assert.equal(inboxMod.matchesLiveFilter('all', g), true, `'all' includes ${g}`)
    assert.equal(inboxMod.matchesLiveFilter('completed', g), false, `'completed' excludes active ${g}`)
  }
  assert.equal(inboxMod.matchesLiveFilter('approve', 'decisions'), true)
  assert.equal(inboxMod.matchesLiveFilter('approve', 'acceptances'), false)
  assert.equal(inboxMod.matchesLiveFilter('approve', 'proposals'), false)
  assert.equal(inboxMod.matchesLiveFilter('approve', 'candidates'), false)

  assert.equal(inboxMod.matchesLiveFilter('accept', 'decisions'), false)
  assert.equal(inboxMod.matchesLiveFilter('accept', 'acceptances'), true)
  assert.equal(inboxMod.matchesLiveFilter('accept', 'proposals'), true)
  assert.equal(inboxMod.matchesLiveFilter('accept', 'candidates'), true)

  // Scheme B dynamic type chips: hidden when < 2 non-empty types, shown without 0-count dead chips when >= 2
  const singleType = collabMod.computeDesktopTypeChips({ decisions: 0, acceptances: 3, proposals: 0, candidates: 0 }, 'all')
  assert.equal(singleType.visible, false, 'homogeneous queue (only acceptances) must hide redundant type chips')
  assert.deepEqual(singleType.chips, [{ id: 'acceptances', count: 3 }])

  const multiType = collabMod.computeDesktopTypeChips({ decisions: 2, acceptances: 3, proposals: 0, candidates: 1 }, 'all')
  assert.equal(multiType.visible, true, 'mixed queue must reveal dynamic type chips')
  assert.deepEqual(multiType.chips, [
    { id: 'decisions', count: 2 },
    { id: 'acceptances', count: 3 },
    { id: 'candidates', count: 1 },
  ])

  const activeSubFiltered = collabMod.computeDesktopTypeChips({ decisions: 0, acceptances: 2, proposals: 0, candidates: 0 }, 'acceptances')
  assert.equal(activeSubFiltered.visible, true, 'explicitly selected sub-filter remains visible so user can clear it')

  const inboxSrc = readSrc('src/pages/inbox/index.tsx')

  // LiveInbox desktop view switcher offers active / snoozed / completed views & compact top-right in-progress pill
  const liveViewMatch = inboxSrc.match(/const viewOptions:[\s\S]*?=\s*\[([\s\S]*?)\]/)
  assert.ok(liveViewMatch?.[1], 'LiveInbox must define desktop viewOptions')
  const liveViewIds = [...liveViewMatch[1].matchAll(/id:\s*'([a-z]+)'/g)].map((m) => m[1])
  assert.deepEqual(liveViewIds, ['active', 'snoozed', 'completed'])
  assert.match(inboxSrc, /<InboxInProgressPill/)
  assert.match(inboxSrc, /<InboxInProgressPanel/)
  assert.match(inboxSrc, /className="inbox-qrow-eyebrow"/)

  // DemoPage desktop view switcher mirrors active / snoozed / completed views
  const demoViewMatch = inboxSrc.match(/const demoViewOptions:[\s\S]*?=\s*\[([\s\S]*?)\]/)
  assert.ok(demoViewMatch?.[1], 'DemoPage must define desktop demoViewOptions')
  const demoViewIds = [...demoViewMatch[1].matchAll(/id:\s*'([a-z]+)'/g)].map((m) => m[1])
  assert.deepEqual(demoViewIds, ['active', 'snoozed', 'completed'])

  // Scheme B InboxInProgressPill & InboxInProgressPanel SSR smoke check
  const pillSsr = await loadBundled<{ renderPill: () => string; renderPanel: () => string }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { InboxInProgressPill, InboxInProgressPanel } from './src/pages/inbox/InboxInProgressBar.tsx'
    const summary = {
      inProgressCount: 1,
      waitingLeaseCount: 1,
      draftingCount: 0,
      blockedCount: 1,
      highlight: true,
      items: [{ id: 'lease:1', kind: 'waiting_lease', title: 'Run release checks', blocked: true, waitingLease: true }],
    }
    export const renderPill = () => renderToStaticMarkup(<InboxInProgressPill summary={summary} expanded={false} onToggle={() => {}} />)
    export const renderPanel = () => renderToStaticMarkup(<InboxInProgressPanel summary={summary} onClose={() => {}} />)
  `)
  const pillHtml = pillSsr.renderPill()
  assert.match(pillHtml, /data-testid="inbox-in-progress-toggle"/)
  assert.match(pillHtml, /data-highlight="true"/)
  assert.match(pillHtml, />2</)
  const panelHtml = pillSsr.renderPanel()
  assert.match(panelHtml, /data-testid="inbox-in-progress-body"/)
  assert.match(panelHtml, /Run release checks/)

  // MobileInboxView stays wired with independent MobileInboxFilterId state
  assert.match(inboxSrc, /const \[mobileFilter, setMobileFilter\] = useState<MobileInboxFilterId>\('all'\)/)
  assert.match(inboxSrc, /<MobileInboxView[\s\S]*filter=\{mobileFilter\}[\s\S]*onFilterChange=\{\(f: MobileInboxFilterId\) => setMobileFilter\(f\)\}/)
})

test('Bilingual i18n keys for redesigned nav, Today switcher, and 4-tab Inbox filters are present and symmetric', () => {
  // Common nav labels
  assert.equal(zhCommon['nav.today'], '今日')
  assert.equal(enCommon['nav.today'], 'Today')
  assert.equal(zhCommon['nav.chat'], '对话')
  assert.equal(enCommon['nav.chat'], 'Chat')
  assert.deepEqual(Object.keys(zhCommon).sort(), Object.keys(enCommon).sort())

  // Today switcher keys
  assert.equal(zhToday['today.view.focus'], '今日聚焦')
  assert.equal(enToday['today.view.focus'], 'Focus')
  assert.equal(zhToday['today.view.calendar'], '日历视图')
  assert.equal(enToday['today.view.calendar'], 'Calendar')
  assert.ok(zhToday['today.view.switcher'] && enToday['today.view.switcher'])
  assert.deepEqual(Object.keys(zhToday).sort(), Object.keys(enToday).sort())

  // Inbox 4-tab simplified labels (and legacy mobile keys preserved)
  assert.equal(zhInbox['inbox.live.filter.all'], '全部')
  assert.equal(enInbox['inbox.live.filter.all'], 'All')
  assert.equal(zhInbox['inbox.live.filter.approve'], '要你批准')
  assert.equal(enInbox['inbox.live.filter.approve'], 'Needs Approval')
  assert.equal(zhInbox['inbox.live.filter.accept'], '等你验收')
  assert.equal(enInbox['inbox.live.filter.accept'], 'Ready to Review')
  assert.equal(zhInbox['inbox.live.filter.completed'], '已完成')
  assert.equal(enInbox['inbox.live.filter.completed'], 'Completed')
  for (const legacy of ['decisions', 'candidates', 'proposals', 'acceptances']) {
    assert.ok(zhInbox[`inbox.live.filter.${legacy}`], `zh preserves mobile key inbox.live.filter.${legacy}`)
    assert.ok(enInbox[`inbox.live.filter.${legacy}`], `en preserves mobile key inbox.live.filter.${legacy}`)
  }
  assert.deepEqual(Object.keys(zhInbox).sort(), Object.keys(enInbox).sort())
})
