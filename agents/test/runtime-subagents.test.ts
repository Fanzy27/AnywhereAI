/**
 * Subagent runtime mappings + adapter forwarding (inspector-panel contract 2026-11-22 §1). Own work.
 * Pure helpers only: no live DSH profile is started here. They pin the DSH 0.2.2-rc.1 row shape -> platform entry mapping,
 * the DSH RemoteError code -> platform error code mapping, and the exact `subagents.list`/`subagents.prompt` channel payloads.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DraftEmitter } from '../../node/src/adapters/emitter.ts'
// @ts-expect-error production runtime is plain ESM
import { buildSubagentPromptRequest, createDshAdapter, mapSubagentDescendant, mapSubagentDescendants, subagentErrorCode, subagentHostError } from '../runtime/adapter.mjs'

test('descendant rows: kind:child maps to a SubagentEntry, diagnostics are dropped, unknown modes degrade to unknown', () => {
  const rows = [
    { kind: 'child', id: 'c1', mode: 'continuable', label: 'explore auth', activity: 'running', parentId: 'root', depth: 1, hasChildren: true },
    { kind: 'child', id: 'c2', mode: 'one-shot', parentId: 'c1', depth: 2, hasChildren: false },
    { kind: 'child', id: 'c3', mode: 'external', label: 'remote', parentId: 'root', depth: 1, hasChildren: false },
    // a mode this build does not know is still listable, but never continuable
    { kind: 'child', id: 'c4', mode: 'future-mode', parentId: 'root', depth: 1, hasChildren: false },
    // diagnostics carry no readable catalog and are skipped (they must not become fake entries)
    { kind: 'diagnostic', id: 'bad', reason: 'unavailable' },
    { kind: 'diagnostic', id: 'worse', reason: 'corrupt' },
  ]
  assert.deepEqual(mapSubagentDescendants(rows), [
    { id: 'c1', label: 'explore auth', mode: 'continuable', activity: 'running', parentId: 'root', depth: 1, hasChildren: true },
    { id: 'c2', mode: 'one-shot', parentId: 'c1', depth: 2, hasChildren: false },
    { id: 'c3', label: 'remote', mode: 'external', parentId: 'root', depth: 1, hasChildren: false },
    { id: 'c4', mode: 'unknown', parentId: 'root', depth: 1, hasChildren: false },
  ])
  // missing ids, non-child kinds and non-array payloads never fabricate a row
  assert.equal(mapSubagentDescendant({ kind: 'child', mode: 'one-shot' }), undefined)
  assert.equal(mapSubagentDescendant({ kind: 'diagnostic', id: 'x' }), undefined)
  assert.equal(mapSubagentDescendant(undefined), undefined)
  assert.deepEqual(mapSubagentDescendants(undefined), [])
  assert.deepEqual(mapSubagentDescendants({ kind: 'child', id: 'x' }), [])
})

test('remote error codes: only not-resumable/delivery-unavailable have a stable platform meaning', () => {
  assert.equal(subagentErrorCode('subagent/not-resumable'), 'E_SUBAGENT_NOT_RESUMABLE')
  assert.equal(subagentErrorCode('subagent/delivery-unavailable'), 'E_SUBAGENT_UNAVAILABLE')
  for (const other of ['subagent/parent-unavailable', 'subagent/unauthorized', 'gateway/internal', 'gateway/cancelled', 'subagent/service-unavailable', undefined])
    assert.equal(subagentErrorCode(other), 'E_INTERNAL', String(other))
  const notResumable = subagentHostError({ code: 'subagent/not-resumable', message: 'child c1 is one-shot' })
  assert.equal((notResumable as any).code, 'E_SUBAGENT_NOT_RESUMABLE')
  assert.ok(!notResumable.message.includes('c1'), 'diagnostics never relay a child id or message body')
  assert.equal((subagentHostError({ code: 'gateway/cancelled' }) as any).code, 'E_INTERNAL')
  assert.equal((subagentHostError(undefined) as any).code, 'E_INTERNAL')
})

test('prompt request: pins the DSH 0.2.2-rc.1 address (parentSessionId + mode) and the text content part', () => {
  const requestId = '00000000-0000-4000-8000-0000000000aa'
  assert.deepEqual(buildSubagentPromptRequest({ parentSessionId: 'native-parent', childSessionId: 'child-1', text: 'continue please', delivery: 'steer', requestId }), {
    requestId,
    parentSessionId: 'native-parent',
    childSessionId: 'child-1',
    mode: 'continuable',
    delivery: 'steer',
    content: [{ type: 'text', text: 'continue please' }],
  })
  // an unknown/missing delivery is queue (the DSH default), never a silently different mode
  assert.equal(buildSubagentPromptRequest({ parentSessionId: 'p', childSessionId: 'c', text: 'x', delivery: 'queue', requestId }).delivery, 'queue')
  assert.equal(buildSubagentPromptRequest({ parentSessionId: 'p', childSessionId: 'c', text: 'x', delivery: 'nope', requestId }).delivery, 'queue')
})

test('adapter forwards the two channel ops with the platformSessionId and returns the host payload', async () => {
  const calls: Array<{ method: string; params: any }> = []
  const reply: Record<string, unknown> = {
    'subagents.list': { supported: true, subagents: [{ id: 'c1', mode: 'continuable', activity: 'inactive', parentId: 'native:s1', depth: 1, hasChildren: false }] },
    'subagents.prompt': { messageId: 'msg-7' },
  }
  const channel = {
    ready: Promise.resolve({}), onMessage() { return () => {} },
    async request(method: string, params: any) { calls.push({ method, params }); return method === 'open' ? { engineRef: 'native:s1' } : method === 'state' ? { questions: {}, work: { approvals: [] } } : reply[method] },
    async dispose() {},
  }
  const a = createDshAdapter({ channel, DraftEmitter, role: 'agent' })
  const s = await a.open({ sessionId: 's1', cwd: '/tmp/x' })
  assert.equal(typeof s.listSubagents, 'function', 'the DSH adapter implements the optional catalog capability')
  assert.equal(typeof s.promptSubagent, 'function', 'the DSH adapter implements the optional continuation capability')
  assert.deepEqual(await s.listSubagents(), { supported: true, subagents: [{ id: 'c1', mode: 'continuable', activity: 'inactive', parentId: 'native:s1', depth: 1, hasChildren: false }] })
  assert.deepEqual(calls.find(c => c.method === 'subagents.list')!.params, { platformSessionId: 's1' })
  assert.deepEqual(await s.promptSubagent({ childId: 'c1', text: 'hi', delivery: 'queue' }), { messageId: 'msg-7' })
  assert.deepEqual(calls.find(c => c.method === 'subagents.prompt')!.params, { platformSessionId: 's1', childSessionId: 'c1', text: 'hi', delivery: 'queue' })
  const requestId = '00000000-0000-4000-8000-0000000000ab'
  await s.promptSubagent({ childId: 'c1', text: 'go', delivery: 'steer', requestId })
  assert.deepEqual(calls.at(-1)!.params, { platformSessionId: 's1', childSessionId: 'c1', text: 'go', delivery: 'steer', requestId })
  await a.dispose()
})

test('adapter keeps the host error code so the node can preserve it (not-resumable / unavailable)', async () => {
  for (const code of ['E_SUBAGENT_NOT_RESUMABLE', 'E_SUBAGENT_UNAVAILABLE']) {
    const channel = {
      ready: Promise.resolve({}), onMessage() { return () => {} },
      async request(method: string) {
        if (method === 'open') return { engineRef: 'native:s1' }
        if (method === 'state') return { questions: {}, work: { approvals: [] } }
        throw Object.assign(new Error(code), { code })
      },
      async dispose() {},
    }
    const a = createDshAdapter({ channel, DraftEmitter, role: 'agent' })
    const s = await a.open({ sessionId: 's1', cwd: '/tmp/x' })
    await assert.rejects(s.promptSubagent({ childId: 'c1', text: 'hi', delivery: 'queue' }), (e: any) => e.code === code)
    await assert.rejects(s.listSubagents(), (e: any) => e.code === code)
    await a.dispose()
  }
})
