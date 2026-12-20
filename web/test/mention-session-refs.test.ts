import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')
const cacheRoot = join(webRoot, 'node_modules', '.cache', 'mention-session-refs-test')

async function loadTs<T = Record<string, any>>(relFromWebRoot: string): Promise<T> {
  const entry = resolve(webRoot, relFromWebRoot)
  const out = await build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    define: { 'import.meta.env': '{}', 'process.env.NODE_ENV': '"production"' },
    plugins: [{
      name: 'stub-raw',
      setup(b) {
        b.onResolve({ filter: /\?raw$/ }, (args) => ({ path: args.path, namespace: 'raw-stub' }))
        b.onLoad({ filter: /.*/, namespace: 'raw-stub' }, () => ({ contents: 'export default ""', loader: 'js' }))
        b.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: 'empty-css' }))
        b.onLoad({ filter: /.*/, namespace: 'empty-css' }, () => ({ contents: 'export default {}', loader: 'js' }))
      },
    }],
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<T>
}

async function runInlineTsx<T>(code: string, invoke: (mod: any) => T): Promise<T> {
  const g = globalThis as Record<string, any>
  const prev = { window: g.window, document: g.document, localStorage: g.localStorage, matchMedia: g.matchMedia }
  const map = new Map<string, string>([['aa.lang', 'zh']])
  const localStorage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, String(v)) },
    removeItem: (k: string) => { map.delete(k) },
    clear: () => { map.clear() },
    get length() { return map.size },
    key: (i: number) => [...map.keys()][i] ?? null,
  }
  const matchMedia = (q: string) => ({
    matches: q.includes('min-width: 1100px') || q.includes('min-width: 720px'),
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
  })
  g.localStorage = localStorage
  g.matchMedia = matchMedia
  g.window = {
    localStorage,
    matchMedia,
    navigator: { language: 'zh-CN', languages: ['zh-CN'] },
    location: { hash: '#/chat', search: '', pathname: '/' },
    addEventListener: () => {},
    removeEventListener: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
  }
  g.document = { body: {}, activeElement: null, visibilityState: 'visible', addEventListener: () => {}, removeEventListener: () => {}, querySelector: () => null }

  mkdirSync(cacheRoot, { recursive: true })
  const tmpDir = mkdtempSync(join(cacheRoot, 'inline-'))
  const outFile = join(tmpDir, 'bundle.mjs')
  try {
    await build({
      stdin: { contents: code, resolveDir: webRoot, loader: 'tsx' },
      outfile: outFile,
      bundle: true,
      format: 'esm',
      platform: 'node',
      external: ['react', 'react-dom', 'react-dom/*', 'lucide-react', 'zustand', 'zod', 'qrcode'],
      logLevel: 'silent',
      jsx: 'automatic',
      define: { 'import.meta.env': '{}' },
      plugins: [{
        name: 'stub-assets',
        setup(b) {
          b.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: 'empty-css' }))
          b.onLoad({ filter: /.*/, namespace: 'empty-css' }, () => ({ contents: 'export default {}', loader: 'js' }))
          b.onResolve({ filter: /\?raw$/ }, (args) => ({ path: args.path, namespace: 'raw-stub' }))
          b.onLoad({ filter: /.*/, namespace: 'raw-stub' }, () => ({ contents: 'export default ""', loader: 'js' }))
          b.onLoad({ filter: /\.(svg|png|woff2|md)$/ }, () => ({ contents: 'export default ""', loader: 'js' }))
          b.onLoad({ filter: /web[\\/]src[\\/]lib[\\/]i18n\.tsx$/ }, (args) => {
            let src = readFileSync(args.path, 'utf8')
            const namespaces = ['chat', 'common', 'live', 'projects', 'settings', 'todoLaunch']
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
              "import {$1useSyncExternalStore as __acOrigUseSync$2} from 'react'\nconst useSyncExternalStore = (<T,>(sub: () => () => void, snap: () => T, srv?: () => T) => __acOrigUseSync(sub, snap, srv ?? snap))",
            )
            return patched === src ? undefined : { contents: patched, loader: args.path.endsWith('.tsx') ? 'tsx' : 'ts' }
          })
        },
      }],
    })
    const mod = await import(pathToFileURL(outFile).href)
    return invoke(mod)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
    g.window = prev.window
    g.document = prev.document
    g.localStorage = prev.localStorage
    g.matchMedia = prev.matchMedia
  }
}

