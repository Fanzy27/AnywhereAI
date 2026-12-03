import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(here, '..')
const cacheRoot = join(webDir, 'node_modules', '.cache', 'mobile-inbox-test')

const loadTs = async <T = Record<string, unknown>>(rel: string): Promise<T> => {
  const entry = resolve(here, rel)
  const out = await build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<T>
}

const loadInlineTsx = async <T = Record<string, unknown>>(code: string, storageSeed?: Record<string, string>): Promise<T> => {
  const map = new Map<string, string>(Object.entries(storageSeed ?? {}))
  const g = globalThis as Record<string, unknown>
  g.localStorage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, String(v)) },
    removeItem: (k: string) => { map.delete(k) },
    clear: () => { map.clear() },
    get length() { return map.size },
    key: (i: number) => [...map.keys()][i] ?? null,
  }
  g.matchMedia = () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} })
  if (!g.navigator) g.navigator = { language: 'zh-CN', languages: ['zh-CN'] }
  g.window = {
    localStorage: g.localStorage,
    matchMedia: g.matchMedia,
    navigator: g.navigator,
    location: { hash: '', search: '', pathname: '/' },
    addEventListener: () => {},
    removeEventListener: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
  }
  g.document = {
    body: {},
    documentElement: { dataset: {}, style: {} },
    activeElement: null,
    visibilityState: 'visible',
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: () => null,
    querySelectorAll: () => [],
  }

  mkdirSync(cacheRoot, { recursive: true })
  const tmpDir = mkdtempSync(join(cacheRoot, 'inline-'))
  const outFile = join(tmpDir, 'bundle.mjs')
  try {
    await build({
      stdin: { contents: code, resolveDir: webDir, loader: 'tsx' },
      outfile: outFile,
      bundle: true,
      format: 'esm',
      platform: 'node',
      external: ['react', 'react-dom', 'react-dom/*', 'lucide-react', 'zustand', 'zod', 'qrcode'],
      logLevel: 'silent',
      jsx: 'automatic',
      define: { 'import.meta.env': '{}' },
      plugins: [
        {
          name: 'stub-assets',
          setup(b) {
            b.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: 'empty-css' }))
            b.onLoad({ filter: /.*/, namespace: 'empty-css' }, () => ({ contents: '', loader: 'js' }))
            b.onResolve({ filter: /\.svg\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-svg' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-svg' }, () => ({
              contents: 'export default "<svg viewBox=\\"0 0 16 16\\"></svg>"',
              loader: 'js',
            }))
            b.onResolve({ filter: /\.md\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-md' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-md' }, () => ({ contents: 'export default ""', loader: 'js' }))
            b.onLoad({ filter: /web[\\/]src[\\/]lib[\\/]i18n\.tsx$/ }, (args) => {
              let src = readFileSync(args.path, 'utf8')
              const namespaces = ['common', 'inbox', 'live', 'projects', 'settings']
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
                "import {$1useSyncExternalStore as __miOrigUseSync$2} from 'react'\nconst useSyncExternalStore = (<T,>(sub: () => () => void, snap: () => T, srv?: () => T) => __miOrigUseSync(sub, snap, srv ?? snap))",
              )
              return patched === src ? undefined : { contents: patched, loader: args.path.endsWith('.tsx') ? 'tsx' : 'ts' }
            })
          },
        },
      ],
    })
    return (await import(pathToFileURL(outFile).href)) as T
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

