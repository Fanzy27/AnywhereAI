import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionEventDraftSchema, type SessionEventDraft } from '@anywhereai/protocol'
import { createCodexAdapter } from '../src/adapters/codex.ts'
const FAKE = fileURLToPath(new URL('./fake/fake-codex.mjs', import.meta.url))
const cwd = () => realpathSync(mkdtempSync(join(tmpdir(), 'aa-cx-')))
const spec = { command: process.execPath, args: [FAKE] }
const waitFor = async (pred: () => boolean, ms = 4000) => { const t = Date.now(); while (!pred()) { if (Date.now() - t > ms) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 15)) } }

test('codex adapter: prompt -> events validate; discovery', async () => {
  const a = createCodexAdapter(spec)
  const s = await a.open({ sessionId: 's1', cwd: cwd() })
  const evs: SessionEventDraft[] = []
  s.onEvent((e) => evs.push(e))
  await s.prompt('00000000-0000-4000-8000-000000000001', 'hello')
  await waitFor(() => evs.some((e) => e.kind === 'turn_ended'))
  for (const e of evs) assert.ok(SessionEventDraftSchema.safeParse(e).success, `schema: ${e.kind}`)
  assert.ok(evs.some((e) => e.kind === 'text_delta'), 'has text_delta')
  assert.ok(evs.some((e) => e.kind === 'turn_ended'), 'has turn_ended')
  const list = await a.listSessions?.()
  assert.equal(list?.length, 1)
  await a.dispose()
})

test('codex adapter: approval round trip', async () => {
  const a = createCodexAdapter(spec)
  const s = await a.open({ sessionId: 's2', cwd: cwd() })
  const evs: SessionEventDraft[] = []
  s.onEvent((e) => evs.push(e))
  const promptP = s.prompt('00000000-0000-4000-8000-000000000002', 'NEEDAPPROVAL')
  await waitFor(() => evs.some((e) => e.kind === 'app_request'))
  const req = evs.find((e) => e.kind === 'app_request')!
  assert.ok(SessionEventDraftSchema.safeParse(req).success)
  assert.ok(req.kind === 'app_request' && req.optionsSource === 'synthesized', 'the real schema has no availableDecisions: options are synthesised')
  await s.answer(req.kind === 'app_request' ? req.requestId : '', { decision: 'allow_once' })
  await promptP
  await waitFor(() => evs.some((e) => e.kind === 'turn_ended'))
  assert.ok(evs.some((e) => e.kind === 'tool_call_started'))
  await a.dispose()
})
