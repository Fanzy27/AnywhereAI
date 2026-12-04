/** REAL core↔node WebSocket↔PTY, only the otherwise-unused Agent adapter is fake. All directories isolated. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { bootCore } from '../src/boot.ts'
import { Db } from '../src/db/pool.ts'
import { startEmbedded } from '../src/db/embedded.ts'
import { loadConfig } from '../src/config.ts'
import { createRootLogger } from '../src/util/logger.ts'
import { DeviceNode } from '../../../node/src/node.ts'
import { fileTokenStore } from '../../../node/src/link/token-store.ts'
import { resolveLocations } from '../../../node/src/locations/resolve.ts'
import { createOarAdapter } from '../../../node/src/adapters/oar.ts'

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
async function until(fn: () => boolean | Promise<boolean>, label: string) { for (let i = 0; i < 400; i++) { if (await fn()) return; await wait(20) } throw new Error('timeout: ' + label) }
const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }

test('terminal: REST write scope, real device cwd, input/output/resize and disconnect cleanup across sockets', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-terminal-live-')))
  const pg = await startEmbedded({ dir: join(root, 'pg') })
  const token = 'test-' + randomBytes(24).toString('hex')
  const log = createRootLogger({ level: 'silent' })
  const core = await bootCore(loadConfig({ AA_ADMIN_TOKEN: token, AA_DATA_DIR: join(root, 'data'), AA_PORT: '0', AA_HEARTBEAT_MS: '1000' }), log, new Db(pg.url, log), { tokenizer: false })
  const home = join(root, 'device-home'); mkdirSync(home)
  const cwd = join(home, 'actual-device-cwd'); mkdirSync(cwd)
  const state = join(root, 'node'); mkdirSync(state)
  const locations = resolveLocations({ homeDir: home, userDataDir: join(root, 'shell'), args: { home: join(root, 'aa-home'), vault: join(root, 'vault'), workspace: cwd } })
  const store = fileTokenStore(join(state, 'token.json'))
  const base = `http://127.0.0.1:${(core.app.server.address() as { port: number }).port}`
  const node = new DeviceNode({ hubUrl: base.replace('http', 'ws') + '/api/v1/link', stateDir: state, locations, homeDir: home, store, agents: [{ id: 'testing', adapter: createOarAdapter({ runtimeId: 'scripted' }) }], device: { name: 'Terminal test device', platform: 'linux', os: { name: 'linux' }, app: { name: 'test', version: '0' } }, backoff: { baseMs: 20, capMs: 60 } })
  const req = async (method: string, path: string, body?: unknown, auth = token) => {
    const result = await fetch(base + '/api/v1' + path, { method, headers: { Authorization: 'Bearer ' + auth, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return { status: result.status, body: await result.json() as Record<string, unknown> }
  }
  let pid = 0
  try {
    const code = (await req('POST', '/pairing', { role: 'device', scope: 'write' })).body.pairingCode as string
    assert.ok(code); await node.link.pair(code); await node.start(); await until(() => node.link.state() === 'online', 'node online')
    const opened = await req('POST', '/sessions', { deviceId: store.load()!.deviceId, agentId: 'testing', cwd, writes: true })
    assert.equal(opened.status, 201, JSON.stringify(opened.body))
    const sid = (opened.body.session as { id: string } | undefined)?.id ?? opened.body.id as string
    assert.ok(sid, JSON.stringify(opened.body))
    const paired = async (scope: 'read' | 'write', agent = false) => {
      const pairing = await core.auth.createPairingCode({ kind: 'admin' }, { role: 'client', scope, ...(agent ? { agent: true } : {}) })
      const p = await core.auth.pair({ protocolVersions: ['1.0'], pairingCode: pairing.pairingCode, device: { id: 'client-test', name: 'terminal client', platform: 'linux', os: { name: 'linux' }, app: { name: 'test', version: '0' } }, client: { kind: 'web', version: '0' } }, '127.0.0.1')
      return p.deviceToken
    }
    const readToken = await paired('read')
    assert.equal((await req('POST', `/sessions/${sid}/terminals`, {}, readToken)).status, 403)
    assert.equal((await req('POST', `/sessions/${sid}/terminals`, {}, store.load()!.deviceToken)).status, 403)
    const openedPty = await req('POST', `/sessions/${sid}/terminals`, { cols: 83, rows: 31 })
    assert.equal(openedPty.status, 200, JSON.stringify(openedPty.body)); assert.equal(openedPty.body.cwd, cwd)
    const terminalId = openedPty.body.terminalId as string; pid = openedPty.body.pid as number; assert.ok(alive(pid))
    const route = `/sessions/${sid}/terminals/${terminalId}`
    assert.equal((await req('GET', route, undefined, readToken)).status, 403)
    const other = await paired('write'); assert.equal((await req('GET', route, undefined, other)).status, 403)
    const input = { inputId: 'input-test-1', data: "printf 'REAL_SOCKET_%s\\n' 'PTY'; pwd; stty size; printf x >> socket-once.txt; printf 'DONE_%s\\n' 'ONCE'\r" }
    assert.equal((await req('POST', route + '/input', input)).status, 200); assert.equal((await req('POST', route + '/input', input)).status, 200)
    let after = 0, output = ''
    await until(async () => {
      const result = await req('GET', route + '?after=' + after); assert.equal(result.status, 200, JSON.stringify(result.body))
      for (const chunk of result.body.chunks as Array<{ seq: number; data: string }>) { assert.ok(chunk.seq > after); after = chunk.seq; output += chunk.data }
      return output.includes('31 83') && output.includes('DONE_ONCE')
    }, 'PTY output over real WS and HTTP')
    assert.ok(output.includes('REAL_SOCKET_PTY')); assert.ok(output.includes(cwd)); assert.equal(readFileSync(join(cwd, 'socket-once.txt'), 'utf8'), 'x')
    assert.equal((await req('POST', route + '/resize', { cols: 110, rows: 45 })).status, 200)
    await req('POST', route + '/input', { inputId: 'input-test-2', data: 'stty size\r' })
    await until(async () => { const r = await req('GET', route + '?after=' + after); for (const c of r.body.chunks as Array<{ seq: number; data: string }>) { after = c.seq; output += c.data } return output.includes('45 110') }, 'PTY resized across socket')
    assert.equal((await req('POST', route + '/input', { inputId: 'large', data: 'a'.repeat(16_385) })).status, 400)
    await node.stop(); await until(() => !alive(pid), 'no PTY remains after node stop')
    const offline = await req('GET', route)
    assert.equal(offline.status, 503)
    assert.equal((offline.body.error as { code: string }).code, 'E_DEVICE_OFFLINE')
  } finally { await node.stop(); await core.stop(); await pg.stop(); rmSync(root, { recursive: true, force: true }) }
})