function makeFixtures() {
  const projects = [
    { id: 'prj_pch', name: 'PCH-IX', slug: 'pch-ix', status: 'active', deviceId: 'dev_1', rootPath: '/work/PCH-IX', docPath: 'projects/pch-ix', hasBot: true },
    { id: 'prj_a', name: 'Alpha-Core', slug: 'alpha-core', status: 'active', deviceId: 'dev_1', rootPath: '/work/alpha-core', docPath: 'projects/alpha-core', hasBot: false },
    { id: 'prj_b', name: 'Beta-Service', slug: 'beta-service', status: 'active', deviceId: 'dev_1', rootPath: '/work/beta-service', docPath: 'projects/beta-service', hasBot: false },
    { id: 'prj_c', name: 'Gamma-Tools', slug: 'gamma-tools', status: 'active', deviceId: 'dev_1', rootPath: '/work/gamma-tools', docPath: 'projects/gamma-tools', hasBot: false },
  ] as any[]

  const agents = Array.from({ length: 10 }, (_, i) => ({
    id: i === 0 ? 'chief' : `dev_1:agent_${i}`,
    name: i === 0 ? 'Anywhere' : `Agent ${i}`,
    role: i === 0 ? 'Steward' : `Worker ${i}`,
    kind: i === 0 ? 'super' : (i < 5 ? 'server-bot' : 'cli'),
    deviceId: i === 0 ? null : 'dev_1',
    deviceName: i === 0 ? undefined : 'MacBook Pro',
    state: 'idle',
    model: 'claude-sonnet-4-6',
    tokensToday: 0,
    docScope: { read: '*', write: '*' },
  })) as any[]

  // 18 non-archived sessions across 4 projects + ad-hoc direct sessions + 2 archived sessions (reproduces the 16+ session truncation bug!)
  const sessions: any[] = []
  const mkSess = (idx: number, overrides: Record<string, any>) => ({
    id: `ses_${String(idx).padStart(3, '0')}`,
    agentId: 'dev_1:agent_5',
    title: `Session #${idx}`,
    state: 'idle',
    startedBy: 'you',
    writes: true,
    lastAt: new Date(Date.UTC(2026, 11, 20, 12, 0, 0) - idx * 60_000).toISOString(),
    ...overrides,
  })
  // First 7 in PCH-IX
  for (let i = 1; i <= 7; i++) {
    sessions.push(mkSess(i, { projectId: 'prj_pch', cwd: '/work/PCH-IX', title: i === 2 ? '登录改造' : `PCH 任务 ${i}` }))
  }
  // Next 4 in Alpha-Core
  for (let i = 8; i <= 11; i++) {
    sessions.push(mkSess(i, { projectId: 'prj_a', cwd: '/work/alpha-core', title: `Alpha 任务 ${i}` }))
  }
  // Next 3 in Beta-Service (positions 12, 13, 14 -> old slice(0, 12) truncated 13 & 14!)
  for (let i = 12; i <= 14; i++) {
    sessions.push(mkSess(i, { projectId: 'prj_b', cwd: '/work/beta-service', title: i === 14 ? '登录改造' : `Beta 任务 ${i}` }))
  }
  // Next 2 in Gamma-Tools (positions 15, 16 -> old slice(0, 12) missed BOTH!)
  sessions.push(mkSess(15, { projectId: 'prj_c', cwd: '/work/gamma-tools', title: 'Gamma 深度索引优化' }))
  sessions.push(mkSess(16, { projectId: 'prj_c', cwd: '/work/gamma-tools/cli-sub', title: 'Gamma 命令行修复' }))
  // Ad-hoc / detached direct session at position 17 (no project!)
  sessions.push(mkSess(17, { projectId: 'prj_c', projectPin: 'detached', noProject: true, cwd: '/tmp/scratch-lab', title: '独立临时调试' }))
  // Archived session (must never appear)
  sessions.push(mkSess(18, { projectId: 'prj_c', cwd: '/work/gamma-tools', title: '已归档Gamma会话', state: 'archived' }))
  // Private & sensitive sessions (must never appear in cross-session @ mention picker)
  sessions.push(mkSess(19, { projectId: 'prj_c', cwd: '/work/gamma-tools', title: '私密Gamma排障', privacy: 'private' }))
  sessions.push(mkSess(20, { projectId: 'prj_c', cwd: '/work/gamma-tools', title: '敏感Gamma排障', privacy: 'sensitive' }))

  return { projects, agents, sessions }
}