test('mobileInboxModel: deduplicates sources, sorts blocking-first, groups projects cleanly, and splits focus rail without duplicates', async () => {
  const m = await loadTs<typeof import('../src/pages/inbox/mobileInboxModel.ts')>('../src/pages/inbox/mobileInboxModel.ts')

  assert.equal(m.formatCompactSource('tag_analyze', 'tag_analyze 管家'), 'tag_analyze 管家')
  assert.equal(m.formatCompactSource('cross-eval', 'Claude Code'), 'cross-eval · Claude Code')
  assert.equal(m.formatCompactSource(undefined, 'Anywhere'), 'Anywhere')

  const items = [
    { key: 'acc:1', group: 'acceptances' as const, blocking: false, batchEligible: false, kindLabel: '交付验收', shortTag: '验收', tone: 'ok' as const, icon: 'checkCircle' as const, title: 'Acceptance', projectId: 'p1', projectName: 'tag_analyze', ownerName: 'tag_analyze 管家', sourceDisplay: 'tag_analyze 管家', sortTs: 300 },
    { key: 'dec:1', group: 'decisions' as const, blocking: true, batchEligible: false, kindLabel: '审批', shortTag: '审批', tone: 'terra' as const, icon: 'terminal' as const, title: 'Approval', projectId: 'p2', projectName: 'cross-eval', ownerName: 'Claude Code', sourceDisplay: 'cross-eval · Claude Code', sortTs: 200 },
    { key: 'blk:1', group: 'decisions' as const, blocking: true, batchEligible: false, kindLabel: '阻塞·缺凭据', shortTag: '缺凭据', tone: 'terra' as const, icon: 'lock' as const, title: 'Blocker', projectId: 'p1', projectName: 'tag_analyze', ownerName: 'tag_analyze 管家', sourceDisplay: 'tag_analyze 管家', sortTs: 500 },
    { key: 'cand:1', group: 'candidates' as const, blocking: false, batchEligible: true, kindLabel: '文档修改', shortTag: '文档', tone: 'muted' as const, icon: 'fileText' as const, title: 'Doc patch', ownerName: '来源 chat', sourceDisplay: '来源 chat', sortTs: 100 },
  ]

  // Sort: blocking first (newest first), then non-blocking (newest first)
  assert.deepEqual(m.sortMobileInboxItems(items).map((x) => x.key), ['blk:1', 'dec:1', 'acc:1', 'cand:1'])

  // Project grouping: p1 (blocking + newest 500) -> p2 (blocking + 200) -> __other__ (last)
  const groups = m.groupMobileInboxByProject(items, '跨项目', '信息源')
  assert.deepEqual(groups.map((g) => g.id), ['p1', 'p2', m.OTHER_PROJECT_GROUP_ID])
  assert.equal(groups[0]!.blockingCount, 1)
  assert.deepEqual(groups[0]!.items.map((x) => x.key), ['blk:1', 'acc:1'])

  // Focus split: strictly disjoint
  const split = m.splitFocusItems(items)
  assert.deepEqual(split.urgent.map((x) => x.key), ['blk:1', 'dec:1'])
  assert.deepEqual(split.rest.map((x) => x.key), ['acc:1', 'cand:1'])

  // Auto-advance within queue
  const adv = m.resolveNextAfterRemoval({
    removedKey: 'blk:1',
    prevQueueKeys: ['blk:1', 'acc:1'],
    remainingItems: items.filter((x) => x.key !== 'blk:1'),
    style: 'project',
    contextLabel: 'tag_analyze',
    groupMode: 'project',
    fallbackGroupName: '跨项目',
    fallbackGroupOwner: '信息源',
  })
  assert.equal(adv.nextKey, 'acc:1')
  assert.equal(adv.clearedGroup, null)

  // Project cleared handoff in Scheme C when last item in p1 is removed
  const handoff = m.resolveNextAfterRemoval({
    removedKey: 'acc:1',
    prevQueueKeys: ['acc:1'],
    remainingItems: items.filter((x) => x.projectId !== 'p1'),
    style: 'project',
    contextLabel: 'tag_analyze',
    groupMode: 'project',
    fallbackGroupName: '跨项目',
    fallbackGroupOwner: '信息源',
  })
  assert.equal(handoff.nextKey, null)
  assert.equal(handoff.clearedGroup?.clearedName, 'tag_analyze')
  assert.equal(handoff.clearedGroup?.nextGroupName, 'cross-eval')
  assert.equal(handoff.clearedGroup?.nextFirstKey, 'dec:1')
})

