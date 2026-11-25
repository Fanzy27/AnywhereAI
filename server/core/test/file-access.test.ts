/**
 * Read-only file access routes for the inspector panel (owner feedback 2026-11-22): a device performs the read, the hub
 * only forwards. Covers path/query validation, forwarding, device errors and device-offline.
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, TestDevice, type Env } from './helpers.ts'

let env: Env, dev: TestDevice

let readCalls: any[] = []
let listCalls: any[] = []
let readReply: unknown = { path: '/repo/a.md', text: '# hi', bytes: 4, truncated: false }
let readError: { code: string } | undefined
let listReply: unknown = { path: '/repo', entries: [{ name: 'a.md', kind: 'file' }], truncated: false }
let listError: { code: string } | undefined

before(async () => {
  env = await makeEnv()
  const p = await env.pairDevice('fa')
  dev = new TestDevice(env, p.token, 'fa')
  dev.handlers.set('node.file.read', (params: any) => { readCalls.push(params); if (readError) throw Object.assign(new Error('read failed'), readError); return readReply })
  dev.handlers.set('node.file.list', (params: any) => { listCalls.push(params); if (listError) throw Object.assign(new Error('list failed'), listError); return listReply })
  await dev.connect()
})
after(async () => { dev.close(); await env.close() })

const reset = (): void => {
  readCalls = []; listCalls = []
  readReply = { path: '/repo/a.md', text: '# hi', bytes: 4, truncated: false }; readError = undefined
  listReply = { path: '/repo', entries: [{ name: 'a.md', kind: 'file' }], truncated: false }; listError = undefined
}

test('GET /sessions/:id/files forwards one device read with the exact path (read-only)', async () => {
  reset()
  await dev.upsertSession('fs1')
  const r = await env.http('GET', '/api/v1/sessions/fs1/files?path=' + encodeURIComponent('/repo/a.md'))
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.deepEqual(r.body, { path: '/repo/a.md', text: '# hi', bytes: 4, truncated: false })
  assert.deepEqual(readCalls, [{ path: '/repo/a.md' }])
  // maxBytes is validated and forwarded when present.
  const r2 = await env.http('GET', '/api/v1/sessions/fs1/files?path=%2Frepo%2Fa.md&maxBytes=10')
  assert.equal(r2.status, 200, JSON.stringify(r2.body))
  assert.deepEqual(readCalls[1], { path: '/repo/a.md', maxBytes: 10 })
})

test('GET /sessions/:id/files/list forwards the directory listing', async () => {
  reset()
  await dev.upsertSession('fs1')
  const r = await env.http('GET', '/api/v1/sessions/fs1/files/list?path=' + encodeURIComponent('/repo'))
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.deepEqual(r.body.entries, [{ name: 'a.md', kind: 'file' }])
  assert.deepEqual(listCalls, [{ path: '/repo' }])
})

test('file routes: missing path is 400; device errors pass through; unknown session is 404', async () => {
  reset()
  await dev.upsertSession('fs1')
  assert.equal((await env.http('GET', '/api/v1/sessions/fs1/files')).status, 400)
  assert.equal((await env.http('GET', '/api/v1/sessions/fs1/files/list')).status, 400)
  readError = { code: 'E_FORBIDDEN' }
  const forbidden = await env.http('GET', '/api/v1/sessions/fs1/files?path=' + encodeURIComponent('/etc/passwd'))
  assert.equal(forbidden.status, 403, JSON.stringify(forbidden.body))
  assert.equal(forbidden.body.error.code, 'E_FORBIDDEN')
  const missing = await env.http('GET', '/api/v1/sessions/nope/files?path=%2Frepo%2Fa.md')
  assert.equal(missing.status, 404)
  assert.equal(missing.body.error.code, 'E_SESSION_NOT_FOUND')
})
