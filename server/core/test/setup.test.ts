import { test, after, before } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, type Env } from './helpers.ts'
import { sha256hex } from '../src/util/ids.ts'

let env: Env
before(async () => { env = await makeEnv({ NO_ADMIN: '1', AA_SETUP_MAX_FAILURES: '3', AA_SETUP_LOCK_SEC: '600' }) })
after(async () => { await env.close() })
const post = (token: unknown) => env.http('POST', '/api/v1/setup', { token: null, body: { setupToken: token } })

function printedToken(): string {
  const m = /one-time setup token[^:]*: (aas_[A-Za-z0-9_-]+)/i.exec(env.logs.join(''))
  assert.ok(m, 'setup token is printed in the log at first boot')
  return m[1] as string
}

test('first boot with no admin: token printed once, only its hash stored; GET /setup says needsSetup; admin API is closed', async () => {
  assert.equal(env.core.setupTokenPrinted, true)
  const tok = printedToken()
  assert.equal(env.logs.join('').split(tok).length - 1, 1, 'printed exactly once')
  const rows = (await env.db.query<{ hash: string; used_at: number | null }>(`SELECT hash, used_at FROM setup_tokens`)).rows
  assert.equal(rows.length, 1); assert.equal(rows[0]!.hash, sha256hex(tok)); assert.equal(rows[0]!.used_at, null)
  assert.ok(!JSON.stringify(rows).includes(tok))
  assert.equal((await env.http('GET', '/api/v1/setup', { token: null })).body.needsSetup, true)
  assert.equal((await env.http('GET', '/api/v1/devices', { token: 'anything-anything-anything-123' })).status, 401)
})

test('brute force: wrong tokens are refused, then the endpoint locks out (even the right token) and the lock is audited', async () => {
  const tok = printedToken()
  for (let i = 0; i < 3; i++) { const r = await post('aas_wrong-wrong-wrong-' + i); assert.equal(r.status, 401); assert.equal(r.body.error.code, 'E_UNAUTHENTICATED') }
  const locked = await post(tok)
  assert.equal(locked.status, 429); assert.equal(locked.body.error.code, 'E_RATE_LIMITED')
  assert.equal((await env.db.query(`SELECT used_at FROM setup_tokens`)).rows[0]!.used_at, null, 'token still unused after lockout')
  assert.ok(((await env.db.query(`SELECT count(*)::int AS n FROM audit_log WHERE action='setup.failed'`)).rows[0]!.n) >= 3)
  env.auth.setupFailures.ok('setup:127.0.0.1'); env.auth.setupFailures.ok('setup:*')   // clear the in-memory lock for the next test (a restart does the same)
})

test('malformed bodies are validation errors, not oracle hits', async () => {
  assert.equal((await post(123)).status, 400)
  assert.equal((await post('short')).status, 400)
})

test('setup with the printed token returns the admin token once; it works; the setup token is single use; setup closes', async () => {
  const tok = printedToken()
  const ok = await post(tok)
  assert.equal(ok.status, 200); assert.match(ok.body.adminToken, /^aaa_[A-Za-z0-9_-]{40,}$/)
  const admin = ok.body.adminToken as string
  assert.equal((await env.http('GET', '/api/v1/devices', { token: admin })).status, 200, 'returned admin token authenticates')
  const again = await post(tok)
  assert.ok(again.status === 409 || again.status === 401, 'second use refused'); assert.equal((await env.db.query(`SELECT count(*)::int AS n FROM admin_credentials`)).rows[0]!.n, 1)
  assert.equal((await env.http('GET', '/api/v1/setup', { token: null })).body.needsSetup, false)
  const h = (await env.db.query<{ hash: string }>(`SELECT hash FROM admin_credentials`)).rows[0]!.hash
  assert.equal(h, sha256hex(admin)); assert.ok(!JSON.stringify((await env.db.query(`SELECT * FROM setup_tokens`)).rows).includes(tok))
  // concurrent race on a fresh env is covered below; here: persisted admin survives a "restart" (reload from DB)
  await env.auth.loadAdmin()
  assert.equal((await env.http('GET', '/api/v1/devices', { token: admin })).status, 200)
})

test('nothing secret in logs after the print: neither the admin token nor any later request leaks the setup token', async () => {
  const all = env.logs.join('')
  const adminRow = (await env.db.query<{ prefix: string }>(`SELECT prefix FROM admin_credentials`)).rows[0]!
  const admin = /aaa_[A-Za-z0-9_-]{40,}/.exec(all)
  assert.equal(admin, null, 'admin token never logged')
  assert.ok(adminRow.prefix.startsWith('aaa_'))
  const tok = /aas_[A-Za-z0-9_-]+/.exec(all)![0]
  assert.equal(all.split(tok).length - 1, 1, 'the setup token appears exactly once in the whole log (the first-boot print)')
  assert.ok(!/aas_wrong/.test(all), 'attempted tokens are not logged')
})

test('single use under a concurrent race: exactly one winner', async () => {
  const e2 = await makeEnv({ NO_ADMIN: '1', AA_SETUP_MAX_FAILURES: '50' })
  try {
    const tok = /(aas_[A-Za-z0-9_-]+)/.exec(e2.logs.join(''))![1]!
    const rs = await Promise.all(Array.from({ length: 6 }, () => e2.http('POST', '/api/v1/setup', { token: null, body: { setupToken: tok } })))
    assert.equal(rs.filter((r) => r.status === 200).length, 1)
    assert.ok(rs.filter((r) => r.status !== 200).every((r) => r.status === 401 || r.status === 409))
    assert.equal((await e2.db.query(`SELECT count(*)::int AS n FROM admin_credentials`)).rows[0]!.n, 1)
  } finally { await e2.close() }
})

test('AA_ADMIN_TOKEN still works for dev: no setup token is printed, setup endpoint reports done and refuses', async () => {
  const e3 = await makeEnv()
  try {
    assert.equal(e3.core.setupTokenPrinted, false)
    assert.ok(!/one-time setup token/.test(e3.logs.join('')))
    assert.equal((await e3.http('GET', '/api/v1/setup', { token: null })).body.needsSetup, false)
    assert.equal((await e3.http('GET', '/api/v1/devices')).status, 200)
    const r = await e3.http('POST', '/api/v1/setup', { token: null, body: { setupToken: 'aas_whatever-whatever' } })
    assert.equal(r.status, 409)
  } finally { await e3.close() }
})

test('restart before setup completes: a new token replaces the unused one (old one stops working)', async () => {
  const e4 = await makeEnv({ NO_ADMIN: '1' })
  try {
    const first = /(aas_[A-Za-z0-9_-]+)/.exec(e4.logs.join(''))![1]!
    const printed: string[] = []
    assert.equal(await e4.auth.ensureSetupToken((raw) => printed.push(raw)), true)
    assert.notEqual(printed[0], first)
    assert.equal((await e4.http('POST', '/api/v1/setup', { token: null, body: { setupToken: first } })).status, 401)
    assert.equal((await e4.http('POST', '/api/v1/setup', { token: null, body: { setupToken: printed[0] } })).status, 200)
  } finally { await e4.close() }
})