test('prefs: mobileInboxStyle defaults to cards (Scheme B), persists changes, and rejects unknown values', async () => {
  // Default when empty
  const modDefault = await loadInlineTsx<{ getPrefs: () => { mobileInboxStyle: string }; setPrefs: (p: Record<string, unknown>) => void; applyMobileInboxStyle: (s: string) => void }>(`
    export { getPrefs, setPrefs, applyMobileInboxStyle } from './src/pages/settings/prefs'
  `)
  assert.equal(modDefault.getPrefs().mobileInboxStyle, 'cards')
  modDefault.applyMobileInboxStyle('focus')
  assert.equal((globalThis as { document: { documentElement: { dataset: Record<string, string> } } }).document.documentElement.dataset.mobileInboxStyle, 'focus')
  modDefault.setPrefs({ mobileInboxStyle: 'project' })
  assert.equal(modDefault.getPrefs().mobileInboxStyle, 'project')
  const stored = JSON.parse((globalThis as { localStorage: Storage }).localStorage.getItem('aa.settings.v1') || '{}')
  assert.equal(stored.mobileInboxStyle, 'project')

  // Invalid persisted value falls back safely to 'cards'
  const modFallback = await loadInlineTsx<{ getPrefs: () => { mobileInboxStyle: string } }>(`
    export { getPrefs } from './src/pages/settings/prefs'
  `, { 'aa.settings.v1': JSON.stringify({ mobileInboxStyle: 'nonexistent_mode' }) })
  assert.equal(modFallback.getPrefs().mobileInboxStyle, 'cards')

  // Persisted valid value survives reload
  const modPersisted = await loadInlineTsx<{ getPrefs: () => { mobileInboxStyle: string } }>(`
    export { getPrefs } from './src/pages/settings/prefs'
  `, { 'aa.settings.v1': JSON.stringify({ mobileInboxStyle: 'compact' }) })
  assert.equal(modPersisted.getPrefs().mobileInboxStyle, 'compact')
})

test('SSR: MobileInboxStylePicker renders all 4 options and Scheme B cards omit body summary line', async () => {
  const mod = await loadInlineTsx<{ renderPicker: () => string; renderCards: () => string }>(`
    import { renderToStaticMarkup } from 'react-dom/server'
    import { I18nProvider } from './src/lib/i18n'
    import { MobileInboxStylePicker } from './src/pages/settings/lookControls'
    import { MobileInboxView } from './src/pages/inbox/MobileInboxView'

    export function renderPicker() {
      return renderToStaticMarkup(
        <I18nProvider lang="zh">
          <MobileInboxStylePicker label="手机端收件箱布局" value="cards" onChange={() => {}} />
        </I18nProvider>
      )
    }

    export function renderCards() {
      return renderToStaticMarkup(
        <I18nProvider lang="zh">
          <MobileInboxView
            style="cards"
            items={[{
              key: 'acc:blk_1',
              group: 'decisions',
              blocking: true,
              batchEligible: false,
              kindLabel: '阻塞·缺凭据',
              shortTag: '缺凭据',
              tone: 'terra',
              icon: 'lock',
              title: '需要 iwiki 访问 Token',
              projectId: 'p1',
              projectName: 'tag_analyze',
              ownerName: 'tag_analyze 管家',
              sourceDisplay: 'tag_analyze 管家',
              time: '6 分钟前',
              sortTs: 1000,
              focusCue: 'BODY_SUMMARY_MUST_NOT_APPEAR_ON_SCHEME_B',
              filesCount: 3,
              todosCount: 2,
            }]}
            filter="all"
            onFilterChange={() => {}}
            totalCount={1}
            emptyState={<div>empty</div>}
            renderDetail={() => null}
            openKey={null}
            onOpenKeyChange={() => {}}
            onActive={true}
          />
        </I18nProvider>
      )
    }
  `)

  const pickerHtml = mod.renderPicker()
  assert.match(pickerHtml, /data-inbox-style-opt="cards"/)
  assert.match(pickerHtml, /data-inbox-style-opt="compact"/)
  assert.match(pickerHtml, /data-inbox-style-opt="project"/)
  assert.match(pickerHtml, /data-inbox-style-opt="focus"/)
  assert.match(pickerHtml, /轻卡片 · 抽屉/)
  assert.match(pickerHtml, /紧致消息流/)
  assert.match(pickerHtml, /按项目归组/)
  assert.match(pickerHtml, /焦点横轨 · 清箱/)

  const cardsHtml = mod.renderCards()
  assert.match(cardsHtml, /data-mobile-inbox-style="cards"/)
  assert.match(cardsHtml, /需要 iwiki 访问 Token/)
  assert.match(cardsHtml, /3 份产物/)
  assert.match(cardsHtml, /2 条待办/)
  // Critical user requirement: Scheme B MUST NOT render body summary line!
  assert.doesNotMatch(cardsHtml, /BODY_SUMMARY_MUST_NOT_APPEAR_ON_SCHEME_B/)
})

