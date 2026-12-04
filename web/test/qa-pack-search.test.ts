import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { build } from 'esbuild'
import enCommon from '../src/i18n/en/common.ts'
import zhCommon from '../src/i18n/zh/common.ts'
import enInbox from '../src/i18n/en/inbox.ts'
import zhInbox from '../src/i18n/zh/inbox.ts'
import * as pkgPresets from '../../packages/docs/src/presets.ts'
import * as webPresetsLib from '../src/lib/presets.ts'
import * as webPresetsIdx from '../src/presets/index.ts'
import * as webGeneral from '../src/presets/general.ts'
import * as webResearcher from '../src/presets/researcher.ts'
import * as webDeveloper from '../src/presets/developer.ts'
import * as webStudent from '../src/presets/student.ts'

const here = dirname(fileURLToPath(import.meta.url))
const cacheBase = resolve(here, '../node_modules/.cache')
mkdirSync(cacheBase, { recursive: true })
const tmpBundleDir = mkdtempSync(join(cacheBase, 'qa-pack-search-'))
after(() => { rmSync(tmpBundleDir, { recursive: true, force: true }) })
let bundleSeq = 0

const loadTs = async <T = Record<string, unknown>>(rel: string): Promise<T> => {
  const entry = resolve(here, rel)
  const outfile = join(tmpBundleDir, `mod_${String(++bundleSeq)}.mjs`)
  await build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    packages: 'external',
    outfile,
    platform: 'node',
    logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
    loader: { '.css': 'empty', '.svg': 'text', '.md': 'text' },
    plugins: [{
      name: 'raw-and-glob-shim',
      setup(b) {
        b.onResolve({ filter: /\?raw$/ }, (args) => ({
          path: resolve(dirname(args.importer), args.path.replace(/\?raw$/, '')),
          namespace: 'raw-text',
        }))
        b.onLoad({ filter: /.*/, namespace: 'raw-text' }, () => ({ contents: '', loader: 'text' }))
        b.onLoad({ filter: /web[\\/]src[\\/]lib[\\/]i18n\.tsx$/ }, () => ({
          contents: `export const useLang = () => 'en'; export const useT = () => (k) => k; export const t = (k) => k; export const translate = (_l, k) => k; export const I18nProvider = ({ children }) => children;`,
          loader: 'js',
        }))
      },
    }],
  })
  return import(pathToFileURL(outfile).href) as Promise<T>
}

const makeT = (dict: Record<string, string>) => (k: string, p?: Record<string, string | number>) => {
  let s = dict[k] ?? k
  if (p) for (const [pk, pv] of Object.entries(p)) s = s.split(`{${pk}}`).join(String(pv))
  return s
}

test('4a: web/src/presets/* and web/src/lib/presets.ts shims stay 100% in sync with @anywhereai/docs/presets', () => {
  assert.equal(webPresetsLib.PACKS, pkgPresets.PACKS)
  assert.equal(webPresetsIdx.PACKS, pkgPresets.PACKS)
  assert.deepEqual(webPresetsLib.PACK_IDS, pkgPresets.PACK_IDS)
  assert.equal(webPresetsLib.DEFAULT_PACK, pkgPresets.DEFAULT_PACK)
  assert.equal(webGeneral.general, pkgPresets.general)
  assert.equal(webResearcher.researcher, pkgPresets.researcher)
  assert.equal(webDeveloper.developer, pkgPresets.developer)
  assert.equal(webStudent.student, pkgPresets.student)
  assert.equal(webPresetsLib.packDocs, pkgPresets.packDocs)
  assert.equal(webPresetsLib.diffAgainstPack, pkgPresets.diffAgainstPack)
  assert.equal(webPresetsLib.resetPlan, pkgPresets.resetPlan)
  assert.equal(webPresetsLib.applyResetPlan, pkgPresets.applyResetPlan)
})

