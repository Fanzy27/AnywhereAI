import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(here, '..')
const cacheRoot = join(webDir, 'node_modules', '.cache', 'mobile-ux-layouts-test')

const loadInlineTsx = async <T = Record<string, unknown>>(
  code: string,
  storageSeed?: Record<string, string>,
  mediaMatches = true,
  opts?: { inlinePortal?: boolean },
): Promise<T> => {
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
  g.matchMedia = (q: string) => ({
    matches: mediaMatches ? q.includes('max-width') : false,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
  })
  // Node >= 21 ships a global `navigator` whose language follows the host locale; pin zh-CN so the
  // Chinese copy assertions don't depend on the machine running the suite.
  Object.defineProperty(g, 'navigator', { value: { language: 'zh-CN', languages: ['zh-CN'], userAgent: 'iPhone' }, configurable: true, writable: true })
  g.window = {
    localStorage: g.localStorage,
    matchMedia: g.matchMedia,
    navigator: g.navigator,
    innerWidth: 390,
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
              const namespaces = ['common', 'chat', 'inbox', 'live', 'projects', 'settings']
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
              let patched = src
              if (patched.includes('useSyncExternalStore')) {
                patched = patched.replace(
                  /import\s*\{([^}]*)\buseSyncExternalStore\b([^}]*)\}\s*from\s*['"]react['"]/,
                  "import {$1useSyncExternalStore as __mlOrigUseSync$2} from 'react'\nconst useSyncExternalStore = (<T,>(sub: () => () => void, snap: () => T, srv?: () => T) => __mlOrigUseSync(sub, snap, srv ?? snap))",
                )
              }
              if (opts?.inlinePortal && patched.includes('createPortal')) {
                patched = patched.replace(
                  /import\s*\{([^}]*)\bcreatePortal\b([^}]*)\}\s*from\s*['"]react-dom['"]/,
                  "import {$1createPortal as __mlUnusedPortal$2} from 'react-dom'\nconst createPortal = (node: unknown) => node as React.ReactPortal",
                )
              }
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

test('prefs: mobileLayoutStyle defaults to roster (Scheme C), persists direct (Scheme A), and rejects unknown values', async () => {
  const modDefault = await loadInlineTsx<{
    getPrefs: () => { mobileLayoutStyle: string }
    setPrefs: (p: Record<string, unknown>) => void
    applyMobileLayoutStyle: (s: string) => void
  }>(`export { getPrefs, setPrefs, applyMobileLayoutStyle } from './src/pages/settings/prefs.ts'`)

  assert.equal(modDefault.getPrefs().mobileLayoutStyle, 'roster')
  modDefault.applyMobileLayoutStyle('direct')
  assert.equal((globalThis as { document: { documentElement: { dataset: Record<string, string> } } }).document.documentElement.dataset.mobileLayoutStyle, 'direct')
  modDefault.setPrefs({ mobileLayoutStyle: 'direct' })
  assert.equal(modDefault.getPrefs().mobileLayoutStyle, 'direct')
  const stored = JSON.parse(globalThis.localStorage.getItem('aa.settings.v1') || '{}') as { mobileLayoutStyle?: string }
  assert.equal(stored.mobileLayoutStyle, 'direct')

  const modFallback = await loadInlineTsx<{ getPrefs: () => { mobileLayoutStyle: string } }>(
    `export { getPrefs } from './src/pages/settings/prefs.ts'`,
    { 'aa.settings.v1': JSON.stringify({ mobileLayoutStyle: 'invalid_layout' }) },
  )
  assert.equal(modFallback.getPrefs().mobileLayoutStyle, 'roster')
})