test('mobileInboxModel: newest-first ordering for mobile acceptance replies & attachments preserves immutability', async () => {
  const m = await loadTs<typeof import('../src/pages/inbox/mobileInboxModel.ts')>('../src/pages/inbox/mobileInboxModel.ts')

  const replies = [
    { id: 'r1', by: 'agent' as const, text: 'first', createdAt: 1000 },
    { id: 'r2', by: 'user' as const, text: 'second', createdAt: 2000 },
    { id: 'r3', by: 'agent' as const, text: 'third-tie-a', createdAt: 3000 },
    { id: 'r4', by: 'user' as const, text: 'fourth-tie-b', createdAt: 3000 },
  ]
  const ordered = m.orderAcceptanceRepliesForMobile(replies)
  // Latest timestamp first; on equal timestamps, later-appended item comes first
  assert.deepEqual(ordered.map((r) => r.id), ['r4', 'r3', 'r2', 'r1'])
  // Original array is never mutated
  assert.deepEqual(replies.map((r) => r.id), ['r1', 'r2', 'r3', 'r4'])

  const files = ['draft-v1.md', 'revised-v2.md', 'final-v3.html']
  assert.deepEqual(m.orderAttachmentsNewestFirst(files), ['final-v3.html', 'revised-v2.md', 'draft-v1.md'])
  assert.deepEqual(files, ['draft-v1.md', 'revised-v2.md', 'final-v3.html'])
  assert.deepEqual(m.orderAttachmentsNewestFirst([]), [])
  assert.deepEqual(m.orderAttachmentsNewestFirst(['only.md']), ['only.md'])
})

