import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  spawnSupervisedProcess,
  parseSpawnFailureLine,
  ProviderOwnershipJournal,
  ProviderTimelineAssembler,
  TranscriptReadCache,
} from '../src/runtime/index.ts'
import { buildDirectSpawnOptions } from '../src/runtime/supervisor.ts'

test('spawnSupervisedProcess strips ELECTRON_RUN_AS_NODE, reports PGID, and reaps process tree on stop', async () => {
  const proc = spawnSupervisedProcess({
    command: process.execPath,
    args: ['-e', `
      const { spawn } = require('node:child_process');
      console.log('ELECTRON_MARKER=' + String(process.env.ELECTRON_RUN_AS_NODE));
      // Spawn a sleeper grandchild inside the same process group to verify tree reaping
      const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore' });
      console.log('GRANDCHILD_PID=' + String(gc.pid));
      setInterval(() => {}, 10000);
    `],
    cwd: tmpdir(),
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdinEndGraceMs: 200,
    sigtermGraceMs: 300,
  })

  const lines: string[] = []
  let grandchildPid = 0
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for child output')), 5000)
    proc.child.stdout?.setEncoding('utf8')
    proc.child.stdout?.on('data', (chunk: string) => {
      for (const l of chunk.split('\n')) {
        if (!l.trim()) continue
        lines.push(l.trim())
        if (l.startsWith('GRANDCHILD_PID=')) {
          grandchildPid = Number(l.slice('GRANDCHILD_PID='.length))
          clearTimeout(timer)
          resolve()
        }
      }
    })
  })

  assert.ok(lines.includes('ELECTRON_MARKER=undefined'), `expected ELECTRON_RUN_AS_NODE cleared, got ${lines.join(', ')}`)
  const pgid = await proc.pgid
  assert.ok(typeof pgid === 'number' && pgid > 1, `expected valid pgid, got ${String(pgid)}`)
  assert.ok(grandchildPid > 1)

  await proc.stop({ immediate: true })

  // Verify the entire group (including grandchild) is gone
  let alive = false
  try { process.kill(grandchildPid, 0); alive = true } catch { alive = false }
  assert.equal(alive, false, 'grandchild process must be reaped with the process group')
})

test('buildDirectSpawnOptions forwards windowsVerbatimArguments and preserves opt-in preserveEnv after stripping ELECTRON_RUN_AS_NODE', () => {
  const opts = buildDirectSpawnOptions({
    command: 'cmd.exe',
    args: ['/d', '/s', '/c', '""E:\\AI-Workspace\\DeepSeek Harness\\dsh.cmd" --profile acp"'],
    cwd: tmpdir(),
    env: { PATH: 'C:\\Windows', ELECTRON_RUN_AS_NODE: '1' },
    windowsVerbatimArguments: true,
  })
  assert.equal(opts.windowsVerbatimArguments, true)
  assert.equal(opts.env?.['ELECTRON_RUN_AS_NODE'], undefined)

  const preserved = buildDirectSpawnOptions({
    command: 'E:\\DeepSeek Harness\\DeepSeek Harness.exe',
    args: ['--expose-internals', 'dsh.mjs'],
    cwd: tmpdir(),
    env: { PATH: 'C:\\Windows', ELECTRON_RUN_AS_NODE: '1' },
    preserveEnv: { ELECTRON_RUN_AS_NODE: '1' },
  })
  assert.equal(preserved.env?.['ELECTRON_RUN_AS_NODE'], '1')
  assert.equal(preserved.windowsVerbatimArguments, undefined)
})

test('parseSpawnFailureLine extracts structured spawn failure metadata', () => {
  const line = '__AA_PROVIDER_SPAWN_FAILURE__:{"thrown":false,"code":"ENOENT","message":"spawn missing ENOENT"}'
  const parsed = parseSpawnFailureLine(line)
  assert.deepEqual(parsed, { thrown: false, code: 'ENOENT', message: 'spawn missing ENOENT' })
  assert.equal(parseSpawnFailureLine('ordinary stderr line'), null)
})