test('BUG 3.1: @ mention searches across ALL non-archived sessions beyond index 12 by title, project, cwd, and sessionId', async () => {
  const mod = await loadTs<typeof import('../src/features/chat/mentionRefs.ts')>('src/features/chat/mentionRefs.ts')
  const { projects, agents, sessions } = makeFixtures()

  // Search by exact title of session #15 (previously permanently unreachable due to .slice(0, 12))
  const byTitle = mod.buildMentionMenu({
    text: '看看 @Gamma',
    agents,
    sessions,
    projects,
    untitledLabel: '未命名会话',
  })
  assert.ok(byTitle)
  const sessionIds = byTitle.items.filter((x) => x.kind === 'session').map((x) => x.id)
  assert.ok(sessionIds.includes('ses_015'), 'session #15 must be found')
  assert.ok(sessionIds.includes('ses_016'), 'session #16 must be found')
  assert.ok(!sessionIds.includes('ses_018'), 'archived session must be excluded')
  assert.ok(!sessionIds.includes('ses_019'), 'private session must be excluded')
  assert.ok(!sessionIds.includes('ses_020'), 'sensitive session must be excluded')

  // Search by project name matches sessions in that project and shows project/cwd subtitle
  const byProject = mod.buildMentionMenu({
    text: '@Gamma-Tools',
    agents,
    sessions,
    projects,
    untitledLabel: '未命名会话',
  })
  assert.ok(byProject)
  const gammaItems = byProject.items.filter((x) => x.kind === 'session')
  assert.deepEqual(gammaItems.map((x) => x.id), ['ses_015', 'ses_016'])
  assert.equal(gammaItems[0]!.subtitle, 'Gamma-Tools')
  assert.equal(gammaItems[1]!.subtitle, 'Gamma-Tools · cli-sub')

  // Search by cwd directory name finds detached/direct session #17 without falsely showing old project name
  const byCwd = mod.buildMentionMenu({
    text: '@scratch-lab',
    agents,
    sessions,
    projects,
    untitledLabel: '未命名会话',
  })
  assert.ok(byCwd)
  assert.equal(byCwd.items.length, 1)
  assert.equal(byCwd.items[0]!.id, 'ses_017')
  assert.equal(byCwd.items[0]!.subtitle, 'scratch-lab')
  assert.equal(byCwd.items[0]!.ref.projectId, undefined, 'detached/noProject session must not retain old projectId')

  // Search by exact sessionId finds session #16 directly
  const byId = mod.buildMentionMenu({
    text: '@ses_016',
    agents,
    sessions,
    projects,
    untitledLabel: '未命名会话',
  })
  assert.ok(byId)
  assert.equal(byId.items[0]!.kind, 'session')
  assert.equal(byId.items[0]!.id, 'ses_016')
})

