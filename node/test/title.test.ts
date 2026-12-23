/**
 * Engine-provided session titles (`session_title` drafts): DSH session/title and Codex thread/name/updated are adopted for
 * untitled sessions and never appear as transcript rows; a user title is never overwritten. Fake adapter + fake hub.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DeviceNode } from '../src/node.ts'
import { DraftEmitter } from '../src/adapters/emitter.ts'
import { DEFAULT_SESSION_TITLE_MAX_WIDTH, displayWidthOf, type SessionEventDraft } from '@anywhereai/protocol'
import type { AgentAdapter, AdapterSession } from '../src/adapters/types.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'

async function setup(opts: { suggestTitle?: (snapshot: string) => Promise<string | undefined> } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-title-')))
  const homeDir = join(root, 'home'); mkdirSync(homeDir)
  const workspace = join(root, 'workspace'); mkdirSync(workspace)
  const hub = await FakeHub.start()
  const emitters = new Map<string, DraftEmitter>()
  const adapter: AgentAdapter = {
    kind: 'fake',
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [],
    capabilities: () => ({ fork: 'none', ask: [], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false }),
    dispose: async () => undefined,
    ...(opts.suggestTitle ? { suggestTitle: opts.suggestTitle } : {}),
    async open(o) {
      const emitter = new DraftEmitter(o.sessionId)
      emitters.set(o.sessionId, emitter)
      const s: AdapterSession = {
        sessionId: o.sessionId, engineRef: () => 'native-' + o.sessionId, whenEngineRef: async () => 'native-' + o.sessionId,
        state: () => 'idle', canSteer: () => false, activeTasks: () => 0, pendingRequests: () => 0,
        onEvent: (cb) => emitter.onEvent(cb),
        prompt: async () => undefined, cancel: async () => undefined, answer: async () => false, close: async () => undefined,
      }
      return s
    },
  }
  const locations = resolveLocations({ homeDir, userDataDir: join(root, 'shell'), args: { home: join(root, 'data'), vault: join(root, 'vault'), workspace } })
  const node = new DeviceNode({
    hubUrl: hub.url, homeDir, stateDir: join(root, 'state'), locations,
    store: fileTokenStore(join(root, 'state', 'token')),
    device: { name: 'test', platform: 'linux', os: { name: 'test' }, app: { name: 'test', version: '0' } },
    agents: [{ id: 'a1', name: 'A1', adapter }], backoff: { baseMs: 20, capMs: 100 },
  })
  hub.pairCodes.add('title-code-1234')
  await node.link.pair('title-code-1234')
  await node.start()
  await waitFor(() => !!hub.conn, 4000, 'node connected')
  return { hub, node, workspace, emitters }
}

const open = (hub: FakeHub, workspace: string, sessionId: string, extra: Record<string, unknown> = {}) =>
  hub.call('node.session.open', { sessionId, agentId: 'a1', mode: 'new', cwd: workspace, writes: false, ...extra })

test('an engine title is adopted for an untitled session and never becomes a timeline event', async () => {
  const { hub, node, workspace, emitters } = await setup()
  try {
    await open(hub, workspace, 'T1', { title: '' })
    const before = hub.eventsOf('T1').length
    emitters.get('T1')!.emit({ kind: 'session_title', title: 'Engine Named It', source: 'test' } as SessionEventDraft)
    await waitFor(() => hub.upserts.some((s) => s['id'] === 'T1' && s['title'] === 'Engine Named It'), 4000, 'engine title upserted')
    const meta = node.sessionMeta('T1')
    assert.equal(meta?.title, 'Engine Named It')
    assert.equal(meta?.titleSource, 'engine')
    assert.equal(hub.eventsOf('T1').length, before, 'the title is not appended to the timeline')
  } finally { await node.stop(); await hub.close() }
})

test('a user title is never replaced by an engine title', async () => {
  const { hub, node, workspace, emitters } = await setup()
  try {
    await open(hub, workspace, 'T2', { title: 'My Name' })
    assert.equal(node.sessionMeta('T2')?.titleSource, 'user')
    const upsertsBefore = hub.upserts.length
    emitters.get('T2')!.emit({ kind: 'session_title', title: 'Engine Wants This', source: 'test' } as SessionEventDraft)
    await new Promise((r) => setTimeout(r, 300))
    assert.equal(node.sessionMeta('T2')?.title, 'My Name', 'user title kept')
    assert.equal(node.sessionMeta('T2')?.titleSource, 'user')
    assert.equal(hub.upserts.length, upsertsBefore, 'no unnecessary upsert')
  } finally { await node.stop(); await hub.close() }
})

test('without an engine name, the ENGINE MODEL names the session after its first turn (never the user query)', async () => {
  const seen: string[] = []
  const { hub, node, workspace, emitters } = await setup({
    suggestTitle: async (snapshot) => { seen.push(snapshot); return 'Weekly review workflow' },
  })
  try {
    await open(hub, workspace, 'T3', { title: '' })
    emitters.get('T3')!.emit({ kind: 'user_message', input: '请帮我设计一个每周复盘的工作流程，包括记录、回顾、总结和下一步计划四个环节。', evidence: 'conversation' } as SessionEventDraft)
    emitters.get('T3')!.emit({ kind: 'text_delta', text: '可以按记录、回顾、总结、计划四步走。', messageId: 'm1' } as SessionEventDraft)
    emitters.get('T3')!.emit({ kind: 'turn_ended', outcome: { kind: 'completed' } } as SessionEventDraft)
    await waitFor(() => hub.upserts.some((s) => s['id'] === 'T3' && s['title'] === 'Weekly review workflow'), 5000, 'generated title upserted')
    const meta = node.sessionMeta('T3')
    assert.equal(meta?.title, 'Weekly review workflow', 'engine-model title adopted')
    assert.equal(meta?.titleSource, 'auto', 'generated titles are auto, not a fake engine name')
    assert.ok(seen[0]?.includes('复盘') && seen[0]?.includes('Assistant'), 'the engine got a conversation snapshot: ' + String(seen[0]).slice(0, 120))
  } finally { await node.stop(); await hub.close() }
})

test('a user title suppresses engine-model title generation', async () => {
  let calls = 0
  const { hub, node, workspace, emitters } = await setup({ suggestTitle: async () => { calls++; return 'Should not be used' } })
  try {
    await open(hub, workspace, 'T4', { title: 'My Name' })
    emitters.get('T4')!.emit({ kind: 'user_message', input: 'hi', evidence: 'conversation' } as SessionEventDraft)
    emitters.get('T4')!.emit({ kind: 'turn_ended', outcome: { kind: 'completed' } } as SessionEventDraft)
    await new Promise((r) => setTimeout(r, 400))
    assert.equal(calls, 0, 'no model call for a user-named session')
    assert.equal(node.sessionMeta('T4')?.title, 'My Name')
  } finally { await node.stop(); await hub.close() }
})

test('verbose engine session_title and Pre-Turn Context noise are distilled to concise single-line titles', async () => {
  const { hub, node, workspace, emitters } = await setup()
  try {
    await open(hub, workspace, 'T5', { title: '' })
    const rawNoisy = [
      '[Anywhere Pre-Turn Context]',
      '[Mentioned Document: docs/architecture.md]',
      'internal context',
      '[/Anywhere Pre-Turn Context]',
      '',
      '帮我排查 /Users/zyfan/data/AnywhereAI/platform-public-ready/server/core/src/hub/hub.ts 里新创建 session 名称过长的问题，并且补齐边界单测。',
    ].join('\n')
    emitters.get('T5')!.emit({ kind: 'session_title', title: rawNoisy, source: 'acp' } as SessionEventDraft)
    await waitFor(() => Boolean(node.sessionMeta('T5')?.title), 4000, 'cleaned engine title applied')
    const meta = node.sessionMeta('T5')
    assert.ok(meta?.title && !meta.title.includes('Anywhere Pre-Turn Context'), `leaked context: ${meta?.title}`)
    assert.ok(!meta.title.includes('/Users/zyfan/'), `raw absolute path not compacted: ${meta?.title}`)
    assert.ok(displayWidthOf(meta.title) <= DEFAULT_SESSION_TITLE_MAX_WIDTH, `title too wide: ${meta.title}`)
    assert.equal(meta.titleSource, 'engine')
  } finally { await node.stop(); await hub.close() }
})

test('provisional title distills long Chinese/English/code prompts and persists when suggestTitle is absent or fails', async () => {
  const { hub, node, workspace, emitters } = await setup({
    suggestTitle: async () => { throw new Error('model offline') },
  })
  try {
    await open(hub, workspace, 'T6', { title: '' })
    const prompt = [
      '[Anywhere Pre-Turn Context]',
      'hidden ctx',
      '[/Anywhere Pre-Turn Context]',
      '',
      '### 新创建 session，默认显示的 session 名称过长，可以想办法优化一下，不过我每次都是手动重命名。',
      '```ts',
      'const veryLongCodeLine = "should not appear in title"',
      '```',
    ].join('\n')
    emitters.get('T6')!.emit({ kind: 'user_message', input: prompt, evidence: 'conversation' } as SessionEventDraft)
    await waitFor(() => node.sessionMeta('T6')?.title === '新创建 session，默认显示的 session 名称过长', 4000, 'provisional title set immediately')
    emitters.get('T6')!.emit({ kind: 'turn_ended', outcome: { kind: 'completed' } } as SessionEventDraft)
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(node.sessionMeta('T6')?.title, '新创建 session，默认显示的 session 名称过长')
    assert.equal(node.sessionMeta('T6')?.titleSource, 'auto')
  } finally { await node.stop(); await hub.close() }
})

test('pure image and pure file attachment first messages receive clean fallback titles', async () => {
  const { hub, node, workspace, emitters } = await setup()
  try {
    await open(hub, workspace, 'T7-IMG', { title: '' })
    emitters.get('T7-IMG')!.emit({
      kind: 'user_message',
      input: '',
      attachments: [{ id: 'a1', name: 'image.png', kind: 'image', mediaType: 'image/png' }],
      evidence: 'conversation',
    } as SessionEventDraft)
    await waitFor(() => node.sessionMeta('T7-IMG')?.title === '图片会话', 4000, 'image fallback title')
    assert.equal(node.sessionMeta('T7-IMG')?.titleSource, 'auto')

    await open(hub, workspace, 'T7-FILE', { title: '' })
    emitters.get('T7-FILE')!.emit({
      kind: 'user_message',
      input: '   ',
      attachments: [{ id: 'a2', name: 'Q4_营收复盘.pdf', kind: 'file', mediaType: 'application/pdf' }],
      evidence: 'conversation',
    } as SessionEventDraft)
    await waitFor(() => node.sessionMeta('T7-FILE')?.title === '附件 · Q4 营收复盘.pdf', 4000, 'file fallback title')
    assert.equal(node.sessionMeta('T7-FILE')?.titleSource, 'auto')
  } finally { await node.stop(); await hub.close() }
})

test('manual rename via node.session.title_sync locks titleSource=user and blocks subsequent suggestTitle and session_title', async () => {
  let resolveSuggest!: (v: string) => void
  const { hub, node, workspace, emitters } = await setup({
    suggestTitle: () => new Promise<string>((r) => { resolveSuggest = r }),
  })
  try {
    await open(hub, workspace, 'T8', { title: '' })
    emitters.get('T8')!.emit({ kind: 'user_message', input: 'Investigate why newly created sessions have very long default names in the sidebar.', evidence: 'conversation' } as SessionEventDraft)
    emitters.get('T8')!.emit({ kind: 'text_delta', text: 'Looking into it.', messageId: 'm1' } as SessionEventDraft)
    emitters.get('T8')!.emit({ kind: 'turn_ended', outcome: { kind: 'completed' } } as SessionEventDraft)
    await waitFor(() => typeof resolveSuggest === 'function', 4000, 'suggestTitle invoked')

    // User manually renames while suggestTitle is still in flight
    hub.push('node.session.title_sync', { sessionId: 'T8', title: '我的自定义超长手动重命名标题（绝不被覆盖也不被截断）' })
    await waitFor(() => node.sessionMeta('T8')?.titleSource === 'user', 4000, 'manual rename applied')
    resolveSuggest('Auto Title Should Lose')
    emitters.get('T8')!.emit({ kind: 'session_title', title: 'Engine Title Should Lose', source: 'codex' } as SessionEventDraft)
    await new Promise((r) => setTimeout(r, 250))

    assert.equal(node.sessionMeta('T8')?.title, '我的自定义超长手动重命名标题（绝不被覆盖也不被截断）')
    assert.equal(node.sessionMeta('T8')?.titleSource, 'user')
  } finally { await node.stop(); await hub.close() }
})

test('adoptEngineTitle never overwrites an auto title or hijacks a new session with a disk-scraped firstUser prompt', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-title-disc-')))
  const homeDir = join(root, 'home'); mkdirSync(homeDir)
  const workspace = join(root, 'workspace'); mkdirSync(workspace)
  const claudeRoot = join(root, 'claude')
  const projDir = join(claudeRoot, 'projects', '-workspace')
  mkdirSync(projDir, { recursive: true })
  const engineRef = 'claude-sess-new-1'
  const rawPrompt = '请帮我全面排查一下新建会话时默认标题在左侧边栏里显示过长而且经常把一整段用户提示词全部塞进去导致看不到重点的问题，顺便检查一下所有相关测试。'
  writeFileSync(
    join(projDir, `${engineRef}.jsonl`),
    JSON.stringify({ type: 'user', sessionId: engineRef, cwd: workspace, timestamp: new Date().toISOString(), message: { role: 'user', content: rawPrompt } }) + '\n',
  )

  const hub = await FakeHub.start()
  const emitters = new Map<string, DraftEmitter>()
  const adapter: AgentAdapter = {
    kind: 'claude',
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [],
    capabilities: () => ({ fork: 'none', ask: [], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: true }),
    dispose: async () => undefined,
    suggestTitle: async () => '优化新建会话默认标题',
    async open(o) {
      const emitter = new DraftEmitter(o.sessionId)
      emitters.set(o.sessionId, emitter)
      return {
        sessionId: o.sessionId,
        engineRef: () => engineRef,
        whenEngineRef: async () => engineRef,
        state: () => 'idle',
        canSteer: () => false,
        activeTasks: () => 0,
        pendingRequests: () => 0,
        onEvent: (cb) => emitter.onEvent(cb),
        prompt: async () => undefined,
        cancel: async () => undefined,
        answer: async () => false,
        close: async () => undefined,
      }
    },
  }
  const locations = resolveLocations({ homeDir, userDataDir: join(root, 'shell'), args: { home: join(root, 'data'), vault: join(root, 'vault'), workspace } })
  const node = new DeviceNode({
    hubUrl: hub.url,
    homeDir,
    stateDir: join(root, 'state'),
    locations,
    discovery: { claude: claudeRoot },
    store: fileTokenStore(join(root, 'state', 'token')),
    device: { name: 'test', platform: 'linux', os: { name: 'test' }, app: { name: 'test', version: '0' } },
    agents: [{ id: 'claude', name: 'Claude', adapter }],
    backoff: { baseMs: 20, capMs: 100 },
  })
  hub.pairCodes.add('title-disc-1234')
  await node.link.pair('title-disc-1234')
  await node.start()
  await waitFor(() => !!hub.conn, 4000, 'node connected')
  try {
    await hub.call('node.session.open', { sessionId: 'T9-CLAUDE', agentId: 'claude', mode: 'new', cwd: workspace, writes: false })
    await new Promise((r) => setTimeout(r, 150))
    // Disk firstUser prompt MUST NOT hijack the new session as `titleSource: 'engine'`.
    assert.equal(node.sessionMeta('T9-CLAUDE')?.titleSource, 'default')
    assert.equal(node.sessionMeta('T9-CLAUDE')?.title, '')

    // Now send first turn -> suggestTitle still runs and upgrades cleanly to the concise LLM title!
    emitters.get('T9-CLAUDE')!.emit({ kind: 'user_message', input: rawPrompt, evidence: 'conversation' } as SessionEventDraft)
    emitters.get('T9-CLAUDE')!.emit({ kind: 'text_delta', text: '好的，我来排查。', messageId: 'm1' } as SessionEventDraft)
    emitters.get('T9-CLAUDE')!.emit({ kind: 'turn_ended', outcome: { kind: 'completed' } } as SessionEventDraft)
    await waitFor(() => node.sessionMeta('T9-CLAUDE')?.title === '优化新建会话默认标题', 4000, 'LLM title adopted')
    assert.equal(node.sessionMeta('T9-CLAUDE')?.titleSource, 'auto')
  } finally {
    await node.stop()
    await hub.close()
  }
})
