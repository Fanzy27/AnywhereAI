import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error plain ESM runtime launcher intentionally has no TS declaration
import { HostChannel } from '../runtime/channel.mjs'

test('real IPC child: response works, send timeout is unknown, shutdown leaves no process', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-chief-channel-'))
  const c = spawn(process.execPath, ['-e', `process.send({type:'ready',chiefId:'chief'}); process.on('message', m => {if(m.type==='shutdown') process.exit(0); if(m.method==='state') process.send({type:'response',id:m.id,value:{ok:true}})})`], { cwd: root, env: { PATH: process.env.PATH, HOME: root, DSH_HOME: root }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  const channel = new HostChannel(c, { callTimeoutMs: 20 })
  try {
    await channel.ready
    assert.deepEqual(await channel.request('state'), { ok: true })
    await assert.rejects(channel.request('send', { text: 'work' }), { code: 'E_OUTCOME_UNKNOWN' })
    assert.equal(channel.pending.size, 0)
    await channel.dispose(1000, 1000)
    assert.notEqual(c.exitCode, null)
    assert.throws(() => process.kill(c.pid!, 0), { code: 'ESRCH' })
  } finally { if(c.exitCode === null) c.kill('SIGKILL'); rmSync(root, { recursive: true, force: true }) }
})
test('boot hang times out; host killed and channel disposal does not retain its timer', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-chief-hung-'))
  const c = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { cwd: root, env: { PATH: process.env.PATH, HOME: root }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  const channel = new HostChannel(c, { bootTimeoutMs: 40 })
  try {
    await assert.rejects(channel.ready, /E_CHIEF_BOOT_TIMEOUT/)
    await channel.dispose(100, 100)
    assert.throws(() => process.kill(c.pid!, 0), { code: 'ESRCH' })
  } finally { if(c.exitCode === null) c.kill('SIGKILL'); rmSync(root, { recursive: true, force: true }) }
})
test('mutation interrupted by child crash is outcome unknown, without raw error bodies', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-chief-crashed-'))
  const c = spawn(process.execPath, ['-e', `process.send({type:'ready'});process.on('message',()=>process.exit(3))`], { cwd: root, env: { PATH: process.env.PATH, HOME: root }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  const channel = new HostChannel(c)
  try { await channel.ready; await assert.rejects(channel.request('send', { text: 'work' }), { code: 'E_OUTCOME_UNKNOWN' }); assert.equal(channel.pending.size, 0) }
  finally { await channel.dispose(); rmSync(root, { recursive: true, force: true }) }
})
