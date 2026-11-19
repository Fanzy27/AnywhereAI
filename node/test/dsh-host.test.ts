/**
 * DSH host test. Needs the spike install (pinned DSH 0.2.2-rc.1 + ds-bot) — set AA_DSH_SPIKE to its directory
 * (contains src/host.mjs, ds-bot/dev/mock-llm.mjs, node24/). Skipped otherwise. Uses ONLY a temp data dir and the mock model.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DshHost } from '../src/dsh/host.ts'
import { waitFor } from './helpers/fake-hub.ts'

const SPIKE = process.env.AA_DSH_SPIKE
const skip = SPIKE === undefined || !existsSync(join(SPIKE, 'src', 'host.mjs')) ? 'AA_DSH_SPIKE not set (pinned DSH install needed)' : false

const freePort = (): Promise<number> => new Promise((res) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => { res(p) }) }) })
/** path -> mtime for every file under dir except node_modules (to prove nothing is written into the install dir). */
function snapshot(dir: string, out = new Map<string, number>()): Map<string, number> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules') continue
    const p = join(dir, e.name)
    if (e.isDirectory()) snapshot(p, out); else out.set(p, statSync(p).mtimeMs)
  }
  return out
}

test('dsh host: lazy start, cookie exchange, API + feed, isolation, clean shutdown (mock model, temp dir)', { skip, timeout: 240_000 }, async () => {
  const spike = SPIKE!
  const node24 = join(spike, 'node24', 'node_modules', 'node', 'bin', 'node')
  const exe = existsSync(node24) ? node24 : process.execPath
  const data = realpathSync(mkdtempSync(join(tmpdir(), 'aa-dsh-')))
  const ws = join(data, 'workspace')
  const mockPort = await freePort()
  const mock = spawn(exe, [join(spike, 'ds-bot', 'dev', 'mock-llm.mjs'), join(data, 'mock-home')], { cwd: join(spike, 'ds-bot'), env: { PATH: process.env.PATH ?? '', MOCK_PORT: String(mockPort), MOCK_LOG: join(data, 'mock.jsonl') }, stdio: 'ignore' })
  const before = { install: snapshot(spike), old: existsSync(join(spike, 'home')) ? snapshot(join(spike, 'home')) : new Map() }
  const host = new DshHost({
    hostEntry: join(spike, 'src', 'host.mjs'), installDir: spike, nodeExecutable: exe, dataDir: data, workspaceDir: ws, isolateHome: true,
    env: { DEEPSEEK_BASE_URL: `http://127.0.0.1:${String(mockPort)}/v1`, DEEPSEEK_API_KEY: 'mock-key' },
  })
  try {
    await waitFor(() => { try { return mock.pid !== undefined } catch { return false } }, 2000)
    await new Promise((r) => setTimeout(r, 800))
    // env isolation: every path variable points into the data dir
    const env = host.buildEnv()
    for (const k of ['DSH_HOME', 'DS_BOT_HOME', 'DS_BOT_SHELL_DATA', 'DS_BOT_RUNTIME_DIR', 'DS_BOT_COMPUTER_HELPER_HOME', 'HOME']) assert.ok(env[k]!.startsWith(data), `${k} inside data dir`)
    assert.equal(env.DS_BOT_WORKSPACE, ws)
    assert.equal(host.state(), 'stopped', 'lazy: nothing started yet')
    await host.start(); await host.start()
    assert.equal(host.state(), 'ready')
    assert.deepEqual(await host.health(), { ok: true, state: 'ready' })
    const hello = (await host.api('hello', { api: [1] })) as { api?: unknown; plugin?: unknown }
    assert.equal(hello.api, 1)
    await assert.rejects(host.api('folder-pick'), /native-dialog only/)
    const feed: string[] = []
    host.onFeed((e) => feed.push(e.event)); host.startFeed()
    await waitFor(() => feed.includes('hello'), 10_000, 'feed hello')
    const st = (await host.api('state')) as { bots?: Record<string, { id: string; sessionId?: string }> }
    const bot = Object.values(st.bots ?? {})[0]
    assert.ok(bot, 'a Main Bot exists')
    await host.api('send', { sessionId: bot!.sessionId ?? bot!.id, text: 'hello from node test' })
    await waitFor(() => feed.includes('stream'), 20_000, 'stream events')
    await waitFor(() => feed.filter((e) => e === 'message').length >= 2, 20_000, 'messages')
    // the writes landed inside the data dir
    assert.ok(existsSync(join(data, 'dsh')) && readdirSync(join(data, 'dsh')).length > 0, 'DSH_HOME populated inside the data dir')
    await host.stop()
    assert.equal(host.state(), 'stopped')
    // nothing written outside: the spike's own old home + install dir (minus node_modules) are untouched
    const after = { install: snapshot(spike), old: existsSync(join(spike, 'home')) ? snapshot(join(spike, 'home')) : new Map() }
    const changed = (a: Map<string, number>, b: Map<string, number>) => [...b].filter(([p, m]) => a.get(p) !== m).map(([p]) => p)
    assert.deepEqual(changed(before.install, after.install).filter((p) => !p.startsWith(join(spike, 'home'))), [], 'install dir unchanged')
    assert.deepEqual(changed(before.old, after.old), [], 'previous spike home untouched')
  } finally { await host.stop().catch(() => undefined); mock.kill('SIGKILL') }
})

test('dsh host: start failure surfaces a redacted error and leaves state failed', async () => {
  const data = realpathSync(mkdtempSync(join(tmpdir(), 'aa-dsh-bad-')))
  const bad = join(data, 'host.mjs')
  const { writeFileSync } = await import('node:fs')
  writeFileSync(bad, "process.send({type:'fatal',message:'boom http://127.0.0.1:1/?token=SECRET123'}); setTimeout(()=>process.exit(1),50)")
  const host = new DshHost({ hostEntry: bad, installDir: data, nodeExecutable: process.execPath, dataDir: data, workspaceDir: join(data, 'w'), startTimeoutMs: 5000 })
  await assert.rejects(host.start(), (e: Error) => /boom/.test(e.message) && !/SECRET123/.test(e.message))
  assert.equal(host.state(), 'failed')
  await host.stop()
})
