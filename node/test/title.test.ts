/**
 * Engine-provided session titles (`session_title` drafts): DSH session/title and Codex thread/name/updated are adopted for
 * untitled sessions and never appear as transcript rows; a user title is never overwritten. Fake adapter + fake hub.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DeviceNode } from '../src/node.ts'
import { DraftEmitter } from '../src/adapters/emitter.ts'
import type { SessionEventDraft } from '@anywhereai/protocol'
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