test('mobileBackStack: unwinds nested preview -> detail step-by-step and handles manual close, rapid reopen & forward nav safely', async () => {
  const mod = await loadTs<typeof import('../src/pages/inbox/mobileBackStack.ts')>('../src/pages/inbox/mobileBackStack.ts')

  // Minimal faithful in-memory browser History mock (async popstate queue like real browsers)
  const createMockWindow = (initialHash = '#/inbox') => {
    const entries: Array<{ hash: string; state: unknown }> = [
      { hash: '#/today', state: null },
      { hash: initialHash, state: null },
    ]
    let idx = 1
    const listeners: Record<'popstate' | 'hashchange', Set<() => void>> = {
      popstate: new Set(),
      hashchange: new Set(),
    }
    const pendingBackQueue: Array<() => void> = []
    const emit = (type: 'popstate' | 'hashchange') => {
      for (const fn of [...listeners[type]]) fn()
    }
    const win = {
      location: {
        get hash() { return entries[idx]!.hash },
        get href() { return `http://localhost:4179/${entries[idx]!.hash}` },
      },
      history: {
        get state() { return entries[idx]!.state },
        pushState(data: unknown, _unused: string, _url?: string | URL | null) {
          entries.length = idx + 1
          entries.push({ hash: entries[idx]!.hash, state: data })
          idx = entries.length - 1
        },
        replaceState(data: unknown, _unused: string, _url?: string | URL | null) {
          entries[idx] = { hash: entries[idx]!.hash, state: data }
        },
        back() {
          pendingBackQueue.push(() => {
            if (idx <= 0) return
            const prevHash = entries[idx]!.hash
            idx--
            emit('popstate')
            if (entries[idx]!.hash !== prevHash) emit('hashchange')
          })
        },
      },
      addEventListener(type: 'popstate' | 'hashchange', fn: () => void) { listeners[type].add(fn) },
      removeEventListener(type: 'popstate' | 'hashchange', fn: () => void) { listeners[type].delete(fn) },
    }
    const flushOneBack = () => {
      const fn = pendingBackQueue.shift()
      if (fn) fn()
    }
    const flushAllBacks = () => {
      while (pendingBackQueue.length > 0) flushOneBack()
    }
    const navigateHash = (hash: string) => {
      entries.length = idx + 1
      entries.push({ hash, state: null })
      idx = entries.length - 1
      emit('hashchange')
    }
    const userBack = () => {
      win.history.back()
      flushOneBack()
    }
    return { win, entries, getIdx: () => idx, flushOneBack, flushAllBacks, navigateHash, userBack }
  }

  // 1) Detail -> Preview -> System Back #1 closes preview only -> System Back #2 closes detail -> Back #3 leaves inbox
  {
    const env = createMockWindow('#/inbox')
    const ctrl = mod.createMobileBackLayerController(env.win)
    const closed: string[] = []
    let releasePreview: (() => void) | null = null
    let releaseDetail: (() => void) | null = null

    releaseDetail = ctrl.push(() => { closed.push('detail'); releaseDetail?.() })
    releasePreview = ctrl.push(() => { closed.push('preview'); releasePreview?.() })
    assert.equal(env.getIdx(), 3)
    assert.equal(env.win.location.hash, '#/inbox')

    env.userBack()
    assert.deepEqual(closed, ['preview'])
    assert.equal(env.win.location.hash, '#/inbox')
    assert.equal(ctrl.depth(), 1)

    env.userBack()
    assert.deepEqual(closed, ['preview', 'detail'])
    assert.equal(env.win.location.hash, '#/inbox')
    assert.equal(ctrl.depth(), 0)

    env.userBack()
    assert.equal(env.win.location.hash, '#/today')
    ctrl.dispose()
  }

  // 2) Manual close Preview A, then immediately open Preview B before async popstate settles
  {
    const env = createMockWindow('#/inbox')
    const ctrl = mod.createMobileBackLayerController(env.win)
    const closed: string[] = []
    const relDetail = ctrl.push(() => closed.push('detail'))
    const relPrevA = ctrl.push(() => closed.push('previewA'))

    // User taps X on Preview A (queues async history.back)
    relPrevA()
    // Before async popstate fires, user immediately taps another attachment (Preview B)
    const relPrevB = ctrl.push(() => closed.push('previewB'))
    // Async popstate from Preview A's cleanup now settles
    env.flushAllBacks()

    // Neither detail nor Preview B was mistakenly closed!
    assert.deepEqual(closed, [])
    assert.equal(ctrl.depth(), 2)

    // System Back closes Preview B first, then detail
    env.userBack()
    assert.deepEqual(closed, ['previewB'])
    relPrevB()
    env.userBack()
    assert.deepEqual(closed, ['previewB', 'detail'])
    relDetail()
    ctrl.dispose()
  }

  // 3) Forward route navigation (#/inbox -> #/chat/s1) does NOT trigger history.back(); returning reuses stale entry
  {
    const env = createMockWindow('#/inbox')
    const ctrl = mod.createMobileBackLayerController(env.win)
    const closed: string[] = []
    const relDetail1 = ctrl.push(() => closed.push('detail1'))
    assert.equal(env.getIdx(), 2)

    // User taps "Open session" from inside detail
    env.navigateHash('#/chat/s1')
    assert.equal(env.getIdx(), 3)
    // MobileInboxView becomes inactive and releases its layer
    relDetail1()
    env.flushAllBacks()
    // Still on #/chat/s1 — NOT bounced back!
    assert.equal(env.win.location.hash, '#/chat/s1')
    assert.equal(env.getIdx(), 3)

    // User presses Back from #/chat/s1 -> lands back on #/inbox with detail still mounted -> re-pushes
    env.userBack()
    assert.equal(env.win.location.hash, '#/inbox')
    const idxBeforeReuse = env.getIdx()
    const relDetail2 = ctrl.push(() => closed.push('detail2'))
    // Reused stale entry via replaceState instead of pushing a duplicate!
    assert.equal(env.getIdx(), idxBeforeReuse)

    // Single Back now cleanly closes detail and returns to base #/inbox
    env.userBack()
    assert.deepEqual(closed, ['detail2'])
    relDetail2()
    assert.equal(env.getIdx(), 1)
    assert.equal(env.win.location.hash, '#/inbox')
    ctrl.dispose()
  }

  // 4) Synchronous multi-layer cleanup (detail + preview close together) unwinds both entries cleanly
  {
    const env = createMockWindow('#/inbox')
    const ctrl = mod.createMobileBackLayerController(env.win)
    const relDetail = ctrl.push(() => {})
    const relPreview = ctrl.push(() => {})
    assert.equal(env.getIdx(), 3)
    relDetail()
    relPreview()
    env.flushAllBacks()
    assert.equal(env.getIdx(), 1)
    assert.equal(env.win.location.hash, '#/inbox')
    ctrl.dispose()
  }
})