test('BUG 3.2: with >= 8 agents, typing @ directly still displays session candidates in a separate group without being crowded out', async () => {
  const mod = await loadTs<typeof import('../src/features/chat/mentionRefs.ts')>('src/features/chat/mentionRefs.ts')
  const { projects, agents, sessions } = makeFixtures()
  assert.equal(agents.length, 10)

  // Typing bare `@`: agents capped to 4 by default when sessions exist -> Sessions group is immediately visible!
  const emptyQuery = mod.buildMentionMenu({
    text: '@',
    agents,
    sessions,
    projects,
    untitledLabel: '未命名会话',
  })
  assert.ok(emptyQuery)
  assert.deepEqual(emptyQuery.groups.map((g) => g.kind), ['agent', 'session'])
  const agentGrp = emptyQuery.groups[0]!
  const sessGrp = emptyQuery.groups[1]!
  assert.equal(agentGrp.items.length, 4, 'empty query caps initial agents so sessions are visible above the fold')
  assert.equal(agentGrp.totalMatching, 10)
  assert.equal(agentGrp.truncated, true)
  assert.equal(sessGrp.items.length, 17, 'all 17 non-archived sessions (< 24 cap) are available to scroll & select')
  assert.equal(emptyQuery.items.length, 21)

  // Expanding agents shows all 10 agents while still keeping all 17 sessions!
  const expanded = mod.buildMentionMenu({
    text: '@',
    agents,
    sessions,
    projects,
    untitledLabel: '未命名会话',
    expandAgents: true,
  })
  assert.ok(expanded)
  assert.equal(expanded.groups[0]!.items.length, 10)
  assert.equal(expanded.groups[1]!.items.length, 17)

  // When query matches a session title strongly (e.g. `@登录改造`), sessions group is ranked first!
  const sessionQuery = mod.buildMentionMenu({
    text: '@登录改造',
    agents,
    sessions,
    projects,
    untitledLabel: '未命名会话',
  })
  assert.ok(sessionQuery)
  assert.equal(sessionQuery.groups[0]!.kind, 'session')
  assert.deepEqual(sessionQuery.groups[0]!.items.map((x) => x.id), ['ses_002', 'ses_014'])
})