test('4b/5 regression [BUG W1]: DocumentHub documentFiles excludes sealed/ paths even if zone is omitted, and extractProjectNextAction skips template placeholders & headings', async () => {
  const hub = await loadTs<typeof import('../src/features/DocumentHub.tsx')>('../src/features/DocumentHub.tsx')
  const files = hub.documentFiles([
    { id: '1', title: 'Open', path: 'knowledge/open', type: 'note', zone: 'open' },
    { id: '2', title: 'Sealed Zone', path: 'sealed/a', type: 'note', zone: 'sealed' },
    { id: '3', title: 'Sealed Path No Zone', path: 'sealed/b', type: 'note', zone: 'open' },
    { id: '3b', title: 'Sealed Mixed Case', path: 'Sealed/MixedCase', type: 'note', zone: 'open' },
    {
      id: '4',
      title: 'Sealed Folder',
      path: 'sealed',
      type: 'folder',
      zone: 'open',
      children: [{ id: '5', title: 'Nested', path: 'sealed/nested', type: 'note', zone: 'open' }],
    },
  ])
  assert.deepEqual(files.map((f) => f.path), ['knowledge/open'])

  // Template project doc must NOT show blockquote hint or next heading as nextAction
  const templateZh = [
    '---', 'type: project', 'created: 2026-12-01', 'status: 进行中', '---',
    '# 新项目', '', '## 目标', '> 说明', '', '## 下一步', '', '> 写下当下最具体的 1–3 步动作。', '', '## 待办', '',
  ].join('\n')
  const emptyNext = [
    '---', 'type: project', 'created: 2026-12-01', 'status: active', '---',
    '# Empty', '', '## Next steps', '', '## Open tasks', '',
  ].join('\n')
  const realNext = [
    '---', 'type: project', 'created: 2026-12-01', 'status: active', '---',
    '# Real', '', '## Next steps', '- Benchmark hybrid search latency', '', '## Open tasks', '',
  ].join('\n')

  assert.equal(typeof hub.extractProjectNextAction, 'function', 'extractProjectNextAction helper should be exported')
  assert.equal(hub.extractProjectNextAction(templateZh), '')
  assert.equal(hub.extractProjectNextAction(emptyNext), '')
  assert.equal(hub.extractProjectNextAction(realNext), 'Benchmark hybrid search latency')
})

test('5 regression [BUG W2]: Cmd+K Safari Chinese IME guard blocks Enter immediately after compositionend and guards Escape during composition', async () => {
  const cmd = await loadTs<typeof import('../src/features/command/commandModel.ts')>('../src/features/command/commandModel.ts')
  assert.equal(typeof cmd.createImeGuard, 'function', 'createImeGuard must be exported from commandModel')

  let now = 1000
  const guard = cmd.createImeGuard(() => now)

  // Normal Enter allowed before composition
  assert.equal(guard.shouldBlockKey({ key: 'Enter', isComposing: false, keyCode: 13 }), false)

  // Composition starts (pinyin typing)
  guard.onCompositionStart()
  assert.equal(guard.isComposing(), true)
  assert.equal(guard.shouldBlockKey({ key: 'Enter', isComposing: false, keyCode: 13 }), true)
  assert.equal(guard.shouldBlockKey({ key: 'ArrowDown', isComposing: false, keyCode: 40 }), true)
  assert.equal(guard.shouldBlockEscape({ key: 'Escape', isComposing: false, keyCode: 27 }), true)

  // Safari fires compositionend FIRST, then keydown(Enter, isComposing=false, keyCode=13) 12ms later
  now = 1050
  guard.onCompositionEnd()
  assert.equal(guard.isComposing(), false)
  now = 1062
  assert.equal(
    guard.shouldBlockKey({ key: 'Enter', isComposing: false, keyCode: 13 }),
    true,
    'Safari Enter immediately after compositionend must be blocked',
  )
  // ArrowDown right after compositionend is still allowed
  assert.equal(guard.shouldBlockKey({ key: 'ArrowDown', isComposing: false, keyCode: 40 }), false)

  // Real user Enter after grace window (150ms later) MUST succeed
  now = 1220
  assert.equal(guard.shouldBlockKey({ key: 'Enter', isComposing: false, keyCode: 13 }), false)
  assert.equal(guard.shouldBlockEscape({ key: 'Escape', isComposing: false, keyCode: 27 }), false)

  // Native isComposing=true or keyCode=229 always blocked even without compositionstart
  assert.equal(guard.shouldBlockKey({ key: 'Enter', isComposing: true, keyCode: 13 }), true)
  assert.equal(guard.shouldBlockKey({ key: 'Enter', isComposing: false, keyCode: 229 }), true)
  assert.equal(guard.shouldBlockEscape({ key: 'Escape', isComposing: true, keyCode: 27 }), true)
  assert.equal(guard.shouldBlockEscape({ key: 'Escape', isComposing: false, keyCode: 229 }), true)
})

