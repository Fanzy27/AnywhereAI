/** Fast, zero-Postgres route unit tests for `POST /api/v1/sessions/:id/terminal-handoff`. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import { ProtocolError, httpStatusOf } from '@anywhereai/protocol'
import { terminalRoutes } from '../src/http/terminals.ts'
import type { Hub } from '../src/hub/hub.ts'
import type { Principal } from '../src/auth/service.ts'

test('terminalRoutes POST /api/v1/sessions/:id/terminal-handoff validates auth, session, bot, device, and relays RPC', async () => {
  const app = Fastify()
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ProtocolError) {
      return reply.code(httpStatusOf(err.code)).send({ error: { code: err.code, message: err.message } })
    }
    return reply.code(500).send({ error: { code: 'E_INTERNAL', message: String(err) } })
  })

  let role: 'read' | 'write' = 'write'
  let sessionRow: { id: string; state: string; bot_id: string | null; device_id: string | null } = {
    id: 'ses_1',
    state: 'running',
    bot_id: null,
    device_id: 'dev_1',
  }
  let deviceOnline = true
  let deviceRevoked: string | null = null
  const rpcCalls: Array<{ deviceId: string; method: string; params: unknown; timeoutMs?: number }> = []
  let rpcReply: unknown = {
    mode: 'fork',
    forkRef: 'agy-fork-42',
    command: `cd '/repo' && agy --conversation 'agy-fork-42'`,
    label: 'Fork in Antigravity CLI',
  }
  let rpcError: Error | undefined

  const fakeHub = {
    store: {
      require: async (id: string) => {
        if (id !== sessionRow.id) throw new ProtocolError('E_SESSION_NOT_FOUND', 'session not found')
        return sessionRow
      },
    },
    isOnline: () => deviceOnline,
    ensureDeviceOnline: async () => {
      if (!deviceOnline) throw new ProtocolError('E_DEVICE_OFFLINE', 'device offline')
    },
    db: {
      query: async () => ({ rows: [{ revoked_at: deviceRevoked }] }),
    },
    callDevice: async (deviceId: string, method: string, params: unknown, timeoutMs?: number) => {
      rpcCalls.push({ deviceId, method, params, ...(timeoutMs !== undefined ? { timeoutMs } : {}) })
      if (rpcError) throw rpcError
      return rpcReply
    },
  } as unknown as Hub

  const fakeAuth = async (_req: unknown, _need: 'write'): Promise<Principal> => {
    if (role !== 'write') throw new ProtocolError('E_FORBIDDEN', 'write scope required')
    return { kind: 'admin' }
  }

  terminalRoutes(app, fakeHub, fakeAuth)
  await app.ready()

  try {
    // 1. Read-only caller rejected
    role = 'read'
    const rRead = await app.inject({ method: 'POST', url: '/api/v1/sessions/ses_1/terminal-handoff', payload: {} })
    assert.equal(rRead.statusCode, 403)
    assert.equal(rpcCalls.length, 0)

    // 2. Write caller succeeds even while session state === 'running'
    role = 'write'
    const rOk = await app.inject({ method: 'POST', url: '/api/v1/sessions/ses_1/terminal-handoff', payload: {} })
    assert.equal(rOk.statusCode, 200, rOk.body)
    assert.deepEqual(rOk.json(), {
      mode: 'fork',
      forkRef: 'agy-fork-42',
      command: `cd '/repo' && agy --conversation 'agy-fork-42'`,
      label: 'Fork in Antigravity CLI',
    })
    assert.deepEqual(rpcCalls, [{ deviceId: 'dev_1', method: 'node.session.prepare_terminal_handoff', params: { sessionId: 'ses_1' }, timeoutMs: 45_000 }])

    // 3. Isolated Bot session rejected before RPC
    sessionRow.bot_id = 'bot_chief'
    const rBot = await app.inject({ method: 'POST', url: '/api/v1/sessions/ses_1/terminal-handoff', payload: {} })
    assert.equal(rBot.statusCode, 403)
    assert.equal(rBot.json().error.code, 'E_FORBIDDEN')
    assert.equal(rpcCalls.length, 1)
    sessionRow.bot_id = null

    // 4. Archived session rejected
    sessionRow.state = 'archived'
    const rArch = await app.inject({ method: 'POST', url: '/api/v1/sessions/ses_1/terminal-handoff', payload: {} })
    assert.equal(rArch.statusCode, 403)
    assert.equal(rpcCalls.length, 1)
    sessionRow.state = 'idle'

    // 5. Offline device rejected
    deviceOnline = false
    const rOff = await app.inject({ method: 'POST', url: '/api/v1/sessions/ses_1/terminal-handoff', payload: {} })
    assert.equal(rOff.statusCode, 503)
    assert.equal(rOff.json().error.code, 'E_DEVICE_OFFLINE')
    deviceOnline = true

    // 6. Revoked device rejected
    deviceRevoked = '2026-12-29T00:00:00Z'
    const rRev = await app.inject({ method: 'POST', url: '/api/v1/sessions/ses_1/terminal-handoff', payload: {} })
    assert.equal(rRev.statusCode, 404)
    deviceRevoked = null

    // 7. Device fork unsupported error propagates with 422
    rpcError = new ProtocolError('E_FORK_UNSUPPORTED', 'agy version too old')
    const rUnsup = await app.inject({ method: 'POST', url: '/api/v1/sessions/ses_1/terminal-handoff', payload: {} })
    assert.equal(rUnsup.statusCode, 422)
    assert.equal(rUnsup.json().error.code, 'E_FORK_UNSUPPORTED')
  } finally {
    await app.close()
  }
})
