/**
 * Conformance of adapters/codex.ts against RECORDED REAL fixtures of codex-cli 0.167.0-alpha.3.2 (`codex app-server generate-ts`
 * output + recorded responses, test/fixtures/codex-real, no secrets). The binary itself is only run by scripts/codex-smoke.mjs.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, realpathSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionEventDraftSchema, type SessionEventDraft } from '@anywhereai/protocol'
import { createCodexAdapter } from '../src/adapters/codex.ts'

const FIX = fileURLToPath(new URL('./fixtures/codex-real', import.meta.url))
const FAKE = fileURLToPath(new URL('./fake/fake-codex.mjs', import.meta.url))
const read = (p: string) => readFileSync(join(FIX, p), 'utf8')
const methods = JSON.parse(read('methods.json')) as { clientRequests: string[]; serverRequests: string[]; serverNotifications: string[] }
const recorded = JSON.parse(read('recorded.json')) as Record<string, any>
const dir = () => realpathSync(mkdtempSync(join(tmpdir(), 'aa-cxr-')))
const waitFor = async (pred: () => boolean, ms = 4000) => { const t = Date.now(); while (!pred()) { if (Date.now() - t > ms) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 15)) } }
const src = readFileSync(fileURLToPath(new URL('../src/adapters/codex.ts', import.meta.url)), 'utf8') + '\n' + readFileSync(fileURLToPath(new URL('../src/adapters/codex-pool.ts', import.meta.url)), 'utf8')

test('real schema: every client method and server request the adapter uses exists in the real protocol', () => {
  const used = new Set([...src.matchAll(/request\('([A-Za-z/]+)'/g)].map((m) => m[1]!))
  for (const m of ['initialize', 'thread/start', 'thread/resume', 'thread/list', 'thread/fork', 'thread/unsubscribe', 'turn/start', 'turn/steer', 'turn/interrupt', 'model/list']) assert.ok(used.has(m), `adapter uses ${m}`)
  for (const m of used) assert.ok(methods.clientRequests.includes(m), `${m} is a real client request`)
  const handled = ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'execCommandApproval', 'applyPatchApproval', 'item/permissions/requestApproval', 'item/tool/requestUserInput']
  for (const m of handled) { assert.ok(methods.serverRequests.includes(m), `${m} is a real server request`); assert.ok(src.includes(`'${m}'`), `adapter handles ${m}`) }
  assert.ok(!methods.serverRequests.includes('patchApproval'), 'patchApproval (old name) does not exist in the real schema')
  for (const n of ['turn/started', 'turn/completed', 'item/started', 'item/completed', 'thread/tokenUsage/updated']) assert.ok(methods.serverNotifications.includes(n), `${n} is a real notification`)
})

test('real schema: decision enums and request shapes the adapter relies on', () => {
  assert.match(read('schema/CommandExecutionApprovalDecision.ts.txt'), /"accept" \| "acceptForSession"[\s\S]*"decline" \| "cancel"/)
  assert.match(read('schema/FileChangeApprovalDecision.ts.txt'), /"accept" \| "acceptForSession" \| "decline" \| "cancel"/)
  assert.match(read('schema/ReviewDecision.ts.txt'), /"approved"[\s\S]*"approved_for_session"[\s\S]*"denied": \{ rejection: string/)
  assert.ok(!read('schema/CommandExecutionRequestApprovalParams.ts.txt').includes('availableDecisions'), 'real params carry no availableDecisions')
  assert.match(read('schema/ThreadForkParams.ts.txt'), /ephemeral\?: boolean/); assert.match(read('schema/ThreadForkParams.ts.txt'), /excludeTurns\?: boolean/); assert.match(read('schema/ThreadForkParams.ts.txt'), /lastTurnId\?: string \| null/)
  assert.match(read('schema/UserInput.ts.txt'), /"type": "text", text: string,[\s\S]*text_elements: Array<TextElement>/)
  assert.match(read('schema/ThreadListResponse.ts.txt'), /data: Array<Thread>, [\s\S]*nextCursor: string \| null/)
  assert.deepEqual(recorded['turn.status.values'], ['completed', 'interrupted', 'failed', 'inProgress'])
  assert.ok(Object.keys(recorded['thread/list.item']).includes('updatedAt') && Object.keys(recorded['thread/list.item']).includes('preview'))
})

test('thread/list: the REAL recorded thread (seconds timestamps, preview, name null) maps to engine meta; cursor paging followed', async () => {
  const d = dir(); const fixture = join(d, 'list.json')
  writeFileSync(fixture, JSON.stringify({ data: [recorded['thread/list.item']], nextCursor: null, backwardsCursor: null }))
  const a = createCodexAdapter({ command: process.execPath, args: [FAKE], env: { FAKE_CODEX_LIST_FIXTURE: fixture } })
  try {
    const [m] = await a.listSessions!()
    assert.equal(m!.engineRef, '01a1f4d6-1cd8-7ed2-8b96-3970d4c20ebf'); assert.equal(m!.title, '', 'preview (first user message) is never used as the title; name is null here'); assert.equal(m!.cwd, '/tmp/codex-smoke')
    assert.equal(m!.lastAt, 1795109039 * 1000); assert.equal(m!.createdAt, 1795109035 * 1000); assert.equal(m!.parentEngineRef, undefined)
  } finally { await a.dispose(); rmSync(d, { recursive: true, force: true }) }
  const b = createCodexAdapter({ command: process.execPath, args: [FAKE], env: { FAKE_CODEX_PAGES: '3' } })
  try { assert.equal((await b.listSessions!()).length, 3, 'follows nextCursor') } finally { await b.dispose() }
})

async function runApproval(tag: string, answer: (req: any) => { decision?: 'allow_once' | 'allow_always' | 'deny'; optionId?: string; answers?: Record<string, string>; message?: string }, reasoned?: (s: any, req: any) => void) {
  const d = dir(); const log = join(d, 'calls.jsonl'); writeFileSync(log, '')
  const a = createCodexAdapter({ command: process.execPath, args: [FAKE], env: { FAKE_CODEX_LOG: log } })
  try {
    const s = await a.open({ sessionId: 'sx', cwd: d })
    const evs: SessionEventDraft[] = []; s.onEvent((e) => evs.push(e))
    const p = s.prompt('00000000-0000-4000-8000-000000000001', tag)
    await waitFor(() => evs.some((e) => e.kind === 'app_request'))
    const req = evs.find((e) => e.kind === 'app_request') as any
    assert.ok(SessionEventDraftSchema.safeParse(req).success, 'valid protocol event')
    reasoned?.(s, req)
    assert.equal(await s.answer(req.requestId, answer(req)), true)
    await p; await waitFor(() => evs.some((e) => e.kind === 'turn_ended'))
    const resp = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((c) => c.method.startsWith('response:'))
    return { req, response: resp.params, calls: readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) }
  } finally { await a.dispose(); rmSync(d, { recursive: true, force: true }) }
}

test('approval answers use the real decision enums (new methods, legacy ReviewDecision, permissions, request_user_input)', async () => {
  const ce = await runApproval('NEEDAPPROVAL', () => ({ decision: 'allow_always' }))
  assert.equal(ce.req.optionsSource, 'synthesized'); assert.deepEqual(ce.req.options.map((o: any) => o.id), ['accept', 'acceptForSession', 'decline'])
  assert.deepEqual(ce.response, { decision: 'acceptForSession' })
  const fc = await runApproval('FILEAPPROVAL', () => ({ decision: 'deny' }))
  assert.deepEqual(fc.response, { decision: 'decline' }); assert.match(fc.req.detail, /\/w/)
  const lg = await runApproval('LEGACYAPPROVAL', () => ({ decision: 'allow_once' }))
  assert.deepEqual(lg.req.options.map((o: any) => o.id), ['approved', 'approved_for_session', 'denied']); assert.deepEqual(lg.response, { decision: 'approved' })
  assert.match(lg.req.action, /rm -rf x/, 'legacy command is an argv array')
  const lgDeny = await runApproval('LEGACYAPPROVAL', () => ({ decision: 'deny' }))
  assert.deepEqual(lgDeny.response, { decision: { denied: { rejection: 'Denied by the user from AnywhereAI' } } })
  // legacy ReviewDecision carries a rejection text: the user's reply goes there; the new methods have none (hub follows up)
  const lgWhy = await runApproval('LEGACYAPPROVAL', () => ({ decision: 'deny', message: 'only touch ./build' }), (s, req) => assert.equal(s.takesAnswerMessage(req.requestId, true), true))
  assert.deepEqual(lgWhy.response, { decision: { denied: { rejection: 'Denied by the user: only touch ./build' } } })
  await runApproval('NEEDAPPROVAL', () => ({ decision: 'deny' }), (s, req) => assert.equal(s.takesAnswerMessage(req.requestId, true), false))
  const pm = await runApproval('PERMSAPPROVAL', () => ({ decision: 'allow_always' }))
  assert.deepEqual(pm.response, { permissions: { network: { enabled: true } }, scope: 'session' })
  const pmNo = await runApproval('PERMSAPPROVAL', () => ({ decision: 'deny' }))
  assert.deepEqual(pmNo.response, { permissions: {}, scope: 'turn' })
  const q = await runApproval('ASKUSER', () => ({ answers: { color: 'red' } }))
  assert.equal(q.req.requestKind, 'question'); assert.equal(q.req.questions[0].allowOther, true); assert.equal(q.req.questions[0].options[0].label, 'red')
  assert.deepEqual(q.response, { answers: { color: { answers: ['red'] } } })
  const qDeny = await runApproval('ASKUSER', () => ({ decision: 'deny' }))
  assert.deepEqual(qDeny.response, { answers: {} })
  // handshake details the real server accepts/requires
  const init = ce.calls.find((c: any) => c.method === 'initialize')!
  assert.deepEqual(init.params.capabilities, { experimentalApi: true, requestAttestation: false }); assert.deepEqual(init.params.clientInfo, { name: 'anywhereai-node', title: null, version: '1' })
  assert.deepEqual(ce.calls.find((c: any) => c.method === 'turn/start')!.params.input, [{ type: 'text', text: 'NEEDAPPROVAL', text_elements: [] }])
})