test('shell/phone.ts: 4-tab rules for Scheme C (default roster) & Scheme A (direct), keeping More reachable and Docs nested cleanly', async () => {
  const ph = await loadInlineTsx<{
    phoneTabsFor: (layout?: 'direct' | 'roster') => string[]
    phoneTabOf: (page: string, layout?: 'direct' | 'roster') => string
    phoneImmersive: (page: string, param?: string, opts?: { layout?: 'direct' | 'roster'; directPushed?: boolean }) => boolean
    phoneOwnBar: (page: string, param?: string, opts?: { layout?: 'direct' | 'roster' }) => boolean
    phoneBackOf: (page: string, param?: string) => { page: string; label: string } | null
  }>(`export { phoneTabsFor, phoneTabOf, phoneImmersive, phoneOwnBar, phoneBackOf } from './src/shell/phone.ts'`)

  assert.deepEqual(ph.phoneTabsFor(), ['today', 'inbox', 'chat'])
  assert.deepEqual(ph.phoneTabsFor('roster'), ['today', 'inbox', 'chat'])
  assert.deepEqual(ph.phoneTabsFor('direct'), ['chat', 'inbox', 'today'])
  assert.equal(ph.phoneTabOf('docs'), 'more')
  assert.equal(ph.phoneTabOf('docs', 'direct'), 'more')
  assert.equal(ph.phoneTabOf('settings', 'direct'), 'more')
  assert.equal(ph.phoneTabOf('chat', 'direct'), 'chat')

  // Scheme A keeps tab bar (including More!) visible on keeper chat, and pushes immersive only for secondary CLI/draft/project views.
  assert.equal(ph.phoneImmersive('chat', undefined, { layout: 'direct', directPushed: false }), false)
  assert.equal(ph.phoneImmersive('chat', 'se_chief', { layout: 'direct', directPushed: false }), false)
  assert.equal(ph.phoneImmersive('chat', 'se_cli_1', { layout: 'direct', directPushed: true }), true)
  assert.equal(ph.phoneImmersive('chat', 'new~dev:claude', { layout: 'direct' }), true)
  assert.equal(ph.phoneImmersive('chat', 'prj~p1', { layout: 'direct' }), true)
  assert.equal(ph.phoneOwnBar('chat', 'se_chief', { layout: 'direct' }), true)

  // Scheme C pushes immersive on any opened chat param.
  assert.equal(ph.phoneImmersive('chat', undefined, { layout: 'roster' }), false)
  assert.equal(ph.phoneImmersive('chat', 'se_chief', { layout: 'roster' }), true)

  // Docs root now lives inside More and gets a "< More" back button; an open doc draws its own toolbar.
  assert.equal(ph.phoneOwnBar('docs', undefined), false)
  assert.equal(ph.phoneOwnBar('docs', 'projects/paper-a'), true)
  assert.deepEqual(ph.phoneBackOf('docs', undefined), { page: 'settings', label: 'nav.more' })
  assert.equal(ph.phoneBackOf('docs', 'projects/paper-a'), null)
})

