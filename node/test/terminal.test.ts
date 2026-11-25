import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { TerminalRegistry } from '../src/terminal.ts'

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
    const command = `printf '\\033[32mREAL_PTY\\033[0m\\n'; pwd; stty size; printf '%s\\n' "$API_KEY"; printf 'only-once\\n' >> count.txt\r`
    registry.input({ ...target, inputId: 'input_1', data: command }); registry.input({ ...target, inputId: 'input_1', data: command })
    assert.throws(() => registry.input({ ...target, inputId: 'input_1', data: 'different bytes' }), (e: unknown) => (e as { code: string }).code === 'E_CONFLICT')
    await until(() => collect().includes('33 90'), 'PTY output')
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
