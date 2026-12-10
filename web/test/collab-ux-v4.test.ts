/**
 * Comprehensive unit & SSR tests for AnywhereAI v4 Frontend Human-AI Collaboration UX:
 *  1. Acceptance Card upgrades (Markdown deliverable promotion, button disambiguation, Diff snapshot,
 *     Sync to Docs independent snapshot, two-level liveness, drafting/paused/90s fallback, safe cancel modal, reopen)
 *  2. Inbox streamlining (default-collapsed 1-line in-progress bar, sibling sub-ticket grouping,
 *     strict `acc:*` bulk-approve exclusion, 0ms cross-surface red-dot clear)
 *  3. Chat inline compact card, explicit quote-tag rework, Chief dispatch child ticket strip
 *  4. Session ownership bar, observer-no-lock human lease, mobile micro-pill, queued-write banner,
 *     first-time user-session micro-hint, implicit handback banner, Human-Stop toast
 *  5. Project 3-tier `codeWritePolicy` mapper & modal selector
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import {
  buildSyncToDocsBody,
  buildSyncToDocsTarget,
  classifyAcceptanceLiveness,
  collectAcceptanceReminderKeys,
  formatElapsedCompact,
  normalizeDiffSnapshot,
  partitionAcceptanceDocs,
  SILENCE_LIVENESS_THRESHOLD_MS,
} from '../src/features/extraction/acceptanceCollabModel.ts'
import {
  buildInboxInProgressSummary,
  groupSiblingAcceptanceEntries,
} from '../src/pages/inbox/inboxCollabModel.ts'
import {
  clearSubSessionInteraction,
  consumePendingOpenSessionDiff,
  deriveSessionOwnershipView,
  dismissSubSessionHandback,
  findPendingImplicitHandback,
  MOBILE_BACKGROUND_DEGRADE_MS,
  recordSubSessionHumanTurn,
  requestOpenSessionDiff,
  resetAllSubSessionInteractionsForTest,
  shouldAcquireHumanLease,
  shouldDegradeLeaseAfterBackground,
  toggleSubSessionKeepExclusive,
} from '../src/features/chat/sessionLeaseModel.ts'
import type { Acceptance } from '../src/lib/api/extraction.ts'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')
const cacheRoot = join(webRoot, 'node_modules', '.cache', 'collab-ux-v4-test')

async function loadInlineTsx<T = Record<string, any>>(contents: string): Promise<T> {
  const g = globalThis as Record<string, unknown>
  if (!g.localStorage) {
    const map = new Map<string, string>()
    g.localStorage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => { map.set(k, String(v)) },
      removeItem: (k: string) => { map.delete(k) },
      clear: () => { map.clear() },
      get length() { return map.size },
      key: (i: number) => [...map.keys()][i] ?? null,
    }
  }
  if (!g.matchMedia) g.matchMedia = () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} })
  Object.defineProperty(g, 'navigator', { value: { language: 'zh-CN', languages: ['zh-CN'] }, configurable: true, writable: true })
  if (!g.location) {
    g.location = { hash: '', search: '?aa-demo', pathname: '/' }
  }
  if (!g.window) {
    g.window = {
      localStorage: g.localStorage, matchMedia: g.matchMedia, navigator: g.navigator,
      location: g.location,
      addEventListener: () => {}, removeEventListener: () => {},
      setInterval: () => 0, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {},
      requestAnimationFrame: () => 0, cancelAnimationFrame: () => {},
    }
  }
  if (!g.document) g.document = { body: {}, activeElement: null, visibilityState: 'visible', addEventListener: () => {}, removeEventListener: () => {}, querySelector: () => null }
  mkdirSync(cacheRoot, { recursive: true })
  const dir = mkdtempSync(join(cacheRoot, 'run-'))
  const outfile = join(dir, 'bundle.mjs')
  try {
    await build({
      stdin: { contents, resolveDir: webRoot, loader: 'tsx', sourcefile: 'inline-collab-v4.tsx' },
      bundle: true,
      format: 'esm',
      platform: 'node',
      outfile,
      jsx: 'automatic',
      external: ['react', 'react-dom', 'react-dom/*', 'lucide-react', 'zustand', 'zod', 'qrcode', '@tanstack/react-virtual', 'shiki', 'shiki/*', '@shikijs/langs', '@shikijs/langs/*', 'mermaid'],
      logLevel: 'silent',
      define: { 'import.meta.env': '{"DEV":true}' },
      plugins: [
        {
          name: 'stub-web-assets',
          setup(b) {
            b.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: 'empty-css' }))
            b.onLoad({ filter: /.*/, namespace: 'empty-css' }, () => ({ contents: '', loader: 'js' }))
            b.onResolve({ filter: /^@xterm\/(xterm|addon-fit)$/ }, (args) => ({ path: args.path, namespace: 'stub-xterm' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-xterm' }, () => ({ contents: 'export class Terminal {}; export class FitAddon {}', loader: 'js' }))
            b.onResolve({ filter: /\.svg\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-svg' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-svg' }, () => ({ contents: 'export default "<svg viewBox=\\"0 0 16 16\\"></svg>"', loader: 'js' }))
            b.onResolve({ filter: /\.md\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-md' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-md' }, () => ({ contents: 'export default ""', loader: 'js' }))
            b.onResolve({ filter: /^@deepseek-ai\/dsh-client-ui-primitives$/ }, (args) => ({ path: args.path, namespace: 'stub-dsh' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-dsh' }, () => ({
              contents: `
                import React from 'react'
                export function MarkdownDelegateProvider({ children }) { return children }
                export function MarkdownText({ children, text, content }) { return React.createElement('div', null, children ?? text ?? content ?? '') }
                export function StateDot() { return null }
                export function UserMessageBubble({ children }) { return React.createElement('div', null, children) }
                export function Button({ children, ...p }) { return React.createElement('button', p, children) }
                export function Menu({ children }) { return React.createElement('div', null, children) }
                export function MenuSurface({ children }) { return React.createElement('div', null, children) }
                export function DiffBlock() { return null }
                export function CodeBlock() { return null }
                export function JsonTree() { return null }
                export function TerminalBlock() { return null }
                export function ReadBlock() { return null }
                export function TextShimmer({ children }) { return React.createElement('span', null, children) }
              `,
              loader: 'js',
            }))
            b.onLoad({ filter: /web[\\/]src[\\/]lib[\\/]i18n\.tsx$/ }, (args) => {
              let src = readFileSync(args.path, 'utf8')
              const namespaces = ['browser', 'chat', 'common', 'docs', 'inbox', 'live', 'projects', 'settings', 'today', 'todoLaunch', 'workbench']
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
            b.onResolve({ filter: /^pdfjs-dist$/ }, (args) => ({ path: args.path, namespace: 'stub-pdfjs' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-pdfjs' }, () => ({ contents: 'export const GlobalWorkerOptions = {}; export const getDocument = () => ({ promise: Promise.reject(new Error("stub")) });', loader: 'js' }))
            b.onResolve({ filter: /RichFilePreview$/ }, (args) => ({ path: args.path, namespace: 'stub-rich' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-rich' }, () => ({ contents: 'export function RichFilePreview() { return null }', loader: 'js' }))
            b.onLoad({ filter: /web[\\/]src[\\/].*\.(ts|tsx)$/ }, (args) => {
              const src = readFileSync(args.path, 'utf8')
              let patched = src
              if (patched.includes('useSyncExternalStore')) {
                patched = patched.replace(
                  /import\s*\{([^}]*)\buseSyncExternalStore\b([^}]*)\}\s*from\s*['"]react['"]/,
                  "import {$1useSyncExternalStore as __qaOrigUseSync$2} from 'react'\nconst useSyncExternalStore = (<T,>(sub: () => () => void, snap: () => T, srv?: () => T) => __qaOrigUseSync(sub, snap, srv ?? snap))",
                )
              }
              if (patched.includes('createPortal')) {
                patched = patched.replace(
                  /import\s*\{([^}]*)\bcreatePortal\b([^}]*)\}\s*from\s*['"]react-dom['"]/,
                  "import {$1createPortal as __qaUnusedPortal$2} from 'react-dom'\nconst createPortal = (node: unknown) => node as React.ReactPortal",
                )
              }
              return patched === src ? undefined : { contents: patched, loader: args.path.endsWith('.tsx') ? 'tsx' : 'ts' }
            })
          },
        },
      ],
    })
    return await import(pathToFileURL(outfile).href) as T
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('v4 Deliverable 1: Acceptance Card models, Deliverables promotion, Diff snapshot, Sync to Docs & Liveness', () => {
  it('promotes Bot-selected Markdown deliverable docs out of linkedCount context drawer into Deliverables', () => {
    const res = partitionAcceptanceDocs(
      [
        { path: 'projects/alpha/index', title: 'Alpha 主页' },
        { path: 'projects/alpha/benchmark-report', title: '性能评测报告' },
        { path: 'projects/alpha/demo.html', title: '交互演示' },
        { path: 'projects/alpha/config', title: '项目配置' },
        { path: 'notes/design-review', title: '设计评审' },
      ],
      { projectDocPath: 'projects/alpha/index', projectSlug: 'alpha', projectName: 'Alpha' },
    )
    assert.deepEqual(res.deliverableMarkdownDocs.map((d) => d.path), [
      'projects/alpha/benchmark-report',
      'notes/design-review',
    ])
    assert.deepEqual(res.htmlDocs.map((d) => d.path), ['projects/alpha/demo.html'])
    assert.deepEqual(res.contextDocs.map((d) => d.path), [
      'projects/alpha/index',
      'projects/alpha/config',
    ])
  })

  it('normalizes code-change diffSnapshot (filesChanged, insertions/deletions, files, testOutput)', () => {
    const norm = normalizeDiffSnapshot({
      filesChanged: 3,
      insertions: 142,
      deletions: 28,
      files: [
        { path: 'src/auth.ts', added: 100, removed: 20 },
        { path: 'test/auth.test.ts', added: 42, removed: 8 },
      ],
      diffSummary: '3 files changed, 142 insertions(+), 28 deletions(-)',
      testOutput: 'PASS 12/12 tests',
    })
    assert.ok(norm)
    assert.equal(norm.filesChanged, 3)
    assert.equal(norm.additions, 142)
    assert.equal(norm.deletions, 28)
    assert.equal(norm.files.length, 2)
    assert.equal(norm.files[0]?.additions, 100)
    assert.equal(norm.testOutput, 'PASS 12/12 tests')
    assert.equal(normalizeDiffSnapshot({ filesChanged: 0 }), null)
  })

  it('builds Sync-to-Docs default target under projects/<slug>/ and labels body as independent snapshot copy', () => {
    const target = buildSyncToDocsTarget(
      { path: '/repo/reports/Q3 Benchmark.md', title: 'Q3 评测报告' },
      { projectSlug: 'alpha' },
    )
    assert.equal(target.docPath, 'projects/alpha/Q3-Benchmark')
    assert.equal(target.isMarkdownSource, true)

    const body = buildSyncToDocsBody('# Title\n\nResult summary.', {
      title: target.title,
      sourcePath: '/repo/reports/Q3 Benchmark.md',
      deviceName: 'MacBook',
      isMarkdownSource: true,
      lang: 'zh',
      savedAtIso: '2026-12-10T10:00:00Z',
    })
    assert.ok(body.includes('独立快照副本'))
    assert.ok(body.includes('不会随仓库原文件自动同步'))
    assert.ok(body.includes('Result summary.'))
  })

  it('classifies two-level rework liveness, drafting, paused_by_human, and 90s fallback accurately', () => {
    const now = 1_000_000
    const base: Acceptance = { id: 'acc_1', status: 'pending', createdAt: now - 10_000 }

    const drafting = classifyAcceptanceLiveness({ ...base, turnState: 'drafting' }, now)
    assert.equal(drafting.kind, 'drafting')

    const reworking = classifyAcceptanceLiveness({ ...base, turnState: 'reworking', reworkStartedAt: now - 95_000 }, now)
    assert.equal(reworking.kind, 'reworking')
    assert.equal(formatElapsedCompact(reworking.elapsedMs, 'zh'), '1分35秒')

    const dispErr = classifyAcceptanceLiveness({
      ...base,
      turnState: 'reworking',
      livenessState: 'dispatch_error',
      livenessDetail: 'Device offline',
    }, now)
    assert.equal(dispErr.kind, 'dispatch_error')
    assert.equal(dispErr.showRetry, true)
    assert.equal(dispErr.reason, 'Device offline')

    const silentStall = classifyAcceptanceLiveness({
      ...base,
      turnState: 'reworking',
      reworkStartedAt: now - SILENCE_LIVENESS_THRESHOLD_MS - 5_000,
      reworkLastEventAt: now - SILENCE_LIVENESS_THRESHOLD_MS - 1_000,
    }, now)
    assert.equal(silentStall.kind, 'silence_stall')
    assert.equal(silentStall.showStallActions, true)

    // Wave 3 D-R1: fresh rework reply with older reworkLastEventAt MUST NOT false-trigger silence_stall!
    const freshReworkOldEvent = classifyAcceptanceLiveness({
      ...base,
      turnState: 'reworking',
      userRepliedAt: now,
      reworkLastEventAt: now - 10 * 60_000,
    }, now)
    assert.equal(freshReworkOldEvent.kind, 'reworking')
    assert.equal(freshReworkOldEvent.showStallActions, false)

    // Wave 3 D-R1: waiting_agent only trusts server livenessState === 'stalled_silent'
    const waitingOldEvent = classifyAcceptanceLiveness({
      ...base,
      createdAt: now - 10 * 60_000,
      turnState: 'waiting_agent',
      reworkLastEventAt: now - 10 * 60_000,
    }, now)
    assert.equal(waitingOldEvent.kind, 'reworking')
    assert.equal(waitingOldEvent.showStallActions, false)

    const waitingServerStall = classifyAcceptanceLiveness({
      ...base,
      turnState: 'waiting_agent',
      livenessState: 'stalled_silent',
    }, now)
    assert.equal(waitingServerStall.kind, 'silence_stall')
    assert.equal(waitingServerStall.showStallActions, true)

    const fallback = classifyAcceptanceLiveness({ ...base, turnState: 'needs_user', draftFallbackAt: now - 5_000 }, now)
    assert.equal(fallback.kind, 'fallback_90s')
    assert.equal(fallback.showFallbackNotice, true)

    const paused = classifyAcceptanceLiveness({ ...base, taskState: 'paused_by_human' }, now)
    assert.equal(paused.kind, 'paused_by_human')
    assert.equal(paused.showPausedNotice, true)
  })

  it('collects all reminderReadStore keys for 0ms cross-surface red-dot clearing', () => {
    const keys = collectAcceptanceReminderKeys({
      id: 'acc_77',
      replies: [
        { id: 'r_u1', by: 'user', text: 'change x', createdAt: 1 },
        { id: 'r_a1', by: 'agent', text: 'done x', createdAt: 2 },
        { id: 'r_a2', by: 'agent', text: 'done y', createdAt: 3 },
      ],
    })
    assert.deepEqual(keys.sort(), ['ext:acc:acc_77', 'ext:acc:acc_77:rep:r_a1', 'ext:acc:acc_77:rep:r_a2'])
  })
})

describe('v4 Deliverable 2: Inbox Streamlining, Sibling Grouping & Bulk-Approve Exclusion', () => {
  it('computes 1-line in-progress summary and highlights ONLY when blocked or waiting on human lease', () => {
    const calm = buildInboxInProgressSummary({
      tasks: [{ id: 'tk_1', title: 'Run tests', state: 'running' }],
      acceptances: [],
      draftingAcceptances: [{ id: 'acc_d1', status: 'pending', turnState: 'drafting', title: 'Drafting card' }],
      waitingHumanLease: [],
    })
    assert.equal(calm.inProgressCount, 2)
    assert.equal(calm.waitingLeaseCount, 0)
    assert.equal(calm.highlight, false)

    const waitingLease = buildInboxInProgressSummary({
      tasks: [{ id: 'tk_1', title: 'Run tests', state: 'running' }],
      acceptances: [],
      waitingHumanLease: [{ id: 'q_1', title: 'Refactor auth', sessionId: 'ses_1' }],
    })
    assert.equal(waitingLease.inProgressCount, 1)
    assert.equal(waitingLease.waitingLeaseCount, 1)
    assert.equal(waitingLease.highlight, true)
  })

  it('groups sibling acceptance cards by parentTaskId while strictly keeping acc:* excluded from bulk approve', async () => {
    const entries = [
      {
        key: 'acc:a1',
        acceptance: { id: 'a1', status: 'pending' as const, turnState: 'needs_user' as const, taskId: 'tk_c1', parentTaskId: 'tk_parent', parentTaskTitle: '发布 v4 方案' },
      },
      {
        key: 'acc:a2',
        acceptance: { id: 'a2', status: 'pending' as const, turnState: 'needs_user' as const, taskId: 'tk_c2', parentTaskId: 'tk_parent', parentTaskTitle: '发布 v4 方案' },
      },
      {
        key: 'acc:solo',
        acceptance: { id: 'solo', status: 'pending' as const, turnState: 'needs_user' as const, taskId: 'tk_solo' },
      },
    ]
    const tasks = [
      { id: 'tk_parent', title: '发布 v4 方案', state: 'running' as const },
      { id: 'tk_c1', title: '子任务 1', state: 'review' as const, parentTaskId: 'tk_parent' },
      { id: 'tk_c2', title: '子任务 2', state: 'review' as const, parentTaskId: 'tk_parent' },
      { id: 'tk_c3', title: '子任务 3', state: 'running' as const, parentTaskId: 'tk_parent' },
    ]
    const nodes = groupSiblingAcceptanceEntries(entries, tasks, entries.map((e) => e.acceptance))
    assert.equal(nodes.length, 2)
    assert.equal(nodes[0]?.kind, 'sibling_group')
    if (nodes[0]?.kind === 'sibling_group') {
      assert.equal(nodes[0].parentTitle, '发布 v4 方案')
      assert.equal(nodes[0].readyCount, 2)
      assert.equal(nodes[0].totalCount, 3)
      assert.equal(nodes[0].entries.length, 2)
    }
    assert.equal(nodes[1]?.kind, 'single')

    // STRICT SAFETY INVARIANT: acc:* must NEVER be batch-approvable!
    const batchMod = await loadInlineTsx<{ isBatchEligibleLive: (e: unknown) => boolean }>(`
      export { isBatchEligibleLive } from './src/pages/inbox/batchTriage'
    `)
    for (const e of entries) {
      assert.equal(batchMod.isBatchEligibleLive(e), false)
    }
    assert.equal(batchMod.isBatchEligibleLive({
      key: 'cand:c1',
      candidate: {
        id: 'c1', sourceId: 's1', kind: 'todo', title: 't', confidence: 0.9, evidence: [], status: 'pending', createdAt: 1,
        payload: { target: { path: 'inbox/tasks', section: '## 待办', base_revision: 1 }, line: { text: 'buy milk' }, why: '' },
      },
    }), true)
  })
})

describe('v4 Deliverable 4: Session Ownership, Observer-No-Lock Human Lease & Implicit Handback', () => {
  it('enforces Observer-no-lock on open, acquires only on typing/send/takeover, and degrades on mobile >90s background', () => {
    assert.equal(shouldAcquireHumanLease({ isBotConversation: false, startedBy: 'chief', trigger: 'open' }), false)
    assert.equal(shouldAcquireHumanLease({ isBotConversation: false, startedBy: 'chief', trigger: 'typing' }), true)
    assert.equal(shouldAcquireHumanLease({ isBotConversation: false, startedBy: 'chief', trigger: 'send' }), true)
    assert.equal(shouldAcquireHumanLease({ isBotConversation: false, startedBy: 'chief', trigger: 'takeover' }), true)
    assert.equal(shouldAcquireHumanLease({ isBotConversation: false, startedBy: 'you', trigger: 'typing' }), false)
    assert.equal(shouldAcquireHumanLease({ isBotConversation: true, startedBy: 'chief', trigger: 'send' }), false)

    assert.equal(shouldDegradeLeaseAfterBackground(1000, 1000 + MOBILE_BACKGROUND_DEGRADE_MS - 1), false)
    assert.equal(shouldDegradeLeaseAfterBackground(1000, 1000 + MOBILE_BACKGROUND_DEGRADE_MS), true)
  })

  it('derives observer, active human lease, queued write pill, and paused_by_human states cleanly', () => {
    const now = 500_000
    const obs = deriveSessionOwnershipView({
      session: { id: 'ses_1', startedBy: 'chief', state: 'idle' },
      isBotConversation: false,
      nowMs: now,
    })
    assert.equal(obs.mode, 'observer')
    assert.equal(obs.hasHumanLease, false)
    assert.equal(obs.mobilePillKind, 'observer')

    const leaseQueued = deriveSessionOwnershipView({
      session: { id: 'ses_1', startedBy: 'chief', state: 'idle', humanLeaseUntil: now + 60_000, humanPresenceMode: 'active' },
      isBotConversation: false,
      queuedWrites: [{ id: 'q1', title: '修复登录接口' }],
      nowMs: now,
    })
    assert.equal(leaseQueued.mode, 'human_lease')
    assert.equal(leaseQueued.hasHumanLease, true)
    assert.equal(leaseQueued.queuedWriteCount, 1)
    assert.equal(leaseQueued.mobilePillKind, 'lease_queued')

    const userOwned = deriveSessionOwnershipView({
      session: { id: 'ses_2', startedBy: 'you', state: 'idle' },
      isBotConversation: false,
      nowMs: now,
    })
    assert.equal(userOwned.mode, 'user_owned')
    assert.equal(userOwned.isUserOwned, true)

    // Wave 3 🟡#25: device-started session WITHOUT taskId is user-owned (no false Observer mode / no lease acquire)
    const deviceUserLed = deriveSessionOwnershipView({
      session: { id: 'ses_dev_user', startedBy: 'device', state: 'idle' },
      isBotConversation: false,
      nowMs: now,
    })
    assert.equal(deviceUserLed.mode, 'user_owned')
    assert.equal(deviceUserLed.isUserOwned, true)
    assert.equal(shouldAcquireHumanLease({ isBotConversation: false, startedBy: 'device', trigger: 'typing' }), false)

    const deviceBotTask = deriveSessionOwnershipView({
      session: { id: 'ses_dev_bot', startedBy: 'device', taskId: 'tk_99', state: 'running' },
      isBotConversation: false,
      nowMs: now,
    })
    assert.equal(deviceBotTask.mode, 'observer')
    assert.equal(shouldAcquireHumanLease({ isBotConversation: false, startedBy: 'device', taskId: 'tk_99', trigger: 'typing' }), true)

    // Wave 3 🟡#26: expired humanLeaseUntil MUST NOT stay stuck as hasHumanLease even with stale humanPresenceMode='active'
    const expiredLease = deriveSessionOwnershipView({
      session: { id: 'ses_exp', startedBy: 'chief', state: 'idle', humanLeaseUntil: now - 5_000, humanPresenceMode: 'active' },
      isBotConversation: false,
      nowMs: now,
    })
    assert.equal(expiredLease.hasHumanLease, false)
    assert.equal(expiredLease.mode, 'observer')

    // Wave 3 🟡#32: pending open-session-diff handoff
    requestOpenSessionDiff('ses_diff_1', 'src/auth.ts', now)
    assert.equal(consumePendingOpenSessionDiff('ses_other', now), null)
    const hitDiff = consumePendingOpenSessionDiff('ses_diff_1', now + 1000)
    assert.deepEqual(hitDiff, { sessionId: 'ses_diff_1', path: 'src/auth.ts', requestedAt: now })
    assert.equal(consumePendingOpenSessionDiff('ses_diff_1', now + 2000), null)
  })

  it('tracks sub-session turns for Implicit Handback banner with keep-exclusive toggle & cooldown', () => {
    resetAllSubSessionInteractionsForTest()
    recordSubSessionHumanTurn({ sessionId: 'ses_sub1', projectId: 'prj_a', title: '调试路由', nowMs: 10_000 })
    recordSubSessionHumanTurn({ sessionId: 'ses_sub1', projectId: 'prj_a', title: '调试路由', nowMs: 12_000 })

    const found = findPendingImplicitHandback({ targetProjectId: 'prj_a', isChief: false, nowMs: 20_000 })
    assert.ok(found)
    assert.equal(found.turns, 2)
    assert.equal(found.keepExclusive, false)

    toggleSubSessionKeepExclusive('ses_sub1')
    assert.equal(findPendingImplicitHandback({ targetProjectId: 'prj_a', isChief: false, nowMs: 20_000 })?.keepExclusive, true)

    dismissSubSessionHandback('ses_sub1')
    assert.equal(findPendingImplicitHandback({ targetProjectId: 'prj_a', isChief: false, nowMs: 20_000 }), null)

    clearSubSessionInteraction('ses_sub1')
    resetAllSubSessionInteractionsForTest()
  })
})

describe('v4 SSR & API Contract Verification across Acceptance, Inbox, Chat, Lease & Project Policy', () => {
  it('verifies extraction parsing, mappers codeWritePolicy, and SSR output of all v4 UI components', async () => {
    const mod = await loadInlineTsx<{
      runSsrChecks: () => {
        acceptanceHtml: string
        completedReopenHtml: string
        cancelModalHtml: string
        inProgressBarHtml: string
        chatInlineHtml: string
        chatInlineReplyHtml: string
        chatInlineAcceptedHtml: string
        chatInlineSupersededHtml: string
        chatDraftingHtml: string
        turnCollectResult: {
          t1Kind?: string
          t1Superseded?: boolean
          t1LatestRound?: number
          t2Kind?: string
          t2Round?: number
          t2Superseded?: boolean
          t3Skipped?: boolean
        }
        completedSyncedStatus?: string
        chiefReceiptHtml: string
        leaseBannerHtml: string
        handbackBannerHtml: string
        humanStopToastHtml: string
        userHintHtml: string
        composerReworkHtml: string
        livenessErrorHtml: string
        livenessStallHtml: string
        projectModalHtml: string
        clearedReminderKeys: boolean
        mappedPolicy: string | undefined
        mappedDefaultPolicy: string | undefined
        draftingExcludedFromActiveCount: boolean
      }
    }>(`
      import React from 'react'
      import { renderToStaticMarkup } from 'react-dom/server'
      import { I18nProvider } from './src/lib/i18n'
      import { StoreProvider } from './src/lib/store'
      import {
        clearAcceptanceAcrossSurfaces,
        extractionPendingCount,
        getCompletedInboxSnapshotForTest,
        parseAcceptance,
        parseExtractionInbox,
      } from './src/lib/api/extraction'
      import { isReminderKeyRead } from './src/features/notifications/reminderReadStore'
      import { mapProjectView } from './src/lib/api/mappers'
      import { AcceptanceCard } from './src/features/extraction/ExtractionCards'
      import { CompletedInboxDetail } from './src/features/extraction/CompletedInboxDetail'
      import { CancelTicketModal } from './src/features/extraction/CancelTicketModal'
      import { InboxInProgressBar } from './src/pages/inbox/InboxInProgressBar'
      import {
        ChatInlineAcceptancePill,
        ChatInlineAcceptanceStrip,
        collectTurnAcceptances,
      } from './src/features/orca-chat/ChatInlineAcceptanceCard'
      import { ProjectReceiptRow, ProjectTranscriptContext } from './src/features/orca-chat/projectReceipts'
      import { Composer } from './src/features/chat/Composer'
      import { ProjectModal } from './src/features/chat/ProjectModal'
      import {
        HumanStopToast,
        ImplicitHandbackBanner,
        SessionLeaseQueuedBanner,
        UserSessionQuietMicroHint,
      } from './src/features/chat/SessionOwnershipControls'

      const wrap = (el: React.ReactElement) =>
        renderToStaticMarkup(
          <I18nProvider>
            <StoreProvider>{el}</StoreProvider>
          </I18nProvider>,
        )

      export function runSsrChecks() {
        const parsedInbox = parseExtractionInbox({
          candidates: [],
          proposals: [],
          acceptances: [
            {
              id: 'acc_draft',
              status: 'pending',
              turnState: 'drafting',
              title: 'Drafting item',
              createdAt: 1000,
            },
          ],
          draftingAcceptances: [
            {
              id: 'acc_draft2',
              status: 'pending',
              turnState: 'drafting',
              title: 'Drafting 2',
              createdAt: 1000,
            },
          ],
        })
        const draftingExcludedFromActiveCount = extractionPendingCount(parsedInbox) === 0

        const sampleAcc = parseAcceptance({
          id: 'acc_v4_1',
          taskId: 'tk_v4_1',
          originSessionId: 'ses_origin',
          status: 'pending',
          turnState: 'needs_user',
          draftFallbackAt: Date.now() - 10_000,
          title: '完成登录态重构',
          summary: '已重构会话租约逻辑并补全单元测试。',
          projectId: 'prj_a',
          projectName: 'Alpha',
          projectSlug: 'alpha',
          projectDocPath: 'projects/alpha/index',
          ownerName: 'Alpha 管家',
          docs: [
            { path: 'projects/alpha/index', title: 'Alpha 主页' },
            { path: 'projects/alpha/refactor-report', title: '重构设计报告' },
          ],
          files: [
            { deviceId: 'dev_1', path: '/work/alpha/reports/perf.md', title: 'perf.md' },
          ],
          diffSnapshot: {
            filesChanged: 4,
            insertions: 120,
            deletions: 35,
            testOutput: 'All 18 tests passed',
          },
          createdAt: Date.now() - 60_000,
        })!

        const acceptanceHtml = wrap(
          <AcceptanceCard
            acceptance={sampleAcc}
            onChanged={async () => {}}
            onOpenDoc={() => {}}
            onOpenFile={() => {}}
            onOpenSession={() => {}}
            emphasized
          />,
        )

        const completedReopenHtml = wrap(
          <CompletedInboxDetail
            item={{
              kind: 'acceptance',
              id: 'acc_rej',
              decidedAt: Date.now(),
              acceptance: { ...sampleAcc, id: 'acc_rej', status: 'rejected' },
            }}
          />,
        )

        const cancelModalHtml = wrap(
          <CancelTicketModal
            open
            taskId="tk_v4_1"
            title="完成登录态重构"
            sessionId="ses_exec_1"
            linkedTodoCountHint={2}
            onClose={() => {}}
            onCancelled={() => {}}
          />,
        )

        const inProgressBarHtml = wrap(
          <InboxInProgressBar
            summary={{
              inProgressCount: 3,
              waitingLeaseCount: 1,
              draftingCount: 1,
              blockedCount: 1,
              highlight: true,
              items: [{ id: 'lease:1', kind: 'waiting_lease', title: '写入接口', blocked: true, waitingLease: true }],
            }}
          />,
        )

        const chatInlineHtml = wrap(
          <ChatInlineAcceptanceStrip
            acceptances={[sampleAcc]}
            onChanged={() => {}}
            onRequestRework={() => {}}
            onExpandDetail={() => {}}
          />,
        )

        const chatInlineReplyHtml = wrap(
          <ChatInlineAcceptancePill
            acceptance={sampleAcc}
            attachment={{
              acceptanceId: sampleAcc.id,
              turn: 2,
              actionKind: 'reply',
              round: 2,
              latestRound: 2,
              isSuperseded: false,
              title: sampleAcc.title,
              replyText: '已补测弱网断点续传',
            }}
            onChanged={() => {}}
            onRequestRework={() => {}}
            onExpandDetail={() => {}}
          />,
        )

        const chatInlineAcceptedHtml = wrap(
          <ChatInlineAcceptancePill
            acceptance={{ ...sampleAcc, status: 'accepted' }}
            attachment={{
              acceptanceId: sampleAcc.id,
              turn: 2,
              actionKind: 'reply',
              round: 2,
              latestRound: 2,
              isSuperseded: false,
              title: sampleAcc.title,
            }}
            onExpandDetail={() => {}}
          />,
        )

        const chatInlineSupersededHtml = wrap(
          <ChatInlineAcceptancePill
            acceptance={sampleAcc}
            attachment={{
              acceptanceId: sampleAcc.id,
              turn: 1,
              actionKind: 'created',
              round: 1,
              latestRound: 2,
              isSuperseded: true,
              title: sampleAcc.title,
            }}
            onExpandDetail={() => {}}
          />,
        )

        const chatDraftingHtml = wrap(
          <ChatInlineAcceptanceStrip
            acceptances={[{ ...sampleAcc, id: 'acc_d', turnState: 'drafting' }]}
            onChanged={() => {}}
            onRequestRework={() => {}}
            onExpandDetail={() => {}}
          />,
        )

        const collectedTurns = collectTurnAcceptances([
          {
            k: 'tool', id: 'tl_1', name: 'review_request', rawTool: 'mcp__anywhere__review_request',
            kind: 'other', status: 'done', at: 1, turn: 1,
            input: { title: '升级链验证', result: '已跑通' },
            output: JSON.stringify({ acceptance_id: 'acc_flow', created: true, acceptance: { id: 'acc_flow', title: '升级链验证' } }),
          },
          {
            k: 'tool', id: 'tl_2', name: 'review_request', rawTool: 'mcp__anywhere__review_request',
            kind: 'other', status: 'done', at: 2, turn: 2,
            input: { card: 'acc_flow', reply: '补测弱网续传' },
            output: JSON.stringify({ acceptance_id: 'acc_flow', updated: true, acceptance: { id: 'acc_flow', title: '升级链验证' } }),
          },
          {
            k: 'tool', id: 'tl_3', name: 'review_request', rawTool: 'mcp__anywhere__review_request',
            kind: 'other', status: 'failed', at: 3, turn: 3,
            input: { title: '失败调用' },
            output: JSON.stringify({ error: 'E_VALIDATION', acceptance_id: 'acc_fail' }),
          },
        ] as any)
        const t1First = collectedTurns.get(1)?.[0]
        const t2First = collectedTurns.get(2)?.[0]
        const turnCollectResult = {
          t1Kind: t1First?.actionKind,
          t1Superseded: t1First?.isSuperseded,
          t1LatestRound: t1First?.latestRound,
          t2Kind: t2First?.actionKind,
          t2Round: t2First?.round,
          t2Superseded: t2First?.isSuperseded,
          t3Skipped: !collectedTurns.has(3),
        }

        const chiefReceiptHtml = wrap(
          <ProjectTranscriptContext.Provider
            value={{
              projects: [{
                id: 'prj_a', name: 'Alpha', slug: 'alpha', description: '', status: 'active',
                deviceId: 'dev_1', rootPath: '/work/alpha', docPath: null, botAgentId: 'bot_a',
                botDeviceId: null, botSessionId: 'ses_bot_a', defaultAgentId: null,
                defaultPermission: 'full', defaultModel: null, defaultEffort: null,
                routingHint: '', autonomyMode: 'auto_low_risk', codeWritePolicy: 'vault_only',
                statusSummary: '', statusMeta: {}, createdAt: 1, updatedAt: 1, archivedAt: null, hasBot: true,
              }],
              sessions: [],
              agents: [],
              devices: [],
              acceptances: [sampleAcc],
              draftingAcceptances: [],
              isAnywhereSession: true,
              onOpenAcceptance: () => {},
            }}
          >
            <ProjectReceiptRow
              n={{ id: 't1', k: 'tool', name: 'project_dispatch', rawTool: 'mcp__anywhere__project_dispatch', status: 'done', at: 1, turn: 1 } as any}
              parsed={{ kind: 'anywhere_dispatch', projectId: 'prj_a', projectRef: 'Alpha', goal: '完成登录态重构' }}
            />
          </ProjectTranscriptContext.Provider>,
        )

        const leaseBannerHtml = wrap(
          <SessionLeaseQueuedBanner
            ownership={{
              mode: 'human_lease',
              hasHumanLease: true,
              isObserver: false,
              isPausedByHuman: false,
              isUserOwned: false,
              leaseRemainingMs: 120_000,
              queuedWrites: [{ id: 'w1', title: '更新 README' }],
              queuedWriteCount: 1,
              mobilePillKind: 'lease_queued',
            }}
            onHandBackAndRun={() => {}}
            onKeepContinuing={() => {}}
          />,
        )

        const handbackBannerHtml = wrap(
          <ImplicitHandbackBanner
            title="调试登录态"
            turns={3}
            keepExclusive={false}
            onToggleKeepExclusive={() => {}}
            onDismiss={() => {}}
          />,
        )

        const humanStopToastHtml = wrap(
          <HumanStopToast visible onTellKeeper={() => {}} onDismiss={() => {}} />,
        )

        const userHintHtml = wrap(
          <UserSessionQuietMicroHint visible onHandToKeeper={() => {}} onDismiss={() => {}} />,
        )

        const composerReworkHtml = wrap(
          <Composer
            name="Alpha 管家"
            cli={false}
            draft={{ text: '', attachments: [] }}
            onDraft={() => {}}
            prefs={{ model: 'default', effort: 'medium', plan: false, perm: 'write' }}
            onPrefs={() => {}}
            busy={false}
            disabled={false}
            notes={[]}
            onSend={() => {}}
            onStop={() => {}}
            onCommand={() => {}}
            quote={{
              kind: 'acceptance_rework',
              id: 'acc-rework:acc_v4_1',
              text: '完成登录态重构',
              onClear: () => {},
            }}
          />,
        )

        const livenessErrorHtml = wrap(
          <AcceptanceCard
            acceptance={{
              ...sampleAcc,
              id: 'acc_err',
              turnState: 'reworking',
              livenessState: 'dispatch_error',
              livenessDetail: 'Device offline',
            }}
            onChanged={async () => {}}
          />,
        )

        const livenessStallHtml = wrap(
          <AcceptanceCard
            acceptance={{
              ...sampleAcc,
              id: 'acc_stall',
              sessionId: 'ses_exec_1',
              turnState: 'reworking',
              livenessState: 'stalled_silent',
            }}
            onChanged={async () => {}}
            onOpenSession={() => {}}
          />,
        )

        const projectModalHtml = wrap(
          <ProjectModal
            open
            mode="edit"
            project={{
              id: 'prj_a', name: 'Alpha', slug: 'alpha', description: '', status: 'active',
              deviceId: 'dev_1', rootPath: '/work/alpha', docPath: null, botAgentId: 'bot_a',
              botDeviceId: null, botSessionId: 'ses_bot_a', defaultAgentId: null,
              defaultPermission: 'full', defaultModel: null, defaultEffort: null,
              routingHint: '', autonomyMode: 'auto_low_risk', codeWritePolicy: 'repo_markdown',
              statusSummary: '', statusMeta: {}, createdAt: 1, updatedAt: 1, archivedAt: null, hasBot: true,
            }}
            onClose={() => {}}
          />,
        )

        clearAcceptanceAcrossSurfaces(
          { id: 'acc_clear_test', replies: [{ id: 'rep_a9', by: 'agent', text: 'done', createdAt: 100 }] },
          'accept',
        )
        const clearedReminderKeys =
          isReminderKeyRead('ext:acc:acc_clear_test')
          && isReminderKeyRead('ext:acc:acc_clear_test:rep:rep_a9')
        const completedEntry = getCompletedInboxSnapshotForTest().find(
          (item) => item.kind === 'acceptance' && item.id === 'acc_clear_test',
        )
        const completedSyncedStatus = completedEntry?.kind === 'acceptance' ? completedEntry.acceptance.status : undefined

        const mapped1 = mapProjectView({
          id: 'p1', name: 'Alpha', slug: 'alpha', deviceId: 'd1', rootPath: '/a', codeWritePolicy: 'repo_markdown',
        })
        const mapped2 = mapProjectView({
          id: 'p2', name: 'Beta', slug: 'beta', deviceId: 'd1', rootPath: '/b',
        })

        return {
          acceptanceHtml,
          completedReopenHtml,
          cancelModalHtml,
          inProgressBarHtml,
          chatInlineHtml,
          chatInlineReplyHtml,
          chatInlineAcceptedHtml,
          chatInlineSupersededHtml,
          chatDraftingHtml,
          turnCollectResult,
          completedSyncedStatus,
          chiefReceiptHtml,
          leaseBannerHtml,
          handbackBannerHtml,
          humanStopToastHtml,
          userHintHtml,
          composerReworkHtml,
          livenessErrorHtml,
          livenessStallHtml,
          projectModalHtml,
          clearedReminderKeys,
          mappedPolicy: mapped1?.codeWritePolicy,
          mappedDefaultPolicy: mapped2?.codeWritePolicy,
          draftingExcludedFromActiveCount,
        }
      }
    `)

    const res = mod.runSsrChecks()

    // Drafting excluded from active inbox count
    assert.equal(res.draftingExcludedFromActiveCount, true)

    // Acceptance Card assertions
    assert.ok(res.acceptanceHtml.includes('data-testid="acceptance-md-doc-item"'), 'Markdown deliverable doc must be promoted into primary Deliverables strip')
    assert.ok(res.acceptanceHtml.includes('重构设计报告'))
    assert.ok(res.acceptanceHtml.includes('通过验收'), 'Primary button must be labeled 通过验收')
    assert.ok(res.acceptanceHtml.includes('要求修改 / 返工'), 'Submit button must be clearly labeled 要求修改 / 返工')
    assert.ok(res.acceptanceHtml.includes('放弃此次结果'), 'Discard button must be renamed 放弃此次结果')
    assert.ok(res.acceptanceHtml.includes('改动 4 个文件（+120 / -35）'), 'Compact diffSnapshot stats must render directly')
    assert.ok(res.acceptanceHtml.includes('同步保存到文档库'), 'Workspace deliverable must offer Sync to Docs')
    assert.ok(!res.acceptanceHtml.includes('删除本地文件'), 'Must NEVER include local file delete button')
    assert.ok(res.acceptanceHtml.includes('管家整理超时，已先展示底层交付，可直接验收'), '90s fallback notice must render cleanly')
    assert.ok(res.acceptanceHtml.includes('取消工单'), 'Safe cancel ticket action must be present')

    // Reopen button on rejected card
    assert.ok(res.completedReopenHtml.includes('重新打开'), 'Rejected card must support 重新打开')

    // Safe Cancel Ticket Modal: unchecked by default!
    assert.ok(res.cancelModalHtml.includes('待办'), 'Cancel dialog must explain todos return to Open by default')
    assert.ok(res.cancelModalHtml.includes('同时取消关联待办'))
    assert.ok(res.cancelModalHtml.includes('aria-checked="false"'), 'Also cancel linked todos MUST be unchecked by default')

    // Inbox top 1-line collapsible bar
    assert.ok(res.inProgressBarHtml.includes('进行中 3 · 等待租约 1'))
    assert.ok(res.inProgressBarHtml.includes('aria-expanded="false"'), 'In-progress bar must be collapsed by default')
    assert.ok(res.inProgressBarHtml.includes('data-highlight="true"'))

    // Chat inline Scheme E ultra-light 1-line pill (created vs reply vs accepted vs superseded) & drafting transition
    assert.ok(res.chatInlineHtml.includes('data-testid="chat-inline-acceptance-card"'))
    assert.ok(res.chatInlineHtml.includes('data-acceptance-kind="created"'))
    assert.ok(res.chatInlineHtml.includes('aria-expanded="false"'), 'Scheme E pill must start collapsed by default')
    assert.ok(res.chatInlineHtml.includes('通过'))
    assert.ok(res.chatInlineHtml.includes('提修改'))
    assert.ok(res.chatInlineReplyHtml.includes('data-acceptance-kind="reply"'))
    assert.ok(res.chatInlineReplyHtml.includes('更新「完成登录态重构」'))
    assert.ok(res.chatInlineReplyHtml.includes('第 2 轮'))
    assert.ok(res.chatInlineAcceptedHtml.includes('data-acceptance-state="accepted"'))
    assert.ok(res.chatInlineAcceptedHtml.includes('已通过验收（第 2 轮）'))
    assert.ok(res.chatInlineAcceptedHtml.includes('查看记录'))
    assert.ok(res.chatInlineSupersededHtml.includes('data-acceptance-state="superseded"'))
    assert.ok(res.chatInlineSupersededHtml.includes('已更新至第 2 轮'))
    assert.ok(res.chatDraftingHtml.includes('执行完成 · 管家整理中…'))

    // Turn collector distinguishes create vs reply, marks superseded turns, and skips failed calls
    assert.deepEqual(res.turnCollectResult, {
      t1Kind: 'created',
      t1Superseded: true,
      t1LatestRound: 2,
      t2Kind: 'reply',
      t2Round: 2,
      t2Superseded: false,
      t3Skipped: true,
    })

    // Bidirectional 0ms sync: accepting updates completedInboxStore immediately
    assert.equal(res.completedSyncedStatus, 'accepted')

    // Chief project_dispatch child status strip
    assert.ok(res.chiefReceiptHtml.includes('子交付已就绪'))
    assert.ok(res.chiefReceiptHtml.includes('就地查看/验收'))

    // Session lease queued banner, implicit handback, human-stop toast, user quiet hint
    assert.ok(res.leaseBannerHtml.includes('管家有 1 个写任务排队中'))
    assert.ok(res.leaseBannerHtml.includes('交回并立即开始'))
    assert.ok(res.leaseBannerHtml.includes('我先继续'))
    assert.ok(res.handbackBannerHtml.includes('刚在「调试登录态」聊过 3 轮'))
    assert.ok(res.handbackBannerHtml.includes('保持我独占'))
    assert.ok(res.humanStopToastHtml.includes('已中止管家派单，管家不会自动重派'))
    assert.ok(res.humanStopToastHtml.includes('告诉管家原因'))
    assert.ok(res.userHintHtml.includes('你发起的会话，管家默认不打扰'))
    assert.ok(res.userHintHtml.includes('交给管家'))

    // Project 3-tier codeWritePolicy mapper & ProjectModal 3-tier selector
    assert.equal(res.mappedPolicy, 'repo_markdown')
    assert.equal(res.mappedDefaultPolicy, 'project_code')
    assert.ok(res.projectModalHtml.includes('默认允许访问项目目录（默认）'))
    assert.ok(res.projectModalHtml.includes('仅限仓库 Markdown 文档'))
    assert.ok(res.projectModalHtml.includes('仅限 Vault 文档（严格只读代码）'))

    // Explicit Quote-Tag Rework chip in Composer
    assert.ok(res.composerReworkHtml.includes('data-testid="composer-rework-quote"'))
    assert.ok(res.composerReworkHtml.includes('回复验收卡：「完成登录态重构」'))

    // Two-level liveness UI on AcceptanceCard
    assert.ok(res.livenessErrorHtml.includes('data-testid="acceptance-retry-acc_err"'))
    assert.ok(res.livenessErrorHtml.includes('Device offline'))
    assert.ok(res.livenessStallHtml.includes('data-testid="acceptance-stall-actions-acc_stall"'))
    assert.ok(res.livenessStallHtml.includes('查看会话'))
    assert.ok(res.livenessStallHtml.includes('催一下'))
    assert.ok(res.livenessStallHtml.includes('停止'))

    // 0ms cross-surface red-dot clear
    assert.equal(res.clearedReminderKeys, true)

    // Regression guard: Human-Stop toast must NOT fire unconditionally on bare `res.humanStopped`
    const chatPageSrc = readFileSync(resolve(webRoot, 'src/pages/chat/index.tsx'), 'utf8')
    // Regression guard: no pinned bottom-dock acceptance tray above Composer; live completed acceptances wired into Transcript
    assert.equal(chatPageSrc.includes('inlineAcceptancesEl'), false, 'Acceptance cards must live in transcript below agent replies, never pinned in chat-bottom-dock')
    assert.ok(chatPageSrc.includes('useCompletedInbox()'), 'Chat page must subscribe to useCompletedInbox() for real-time Inbox ↔ Chat acceptance sync')
    assert.equal(chatPageSrc.includes('|| res.humanStopped'), false, 'Human-Stop toast must gate on bot-dispatched session or pausedTaskIds, not bare res.humanStopped')
    assert.ok(chatPageSrc.includes('!isBotConversation && (isBotDispatched || (res.pausedTaskIds?.length ?? 0) > 0)'))
    assert.ok(chatPageSrc.includes("session.startedBy === 'chief' || Boolean(session.taskId)"), 'Wave 3 🟡#25: HumanStopToast gates on chief or taskId')

    // Wave 3 D-R4 & D-R5 & 🟡#27 invariants in pages/chat/index.tsx
    assert.ok(chatPageSrc.includes('snoozedWaitingIds'), 'Wave 3 D-R4: queued write banner snooze tracks waiting task IDs')
    assert.ok(chatPageSrc.includes("action: 'heartbeat', ttlMs: HUMAN_LEASE_DURATION_MS"), 'Wave 3 D-R4: handleKeepContinuing sends silent heartbeat')
    assert.ok(chatPageSrc.includes("r.landed !== 'rejected' && activeHandback && !keepHumanLeaseOnSend"), 'Wave 3 D-R5: implicit handback clears only after non-rejected send')
    assert.ok(chatPageSrc.includes('handoffToBot: true'), 'Wave 3 🟡#27: user-owned hand-to-keeper forwards handoffToBot: true')

    // Wave 3 D-R3, 🟡#29, 🟡#30 invariants in pages/inbox/index.tsx & extraction.css
    const inboxPageSrc = readFileSync(resolve(webRoot, 'src/pages/inbox/index.tsx'), 'utf8')
    assert.ok(inboxPageSrc.includes('const siblingByParentId = new Map'), 'Wave 3 🟡#29: sibling grouping hoisted outside mobileCards loop')
    assert.ok(inboxPageSrc.includes('setFilter(\'all\')\n                  setShowSnoozed(false)'), 'Wave 3 D-R3: desktop onSelectAcceptance resets filter & snoozed')
    assert.ok(inboxPageSrc.includes('<InboxInProgressBar'), 'Wave 3 🟡#30: InboxInProgressBar mounted')
    const extCss = readFileSync(resolve(webRoot, 'src/features/extraction/extraction.css'), 'utf8')
    assert.ok(extCss.includes('flex-wrap: wrap;'), 'Wave 3 🟢#13: ext-acc-file-chip-wrap wraps cleanly')

    // Wave 3 🟡#31 Composer rework quote placeholder rendered
    assert.ok(res.composerReworkHtml.includes('输入修改要求，将直接发回验收卡「完成登录态重构」'))
  })

  it('verifies Wave 3 D-R2, D-R3, 🟡#28, 🟢#13, and 🟢#14 behaviors via SSR and API helpers', async () => {
    const w3 = await loadInlineTsx<{
      runWave3Checks: () => {
        parsedPausedTaskState: string | undefined
        parsedPausedFlag: boolean | undefined
        draftingPanelHtml: string
        receiptScopedHtml: string
        receiptUnrelatedHtml: string
        completedSyncHtml: string
        boundaryKeys: string[]
      }
    }>(`
      import React from 'react'
      import { renderToStaticMarkup } from 'react-dom/server'
      import { I18nProvider } from './src/lib/i18n'
      import { StoreProvider } from './src/lib/store'
      import { parseAcceptance } from './src/lib/api/extraction'
      import { projectBoundaryDenyKey } from './src/lib/api/projects'
      import { InboxInProgressPanel } from './src/pages/inbox/InboxInProgressBar'
      import { CompletedInboxDetail } from './src/features/extraction/CompletedInboxDetail'
      import { parseProjectToolReceipt } from './src/features/orca-chat/projectReceiptParser'
      import { ProjectReceiptRow, ProjectTranscriptContext } from './src/features/orca-chat/projectReceipts'

      const wrap = (el: React.ReactElement) =>
        renderToStaticMarkup(
          <I18nProvider>
            <StoreProvider>{el}</StoreProvider>
          </I18nProvider>,
        )

      export function runWave3Checks() {
        // D-R2: parseAcceptance reads taskState / task_state -> pausedByHuman
        const parsedPaused = parseAcceptance({
          id: 'acc_p1',
          status: 'pending',
          title: 'Paused card',
          task_state: 'paused_by_human',
          createdAt: 100,
        })

        // D-R3: drafting row in InboxInProgressPanel links to session ('查看会话'), NOT '查看详情'
        const draftingPanelHtml = wrap(
          <InboxInProgressPanel
            summary={{
              inProgressCount: 1,
              waitingLeaseCount: 0,
              blockedCount: 0,
              highlight: false,
              items: [{
                id: 'draft:acc_d9',
                kind: 'drafting',
                title: '整理中的交付',
                acceptanceId: 'acc_d9',
                sessionId: 'ses_exec_9',
                blocked: false,
                waitingLease: false,
              }],
            }}
            onOpenSession={() => {}}
            onSelectAcceptance={() => {}}
            onClose={() => {}}
          />,
        )

        // 🟡#28: project_dispatch parses task_id and scopes child acceptances strictly to that task
        const nodeWithTask = {
          id: 't_disp_1',
          k: 'tool',
          name: 'project_dispatch',
          rawTool: 'mcp__anywhere__project_dispatch',
          status: 'done',
          at: 1,
          turn: 1,
          input: JSON.stringify({ project: 'Alpha', goal: 'Task 1' }),
          output: JSON.stringify({ project_id: 'prj_a', task_id: 'tk_101' }),
        } as any
        const parsedDisp = parseProjectToolReceipt(nodeWithTask, { isProjectBotSession: false, isAnywhereSession: true })
        if (!parsedDisp || parsedDisp.kind !== 'anywhere_dispatch' || parsedDisp.taskId !== 'tk_101') {
          throw new Error('Expected parsed project_dispatch taskId === tk_101')
        }
        const envVal = {
          projects: [{
            id: 'prj_a', name: 'Alpha', slug: 'alpha', description: '', status: 'active',
            deviceId: 'dev_1', rootPath: '/work/alpha', docPath: null, botAgentId: 'bot_a',
            botDeviceId: null, botSessionId: 'ses_bot_a', defaultAgentId: null,
            defaultPermission: 'full', defaultModel: null, defaultEffort: null,
            routingHint: '', autonomyMode: 'auto_low_risk', codeWritePolicy: 'project_code',
            statusSummary: '', statusMeta: {}, createdAt: 1, updatedAt: 1, archivedAt: null, hasBot: true,
          }],
          sessions: [],
          agents: [],
          devices: [],
          acceptances: [
            { id: 'acc_t101', status: 'pending', turnState: 'needs_user', projectId: 'prj_a', taskId: 'tk_101', title: '任务 101 交付', ownerName: 'Alpha 管家', createdAt: 1 },
            { id: 'acc_t202', status: 'pending', turnState: 'needs_user', projectId: 'prj_a', taskId: 'tk_202', title: '历史任务 202 交付', ownerName: 'Alpha 管家', createdAt: 2 },
          ],
          draftingAcceptances: [],
          isAnywhereSession: true,
          onOpenAcceptance: () => {},
        }
        const receiptScopedHtml = wrap(
          <ProjectTranscriptContext.Provider value={envVal as any}>
            <ProjectReceiptRow n={nodeWithTask} parsed={parsedDisp} />
          </ProjectTranscriptContext.Provider>,
        )
        const receiptUnrelatedHtml = wrap(
          <ProjectTranscriptContext.Provider value={envVal as any}>
            <ProjectReceiptRow n={nodeWithTask} parsed={{ ...parsedDisp, taskId: 'tk_999' }} />
          </ProjectTranscriptContext.Provider>,
        )

        // 🟢#13: CompletedInboxDetail exposes Sync to Docs on workspace file deliverables
        const completedSyncHtml = wrap(
          <CompletedInboxDetail
            item={{
              kind: 'acceptance',
              id: 'acc_done_1',
              decidedAt: 1000,
              acceptance: {
                id: 'acc_done_1',
                status: 'accepted',
                title: '已完成验收',
                files: [{ path: '/work/alpha/docs/report.md', title: '评测报告', deviceId: 'dev_1' }],
                createdAt: 500,
              },
            }}
          />,
        )

        const boundaryKeys = [
          projectBoundaryDenyKey(undefined),
          projectBoundaryDenyKey('project_code'),
          projectBoundaryDenyKey('repo_markdown'),
          projectBoundaryDenyKey('vault_only'),
        ]

        return {
          parsedPausedTaskState: parsedPaused?.taskState,
          parsedPausedFlag: parsedPaused?.pausedByHuman,
          draftingPanelHtml,
          receiptScopedHtml,
          receiptUnrelatedHtml,
          completedSyncHtml,
          boundaryKeys,
        }
      }
    `)

    const r = w3.runWave3Checks()
    assert.equal(r.parsedPausedTaskState, 'paused_by_human')
    assert.equal(r.parsedPausedFlag, true)
    assert.ok(r.draftingPanelHtml.includes('查看会话'), 'D-R3: drafting row links to session')
    assert.equal(r.draftingPanelHtml.includes('查看详情'), false, 'D-R3: drafting row must NOT show dead view-detail link')
    assert.ok(r.receiptScopedHtml.includes('acc_t101'), '🟡#28: matching taskId child acceptance shown')
    assert.equal(r.receiptScopedHtml.includes('acc_t202'), false, '🟡#28: other taskId acceptance NOT leaked into receipt')
    assert.equal(r.receiptUnrelatedHtml.includes('aa-receipt-child-strip'), false, '🟡#28: unmatched taskId renders no false child strip')
    assert.ok(r.completedSyncHtml.includes('data-testid="completed-sync-doc-btn-0"'), '🟢#13: CompletedInboxDetail renders Sync to Docs button')
    assert.ok(r.completedSyncHtml.includes('同步保存到文档库'))
    assert.deepEqual(r.boundaryKeys, [
      'projects.inspector.boundaryDeny.project_code',
      'projects.inspector.boundaryDeny.project_code',
      'projects.inspector.boundaryDeny.repo_markdown',
      'projects.inspector.boundaryDeny.vault_only',
    ])
  })
})