test('5 regression [BUG W3]: buildCommandItems ignores stale remote response from previous query & async race guard drops out-of-order responses', async () => {
  const cmd = await loadTs<typeof import('../src/features/command/commandModel.ts')>('../src/features/command/commandModel.ts')
  const t = makeT({ ...enCommon, ...enInbox })

  const staleRemote = cmd.parseGlobalSearchResponse({
    query: 'alpha',
    docsMode: 'fts',
    docs: [{ path: 'knowledge/alpha-doc', title: 'Alpha Doc', type: 'note', zone: 'open', revision: 1, lang: 'en', snippet: 'alpha hit', score: 1, updatedAt: 1 }],
    sessions: [{ id: 'ses_alpha', agentId: 'ag_1', deviceId: null, title: 'Alpha Chat', state: 'idle', privacy: 'normal', lastAt: 1, matchField: 'title' }],
    tasks: [{ id: 'tsk_alpha', title: 'Alpha Task', state: 'running', agentId: 'chief', updatedAt: 1 }],
    todos: [{ id: 'td_alpha', text: 'Alpha Todo', done: false, docPath: 'inbox/tasks', line: 3 }],
    events: [{ id: 'ev_alpha', title: 'Alpha Event', start: '2026-12-01T10:00:00', end: '2026-12-01T11:00:00', status: 'confirmed', docPath: 'calendar/2026-12', line: 3 }],
    sources: [{ id: 'src_alpha', name: 'Alpha Source', kind: 'wechat', provider: 'wechat', state: 'fresh' }],
    projects: [{ id: 'prj_alpha', name: 'Alpha Proj', slug: 'alpha', description: '', status: 'active', deviceId: 'd1', rootPath: '/a', docPath: null, hasBot: false, botAgentId: null, statusSummary: '', updatedAt: 1 }],
  })

  // User has already typed 'beta', but stale remote for 'alpha' is still in state
  const builtBeta = cmd.buildCommandItems({
    query: 'beta',
    lang: 'en',
    t,
    live: true,
    docs: [{ id: 'd_beta', title: 'Beta Local', path: 'knowledge/beta-local', type: 'note', zone: 'open' }],
    documentBodies: { 'knowledge/beta-local': '---\ntype: note\ncreated: 2026-12-01\n---\n# Beta Local\n' },
    sessions: [],
    agents: [],
    todos: [{ id: 'td_sealed', text: 'Beta Sealed Todo', done: false, doc: { path: 'sealed/secret', line: 2 } }],
    events: [{ id: 'ev_sealed', title: 'Beta Sealed Event', start: '2026-12-01T09:00:00', end: '2026-12-01T10:00:00', status: 'confirmed', by: 'human', doc: { path: 'sealed/secret', line: 3 } }],
    sources: [],
    resolvedTheme: 'light',
    remote: staleRemote,
  })

  // Stale 'alpha' remote results MUST NOT bleed into 'beta' results!
  assert.equal(builtBeta.items.some((i) => i.id.includes('alpha')), false, `stale alpha results leaked into beta: ${JSON.stringify(builtBeta.items.map((i) => i.id))}`)
  // Local beta doc IS shown
  assert.ok(builtBeta.items.some((i) => i.id === 'doc:knowledge/beta-local'))
  // Local todos/events from sealed/ docs MUST NOT appear
  assert.equal(builtBeta.items.some((i) => i.id === 'todo:td_sealed'), false, 'sealed local todo must not appear in Cmd+K')
  assert.equal(builtBeta.items.some((i) => i.id === 'event:ev_sealed'), false, 'sealed local event must not appear in Cmd+K')

  // Exact query match DOES include remote results (case-insensitive trimmed)
  const builtAlpha = cmd.buildCommandItems({
    query: '  ALPHA ',
    lang: 'en',
    t,
    live: true,
    docs: [],
    documentBodies: {},
    sessions: [],
    agents: [],
    todos: [],
    events: [],
    sources: [],
    resolvedTheme: 'light',
    remote: staleRemote,
  })
  assert.ok(builtAlpha.items.some((i) => i.id === 'doc:knowledge/alpha-doc'))
  assert.ok(builtAlpha.items.some((i) => i.id === 'session:ses_alpha'))
  assert.ok(builtAlpha.items.some((i) => i.id === 'task:tsk_alpha'))
  assert.equal(builtAlpha.docsMode, 'fts')

  // Deep link check: calendar sync action & doc link
  const builtSync = cmd.buildCommandItems({
    query: 'caldav',
    lang: 'en',
    t,
    live: true,
    docs: [],
    documentBodies: {},
    sessions: [],
    agents: [],
    todos: [],
    events: [],
    sources: [],
    resolvedTheme: 'light',
  })
  assert.ok(builtSync.items.some((i) => i.id === 'action:sync-calendars'))

  // Latest-wins async search race helper: out-of-order response from slow req1 must NOT overwrite fast req2
  assert.equal(typeof cmd.createLatestSearchGate, 'function', 'createLatestSearchGate must be exported')
  const gate = cmd.createLatestSearchGate()
  const t1 = gate.begin('alpha')
  const t2 = gate.begin('beta')
  assert.equal(gate.isCurrent(t2, 'beta'), true)
  assert.equal(gate.isCurrent(t1, 'alpha'), false, 'superseded request token must be rejected')
  gate.reset()
  assert.equal(gate.isCurrent(t2, 'beta'), false, 'reset must invalidate in-flight tokens')
})

test('5: CommandPalette nav ranking works in both zh and en', async () => {
  const cmd = await loadTs<typeof import('../src/features/command/commandModel.ts')>('../src/features/command/commandModel.ts')
  const tZh = makeT({ ...zhCommon, ...zhInbox })
  const r = cmd.buildCommandItems({
    query: '文档',
    lang: 'zh',
    t: tZh,
    live: false,
    docs: [],
    documentBodies: {},
    sessions: [],
    agents: [],
    todos: [],
    events: [],
    sources: [],
    resolvedTheme: 'light',
  })
  assert.equal(r.items[0]?.id, 'nav:docs')
})