test('SSR: AcceptanceCard mobileNewestFirst surfaces latest files & replies above report while desktop keeps original order', async () => {
  const mod = await loadInlineTsx<{ renderCard: (mobileNewestFirst: boolean) => string }>(`
    import { renderToStaticMarkup } from 'react-dom/server'
    import { I18nProvider } from './src/lib/i18n'
    import { StoreProvider } from './src/lib/store'
    import { AcceptanceCard } from './src/features/extraction/ExtractionCards'

    const sampleAcceptance = {
      id: 'acc_order_test',
      cardKind: 'acceptance' as const,
      title: '移动端验收顺序测试',
      ownerName: '开发助理',
      summary: 'INITIAL_REPORT_SUMMARY_MARKER',
      files: [
        { deviceId: 'dev_1', path: '/tmp/v1-oldest.md', title: 'FILE_OLDEST_V1' },
        { deviceId: 'dev_1', path: '/tmp/v2-middle.md', title: 'FILE_MIDDLE_V2' },
        { deviceId: 'dev_1', path: '/tmp/v3-newest.md', title: 'FILE_NEWEST_V3' },
      ],
      links: [
        { url: 'https://example.com/v1', title: 'LINK_OLDEST_V1' },
        { url: 'https://example.com/v2', title: 'LINK_NEWEST_V2' },
      ],
      replies: [
        { id: 'rep_1', by: 'agent' as const, action: 'reply' as const, text: 'REPLY_OLDEST_1', createdAt: 1000 },
        { id: 'rep_2', by: 'user' as const, action: 'reply' as const, text: 'REPLY_MIDDLE_2', createdAt: 2000 },
        { id: 'rep_3', by: 'agent' as const, action: 'reply' as const, text: 'REPLY_NEWEST_3', createdAt: 3000 },
      ],
      createdAt: 500,
      updatedAt: 3000,
      status: 'pending' as const,
    }

    export function renderCard(mobileNewestFirst: boolean) {
      return renderToStaticMarkup(
        <I18nProvider lang="zh">
          <StoreProvider>
            <AcceptanceCard
              acceptance={sampleAcceptance}
              onChanged={async () => {}}
              mobileNewestFirst={mobileNewestFirst}
            />
          </StoreProvider>
        </I18nProvider>
      )
    }
  `)

  // Mobile (mobileNewestFirst = true): newest files & newest replies appear ABOVE original summary, in reverse order
  const mobHtml = mod.renderCard(true)
  assert.match(mobHtml, /data-newest-first="true"/)
  assert.ok(mobHtml.indexOf('FILE_NEWEST_V3') < mobHtml.indexOf('FILE_MIDDLE_V2'), 'mobile: newest file before middle file')
  assert.ok(mobHtml.indexOf('FILE_MIDDLE_V2') < mobHtml.indexOf('FILE_OLDEST_V1'), 'mobile: middle file before oldest file')
  assert.ok(mobHtml.indexOf('LINK_NEWEST_V2') < mobHtml.indexOf('LINK_OLDEST_V1'), 'mobile: newest link before oldest link')
  assert.ok(mobHtml.indexOf('REPLY_NEWEST_3') < mobHtml.indexOf('REPLY_MIDDLE_2'), 'mobile: newest reply before middle reply')
  assert.ok(mobHtml.indexOf('REPLY_MIDDLE_2') < mobHtml.indexOf('REPLY_OLDEST_1'), 'mobile: middle reply before oldest reply')
  assert.ok(mobHtml.indexOf('FILE_NEWEST_V3') < mobHtml.indexOf('INITIAL_REPORT_SUMMARY_MARKER'), 'mobile: deliverables appear above initial summary')
  assert.ok(mobHtml.indexOf('REPLY_NEWEST_3') < mobHtml.indexOf('INITIAL_REPORT_SUMMARY_MARKER'), 'mobile: latest reply appears above initial summary')

  // Desktop (mobileNewestFirst = false): original summary appears ABOVE files & replies; files & replies keep original order
  const deskHtml = mod.renderCard(false)
  assert.doesNotMatch(deskHtml, /data-newest-first="true"/)
  assert.ok(deskHtml.indexOf('INITIAL_REPORT_SUMMARY_MARKER') < deskHtml.indexOf('FILE_OLDEST_V1'), 'desktop: summary appears above files')
  assert.ok(deskHtml.indexOf('FILE_OLDEST_V1') < deskHtml.indexOf('FILE_MIDDLE_V2'), 'desktop: files stay in original order')
  assert.ok(deskHtml.indexOf('FILE_MIDDLE_V2') < deskHtml.indexOf('FILE_NEWEST_V3'), 'desktop: files stay in original order (2)')
  assert.ok(deskHtml.indexOf('LINK_OLDEST_V1') < deskHtml.indexOf('LINK_NEWEST_V2'), 'desktop: links stay in original order')
  assert.ok(deskHtml.indexOf('INITIAL_REPORT_SUMMARY_MARKER') < deskHtml.indexOf('REPLY_OLDEST_1'), 'desktop: summary appears above replies')
  assert.ok(deskHtml.indexOf('REPLY_OLDEST_1') < deskHtml.indexOf('REPLY_MIDDLE_2'), 'desktop: replies stay oldest-first')
  assert.ok(deskHtml.indexOf('REPLY_MIDDLE_2') < deskHtml.indexOf('REPLY_NEWEST_3'), 'desktop: replies stay oldest-first (2)')
})