test('BUG 3.3: picking duplicate-titled cross-project sessions keeps clean @title text while preserving both distinct sessionIds and reconciling edits/removals', async () => {
  const mod = await loadTs<typeof import('../src/features/chat/mentionRefs.ts')>('src/features/chat/mentionRefs.ts')
  const { projects, agents, sessions } = makeFixtures()

  // Pick first "登录改造" from PCH-IX (`ses_002`)
  const menu1 = mod.buildMentionMenu({ text: '请对比 @登录', agents, sessions, projects, untitledLabel: '未命名会话' })
  assert.ok(menu1)
  const pchCand = menu1.items.find((x) => x.id === 'ses_002')!
  assert.equal(pchCand.subtitle, 'PCH-IX')
  const step1 = mod.applyMentionPick('请对比 @登录', menu1, pchCand, [])
  assert.equal(step1.text, '请对比 @登录改造 ', 'textarea stays clean without raw sessionId noise')
  assert.equal(step1.references.length, 1)
  assert.equal(step1.references[0]!.id, 'ses_002')
  assert.equal(step1.references[0]!.projectName, 'PCH-IX')

  // Pick second "登录改造" from Beta-Service (`ses_014`)
  const textBefore2 = `${step1.text}和 @登录`
  const menu2 = mod.buildMentionMenu({ text: textBefore2, agents, sessions, projects, untitledLabel: '未命名会话' })
  assert.ok(menu2)
  const betaCand = menu2.items.find((x) => x.id === 'ses_014')!
  assert.equal(betaCand.subtitle, 'Beta-Service')
  const step2 = mod.applyMentionPick(textBefore2, menu2, betaCand, step1.references)
  assert.equal(step2.text, '请对比 @登录改造 和 @登录改造 ')
  assert.deepEqual(step2.references.map((r) => ({ id: r.id, project: r.projectName })), [
    { id: 'ses_002', project: 'PCH-IX' },
    { id: 'ses_014', project: 'Beta-Service' },
  ])

  // Chinese text immediately following `@登录改造的改动` without space still retains both references
  const chineseEdited = '请对比 @登录改造的改动 和 @登录改造的方案'
  const keptChinese = mod.reconcileMentionReferences(chineseEdited, step2.references)
  assert.deepEqual(keptChinese.map((r) => r.id), ['ses_002', 'ses_014'])

  // Clicking remove on the FIRST chip (`ses_002` / PCH-IX) removes only `ses_002` and the first `@登录改造`
  const afterRemoveFirst = mod.removeMentionReference(step2.text, step2.references, { kind: 'session', id: 'ses_002' })
  assert.equal(afterRemoveFirst.text, '请对比 和 @登录改造 ')
  assert.deepEqual(afterRemoveFirst.references.map((r) => r.id), ['ses_014'])

  // Deleting the remaining `@登录改造` from text prunes `ses_014` automatically
  const afterManualDelete = mod.reconcileMentionReferences('请对比 方案', afterRemoveFirst.references)
  assert.deepEqual(afterManualDelete, [])

  // Longer prefix collision check: `@登录改造` claims span before shorter `@登录`
  const prefixReconciled = mod.reconcileMentionReferences('看看 @登录改造', [
    { kind: 'session', id: 'ses_short', label: '登录' },
    { kind: 'session', id: 'ses_long', label: '登录改造' },
  ])
  assert.deepEqual(prefixReconciled.map((r) => r.id), ['ses_long'])

  // Removing shorter prefix `@登录` alongside `@登录改造` must remove ONLY `@登录`, NEVER corrupt `@登录改造`!
  const afterRemovePrefix = mod.removeMentionReference(
    '请看 @登录改造 和 @登录 ',
    [
      { kind: 'session', id: 'ses_long', label: '登录改造' },
      { kind: 'session', id: 'ses_short', label: '登录' },
    ],
    { kind: 'session', id: 'ses_short' },
  )
  assert.equal(afterRemovePrefix.text, '请看 @登录改造 和 ')
  assert.deepEqual(afterRemovePrefix.references.map((r) => r.id), ['ses_long'])

  // Mid-text insertion of duplicate-titled `@登录改造` BEFORE an existing `@登录改造` keeps exact left-to-right order!
  const midTextBefore = '请对比 @登录 和 @登录改造 '
  const midMenu = mod.buildMentionMenu({
    text: midTextBefore,
    caret: '请对比 @登录'.length,
    agents,
    sessions,
    projects,
    untitledLabel: '未命名会话',
  })
  assert.ok(midMenu)
  const midRes = mod.applyMentionPick(
    midTextBefore,
    midMenu,
    pchCand,
    [{ kind: 'session', id: 'ses_014', label: '登录改造', projectId: 'prj_b', projectName: 'Beta-Service' }],
  )
  assert.equal(midRes.text, '请对比 @登录改造 和 @登录改造 ')
  assert.deepEqual(midRes.references.map((r) => r.id), ['ses_002', 'ses_014'], 'mid-text duplicate mention must stay in text order')

  // Same-title AND same-project collision adds short sessionId suffix to chips
  const sameProjRefs = [
    { kind: 'session' as const, id: 'ses_same_111111', label: '登录改造', projectId: 'prj_pch', projectName: 'PCH-IX' },
    { kind: 'session' as const, id: 'ses_same_222222', label: '登录改造', projectId: 'prj_pch', projectName: 'PCH-IX' },
  ]
  const chipA = mod.sessionRefChipMeta(sameProjRefs[0]!, sameProjRefs)
  const chipB = mod.sessionRefChipMeta(sameProjRefs[1]!, sameProjRefs)
  assert.equal(chipA.shortId, '111111')
  assert.equal(chipB.shortId, '222222')
})

test('useChatRuns Draft serialization/normalization/restore preserves structured mention references', async () => {
  const mod = await loadTs<typeof import('../src/features/chat/useChatRuns.ts')>('src/features/chat/useChatRuns.ts')
  const refs = [
    { kind: 'session' as const, id: 'ses_002', label: '登录改造', projectId: 'prj_pch', projectName: 'PCH-IX', cwd: '/work/PCH-IX' },
  ]
  const serialized = mod.serializeDraftForStorage({ text: '看看 @登录改造', attachments: [], references: refs })
  assert.deepEqual(serialized.references, refs)

  const loaded = mod.normalizeLoadedDraft({ text: '看看 @登录改造', attachments: [], references: [...refs, { kind: 'bad' } as any] })
  assert.deepEqual(loaded.references, refs)

  const restored = mod.restoreDraftInRecord({}, 'ses_target', { text: '看看 @登录改造', attachments: [], references: refs })
  assert.deepEqual(restored.ses_target?.references, refs)
})

