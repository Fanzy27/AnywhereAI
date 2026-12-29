/** Hub REST <-> device RPC test for `POST /api/v1/sessions/:id/terminal-handoff`. */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, TestDevice, type Env } from './helpers.ts'

let env: Env
let dev: TestDevice
let handoffCalls: Array<{ sessionId: string }> = []
let handoffReply: unknown = {
  mode: 'fork',
  forkRef: 'agy-fork-999',
  command: `cd '/work/repo' && agy --conversation 'agy-fork-999'`,
  label: 'Fork in Antigravity CLI',
}
let handoffError: { code: string; message?: string } | undefined

before(async () => {
  env = await makeEnv()
  const p = await env.pairDevice('th')
  dev = new TestDevice(env, p.token, 'th')
  dev.agents = [
    {
      id: 'antigravity',
      kind: 'acp',
      name: 'Antigravity',
      state: 'ready',
      resumeCommand: 'agy --conversation {{sessionId}}',
      engine: { runtime: 'acp:antigravity', model: 'gemini' },
      capabilities: {
        fork: 'native',
        ask: ['fork'],
        steer: false,
        queue: { supported: true, durable: false },
        withdraw: false,
        discover: true,
        resume: true,
        transport: 'acp',
        dialect: 'antigravity',
      },
    },
  ]
  dev.handlers.set('node.session.prepare_terminal_handoff', (params: { sessionId: string }) => {
    handoffCalls.push(params)
    if (handoffError) {
      throw Object.assign(new Error(handoffError.message ?? 'handoff failed'), { code: handoffError.code })
    }
    return handoffReply
  })
  await dev.connect()
})

after(async () => {
  dev.close()
  await env.close()
})

const reset = (): void => {
  handoffCalls = []
  handoffError = undefined
  handoffReply = {
    mode: 'fork',
    forkRef: 'agy-fork-999',
    command: `cd '/work/repo' && agy --conversation 'agy-fork-999'`,
    label: 'Fork in Antigravity CLI',
  }
}

test('POST /api/v1/sessions/:id/terminal-handoff relays device fork handoff and enforces write auth', async () => {
  reset()
  await dev.upsertSession('th_live_1', { agentId: 'antigravity', title: 'Live Agy', cwd: '/work/repo', engineRef: 'agy-parent-1' })

  // Read-only client must be rejected
  const readClient = await env.pairDevice('th-read', 'client', 'read')
  const deniedRead = await env.http('POST', '/api/v1/sessions/th_live_1/terminal-handoff', { token: readClient.token, body: {} })
  assert.equal(deniedRead.status, 403)
  assert.equal(handoffCalls.length, 0)

  // Write client succeeds
  const writeClient = await env.pairDevice('th-write', 'client', 'write')
  const ok = await env.http('POST', '/api/v1/sessions/th_live_1/terminal-handoff', { token: writeClient.token, body: {} })
  assert.equal(ok.status, 200, JSON.stringify(ok.body))
  assert.equal(ok.body.mode, 'fork')
  assert.equal(ok.body.forkRef, 'agy-fork-999')
  assert.equal(ok.body.command, `cd '/work/repo' && agy --conversation 'agy-fork-999'`)
  assert.deepEqual(handoffCalls, [{ sessionId: 'th_live_1' }])
})

test('POST /api/v1/sessions/:id/terminal-handoff rejects isolated Bot sessions, archived sessions, and surfaces fork errors', async () => {
  reset()
  await dev.upsertSession('th_guard_1', { agentId: 'antigravity', title: 'Guarded Agy', cwd: '/work/repo', engineRef: 'agy-parent-2' })

  // Isolated Bot session (`bot_id` set) must be refused without calling device
  await env.core.hub.db.query(`UPDATE sessions SET bot_id = 'bot_isolated_1' WHERE id = $1`, ['th_guard_1'])
  const botDenied = await env.http('POST', '/api/v1/sessions/th_guard_1/terminal-handoff', { body: {} })
  assert.equal(botDenied.status, 403)
  assert.equal(botDenied.body.error.code, 'E_FORBIDDEN')
  assert.equal(handoffCalls.length, 0)
  await env.core.hub.db.query(`UPDATE sessions SET bot_id = NULL WHERE id = $1`, ['th_guard_1'])

  // Device E_FORK_UNSUPPORTED propagates cleanly
  handoffError = { code: 'E_FORK_UNSUPPORTED', message: 'older agy binary' }
  const unsupported = await env.http('POST', '/api/v1/sessions/th_guard_1/terminal-handoff', { body: {} })
  assert.equal(unsupported.status, 422)
  assert.equal(unsupported.body.error.code, 'E_FORK_UNSUPPORTED')
  assert.equal(handoffCalls.length, 1)

  // Archived session must be refused without calling device
  handoffError = undefined
  await env.core.hub.archiveSession('th_guard_1')
  const archivedDenied = await env.http('POST', '/api/v1/sessions/th_guard_1/terminal-handoff', { body: {} })
  assert.equal(archivedDenied.status, 403)
  assert.equal(archivedDenied.body.error.code, 'E_FORBIDDEN')
  assert.equal(handoffCalls.length, 1)
})
