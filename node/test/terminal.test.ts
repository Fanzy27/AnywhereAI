import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { TerminalRegistry } from '../src/terminal.ts'
import { buildRemoteTerminalCommand } from '../src/remote/ssh-transport.ts'

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
async function until(fn: () => boolean, label: string) { for (let i = 0; i < 100; i++) { if (fn()) return; await wait(20) } throw new Error('timeout: ' + label) }
const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }

test('real PTY: raw ANSI, cwd, dimensions, input replay, owner isolation, clean process exit', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-terminal-')))
  const registry = new TerminalRegistry({ homeDir: root, shell: '/bin/bash', env: { PATH: process.env.PATH, API_KEY: 'sentinel-do-not-leak' } })
  const target = { terminalId: 'term_test', sessionId: 'session_test', ownerId: 'owner_test' }
  let shellPid = 0
  try {
    const opened = registry.open({ ...target, cwd: root, cols: 90, rows: 33 }); shellPid = opened.pid
    assert.equal(opened.cwd, root); assert.ok(alive(shellPid))
    let cursor = 0, output = ''
    const collect = () => { const result = registry.read({ ...target, after: cursor }); for (const chunk of result.chunks) { assert.ok(chunk.seq > cursor); output += chunk.data; cursor = chunk.seq } return output }
    const command = `printf '\\033[32mREAL_PTY\\033[0m\\n'; pwd; stty size; printf '%s\\n' "$API_KEY"; printf 'only-once\\n' >> count.txt; printf 'DONE_%s\\n' 'PTY_ONCE'\r`
    registry.input({ ...target, inputId: 'input_1', data: command }); registry.input({ ...target, inputId: 'input_1', data: command })
    assert.throws(() => registry.input({ ...target, inputId: 'input_1', data: 'different bytes' }), (e: unknown) => (e as { code: string }).code === 'E_CONFLICT')
    await until(() => collect().includes('33 90') && output.includes('DONE_PTY_ONCE') && existsSync(join(root, 'count.txt')), 'PTY output and count.txt flushed')
    assert.ok(output.includes('\u001b[32mREAL_PTY')); assert.ok(output.includes(root)); assert.ok(!output.includes('sentinel-do-not-leak'))
    const { readFileSync } = await import('node:fs'); assert.equal(readFileSync(join(root, 'count.txt'), 'utf8'), 'only-once\n')
    registry.resize({ ...target, cols: 100, rows: 40 }); registry.input({ ...target, inputId: 'input_2', data: 'stty size\r' })
    await until(() => collect().includes('40 100'), 'PTY resized')
    assert.throws(() => registry.read({ ...target, ownerId: 'other', after: 0 }), (e: unknown) => (e as { code: string }).code === 'E_FORBIDDEN')
    assert.throws(() => registry.input({ ...target, sessionId: 'foreign', inputId: 'input_3', data: 'x' }), (e: unknown) => (e as { code: string }).code === 'E_FORBIDDEN')
    registry.input({ ...target, inputId: 'input_4', data: 'sleep 120 & echo $! > child.pid\r' })
    await until(() => existsSync(join(root, 'child.pid')), 'child pid written')
    const child = Number(readFileSync(join(root, 'child.pid'), 'utf8').trim()); assert.ok(alive(child))
    await registry.close(target)
    await until(() => !alive(shellPid) && !alive(child), 'terminal and foreground/background processes cleaned')
    assert.deepEqual(await registry.close(target), { closed: true })
  } finally { await registry.closeAll(); rmSync(root, { recursive: true, force: true }) }
})

test('shell profile scripts are never executed; closeAll kills each active PTY', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-terminal-profile-')))
  writeFileSync(join(root, '.bashrc'), 'touch profile-was-run\n')
  const registry = new TerminalRegistry({ homeDir: root, shell: '/bin/bash' })
  try {
    const one = registry.open({ terminalId: 'term_1', sessionId: 's', ownerId: 'o', cwd: root, cols: 80, rows: 24 })
    const two = registry.open({ terminalId: 'term_2', sessionId: 's', ownerId: 'o', cwd: root, cols: 80, rows: 24 })
    await wait(60); assert.equal(existsSync(join(root, 'profile-was-run')), false)
    await registry.closeAll(); await until(() => !alive(one.pid) && !alive(two.pid), 'both PTYs closed')
  } finally { await registry.closeAll(); rmSync(root, { recursive: true, force: true }) }
})

