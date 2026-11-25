// anywhere-bridge demo: real dsh 0.2.2-rc.1 + ds-bot (mock model) + this plugin + a fake hub, all in a temp dir.
//   usage (Node >= 24.9):  node demo/run.mjs [--keep]
// Env: DSBOT_SRC=<ds-bot checkout> (default <repo>/data/research/DS-Bot/ds-bot, read-only, copied to temp),
//      DEMO_DIR=<existing prepared dir to reuse node_modules from>.
// Isolation: DSH_HOME and HOME are inside the temp dir; the real ~/.dsh is never touched.
import { execFileSync, fork, spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startFakeHub } from '../test/support/fake-hub.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG = resolve(HERE, '..')
const REPO_ROOT = resolve(PKG, '..', '..')
const DSBOT_SRC = process.env.DSBOT_SRC ?? join(REPO_ROOT, 'data', 'research', 'DS-Bot', 'ds-bot')
const KEEP = process.argv.includes('--keep')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const results = []
const check = (name, ok, detail = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -> ' + detail : ''}`) }
const redact = (t) => String(t).replace(/([?&]token=)[^&\s]+/g, '$1<hidden>').replace(/Bearer\s+\S+/g, 'Bearer <hidden>')

if (!existsSync(join(DSBOT_SRC, 'package.json'))) throw new Error(`ds-bot source not found at ${DSBOT_SRC}; set DSBOT_SRC`)
const root = mkdtempSync(join(tmpdir(), 'aa-agents-demo-'))
const hostDir = join(root, 'host')
const dshHome = join(root, 'dsh-home')
const osHome = join(root, 'os-home')
for (const d of [hostDir, dshHome, osHome]) mkdirSync(d, { recursive: true })
let child, mock, hub, log = ""
const cleanup = async () => {
  try { child?.send?.({ type: 'shutdown' }); await Promise.race([new Promise((r) => child?.once('exit', r)), sleep(10000)]) } catch {}
  try { child?.kill() } catch {}
  try { mock?.kill() } catch {}
  try { await hub?.close() } catch {}
  if (!KEEP) rmSync(root, { recursive: true, force: true }); else console.log('kept', root)
}
process.on('SIGINT', () => { void cleanup().then(() => process.exit(130)) })

try {
  console.log('== setup in', root)
  // 1. ds-bot copy (read-only source) + our additive patches, if any.
  cpSync(DSBOT_SRC, join(hostDir, 'ds-bot'), { recursive: true, filter: (p) => !/(^|\/)(node_modules|\.git)(\/|$)/.test(p) })
  const patchDir = join(PKG, 'patches')
  const patches = existsSync(patchDir) ? readdirSync(patchDir).filter((f) => f.endsWith('.patch')).sort() : []
  for (const p of patches) { execFileSync('patch', ['-p1', '-d', join(hostDir, 'ds-bot'), '-i', join(patchDir, p)], { stdio: 'pipe' }); console.log('applied patch', p) }
  // 2. our package, built and packed (so peers resolve from the host's node_modules like a real install).
  const tsc = join(PKG, '..', 'node_modules', '.bin', 'tsc')
  execFileSync(tsc, ['-p', join(PKG, 'tsconfig.build.json')], { stdio: 'inherit' })
  const tgz = execFileSync('npm', ['pack', PKG, '--pack-destination', root, '--silent'], { encoding: 'utf8' }).trim().split('\n').pop()
  // 3. host package.json (pinned versions) and install.
  const manifest = readFileSync(join(HERE, 'host-package.json'), 'utf8').replace('__ANYWHERE_AGENTS__', `file:../${tgz}`).replace('__DS_BOT__', 'file:./ds-bot')
  writeFileSync(join(hostDir, 'package.json'), manifest)
  cpSync(join(HERE, 'host-main.mjs'), join(hostDir, 'host-main.mjs'))
  const prepared = process.env.DEMO_DIR
  if (prepared !== undefined && existsSync(join(prepared, 'host', 'node_modules'))) execFileSync('cp', ['-Rc', join(prepared, 'host', 'node_modules'), join(hostDir, 'node_modules')])
  execFileSync('npm', ['install', '--no-audit', '--no-fund', '--prefer-offline', '--loglevel=error'], { cwd: hostDir, stdio: 'inherit' })

  // 4. mock model (ds-bot's own dev/mock-llm.mjs, unmodified).
  const mockPort = 18000 + Math.floor(Math.random() * 1000)
  const mockLog = join(root, 'mock.jsonl')
  mock = spawn(process.execPath, [join(hostDir, 'ds-bot', 'dev', 'mock-llm.mjs')], { env: { ...process.env, MOCK_PORT: String(mockPort), MOCK_LOG: mockLog, MOCK_LOG_CHARS: '6000', MOCK_DELAY_MS: '100' }, stdio: 'ignore' })
  hub = await startFakeHub()
  hub.setBoard('BOARD-MARKER-1 se_cc1 Mac Claude Code running 12m')
  await sleep(600)

  // 5. boot dsh + ds-bot + anywhere-bridge.
  child = fork(join(hostDir, 'host-main.mjs'), [], {
    cwd: hostDir, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], execArgv: ['--expose-internals'],
    env: { PATH: process.env.PATH, HOME: osHome, DSH_HOME: dshHome, DEEPSEEK_BASE_URL: `http://127.0.0.1:${mockPort}/v1`, DEEPSEEK_API_KEY: 'mock-key',
      ANYWHERE_HUB_URL: hub.url, ANYWHERE_AGENT_TOKEN: hub.token },
  })

  child.stdout.on('data', (d) => { log += d }); child.stderr.on('data', (d) => { log += d })
  const dump = () => console.log(redact(log.slice(-3000)))
  const ready = await new Promise((res, rej) => {
    child.on('message', (m) => { if (m?.type === 'ready') res(m); else if (m?.type === 'fatal') rej(new Error(m.message + '\n' + redact(log.slice(-3000)))) })
    child.once('exit', (c) => rej(new Error('host exit ' + c + '\n' + redact(log.slice(-3000)))))
    setTimeout(() => rej(new Error('boot timeout\n' + redact(log.slice(-3000)))), 180000)
  })
  const base = new URL(ready.url).origin
  const auth = await fetch(ready.url, { redirect: 'manual' })
  const cookie = auth.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
  const api = async (endpoint, payload = {}) => {
    const res = await fetch(base + '/api/bot', { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ endpoint, payload }) })
    return res.json()
  }
  check('host booted headless', auth.status === 303 && cookie !== '', `status ${auth.status}`)

  const state = (await api('state')).value
  const chief = Object.values(state.bots).find((b) => b.name === 'Chief')
  const sessionId = chief.sessionId ?? chief.id
  check('Chief exists in ds-bot state', chief !== undefined, `id ${String(chief.id).slice(0, 14)}...`)
  const lastModelInputs = () => (existsSync(mockLog) ? readFileSync(mockLog, 'utf8') : '').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
  const ask = async (text, waitFor, ms = 20000) => {
    const before = lastModelInputs().length
    await api('send', { sessionId, text })
    const t0 = Date.now()
    while (Date.now() - t0 < ms) {
      await sleep(250)
      const fresh = lastModelInputs().slice(before)
      if (fresh.some((e) => waitFor(e))) { await sleep(400); break }
    }
    return lastModelInputs().slice(before)
  }
  // (a) tools visible to the Chief, under the dsh MCP prefix.
  let entries, report = ''
  for (let i = 0; i < 12 && !report.includes('mcp__anywhere__agent_list'); i++) {
    await sleep(1000)
    entries = await ask('查能力 anywhere', (e) => JSON.stringify(e.out ?? '').includes('能力'))
    report = entries.map((e) => JSON.stringify(e.out ?? '')).join(' ')
  }
  // The mock log clips text blocks at 200 chars, so the sorted list is checked in two lookups.
  const names = ['agent_list', 'agent_digest', 'agent_send', 'agent_ask']
  const taskEntries = await ask('查能力 task_', (e) => JSON.stringify(e.out ?? '').includes('能力'))
  report += ' ' + taskEntries.map((e) => JSON.stringify(e.out ?? '')).join(' ')
  names.push('task_board')
  const missing = names.filter((n) => !report.includes(`mcp__anywhere__${n}`))
  check('Chief sees hub MCP tools as mcp__anywhere__<tool>', missing.length === 0, missing.length ? `missing ${missing.join(',')}; saw ${(report.match(/mcp__anywhere__\w+/g) ?? []).join(',')}` : `${(report.match(/mcp__anywhere__\w+/g) ?? []).length} tools`)
  // (b) Chief calls agent_list through the mock model.
  entries = await ask('调用 mcp__anywhere__agent_list {}', (e) => e.last?.includes('se_fake1') || e.last?.includes('Fake Claude Code'))
  check('Chief called agent_list; hub saw tools/call with the agent token', hub.seen.toolCalls.some((c) => c.name === 'agent_list') && hub.seen.auth.some((a) => a.path === '/api/v1/mcp' && a.ok), JSON.stringify(hub.seen.toolCalls))
  // The mock log keeps only text blocks, so "the result reached the model" = a follow-up request after the call.
  check('tool result went back to the model (follow-up request after the call)', (() => { const call = entries.find((e) => (e.out ?? []).some((o) => o.name === 'mcp__anywhere__agent_list')); return call !== undefined && entries.some((e) => e.messages > call.messages) })(), `${entries.map((e) => e.messages).join(',')} messages`)
  // (c) per-turn board.
  hub.setBoard('BOARD-MARKER-2 se_cc1 Mac Claude Code idle')
  entries = await ask('你好', (e) => true)
  const withBoard = entries.filter((e) => (e.last ?? '').includes('BOARD-MARKER-2'))
  check('changed board injected into the next request (BOARD-MARKER-2)', withBoard.length >= 1, `${withBoard.length} request(s)`)
  entries = await ask('再问一句', (e) => true)
  check('unchanged board is not injected again', !entries.some((e) => (e.last ?? '').includes('BOARD-MARKER-2')), '')
  // (d) hub unreachable.
  hub.failBoard(true)
  entries = await ask('hub 断了吗', (e) => true)
  check('hub unreachable -> one-line notice, turn still answered', entries.some((e) => (e.last ?? '').includes('Anywhere hub unreachable')) && entries.some((e) => (e.out ?? []).length > 0), '')
  hub.failBoard(false)
  // (e) wake-up from an SSE event.
  const before = lastModelInputs().length
  hub.push({ id: 'ev-1', data: { kind: 'turn_done', sessionId: 'se_cc1', summary: 'run.py finished, B group +2.1', details: { receipt: true, replyTo: 'chief', recipientSessionId: 'demo-platform-chief', requestId: 'demo-dispatch-1' } } })
  for (let i = 0; i < 60 && !lastModelInputs().slice(before).some((e) => (e.last ?? '').includes('[Anywhere hub event]')); i++) await sleep(250)
  const wake = lastModelInputs().slice(before).find((e) => (e.last ?? '').includes('[Anywhere hub event]'))
  check('explicit dispatch receipt woke the Chief with its summary', wake !== undefined && wake.last.includes('run.py finished'), '')
  hub.dropEvents()
  for (let i = 0; i < 40 && hub.seen.eventConnects.length < 2; i++) await sleep(250)
  check('SSE reconnects after the stream is dropped', hub.seen.eventConnects.length >= 2, `${hub.seen.eventConnects.length} connects`)
  // read-only check on state.json (bridge never writes it).
  check('no secret in host log', !log.includes(hub.token))
} catch (error) {
  console.log(redact(typeof log === 'string' ? log.slice(-2500) : ''))
  check('demo run', false, redact(error instanceof Error ? error.stack ?? error.message : error))
} finally {
  await cleanup()
}
const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
process.exit(failed.length === 0 ? 0 : 1)
