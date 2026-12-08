import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { build } from 'esbuild'
import { finalAnswerIds, foldEvents, TranscriptFolder, type AgentEvent } from '../src/lib/agentEvents.ts'
import { toAgentEvents } from '../../packages/protocol/src/web-bridge.ts'
import type { SessionEvent, SessionMeta } from '../../packages/protocol/src/index.ts'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')
const cacheRoot = join(webRoot, 'node_modules', '.cache', 'background-monitoring-test')

const loadTs = async <T = Record<string, unknown>>(rel: string): Promise<T> => {
  const entry = resolve(here, rel)
  const out = await build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    loader: { '.md': 'text', '.css': 'empty' },
    define: { 'import.meta.env': '{}' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<T>
}

const loadInlineTsx = async <T = Record<string, unknown>>(contents: string): Promise<T> => {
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
  if (!g.matchMedia) g.matchMedia = () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} })
  if (!g.navigator) g.navigator = { language: 'zh-CN', languages: ['zh-CN'] }
  if (!g.window) {
    g.window = {
      localStorage: g.localStorage, matchMedia: g.matchMedia, navigator: g.navigator,
      location: { hash: '', search: '', pathname: '/' },
      addEventListener: () => {}, removeEventListener: () => {},
      setInterval: () => 0, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {},
    }
  }
  if (!g.document) g.document = { body: {}, activeElement: null, visibilityState: 'visible', addEventListener: () => {}, removeEventListener: () => {}, querySelector: () => null }
  mkdirSync(cacheRoot, { recursive: true })
  const dir = mkdtempSync(join(cacheRoot, 'run-'))
  const outfile = join(dir, 'bundle.mjs')
  try {
    await build({
      stdin: { contents, resolveDir: webRoot, loader: 'tsx', sourcefile: 'inline-bg.tsx' },
      bundle: true,
      format: 'esm',
      platform: 'node',
      outfile,
      jsx: 'automatic',
      external: ['react', 'react-dom', 'react-dom/*', 'lucide-react', 'zustand', 'zod', 'qrcode', '@tanstack/react-virtual', 'shiki', 'shiki/*', '@shikijs/langs', '@shikijs/langs/*'],
      logLevel: 'silent',
      define: { 'import.meta.env': '{}' },
      plugins: [
        {
          name: 'stub-web-assets',
          setup(b) {
            b.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: 'empty-css' }))
            b.onLoad({ filter: /.*/, namespace: 'empty-css' }, () => ({ contents: 'export default {}', loader: 'js' }))
            b.onResolve({ filter: /\.svg\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-svg' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-svg' }, () => ({ contents: 'export default "<svg viewBox=\\"0 0 16 16\\"></svg>"', loader: 'js' }))
            b.onResolve({ filter: /\.md\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-md' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-md' }, () => ({ contents: 'export default ""', loader: 'js' }))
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
        },
      ],
    })
    return await import(pathToFileURL(outfile).href) as T
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('web background monitoring fold, session mapping & SSR UI', () => {
  it('folds turn.yield, pauses active work clock across silent waits, tracks backgroundTasks without subagent lanes, and settles with exact workedMs', () => {
    const folder = new TranscriptFolder()

    folder.push({ t: 'user', id: 'u1', text: 'Monitor deployment', at: 900 })
    folder.push({ t: 'turn.start', turn: 1, trigger: 'user', at: 1000 })
    folder.push({ t: 'text.delta', id: 'm1', text: 'Watching deployment...', at: 1500 })
    folder.push({
      t: 'task.start',
      taskId: 'mon_deploy',
      taskType: 'tool',
      nativeType: 'monitor',
      description: 'Watch prod deploy',
      background: true,
      stoppable: true,
      at: 2000,
    })
    folder.push({ t: 'turn.yield', turn: 1, mode: 'monitoring', activeTasks: 1, at: 4000 })
    folder.push({ t: 'state', state: 'running', workingMode: 'monitoring', at: 4000 })

    const snap1 = folder.snapshot()
    assert.equal(snap1.state, 'running')
    assert.equal(snap1.workingMode, 'monitoring')
    assert.equal(snap1.turns[1]?.monitoring, true)
    assert.equal(snap1.turns[1]?.yieldMode, 'monitoring')
    assert.equal(snap1.turns[1]?.workedMs, 3000)
    assert.equal(snap1.turns[1]?.activeSince, undefined)
    assert.equal(snap1.backgroundTasks?.length, 1)
    assert.equal(snap1.backgroundTasks?.[0]?.taskId, 'mon_deploy')
    assert.equal(snap1.backgroundTasks?.[0]?.nativeType, 'monitor')
    assert.equal(snap1.backgroundTasks?.[0]?.stoppable, true)

    // 20 minutes pass silently... Wakeup pulse at t=1_204_000 for 2 seconds!
    folder.push({ t: 'state', state: 'running', at: 1_204_000 })
    folder.push({ t: 'text.delta', id: 'm2', text: '50% rolled out.', at: 1_204_500 })
    folder.push({ t: 'turn.yield', turn: 1, mode: 'monitoring', activeTasks: 1, at: 1_206_000 })
    folder.push({ t: 'state', state: 'running', workingMode: 'monitoring', at: 1_206_000 })

    const snap2 = folder.snapshot()
    assert.equal(snap2.turn, 1)
    assert.equal(snap2.turns[1]?.monitoring, true)
    assert.equal(snap2.turns[1]?.workedMs, 5000)

    // Another 10 minutes pass silently... Monitor completes, final burst lasts 4s!
    folder.push({ t: 'task.end', taskId: 'mon_deploy', status: 'completed', at: 1_806_000 })
    folder.push({ t: 'state', state: 'running', at: 1_806_000 })
    folder.push({ t: 'text.delta', id: 'm3', text: 'Deployment finished cleanly.', at: 1_807_000 })
    folder.push({ t: 'turn.end', turn: 1, reason: 'done', at: 1_810_000 })
    folder.push({ t: 'state', state: 'idle', at: 1_810_000 })

    const snap3 = folder.snapshot()
    assert.equal(snap3.state, 'idle')
    assert.equal(snap3.workingMode, undefined)
    assert.equal(snap3.backgroundTasks, undefined)
    assert.equal(snap3.turns[1]?.endedAt, 1_810_000)
    assert.equal(snap3.turns[1]?.monitoring, false)
    assert.equal(snap3.turns[1]?.workedMs, 9000)
    assert.equal(Object.keys(snap3.turns).length, 1)
  })

  it('retains persistent monitor after turn settles and tags standalone wakeup turns with trigger=task_notification', () => {
    const events: AgentEvent[] = [
      { t: 'turn.start', turn: 1, trigger: 'user', at: 1000 },
      { t: 'task.start', taskId: 'pm_1', taskType: 'tool', nativeType: 'monitor', description: 'Tail errors', background: true, persistent: true, stoppable: true, at: 1100 },
      { t: 'turn.end', turn: 1, reason: 'done', at: 2000 },
      { t: 'state', state: 'idle', workingMode: 'monitoring', at: 2000 },
    ]
    const s1 = foldEvents(events)
    assert.equal(s1.state, 'idle')
    assert.equal(s1.workingMode, 'monitoring')
    assert.equal(s1.backgroundTasks?.length, 1)
    assert.equal(s1.backgroundTasks?.[0]?.persistent, true)

    const s2 = foldEvents([
      ...events,
      { t: 'turn.start', turn: 2, trigger: 'task_notification', at: 60_000 },
      { t: 'text.delta', id: 'w1', text: 'Error spike detected!', at: 60_500 },
      { t: 'turn.end', turn: 2, reason: 'done', at: 62_000 },
      { t: 'state', state: 'idle', workingMode: 'monitoring', at: 62_000 },
    ])
    assert.equal(s2.turns[2]?.trigger, 'task_notification')
    assert.equal(s2.turns[2]?.workedMs, 2000)
    assert.equal(s2.workingMode, 'monitoring')

    const s3 = foldEvents([...events, { t: 'session.state', state: 'archived', at: 70_000 }])
    assert.equal(s3.workingMode, undefined)
    assert.equal(s3.backgroundTasks, undefined)
  })

  it('end-to-end projects protocol SessionEvents through toAgentEvents into web Transcript cleanly', () => {
    const wire: SessionEvent[] = [
      { seq: 1, sessionId: 's1', receivedAt: 1000, agentPath: [], kind: 'turn_started', trigger: 'user' },
      { seq: 2, sessionId: 's1', receivedAt: 1200, agentPath: [], kind: 'task_started', taskId: 'sh_1', taskType: 'shell', description: 'pytest -q', background: true, stoppable: true },
      { seq: 3, sessionId: 's1', receivedAt: 2000, agentPath: [], kind: 'turn_yielded', mode: 'monitoring', activeTasks: 1 },
      { seq: 4, sessionId: 's1', receivedAt: 20_000, agentPath: [], kind: 'turn_active' },
      { seq: 5, sessionId: 's1', receivedAt: 20_500, agentPath: [], kind: 'text_delta', text: 'Halfway done.' },
      { seq: 6, sessionId: 's1', receivedAt: 22_000, agentPath: [], kind: 'turn_yielded', mode: 'monitoring', activeTasks: 1 },
    ]
    const webEvents = toAgentEvents(wire) as unknown as AgentEvent[]
    const tr = foldEvents(webEvents)
    assert.equal(tr.state, 'running')
    assert.equal(tr.workingMode, 'monitoring')
    assert.equal(tr.turns[1]?.monitoring, true)
    assert.equal(tr.turns[1]?.workedMs, 3000)
    assert.equal(tr.backgroundTasks?.length, 1)
    assert.equal(tr.backgroundTasks?.[0]?.taskId, 'sh_1')
  })

  it('mapSession forwards workingMode & backgroundTasks, and startsMidTurn recognizes turn_yielded', async () => {
    const mappers = await loadTs<{ mapSession: (s: SessionMeta) => Record<string, unknown> }>('../src/lib/api/mappers.ts')
    const store = await loadTs<{ startsMidTurn: (e: readonly SessionEvent[]) => boolean }>('../src/features/live/sessionStore.ts')

    const meta: SessionMeta = {
      id: 's1',
      deviceId: 'dev_1',
      agentId: 'claude',
      state: 'running',
      workingMode: 'monitoring',
      backgroundTasks: [{ taskId: 'm1', taskType: 'tool', nativeType: 'monitor', description: 'Watch CI', stoppable: true }],
      startedBy: 'you',
      writes: true,
      createdAt: 1000,
      lastAt: 2000,
      turnCount: 0,
      lastSeq: 3,
      queued: 0,
    }
    const mapped = mappers.mapSession(meta)
    assert.equal(mapped.workingMode, 'monitoring')
    assert.equal((mapped.backgroundTasks as unknown[])?.length, 1)

    assert.equal(
      store.startsMidTurn([{ seq: 10, sessionId: 's1', receivedAt: 3000, agentPath: [], kind: 'turn_yielded', mode: 'monitoring' }]),
      true,
    )
  })

  it('SSR renders TurnHeader (monitoring/workedMs), OrcaBackgroundTasksStrip (with Stop), and unlocked Composer during monitoring', async () => {
    const mod = await loadInlineTsx<{
      renderAll: () => { headerMonitoring: string; headerDone: string; strip: string; composerMonitoringTyping: string; composerMonitoringEmpty: string }
    }>(`
      import React from 'react'
      import { renderToStaticMarkup } from 'react-dom/server'
      import { StoreProvider } from './src/lib/store'
      import { TurnHeader } from './src/features/orca-chat/OrcaMessageRow'
      import { OrcaBackgroundTasksStrip } from './src/features/orca-chat/OrcaBackgroundTasksStrip'
      import { Composer } from './src/features/chat/Composer'

      export function renderAll() {
        const wrap = (node: React.ReactNode) => renderToStaticMarkup(<StoreProvider>{node}</StoreProvider>)
        const headerMonitoring = wrap(
          <TurnHeader
            turn={1}
            foldable={true}
            open={false}
            onToggle={() => {}}
            meta={{ startedAt: 1000, monitoring: true, yieldMode: 'monitoring', workedMs: 3000 }}
          />
        )
        const headerDone = wrap(
          <TurnHeader
            turn={1}
            foldable={true}
            open={false}
            onToggle={() => {}}
            meta={{ startedAt: 1000, endedAt: 1_801_000, reason: 'done', workedMs: 9000 }}
          />
        )
        const strip = wrap(
          <OrcaBackgroundTasksStrip
            monitoring={true}
            tasks={[{ taskId: 'mon_1', taskType: 'tool', nativeType: 'monitor', description: 'Watch CI build', stoppable: true, startedAt: Date.now() - 5000 }]}
            onStopTask={async () => {}}
            onStopAll={() => {}}
          />
        )
        const composerMonitoringTyping = wrap(
          <Composer
            name="Claude"
            cli={true}
            draft={{ text: 'check logs', attachments: [] }}
            onDraft={() => {}}
            prefs={{ model: 'claude-sonnet', effort: 'medium', permission: 'write', plan: false }}
            onPrefs={() => {}}
            busy={false}
            monitoring={true}
            disabled={false}
            notes={[]}
            onSend={() => {}}
            onStop={() => {}}
            onCommand={() => {}}
          />
        )
        const composerMonitoringEmpty = wrap(
          <Composer
            name="Claude"
            cli={true}
            draft={{ text: '', attachments: [] }}
            onDraft={() => {}}
            prefs={{ model: 'claude-sonnet', effort: 'medium', permission: 'write', plan: false }}
            onPrefs={() => {}}
            busy={false}
            monitoring={true}
            disabled={false}
            notes={[]}
            onSend={() => {}}
            onStop={() => {}}
            onCommand={() => {}}
          />
        )
        return { headerMonitoring, headerDone, strip, composerMonitoringTyping, composerMonitoringEmpty }
      }
    `)

    const html = mod.renderAll()
    assert.match(html.headerMonitoring, /data-turn-monitoring="true"/)
    assert.match(html.headerMonitoring, /orca-monitoring-dot/)
    assert.ok(!html.headerMonitoring.includes('data-turn-running="true"'))
    // Completed monitored turn renders workedMs (9s), NOT raw wall-clock 30m!
    assert.match(html.headerDone, /9/)
    assert.ok(!html.headerDone.includes('30'))
    // Background strip renders description and stop button
    assert.match(html.strip, /data-testid="orca-bg-tasks-strip"/)
    assert.match(html.strip, /Watch CI build/)
    assert.match(html.strip, /orca-bg-stop-btn/)
    // Composer during monitoring keeps immediate Send (NOT queue) when typing, AND exposes Stop when empty!
    assert.match(html.composerMonitoringTyping, /aria-label="(?:Send|发送)"/)
    assert.doesNotMatch(html.composerMonitoringTyping, /aria-label="(?:Add to queue|加入队列)"/)
    assert.match(html.composerMonitoringEmpty, /is-stop/)
  })

  it('clears workingMode & backgroundTasks in patchCachedSessionMeta, storeSetMeta, and storeIngest reset', async () => {
    const mod = await loadInlineTsx<{
      runStoreChecks: () => {
        cachedBefore: Record<string, unknown> | undefined
        cachedAfter: Record<string, unknown> | undefined
        storeBefore: Record<string, unknown> | null
        storeAfterMeta: Record<string, unknown> | null
        storeAfterReset: Record<string, unknown> | null
      }
    }>(`
      import { put, snapshot } from './src/lib/cache'
      import { patchCachedSessionMeta } from './src/features/live/useLive'
      import { storeApplyFrame, storeGet, storeSetMeta } from './src/features/live/sessionStore'
      import type { SessionMeta } from './src/lib/api/protocol'

      export function runStoreChecks() {
        const hk = 'hub-test-mon'
        const sid = 'ses_clear_1'
        const monMeta: SessionMeta = {
          id: sid,
          deviceId: 'dev_1',
          agentId: 'claude',
          state: 'running',
          workingMode: 'monitoring',
          backgroundTasks: [{ taskId: 'm1', taskType: 'tool', nativeType: 'monitor', description: 'Watch', stoppable: true }],
          startedBy: 'you',
          writes: true,
          createdAt: 1000,
          lastAt: 2000,
          turnCount: 0,
          lastSeq: 4,
          queued: 0,
        }
        const idleMeta: SessionMeta = {
          id: sid,
          deviceId: 'dev_1',
          agentId: 'claude',
          state: 'idle',
          startedBy: 'you',
          writes: true,
          createdAt: 1000,
          lastAt: 3000,
          turnCount: 1,
          lastSeq: 6,
          queued: 0,
        }

        // 1) patchCachedSessionMeta clears omitted workingMode & backgroundTasks
        put(\`live:\${hk}:sessions\`, [monMeta])
        const cachedBefore = snapshot<SessionMeta[]>(\`live:\${hk}:sessions\`)?.value[0]
        patchCachedSessionMeta(hk, idleMeta)
        const cachedAfter = snapshot<SessionMeta[]>(\`live:\${hk}:sessions\`)?.value[0]

        // 2) storeSetMeta clears omitted fields; storeIngest('reset') clears them too
        storeSetMeta(hk, sid, monMeta)
        const storeBefore = storeGet(hk, sid)?.meta ?? null
        storeSetMeta(hk, sid, idleMeta)
        const storeAfterMeta = storeGet(hk, sid)?.meta ?? null
        storeSetMeta(hk, sid, monMeta)
        storeApplyFrame(hk, sid, { type: 'reset', resetSeq: 10 } as never)
        const storeAfterReset = storeGet(hk, sid)?.meta ?? null

        return {
          cachedBefore: cachedBefore as Record<string, unknown> | undefined,
          cachedAfter: cachedAfter as Record<string, unknown> | undefined,
          storeBefore: storeBefore as Record<string, unknown> | null,
          storeAfterMeta: storeAfterMeta as Record<string, unknown> | null,
          storeAfterReset: storeAfterReset as Record<string, unknown> | null,
        }
      }
    `)

    const res = mod.runStoreChecks()
    assert.equal(res.cachedBefore?.workingMode, 'monitoring')
    assert.equal((res.cachedBefore?.backgroundTasks as unknown[])?.length, 1)
    assert.equal(res.cachedAfter?.workingMode, undefined)
    assert.equal(res.cachedAfter?.backgroundTasks, undefined)
    assert.equal('workingMode' in (res.cachedAfter ?? {}), false)
    assert.equal('backgroundTasks' in (res.cachedAfter ?? {}), false)

    assert.equal(res.storeBefore?.workingMode, 'monitoring')
    assert.equal(res.storeAfterMeta?.workingMode, undefined)
    assert.equal(res.storeAfterMeta?.backgroundTasks, undefined)
    assert.equal(res.storeAfterReset?.workingMode, undefined)
    assert.equal(res.storeAfterReset?.backgroundTasks, undefined)
  })

  it('handles background_agent yield, non-background shell filtering, multi-wakeup finalAnswerIds, workedMs=0 TurnHeader, mixed Strip, mobile Composer, PhoneConvBar, and sidebar/phone counts', async () => {
    // 1) turn.yield(background_agent) does NOT set workingMode='monitoring'; background:false shell is NOT tracked
    const trBgAgent = foldEvents([
      { t: 'turn.start', turn: 1, trigger: 'user', at: 1000 },
      { t: 'task.start', taskId: 'fg_sh', taskType: 'shell', background: false, description: 'ls', at: 1100 },
      { t: 'task.start', taskId: 'sub_1', taskType: 'agent', background: true, description: 'Code review', at: 1200 },
      { t: 'turn.yield', turn: 1, mode: 'background_agent', activeTasks: 1, at: 2000 },
    ])
    assert.equal(trBgAgent.workingMode, undefined)
    assert.equal(trBgAgent.backgroundTasks?.length, 1)
    assert.equal(trBgAgent.backgroundTasks?.[0]?.taskId, 'sub_1')

    // 2) Multi-wakeup finalAnswerIds preserves mid-monitoring update message when monitoring === true
    const trMon = foldEvents([
      { t: 'user', id: 'u1', text: 'Monitor build', at: 1000 },
      { t: 'turn.start', turn: 1, trigger: 'user', at: 1010 },
      { t: 'text.delta', id: 'a1', text: 'Started watching CI.', at: 1500 },
      { t: 'turn.yield', turn: 1, mode: 'monitoring', activeTasks: 1, at: 2000 },
      { t: 'state', state: 'running', at: 10_000 },
      { t: 'text.delta', id: 'a2', text: 'Step 2/4 passed.', at: 10_500 },
      { t: 'turn.yield', turn: 1, mode: 'monitoring', activeTasks: 1, at: 11_000 },
    ])
    const finals = finalAnswerIds(trMon.nodes, trMon.turns)
    assert.equal(finals.get(1), 'a2', 'latest assistant update during monitoring must remain visible as final answer')

    // 3) Ending persistent monitor without trailing state event clears workingMode on idle transcript
    const trPersistEnd = foldEvents([
      { t: 'turn.start', turn: 1, trigger: 'user', at: 1000 },
      { t: 'task.start', taskId: 'pm_1', taskType: 'tool', nativeType: 'monitor', background: true, persistent: true, at: 1100 },
      { t: 'turn.end', turn: 1, reason: 'done', at: 2000 },
      { t: 'state', state: 'idle', workingMode: 'monitoring', at: 2000 },
      { t: 'task.end', taskId: 'pm_1', status: 'stopped', at: 5000 },
    ])
    assert.equal(trPersistEnd.workingMode, undefined)
    assert.equal(trPersistEnd.backgroundTasks, undefined)

    // 4) SSR checks for TurnHeader(workedMs=0), mixed OrcaBackgroundTasksStrip, mobile Composer, PhoneConvBar, and sidebar/phone helpers
    const mod = await loadInlineTsx<{
      renderExtras: () => {
        headerZeroWorked: string
        mixedStripCollapsed: string
        mixedStripExpanded: string
        mobileComposerTyping: string
        mobileComposerEmpty: string
        phoneConvMonitoring: string
        phoneConvRunning: string
        counts: { runningCount: number; monitoringCount: number }
        phoneRunning: Array<{ sessionId: string; monitoring?: boolean }>
      }
    }>(`
      import React from 'react'
      import { renderToStaticMarkup } from 'react-dom/server'
      import { StoreProvider } from './src/lib/store'
      import { TurnHeader } from './src/features/orca-chat/OrcaMessageRow'
      import { OrcaBackgroundTasksStrip } from './src/features/orca-chat/OrcaBackgroundTasksStrip'
      import { Composer } from './src/features/chat/Composer'
      import { PhoneConvBar } from './src/pages/chat/PhoneChat'
      import { computeProjectCounts } from './src/features/chat/projectSidebar'
      import { collectPhoneRunningSessions } from './src/features/chat/phoneProjects'
      import type { ProjectView, Session } from './src/data/types'

      export function renderExtras() {
        const wrap = (node: React.ReactNode) => renderToStaticMarkup(<StoreProvider>{node}</StoreProvider>)

        // workedMs === 0 on a 30-minute wall-clock turn must render 1s, NOT 30m!
        const headerZeroWorked = wrap(
          <TurnHeader
            turn={1}
            foldable={true}
            open={false}
            onToggle={() => {}}
            meta={{ startedAt: 1000, endedAt: 1_801_000, reason: 'done', workedMs: 0 }}
          />
        )

        const mixedTasks = [
          { taskId: 't_mon', taskType: 'tool' as const, nativeType: 'monitor', description: 'Tail prod logs', stoppable: true, startedAt: Date.now() - 2000 },
          { taskId: 't_sh', taskType: 'shell' as const, description: 'pytest -q', stoppable: true, startedAt: Date.now() - 4000 },
          { taskId: 't_ag', taskType: 'agent' as const, description: 'Security audit', stoppable: true, startedAt: Date.now() - 6000 },
          { taskId: 't_wf', taskType: 'workflow' as const, description: 'Release pipeline', stoppable: false, startedAt: Date.now() - 8000 },
          { taskId: 't_pm', taskType: 'tool' as const, nativeType: 'monitor', description: 'Always-on watcher', persistent: true, stoppable: true, startedAt: Date.now() - 10_000 },
        ]

        const mixedStripCollapsed = wrap(
          <OrcaBackgroundTasksStrip
            monitoring={true}
            tasks={mixedTasks}
            onStopTask={async () => {}}
            onStopAll={() => {}}
          />
        )

        const mixedStripExpanded = wrap(
          <OrcaBackgroundTasksStrip
            monitoring={true}
            defaultOpen={true}
            tasks={mixedTasks}
            onStopTask={async () => {}}
            onStopAll={() => {}}
          />
        )

        const mobileComposerTyping = wrap(
          <Composer
            name="Claude"
            cli={true}
            mobile={true}
            draft={{ text: 'status?', attachments: [] }}
            onDraft={() => {}}
            prefs={{ model: 'claude-sonnet', effort: 'medium', permission: 'write', plan: false }}
            onPrefs={() => {}}
            busy={false}
            monitoring={true}
            disabled={false}
            notes={[]}
            onSend={() => {}}
            onStop={() => {}}
            onCommand={() => {}}
          />
        )

        const mobileComposerEmpty = wrap(
          <Composer
            name="Claude"
            cli={true}
            mobile={true}
            draft={{ text: '', attachments: [] }}
            onDraft={() => {}}
            prefs={{ model: 'claude-sonnet', effort: 'medium', permission: 'write', plan: false }}
            onPrefs={() => {}}
            busy={false}
            monitoring={true}
            disabled={false}
            notes={[]}
            onSend={() => {}}
            onStop={() => {}}
            onCommand={() => {}}
          />
        )

        const phoneConvMonitoring = wrap(
          <PhoneConvBar
            title="Monitor deploy"
            sessionState="running"
            workingMode="monitoring"
            onBack={() => {}}
          />
        )

        const phoneConvRunning = wrap(
          <PhoneConvBar
            title="Active work"
            sessionState="running"
            onBack={() => {}}
          />
        )

        const proj = {
          id: 'p1', name: 'Demo', slug: 'demo', status: 'active', hasBot: false, statusSummary: '', updatedAt: 1000,
          stats: { runningSessions: 2, waitingSessions: 0, pendingApprovals: 0, totalSessions: 2 },
        } as unknown as ProjectView
        const sessions: Session[] = [
          { id: 's_mon', agentId: 'a1', title: 'Monitor', state: 'running', workingMode: 'monitoring', lastAt: '2026-12-01T12:00:00Z', projectId: 'p1' } as Session,
          { id: 's_run', agentId: 'a1', title: 'Build', state: 'running', lastAt: '2026-12-01T11:59:00Z', projectId: 'p1' } as Session,
        ]
        const counts = computeProjectCounts(proj, sessions, 'active', sessions)
        const phoneRunning = collectPhoneRunningSessions({
          sessions,
          projects: [proj],
          agents: [],
          translateTitle: (s) => s,
        }).map((x) => ({ sessionId: x.sessionId, ...(x.monitoring ? { monitoring: true } : {}) }))

        return {
          headerZeroWorked,
          mixedStripCollapsed,
          mixedStripExpanded,
          mobileComposerTyping,
          mobileComposerEmpty,
          phoneConvMonitoring,
          phoneConvRunning,
          counts: { runningCount: counts.runningCount, monitoringCount: counts.monitoringCount },
          phoneRunning,
        }
      }
    `)

    const ex = mod.renderExtras()
    // workedMs=0 must NOT fall back to 30m!
    assert.ok(!ex.headerZeroWorked.includes('30'), 'workedMs=0 must not show 30m wall clock')
    // Collapsed multi-task strip shows count summary ("5 background tasks running")
    assert.match(ex.mixedStripCollapsed, /5/)
    // Expanded mixed strip renders all 5 tasks, persistent pill, and stop buttons only for stoppable tasks (4 of 5)
    assert.match(ex.mixedStripExpanded, /Tail prod logs/)
    assert.match(ex.mixedStripExpanded, /pytest -q/)
    assert.match(ex.mixedStripExpanded, /Security audit/)
    assert.match(ex.mixedStripExpanded, /Release pipeline/)
    assert.match(ex.mixedStripExpanded, /Always-on watcher/)
    assert.match(ex.mixedStripExpanded, /orca-bg-badge/)
    assert.equal((ex.mixedStripExpanded.match(/class="orca-bg-stop-btn is-row"/g) ?? []).length, 4)
    // Mobile Composer mirrors desktop unlocked send + stop when empty
    assert.match(ex.mobileComposerTyping, /aria-label="(?:Send|发送)"/)
    assert.match(ex.mobileComposerEmpty, /is-stop/)
    // PhoneConvBar uses calm monitoring dot without bouncing progress bar when monitoring, and keeps progress bar when actively running
    assert.match(ex.phoneConvMonitoring, /orca-monitoring-dot/)
    assert.ok(!ex.phoneConvMonitoring.includes('ph-conv-progress'))
    assert.match(ex.phoneConvRunning, /ph-conv-progress/)
    // Sidebar counts separate monitoring from active running
    assert.deepEqual(ex.counts, { runningCount: 1, monitoringCount: 1 })
    assert.deepEqual(ex.phoneRunning, [
      { sessionId: 's_mon', monitoring: true },
      { sessionId: 's_run' },
    ])
  })

  it('renders explicit waiting-on-background-task state + manual end-wait action (never Completed) when declared task never ends', async () => {
    const mod = await loadInlineTsx<{
      renderWaiting: () => { headerWaiting: string; headerWaitingBgAgent: string; stripWaitingUnstoppable: string; stripWaitingMulti: string }
    }>(`
      import React from 'react'
      import { renderToStaticMarkup } from 'react-dom/server'
      import { StoreProvider } from './src/lib/store'
      import { TurnHeader } from './src/features/orca-chat/OrcaMessageRow'
      import { OrcaBackgroundTasksStrip } from './src/features/orca-chat/OrcaBackgroundTasksStrip'

      export function renderWaiting() {
        const wrap = (node: React.ReactNode) => renderToStaticMarkup(<StoreProvider>{node}</StoreProvider>)
        const headerWaiting = wrap(
          <TurnHeader
            turn={1}
            foldable={true}
            open={false}
            onToggle={() => {}}
            meta={{ startedAt: 1000, monitoring: true, yieldMode: 'monitoring', workedMs: 4000 }}
          />
        )
        const headerWaitingBgAgent = wrap(
          <TurnHeader
            turn={1}
            foldable={true}
            open={false}
            onToggle={() => {}}
            meta={{ startedAt: 1000, monitoring: true, yieldMode: 'background_agent', workedMs: 4000 }}
          />
        )
        const stripWaitingUnstoppable = wrap(
          <OrcaBackgroundTasksStrip
            monitoring={true}
            waiting={true}
            tasks={[{ taskId: 'acp_stuck_1', taskType: 'shell', description: 'Long ACP job', stoppable: false, startedAt: Date.now() - 900_000 }]}
            onStopTask={async () => {}}
            onStopAll={() => {}}
            onEndWait={() => {}}
          />
        )
        const stripWaitingMulti = wrap(
          <OrcaBackgroundTasksStrip
            monitoring={false}
            waiting={true}
            tasks={[
              { taskId: 'sub_1', taskType: 'agent', description: 'Agent A', stoppable: true, startedAt: Date.now() - 900_000 },
              { taskId: 'sub_2', taskType: 'agent', description: 'Agent B', stoppable: false, startedAt: Date.now() - 800_000 },
            ]}
            onStopTask={async () => {}}
            onStopAll={() => {}}
            onEndWait={() => {}}
          />
        )
        return { headerWaiting, headerWaitingBgAgent, stripWaitingUnstoppable, stripWaitingMulti }
      }
    `)

    const html = mod.renderWaiting()
    // TurnHeader shows waiting status (NOT Completed / 已完成!)
    assert.match(html.headerWaiting, /Waiting on background tasks|等待后台任务中/)
    assert.doesNotMatch(html.headerWaiting, /Completed|已完成/)
    assert.match(html.headerWaitingBgAgent, /Waiting on background subagent|等待子智能体完成|等待后台子 Agent 完成/)
    assert.doesNotMatch(html.headerWaitingBgAgent, /Completed|已完成/)

    // Strip shows explicit waiting state + guaranteed manual-end button even when task.stoppable === false
    assert.match(html.stripWaitingUnstoppable, /data-bg-waiting="true"/)
    assert.match(html.stripWaitingUnstoppable, /Waiting on background task|等待后台任务/)
    assert.match(html.stripWaitingUnstoppable, /Long ACP job/)
    assert.match(html.stripWaitingUnstoppable, /data-testid="orca-bg-end-wait-btn"/)
    assert.match(html.stripWaitingUnstoppable, /End wait|手动结束/)

    // Strip ALSO renders for waiting background_agent even when monitoring === false
    assert.match(html.stripWaitingMulti, /data-bg-waiting="true"/)
    assert.match(html.stripWaitingMulti, /Waiting on 2 background tasks|等待 2 个后台任务/)
    assert.match(html.stripWaitingMulti, /data-testid="orca-bg-end-wait-btn"/)
  })
})