test('Composer SSR: renders grouped Agents + Sessions when >= 8 agents exist, finds session #15 on query, and renders referenced-session chips with exact sessionIds', async () => {
  const snippet = `
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { StoreProvider } from './src/lib/store'
    import { Composer } from './src/features/chat/Composer'

    export function renderMentionCase(input: {
      text: string
      agents: any[]
      sessions: any[]
      projects: any[]
      references?: any[]
    }) {
      return renderToStaticMarkup(
        <StoreProvider>
          <Composer
            name="Test"
            cli={true}
            draft={{ text: input.text, attachments: [], ...(input.references ? { references: input.references } : {}) }}
            onDraft={() => {}}
            prefs={{ effort: 'medium', permission: 'write', plan: false }}
            onPrefs={() => {}}
            busy={false}
            disabled={false}
            notes={[]}
            onSend={() => {}}
            onStop={() => {}}
            onCommand={() => {}}
            mentionAgents={input.agents}
            mentionSessions={input.sessions}
            mentionProjects={input.projects}
          />
        </StoreProvider>,
      )
    }
  `

  const { projects, agents, sessions } = makeFixtures()

  // 1) Typing `@` with 10 agents renders BOTH agent group (capped at 4 with "显示全部 (10)") AND session group!
  const htmlEmpty = await runInlineTsx(snippet, (mod) => mod.renderMentionCase({ text: '@', agents, sessions, projects }))
  assert.ok(htmlEmpty.includes('data-mention-group="agent"'), 'agent group header rendered')
  assert.ok(htmlEmpty.includes('data-mention-group="session"'), 'session group header rendered even with 10 agents')
  assert.ok(htmlEmpty.includes('显示全部 (10)'), 'expand button offered for truncated agents')
  assert.ok(htmlEmpty.includes('data-mention-id="ses_001"'), 'session candidates visible')
  assert.ok(htmlEmpty.includes('PCH-IX'), 'project name displayed on session row')

  // 2) Typing `@Gamma` renders session #15 & #16 (beyond old 12-session cap)
  const htmlQuery = await runInlineTsx(snippet, (mod) => mod.renderMentionCase({ text: '帮我查 @Gamma', agents, sessions, projects }))
  assert.ok(htmlQuery.includes('data-mention-id="ses_015"'), 'session #15 rendered in search results')
  assert.ok(htmlQuery.includes('data-mention-id="ses_016"'), 'session #16 rendered in search results')
  assert.ok(htmlQuery.includes('Gamma-Tools · cli-sub'), 'project + subdir shown on candidate row')

  // 3) Active referenced sessions render distinct chips with exact `data-ref-session-id`
  const htmlChips = await runInlineTsx(snippet, (mod) => mod.renderMentionCase({
    text: '对比 @登录改造 和 @登录改造',
    agents,
    sessions,
    projects,
    references: [
      { kind: 'session', id: 'ses_002', label: '登录改造', projectId: 'prj_pch', projectName: 'PCH-IX', cwd: '/work/PCH-IX' },
      { kind: 'session', id: 'ses_014', label: '登录改造', projectId: 'prj_b', projectName: 'Beta-Service', cwd: '/work/beta-service' },
    ],
  }))
  assert.ok(htmlChips.includes('data-testid="composer-mention-refs"'))
  assert.ok(htmlChips.includes('data-ref-session-id="ses_002"'))
  assert.ok(htmlChips.includes('data-ref-session-id="ses_014"'))
  assert.ok(htmlChips.includes('PCH-IX'))
  assert.ok(htmlChips.includes('Beta-Service'))
})
