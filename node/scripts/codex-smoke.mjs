#!/usr/bin/env node
// Opt-in, NON-DESTRUCTIVE smoke of a real `codex app-server` (no model turn, no login needed).
//   CODEX_BIN=/path/to/codex node scripts/codex-smoke.mjs
// Safety: refuses without CODEX_BIN; HOME and CODEX_HOME are a fresh temp dir (never ~/.codex); parent environment is not forwarded;
// only initialize / thread/list / model/list / thread/start / thread/fork(error paths) are called; no turn/start => no model request.
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, realpathSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const bin = process.env.CODEX_BIN
if (!bin) { console.error('CODEX_BIN is not set: this smoke only runs against a binary you opt into.'); process.exit(2) }
const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-codex-smoke-')))
const home = join(root, 'home'); mkdirSync(home)
const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, CODEX_HOME: join(root, 'ch') }
mkdirSync(env.CODEX_HOME)
const results = []; const check = (n, ok, d = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? `  (${d})` : ''}`) }
let child
try {
  const v = spawnSync(bin, ['--version'], { env, encoding: 'utf8', timeout: 20_000 }); check('--version', v.status === 0, v.stdout.trim())
  child = spawn(bin, ['-c', 'cli_auth_credentials_store="file"', 'app-server', '--listen', 'stdio://'], { env, stdio: ['pipe', 'pipe', 'ignore'] })
  let buf = '', id = 0; const pend = new Map()
  child.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); if (m.id !== undefined && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id) } } })
  const req = (method, params) => new Promise((res, rej) => { const i = ++id; const t = setTimeout(() => rej(new Error(`${method} timed out`)), 30_000); pend.set(i, (m) => { clearTimeout(t); res(m) }); child.stdin.write(`${JSON.stringify({ id: i, method, params })}\n`) })
  const init = await req('initialize', { clientInfo: { name: 'anywhereai-node', title: null, version: '1' }, capabilities: null })
  check('initialize (capabilities:null)', typeof init.result?.userAgent === 'string' && init.result.codexHome === realpathSync(env.CODEX_HOME), init.result?.userAgent)
  child.stdin.write(`${JSON.stringify({ method: 'initialized', params: {} })}\n`)
  const list = await req('thread/list', {}); check('thread/list -> {data:[],nextCursor}', Array.isArray(list.result?.data) && 'nextCursor' in list.result)
  const models = await req('model/list', {}); check('model/list -> data[].supportedReasoningEfforts[].reasoningEffort', Array.isArray(models.result?.data) && models.result.data.every((m) => Array.isArray(m.supportedReasoningEfforts)))
  const t = await req('thread/start', { cwd: root, sandbox: 'read-only', approvalPolicy: 'on-request', ephemeral: true }); check('thread/start ephemeral -> thread.id', typeof t.result?.thread?.id === 'string' && t.result.thread.ephemeral === true)
  const f1 = await req('thread/fork', { threadId: t.result.thread.id, ephemeral: true, excludeTurns: true }); check('thread/fork of an unmaterialized thread is refused (needs a rollout)', f1.error?.code === -32600, f1.error?.message)
  console.log('NOT exercised (needs login/model): turn/start answers, approval requests, a real fork turn.')
} catch (e) { check(`unexpected: ${e.message}`, false) } finally {
  if (child) { const gone = new Promise((r) => child.once('exit', r)); child.kill(); await Promise.race([gone, new Promise((r) => setTimeout(r, 3000))]) }
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
}
process.exit(results.every(Boolean) ? 0 : 1)
