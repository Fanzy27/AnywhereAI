/** ACP adapter: real catalogue from `session/new`, model/effort through config options, rawInput passthrough, updates mapping. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionEventDraftSchema, type SessionEventDraft } from '@anywhereai/protocol'
import { createAcpAdapter } from '../src/adapters/acp.ts'
const FAKE = fileURLToPath(new URL('./fake/fake-acp.mjs', import.meta.url))
const waitFor = async (pred: () => boolean, ms = 5000) => { const t = Date.now(); while (!pred()) { if (Date.now() - t > ms) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 15)) } }

test('acp adapter: catalogue from session/new, model/effort applied through config options, rawInput passed through', async () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'aa-acp-')))
  const log = join(d, 'calls.jsonl')
  const a = createAcpAdapter({ command: process.execPath, args: [FAKE], env: { FAKE_ACP_LOG: log } })
  try {
    const s = await a.open({ sessionId: 'acp-1', cwd: d, model: 'acp-small', effort: 'high' })
    const evs: SessionEventDraft[] = []; s.onEvent((e) => evs.push(e))
    const cat = await a.catalog!()
    assert.equal(cat.source, 'runtime')
    assert.deepEqual(cat.models.map((m) => m.id), ['acp-large', 'acp-small'])
    assert.deepEqual(cat.models[0]!.efforts, ['low', 'high'], 'effort levels come from the thought_level config option')
    const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { method: string; params: any })
    const sets = calls.filter((c) => c.method === 'session/set_config_option')
    assert.deepEqual(sets.map((c) => [c.params.configId, c.params.value]), [['model', 'acp-small'], ['thought_level', 'high']], 'model+effort really reach the agent')
    await s.prompt('00000000-0000-4000-8000-0000000000a1', 'go')
    await waitFor(() => evs.some((e) => e.kind === 'turn_ended'))
    const started = evs.find((e) => e.kind === 'tool_call_started')!
    assert.equal(JSON.parse((started as any).input).command, 'ls')
    const inputUpdate = evs.find((e) => e.kind === 'tool_call_input')!
    assert.equal(JSON.parse((inputUpdate as any).input).command, 'ls -la', 'tool_call_update rawInput is passed through')
    assert.equal((evs.find((e) => e.kind === 'tool_call_ended') as any).result, 'ok')
    assert.equal((evs.find((e) => e.kind === 'usage') as any).usage.context.tokens, 25)
    assert.equal((evs.find((e) => e.kind === 'effort') as any).effort, 'low', 'the config_option_update read-back is what is reported')
    assert.equal((evs.find((e) => e.kind === 'compaction_ended') as any).outcome, 'completed')
    assert.ok(evs.some((e) => e.kind === 'notice' && (e as any).code === 'E_ACP_UNKNOWN_UPDATE'), 'unknown ACP updates stay visible')
    for (const e of evs) assert.ok(SessionEventDraftSchema.safeParse(e).success, `schema: ${e.kind}`)
    await s.close()
  } finally { await a.dispose(); rmSync(d, { recursive: true, force: true }) }
})