test('SSR: MobileInboxView shows flat Completed tab even at Inbox Zero and renders outcome badges without sub-categories', async () => {
  const mod = await loadInlineTsx<{ renderCompleted: () => string }>(`
    import { renderToStaticMarkup } from 'react-dom/server'
    import { I18nProvider } from './src/lib/i18n'
    import { MobileInboxView } from './src/pages/inbox/MobileInboxView'

    export function renderCompleted() {
      return renderToStaticMarkup(
        <I18nProvider lang="zh">
          <MobileInboxView
            style="cards"
            items={[]}
            completedItems={[
              {
                key: 'done:acceptance:a1',
                group: 'completed',
                completed: true,
                blocking: false,
                batchEligible: false,
                kindLabel: '交付验收',
                shortTag: '验收',
                tone: 'ok',
                icon: 'checkCircle',
                title: '支付模块重构验收',
                ownerName: 'Alpha 管家',
                sourceDisplay: 'Alpha 管家',
                time: '1 小时前',
                sortTs: 2000,
                outcomeLabel: '已通过',
                outcomeTone: 'ok',
              },
              {
                key: 'done:proposal:p1',
                group: 'completed',
                completed: true,
                blocking: false,
                batchEligible: false,
                kindLabel: '任务提案',
                shortTag: '提案',
                tone: 'terra',
                icon: 'zap',
                title: '清理旧分支提案',
                sourceDisplay: '',
                time: '2 小时前',
                sortTs: 1000,
                outcomeLabel: '已拒绝',
                outcomeTone: 'rej',
              },
            ]}
            filter="completed"
            onFilterChange={() => {}}
            totalCount={0}
            emptyState={<div>INBOX_ZERO</div>}
            renderDetail={() => null}
            openKey={null}
            onOpenKeyChange={() => {}}
            onActive
          />
        </I18nProvider>
      )
    }
  `)

  const html = mod.renderCompleted()
  assert.match(html, /已完成/)
  assert.match(html, /data-testid="mob-completed-list"/)
  assert.match(html, /支付模块重构验收/)
  assert.match(html, /已通过/)
  assert.match(html, /清理旧分支提案/)
  assert.match(html, /已拒绝/)
  assert.ok(html.indexOf('支付模块重构验收') < html.indexOf('清理旧分支提案'), 'newest completed item first')
  assert.doesNotMatch(html, /INBOX_ZERO/, 'completed tab renders completed items even when pending count is 0')
})
