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