test('phoneKeepers: separates Chief & Project Keepers cleanly from background CLI worker sessions', async () => {
  const mod = await loadInlineTsx<{
    buildPhoneKeepersModel: (opts: unknown) => {
      keepers: { id: string; kind: string; name: string; shortName: string; runningWorkerCount: number; pendingCount: number }[]
      chief?: { id: string; name: string }
      secondaryKeepers: { id: string; kind: string; name: string }[]
      allWorkers: { session: { id: string }; running: boolean; waiting: boolean }[]
      activeWorkers: { session: { id: string } }[]
      plainProjects: { id: string }[]
      deviceAgents: { id: string }[]
    }
    findActivePhoneKeeper: (keepers: unknown[], opts: { sessionId?: string; agentId?: string }) => { id: string } | undefined
  }>(`export { buildPhoneKeepersModel, findActivePhoneKeeper } from './src/features/chat/phoneKeepers.ts'`)

  const agents = [
    { id: 'ag_chief', name: '总管 Anywhere', role: '总管', kind: 'super', deviceId: null, state: 'idle', model: 'm', tokensToday: 0, docScope: { read: '**', write: '**' } },
    { id: 'ag_life', name: '生活助理', role: '日常', kind: 'server-bot', deviceId: null, state: 'idle', model: 'm', tokensToday: 0, docScope: { read: '**', write: '**' } },
    { id: 'dev1:bot_p1', name: '论文项目 A 管家', role: '项目管家', kind: 'server-bot', projectId: 'prj_1', deviceId: 'dev1', state: 'working', model: 'm', tokensToday: 0, docScope: { read: '**', write: '**' } },
    { id: 'dev1:claude', name: 'Mac · Claude Code', role: 'CLI', kind: 'cli', deviceId: 'dev1', state: 'working', model: 'claude', tokensToday: 0, docScope: { read: '**', write: '**' } },
  ]
  const projects = [
    { id: 'prj_1', name: '论文项目 A', slug: 'paper-a', deviceId: 'dev1', deviceName: 'MacBook Pro', rootPath: '~/paper-a', status: 'active', hasBot: true, botAgentId: 'bot_p1', botDeviceId: 'dev1', botSessionId: 'se_bot_p1', statusSummary: '交叉实验报告已就绪', updatedAt: 200, deviceOnline: true },
    { id: 'prj_plain', name: '临时脚本', slug: 'scripts', deviceId: 'dev1', deviceName: 'MacBook Pro', rootPath: '~/scripts', status: 'active', hasBot: false, statusSummary: '', updatedAt: 100, deviceOnline: true },
  ]
  const sessions = [
    { id: 'se_chief', agentId: 'ag_chief', title: '总管', state: 'idle', lastAt: '2026-12-03T10:00:00', unread: false },
    { id: 'se_bot_p1', agentId: 'dev1:bot_p1', projectId: 'prj_1', title: '论文项目 A 管家', state: 'running', lastAt: '2026-12-03T11:00:00', unread: false },
    { id: 'se_life', agentId: 'ag_life', title: '生活助理', state: 'idle', lastAt: '2026-12-02T09:00:00', unread: false },
    { id: 'se_cli_run', agentId: 'dev1:claude', projectId: 'prj_1', title: '跑交叉实验', state: 'running', lastAt: '2026-12-03T11:05:00', unread: false },
    { id: 'se_cli_wait', agentId: 'dev1:claude', title: '待审批脚本', state: 'waiting_user', pendingCount: 1, lastAt: '2026-12-03T10:30:00', unread: false },
  ]
  const devices = [{ id: 'dev1', name: 'MacBook Pro', platform: 'macos', state: 'online', active: true, lastSeen: '2026-12-03T11:05:00', tools: [] }]

  const model = mod.buildPhoneKeepersModel({
    agents,
    projects,
    sessions,
    devices,
    unread: {},
    previews: { se_chief: '已同步今日日程' },
    projectBotIds: new Set(['bot_p1', 'dev1:bot_p1']),
    translateTitle: (r: string) => r,
    keeperSuffix: '管家',
  })

  // Keepers strictly contain Chief + Project Keeper + server Bot — NEVER device CLI.
  assert.deepEqual(model.keepers.map((k) => k.id), ['chief', 'project:prj_1', 'bot:ag_life'])
  assert.equal(model.chief?.id, 'chief')
  assert.equal(model.keepers[1]?.runningWorkerCount, 1)

  // Background CLI sessions live in allWorkers sorted waiting → running.
  assert.deepEqual(model.allWorkers.map((w) => w.session.id), ['se_cli_wait', 'se_cli_run'])
  assert.equal(model.activeWorkers.length, 2)
  assert.deepEqual(model.plainProjects.map((p) => p.id), ['prj_plain'])
  assert.deepEqual(model.deviceAgents.map((a) => a.id), ['dev1:claude'])

  // Keeper lookup distinguishes keepers from CLI worker sessions.
  assert.equal(mod.findActivePhoneKeeper(model.keepers, { sessionId: 'se_chief' })?.id, 'chief')
  assert.equal(mod.findActivePhoneKeeper(model.keepers, { sessionId: 'se_bot_p1' })?.id, 'project:prj_1')
  assert.equal(mod.findActivePhoneKeeper(model.keepers, { sessionId: 'se_cli_run', agentId: 'dev1:claude' }), undefined)
})