test('real PTY enriches sparse GUI PATH so agent CLIs (agy/claude/codex) resume without command-not-found', async () => {
  if (process.platform === 'win32') return
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-terminal-path-')))
  const workDir = join(root, 'proj-a')
  const geminiBin = join(root, '.gemini', 'bin')
  const localBin = join(root, '.local', 'bin')
  mkdirSync(workDir, { recursive: true })
  mkdirSync(geminiBin, { recursive: true })
  mkdirSync(localBin, { recursive: true })
  const agyShim = join(geminiBin, 'agy')
  const codexShim = join(localBin, 'codex')
  writeFileSync(agyShim, '#!/bin/sh\nprintf "AGY_OK cwd=%s args=%s\\n" "$PWD" "$*"\n')
  writeFileSync(codexShim, '#!/bin/sh\nprintf "CODEX_OK cwd=%s args=%s\\n" "$PWD" "$*"\n')
  chmodSync(agyShim, 0o755)
  chmodSync(codexShim, 0o755)

  const shell = existsSync('/bin/zsh') ? '/bin/zsh' : '/bin/bash'
  const registry = new TerminalRegistry({ homeDir: root, shell, env: { PATH: '/usr/bin:/bin' } })
  const target = { terminalId: 'term_cli', sessionId: 'ses_cli', ownerId: 'owner_cli' }
  try {
    registry.open({ ...target, cwd: root, cols: 120, rows: 24 })
    let cursor = 0, output = ''
    const collect = () => {
      const result = registry.read({ ...target, after: cursor })
      for (const chunk of result.chunks) { output += chunk.data; cursor = chunk.seq }
      return output
    }
    registry.input({ ...target, inputId: 'in_agy', data: `cd '${workDir}' && agy --conversation 'conv-abc-123'\r` })
    await until(() => collect().includes(`AGY_OK cwd=${workDir} args=--conversation conv-abc-123`), 'agy resume output')
    registry.input({ ...target, inputId: 'in_codex', data: `cd '${workDir}' && codex resume 'thr-xyz-789'\r` })
    await until(() => collect().includes(`CODEX_OK cwd=${workDir} args=resume thr-xyz-789`), 'codex resume output')
    assert.ok(!output.includes('command not found'), 'must never emit command not found')
  } finally {
    await registry.closeAll()
    rmSync(root, { recursive: true, force: true })
  }
})

test('buildRemoteTerminalCommand preserves remote agent bin dirs and learned PATH before login shell exec', () => {
  const cmd = buildRemoteTerminalCommand("/srv/my's repo", ['/custom/bin'])
  assert.ok(cmd.includes('$HOME/.gemini/bin'), 'includes ~/.gemini/bin for remote agy')
  assert.ok(cmd.includes('$HOME/.local/bin'), 'includes ~/.local/bin for remote claude/codex')
  assert.ok(cmd.includes(`'/custom/bin'`), 'includes learned remote dirs')
  assert.ok(cmd.includes(`cd '/srv/my'\\''s repo' && exec "\${SHELL:-/bin/sh}" -l`))
})

test('TerminalRegistry coalesces unobserved burst output without mutating served chunks and drains cleanly without truncation', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-terminal-burst-')))
  const registry = new TerminalRegistry({ homeDir: root, shell: '/bin/bash' })
  const target = { terminalId: 'term_burst', sessionId: 'ses_burst', ownerId: 'owner_burst' }
  try {
    registry.open({ ...target, cwd: root, cols: 120, rows: 30 })
    // Emit 200 distinct lines rapidly before the reader drains so PTY fires many small onData events.
    registry.input({
      ...target,
      inputId: 'burst_1',
      data: `for i in $(seq 1 200); do printf 'LINE_%03d_PAYLOAD\\n' "$i"; done; echo BURST_DONE\r`,
    })
    await wait(250)
    let cursor = 0
    let output = ''
    let reads = 0
    let everTruncated = false
    await until(() => {
      const res = registry.read({ ...target, after: cursor })
      reads++
      if (res.truncated) everTruncated = true
      for (const c of res.chunks) {
        assert.ok(c.seq > cursor, 'chunk seq must strictly increase')
        cursor = c.seq
        output += c.data
      }
      return output.includes('BURST_DONE')
    }, 'burst output complete')
    assert.equal(everTruncated, false, 'coalesced burst must never truncate 200 lines')
    assert.ok(output.includes('LINE_001_PAYLOAD'))
    assert.ok(output.includes('LINE_200_PAYLOAD'))
    assert.ok(reads <= 4, `coalesced burst should drain in very few reads, got ${reads}`)
    // Verify served chunks remain immutable on subsequent output (seq advances cleanly).
    const prevCursor = cursor
    registry.input({ ...target, inputId: 'burst_2', data: `echo AFTER_SERVED\r` })
    await until(() => {
      const res = registry.read({ ...target, after: cursor })
      for (const c of res.chunks) {
        assert.ok(c.seq > prevCursor)
        cursor = c.seq
        output += c.data
      }
      return output.includes('AFTER_SERVED')
    }, 'post-served output')
  } finally {
    await registry.closeAll()
    rmSync(root, { recursive: true, force: true })
  }
})