test('ProviderOwnershipJournal registers, removes cleanly, and sweeps orphaned records from dead boots', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-journal-'))
  try {
    const j1 = new ProviderOwnershipJournal(dir, 'boot-old')
    // Register a record with a dead ownerPid by writing an entry directly
    const h = j1.register({ pgid: 999998, agentId: 'claude', sessionId: 'ses_1' })
    assert.equal(h.record.bootId, 'boot-old')
    h.remove()

    // Write a simulated dead-owner record with a real short-lived detached group to verify sweeping
    const proc = spawnSupervisedProcess({
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 10000)'],
      cwd: tmpdir(),
      env: process.env,
    })
    const pgid = await proc.pgid
    assert.ok(pgid && pgid > 1)
    const journalPath = join(dir, 'provider-processes', 'dead-boot.json')
    writeFileSync(journalPath, JSON.stringify({
      version: 1,
      nonce: 'dead-boot',
      hostname: h.record.hostname,
      bootId: 'boot-crashed',
      ownerPid: 999999, // non-existent PID
      pgid,
      agentId: 'codex',
      createdAt: Date.now() - 10_000,
    }), { mode: 0o600 })

    const j2 = new ProviderOwnershipJournal(dir, 'boot-new')
    const res = await j2.recoverOrphans({ sigtermGraceMs: 300 })
    assert.equal(res.swept, 1)
    assert.equal(res.cleaned, 1)
    await proc.stop({ immediate: true })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ProviderTimelineAssembler manages turns, bounds oversized tool outputs, and settles pending requests on exit', () => {
  const asm = new ProviderTimelineAssembler({ sessionId: 'ses_asm', maxToolOutputBytes: 256 })
  const seen: Array<Record<string, unknown>> = []
  asm.onEvent((d) => seen.push(d as unknown as Record<string, unknown>))

  asm.apply({ type: 'turn.open' })
  asm.apply({ type: 'turn.open' }) // idempotent
  assert.equal(asm.state(), 'running')

  asm.apply({ type: 'tool.open', callId: 'c1', tool: 'mcp__gh__list', toolName: 'list', server: 'gh', input: { repo: 'orca' } })
  asm.apply({ type: 'tool.close', callId: 'c1', result: 'ok', output: 'X'.repeat(2000) })

  const endedTool = seen.find((e) => e['kind'] === 'tool_call_ended') as { content?: Array<{ text: string }> } | undefined
  assert.ok(endedTool?.content?.[0]?.text)
  assert.ok(Buffer.byteLength(endedTool.content[0].text, 'utf8') <= 256)
  assert.ok(endedTool.content[0].text.includes('truncated'))

  asm.apply({ type: 'request.open', requestId: 'rq1', requestKind: 'approval', requestType: 'approval', action: 'Bash' })
  assert.equal(asm.pendingRequestCount, 1)

  // Process crashes mid-turn: pending request is cancelled and turn_ended(runtime_exited) is emitted automatically
  asm.apply({ type: 'session.exited', code: 1, reason: 'boom' })
  assert.equal(asm.state(), 'closed')
  assert.equal(asm.pendingRequestCount, 0)
  assert.ok(seen.some((e) => e['kind'] === 'app_request_cancelled' && e['requestId'] === 'rq1'))
  assert.ok(seen.some((e) => e['kind'] === 'turn_ended'))
  assert.ok(seen.some((e) => e['kind'] === 'exited'))
})

test('TranscriptReadCache caches by (mtimeMs, size) and invalidates when file changes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-cache-'))
  try {
    const f = join(dir, 'sample.jsonl')
    writeFileSync(f, '{"a":1}\n')
    const cache = new TranscriptReadCache<number>(2)
    let calls = 0
    assert.equal(cache.getOrParse(f, () => ++calls), 1)
    assert.equal(cache.getOrParse(f, () => ++calls), 1) // hit
    writeFileSync(f, '{"a":1}\n{"a":2}\n')
    assert.equal(cache.getOrParse(f, () => ++calls), 2) // miss because size changed
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