test('SSR: PhoneDirectHeader (Scheme A), PhoneKeeperRoster (Scheme C), MobileLayoutStylePicker & clean Composer', async () => {
  const mod = await loadInlineTsx<{
    renderAll: () => {
      directHtml: string
      rosterHtml: string
      pickerHtml: string
      previewRosterHtml: string
      previewDirectHtml: string
      composerCleanHtml: string
      composerCliHtml: string
    }
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { StoreProvider } from './src/lib/store.tsx'
    import { PhoneDirectHeader, PhoneKeeperRoster } from './src/pages/chat/PhoneKeepers.tsx'
    import { MobileLayoutPreview, MobileLayoutStylePicker } from './src/pages/settings/lookControls.tsx'
    import { Composer } from './src/features/chat/Composer.tsx'
    import { buildPhoneKeepersModel } from './src/features/chat/phoneKeepers.ts'

    const agents = [
      { id: 'ag_chief', name: '总管 Anywhere', role: '总管', kind: 'super' as const, deviceId: null, state: 'idle' as const, model: 'm', tokensToday: 0, docScope: { read: '**', write: '**' } },
      { id: 'dev1:bot_p1', name: '论文项目 A 管家', role: '项目管家', kind: 'server-bot' as const, projectId: 'prj_1', deviceId: 'dev1', state: 'working' as const, model: 'm', tokensToday: 0, docScope: { read: '**', write: '**' } },
      { id: 'dev1:claude', name: 'Mac · Claude Code', role: 'CLI', kind: 'cli' as const, deviceId: 'dev1', state: 'working' as const, model: 'claude', tokensToday: 0, docScope: { read: '**', write: '**' } },
    ]
    const projects = [
      { id: 'prj_1', name: '论文项目 A', slug: 'paper-a', deviceId: 'dev1', deviceName: 'MacBook Pro', rootPath: '~/paper-a', status: 'active' as const, hasBot: true, botAgentId: 'bot_p1', botDeviceId: 'dev1', botSessionId: 'se_bot_p1', statusSummary: '报告已就绪', updatedAt: 200, deviceOnline: true },
    ]
    const sessions = [
      { id: 'se_chief', agentId: 'ag_chief', title: '总管', state: 'idle' as const, lastAt: '2026-12-03T10:00:00', unread: false },
      { id: 'se_bot_p1', agentId: 'dev1:bot_p1', projectId: 'prj_1', title: '论文项目 A 管家', state: 'running' as const, lastAt: '2026-12-03T11:00:00', unread: false },
      { id: 'se_cli_run', agentId: 'dev1:claude', projectId: 'prj_1', title: '跑交叉实验', state: 'running' as const, lastAt: '2026-12-03T11:05:00', unread: false },
    ]
    const devices = [{ id: 'dev1', name: 'MacBook Pro', platform: 'macos' as const, state: 'online' as const, active: true, lastSeen: '2026-12-03T11:05:00', tools: [] }]
    const model = buildPhoneKeepersModel({
      agents, projects, sessions, devices, unread: {}, previews: {},
      projectBotIds: new Set(['bot_p1', 'dev1:bot_p1']), translateTitle: (r) => r, keeperSuffix: '管家',
    })

    export function renderAll() {
      const directHtml = renderToStaticMarkup(
        <StoreProvider>
          <PhoneDirectHeader
            keepers={model.keepers}
            activeKeeper={model.chief}
            pulseWorker={model.activeWorkers[0]}
            onSelectKeeper={() => {}}
            onOpenProfile={() => {}}
            onOpenWorkers={() => {}}
          />
        </StoreProvider>,
      )
      const rosterHtml = renderToStaticMarkup(
        <StoreProvider>
          <PhoneKeeperRoster
            model={model}
            query=""
            onQueryChange={() => {}}
            onSelectKeeper={() => {}}
            onPickWorkerSession={() => {}}
            onPickDeviceAgent={() => {}}
            onAddBot={() => {}}
          />
        </StoreProvider>,
      )
      const pickerHtml = renderToStaticMarkup(
        <StoreProvider>
          <MobileLayoutStylePicker label="手机端对话与导航风格" value="roster" onChange={() => {}} />
        </StoreProvider>,
      )
      const previewRosterHtml = renderToStaticMarkup(
        <StoreProvider>
          <MobileLayoutPreview value="roster" />
        </StoreProvider>,
      )
      const previewDirectHtml = renderToStaticMarkup(
        <StoreProvider>
          <MobileLayoutPreview value="direct" />
        </StoreProvider>,
      )
      const baseComposerProps = {
        name: '总管 Anywhere',
        cli: false,
        draft: { text: '', attachments: [] },
        onDraft: () => {},
        prefs: { effort: 'medium' as const, permission: 'write' as const, plan: false },
        onPrefs: () => {},
        busy: false,
        disabled: false,
        notes: [],
        onSend: () => {},
        onStop: () => {},
        onCommand: () => {},
      }
      const composerCleanHtml = renderToStaticMarkup(
        <StoreProvider>
          <Composer {...baseComposerProps} hidePhoneOptions={true} />
        </StoreProvider>,
      )
      const composerCliHtml = renderToStaticMarkup(
        <StoreProvider>
          <Composer {...baseComposerProps} cli={true} hidePhoneOptions={false} />
        </StoreProvider>,
      )
      return { directHtml, rosterHtml, pickerHtml, previewRosterHtml, previewDirectHtml, composerCleanHtml, composerCliHtml }
    }
  `)

  const { directHtml, rosterHtml, pickerHtml, previewRosterHtml, previewDirectHtml, composerCleanHtml, composerCliHtml } = mod.renderAll()

  // Scheme A top switcher renders Chief + Project Keeper pills, profile trigger, and quiet live pulse bar.
  assert.match(directHtml, /data-testid="phone-direct-header"/)
  assert.match(directHtml, /data-keeper-pill="chief"/)
  assert.match(directHtml, /data-keeper-pill="project:prj_1"/)
  assert.match(directHtml, /data-testid="phone-worker-pulse"/)
  assert.match(directHtml, /跑交叉实验/)

  // Scheme C clean roster shows Chief + Project Keeper, collapses backstage CLI sessions by default.
  assert.match(rosterHtml, /data-testid="phone-keeper-roster"/)
  assert.match(rosterHtml, /data-roster-keeper="chief"/)
  assert.match(rosterHtml, /data-roster-keeper="project:prj_1"/)
  assert.match(rosterHtml, /data-testid="phone-roster-backstage-toggle"/)
  assert.doesNotMatch(rosterHtml, /data-testid="phone-roster-backstage-body"/)
  assert.doesNotMatch(rosterHtml, /data-worker-session="se_cli_run"/)

  // Appearance picker puts roster (default) first and offers direct second.
  assert.match(pickerHtml, /data-mobile-layout-opt="roster"/)
  assert.match(pickerHtml, /data-mobile-layout-opt="direct"/)
  assert.ok(pickerHtml.indexOf('data-mobile-layout-opt="roster"') < pickerHtml.indexOf('data-mobile-layout-opt="direct"'))
  assert.match(pickerHtml, /aria-checked="true"[^>]*data-mobile-layout-opt="roster"/)

  // Visual-first live preview diagrams render both Contacts-style (roster) and Chat-first (direct) cleanly.
  assert.match(previewRosterHtml, /data-testid="mobile-layout-preview"[^>]*data-layout="roster"/)
  assert.match(previewRosterHtml, /后台终端|Terminals/)
  assert.match(previewDirectHtml, /data-testid="mobile-layout-preview"[^>]*data-layout="direct"/)
  assert.match(previewDirectHtml, /批准|Approve/)

  // Phone Keeper Composer omits the model/context/permission gear button; CLI Composer preserves it.
  assert.doesNotMatch(composerCleanHtml, /ph-opts-btn/)
  assert.match(composerCliHtml, /ph-opts-btn/)
})

test('onboarding: MobileOnboarding and Onboarding expose MobileLayoutStylePicker during initialization and honor chosen landing tab', () => {
  const mobileOnb = readFileSync(resolve(webDir, 'src/pages/settings/MobileOnboarding.tsx'), 'utf8')
  const webOnb = readFileSync(resolve(webDir, 'src/pages/settings/Onboarding.tsx'), 'utf8')

  // MobileOnboarding exposes MobileLayoutStylePicker in both Stage 1 quick-look sheet and Stage 2 post-connect confirmation, plus live diagram.
  const firstMobilePicker = mobileOnb.indexOf('<MobileLayoutStylePicker')
  const secondMobilePicker = mobileOnb.indexOf('<MobileLayoutStylePicker', firstMobilePicker + 1)
  const dailyStageIdx = mobileOnb.indexOf('className="mobile-daily-stage"')
  assert.ok(firstMobilePicker > 0 && firstMobilePicker < dailyStageIdx, 'MobileOnboarding Stage 1 look sheet includes MobileLayoutStylePicker')
  assert.ok(secondMobilePicker > dailyStageIdx, 'MobileOnboarding Stage 2 post-connect step includes MobileLayoutStylePicker')
  assert.ok(mobileOnb.includes('<MobileLayoutPreview'), 'MobileOnboarding Stage 2 renders detailed MobileLayoutPreview')
  assert.ok(mobileOnb.includes("go(cur.mobileLayoutStyle === 'direct' ? 'chat' : 'today')"), 'MobileOnboarding lands on chosen layout tab')

  // Web/responsive Onboarding exposes MobileLayoutStylePicker + MobileLayoutPreview in setupStepId === look and quick look sheet, with valid i18n keys.
  assert.ok(webOnb.includes('<MobileLayoutStylePicker'), 'Onboarding includes MobileLayoutStylePicker')
  assert.ok(webOnb.includes('<MobileLayoutPreview'), 'Onboarding look step renders detailed MobileLayoutPreview')
  assert.ok(!webOnb.includes('mobileSetup.lookBtn'), 'Onboarding no longer references stale mobileSetup.lookBtn key')
  assert.ok(!webOnb.includes('mobileSetup.lookSheetTitle'), 'Onboarding no longer references stale mobileSetup.lookSheetTitle key')
  assert.ok(webOnb.includes("go(bp === 'phone' && cur.mobileLayoutStyle === 'roster' ? 'today' : 'chat')"), 'Onboarding lands on chat on desktop/direct and honors phone roster layout')
})

test('PhoneKeeperProfileSheet: scopes worker counts per project, restricts create-project to Chief, omits layout switch and (低频)', async () => {
  const mod = await loadInlineTsx<{
    renderProfiles: () => {
      projectIdleHtml: string
      projectEmptyHtml: string
      projectRunningHtml: string
      chiefHtml: string
      chiefActiveHtml: string
    }
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { StoreProvider } from './src/lib/store.tsx'
    import { PhoneKeeperProfileSheet } from './src/pages/chat/PhoneKeepers.tsx'
    import { buildPhoneKeepersModel } from './src/features/chat/phoneKeepers.ts'

    const agents = [
      { id: 'ag_chief', name: '总管 Anywhere', role: '总管', kind: 'super' as const, deviceId: null, state: 'idle' as const, model: 'm', tokensToday: 0, docScope: { read: '**', write: '**' } },
      { id: 'dev1:bot_p1', name: 'demo_project 管家', role: '项目管家', kind: 'server-bot' as const, projectId: 'prj_1', deviceId: 'dev1', state: 'idle' as const, model: 'm', tokensToday: 0, docScope: { read: '**', write: '**' } },
      { id: 'dev1:bot_p2', name: 'empty_proj 管家', role: '项目管家', kind: 'server-bot' as const, projectId: 'prj_2', deviceId: 'dev1', state: 'idle' as const, model: 'm', tokensToday: 0, docScope: { read: '**', write: '**' } },
      { id: 'dev1:bot_p3', name: 'running_proj 管家', role: '项目管家', kind: 'server-bot' as const, projectId: 'prj_3', deviceId: 'dev1', state: 'working' as const, model: 'm', tokensToday: 0, docScope: { read: '**', write: '**' } },
      { id: 'dev1:claude', name: 'remote-box · Claude Code', role: 'CLI', kind: 'cli' as const, deviceId: 'dev1', state: 'idle' as const, model: 'claude', tokensToday: 0, docScope: { read: '**', write: '**' } },
    ]
    const projects = [
      { id: 'prj_1', name: 'demo_project', slug: 'demo-project', deviceId: 'dev1', deviceName: 'remote-box', rootPath: '/home/alice/projects/demo_project', docPath: 'projects/demo-project', status: 'active' as const, hasBot: true, botAgentId: 'bot_p1', botDeviceId: 'dev1', botSessionId: 'se_bot_p1', statusSummary: '', updatedAt: 300, deviceOnline: true },
      { id: 'prj_2', name: 'empty_proj', slug: 'empty-proj', deviceId: 'dev1', deviceName: 'remote-box', rootPath: '/home/alice/projects/empty', status: 'active' as const, hasBot: true, botAgentId: 'bot_p2', botDeviceId: 'dev1', botSessionId: 'se_bot_p2', statusSummary: '', updatedAt: 200, deviceOnline: true },
      { id: 'prj_3', name: 'running_proj', slug: 'running-proj', deviceId: 'dev1', deviceName: 'remote-box', rootPath: '/home/alice/projects/running', status: 'active' as const, hasBot: true, botAgentId: 'bot_p3', botDeviceId: 'dev1', botSessionId: 'se_bot_p3', statusSummary: '', updatedAt: 100, deviceOnline: true },
    ]
    const sessions = [
      { id: 'se_chief', agentId: 'ag_chief', title: '总管', state: 'idle' as const, lastAt: '2026-12-03T10:00:00', unread: false },
      { id: 'se_bot_p1', agentId: 'dev1:bot_p1', projectId: 'prj_1', title: 'demo_project 管家', state: 'idle' as const, lastAt: '2026-12-03T11:00:00', unread: false },
      { id: 'se_bot_p2', agentId: 'dev1:bot_p2', projectId: 'prj_2', title: 'empty_proj 管家', state: 'idle' as const, lastAt: '2026-12-03T10:50:00', unread: false },
      { id: 'se_bot_p3', agentId: 'dev1:bot_p3', projectId: 'prj_3', title: 'running_proj 管家', state: 'running' as const, lastAt: '2026-12-03T10:40:00', unread: false },
      { id: 'se_p1_1', agentId: 'dev1:claude', projectId: 'prj_1', title: 'p1 task 1', state: 'idle' as const, lastAt: '2026-12-03T11:01:00', unread: false },
      { id: 'se_p1_2', agentId: 'dev1:claude', projectId: 'prj_1', title: 'p1 task 2', state: 'idle' as const, lastAt: '2026-12-03T11:02:00', unread: false },
      { id: 'se_p3_1', agentId: 'dev1:claude', projectId: 'prj_3', title: 'p3 running task', state: 'running' as const, lastAt: '2026-12-03T11:03:00', unread: false },
      { id: 'se_other_1', agentId: 'dev1:claude', title: 'standalone 1', state: 'idle' as const, lastAt: '2026-12-03T09:00:00', unread: false },
      { id: 'se_other_2', agentId: 'dev1:claude', title: 'standalone 2', state: 'idle' as const, lastAt: '2026-12-03T08:00:00', unread: false },
    ]
    const devices = [{ id: 'dev1', name: 'remote-box', platform: 'linux' as const, state: 'online' as const, active: true, lastSeen: '2026-12-03T11:05:00', tools: [] }]
    const model = buildPhoneKeepersModel({
      agents, projects, sessions, devices, unread: {}, previews: {},
      projectBotIds: new Set(['bot_p1', 'dev1:bot_p1', 'bot_p2', 'dev1:bot_p2', 'bot_p3', 'dev1:bot_p3']),
      translateTitle: (r) => r, keeperSuffix: '管家',
    })
    const k1 = model.keepers.find((k) => k.id === 'project:prj_1')!
    const k2 = model.keepers.find((k) => k.id === 'project:prj_2')!
    const k3 = model.keepers.find((k) => k.id === 'project:prj_3')!
    const chiefIdle = { ...model.chief!, runningWorkerCount: 0 }

    const renderSheet = (keeper: typeof k1, allWorkersCount: number, activeWorkersCount: number) =>
      renderToStaticMarkup(
        <StoreProvider>
          <PhoneKeeperProfileSheet
            open={true}
            onClose={() => {}}
            keeper={keeper}
            allWorkersCount={allWorkersCount}
            activeWorkersCount={activeWorkersCount}
            onOpenWorkers={() => {}}
            onOpenDoc={() => {}}
            onEditProject={() => {}}
            onOpenModelOptions={() => {}}
            onAddBot={() => {}}
            onCreateProject={() => {}}
          />
        </StoreProvider>,
      )

    export function renderProfiles() {
      return {
        projectIdleHtml: renderSheet(k1, 87, 0),
        projectEmptyHtml: renderSheet(k2, 87, 0),
        projectRunningHtml: renderSheet(k3, 87, 1),
        chiefHtml: renderSheet(chiefIdle, 87, 0),
        chiefActiveHtml: renderSheet(model.chief!, 87, 1),
      }
    }
  `, undefined, true, { inlinePortal: true })

  const { projectIdleHtml, projectEmptyHtml, projectRunningHtml, chiefHtml, chiefActiveHtml } = mod.renderProfiles()

  // Project keeper with 2 idle sessions shows "2 个会话" — NEVER global "87 个会话".
  assert.match(projectIdleHtml, /2 个会话/)
  assert.doesNotMatch(projectIdleHtml, /87 个会话/)
  // Project keeper with 0 sessions shows empty state — NEVER global "87 个会话".
  assert.match(projectEmptyHtml, /当前没有后台任务|当前没有后台执行任务/)
  assert.doesNotMatch(projectEmptyHtml, /87 个会话/)
  // Project keeper with 1 running session shows "1 项运行中".
  assert.match(projectRunningHtml, /1 项运行中/)

  // Chief shows global counts (87 idle / 1 active).
  assert.match(chiefHtml, /87 个会话/)
  assert.match(chiefActiveHtml, /1 项运行中/)

  // "创建新项目" is ONLY on Chief, never on project keepers.
  assert.doesNotMatch(projectIdleHtml, /data-testid="phone-profile-create-project"/)
  assert.doesNotMatch(projectIdleHtml, /创建新项目/)
  assert.match(chiefHtml, /data-testid="phone-profile-create-project"/)
  assert.match(chiefHtml, /创建新项目/)

  // No layout switcher, no "方案 A / C", and no "（低频）" anywhere in keeper card.
  for (const html of [projectIdleHtml, projectEmptyHtml, chiefHtml]) {
    assert.doesNotMatch(html, /切换手机端布局|方案\s*[AC]/)
    assert.doesNotMatch(html, /低频/)
    assert.match(html, /模型与对话参数/)
  }

  // Verify index.tsx scopes PhoneWorkerPeekSheet strictly to project workers for non-chief keepers.
  const chatIndexSrc = readFileSync(resolve(webDir, 'src/pages/chat/index.tsx'), 'utf8')
  assert.ok(chatIndexSrc.includes('const isChiefKeeper = directActiveKeeper?.kind === \'chief\''))
  assert.ok(chatIndexSrc.includes('plainProjects={isChiefKeeper ? phoneKeepersModel.plainProjects : []}'))
  assert.ok(chatIndexSrc.includes('deviceAgents={isChiefKeeper ? phoneKeepersModel.deviceAgents : []}'))
})
