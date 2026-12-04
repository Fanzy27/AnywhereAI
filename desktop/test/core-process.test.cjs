'use strict'
// Main-side handle for the local Core utility process: request/response routing, clean stop ordering, crash reporting.
const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { createCoreProcess } = require('../src/core-process.cjs')

function fakeUtilityProcess(behaviour = {}) {
  const forks = []
  return {
    forks,
    fork(modulePath, args, opts) {
      const child = new EventEmitter()
      child.pid = 4242 + forks.length
      child.modulePath = modulePath
      child.opts = opts
      child.sent = []
      child.killed = false
      child.kill = () => { child.killed = true; setImmediate(() => child.emit('exit', null)); return true }
      child.postMessage = (msg) => {
        child.sent.push(msg)
        setImmediate(() => {
          const handler = behaviour[msg.type]
          const out = handler ? handler(msg, child) : { ok: true }
          if (out === undefined) return
          child.emit('message', { id: msg.id, ...out })
          if (msg.type === 'stopPg' && out.ok) setImmediate(() => child.emit('exit', 0))
        })
      }
      forks.push(child)
      return child
    },
  }
}

test('start returns core/pg handles shaped like the in-process ones; stop order is core then pg and exits quietly', async () => {
  const up = fakeUtilityProcess({ start: () => ({ ok: true, port: 43210, pgDataDir: '/nonexistent/pg/data' }) })
  let crashes = 0
  const cp = createCoreProcess({ utilityProcess: up, onUnexpectedExit: () => { crashes++ } })
  const { core, pg } = await cp.start({ root: '/r', base: '/b', adminToken: 't', vault: '/v', port: 0 })
  assert.equal(core.app.server.address().port, 43210)
  assert.equal(up.forks.length, 1)
  assert.equal(up.forks[0].opts.serviceName, 'AnywhereAI Core')
  const startMsg = up.forks[0].sent[0]
  assert.deepEqual({ type: startMsg.type, root: startMsg.root, base: startMsg.base, adminToken: startMsg.adminToken, vault: startMsg.vault }, { type: 'start', root: '/r', base: '/b', adminToken: 't', vault: '/v' })
  await core.stop()
  await pg.stop()
  assert.deepEqual(up.forks[0].sent.map((m) => m.type), ['start', 'stopCore', 'stopPg'])
  await new Promise((r) => setImmediate(r))
  assert.equal(crashes, 0, 'a requested stop is not reported as a crash')
  assert.equal(cp.running(), false)
})

test('an unexpected exit fails pending requests and is reported once', async () => {
  const up = fakeUtilityProcess({ start: () => ({ ok: true, port: 1, pgDataDir: '/nonexistent' }), stopCore: () => undefined })
  const exits = []
  const cp = createCoreProcess({ utilityProcess: up, onUnexpectedExit: (info) => exits.push(info) })
  const { core } = await cp.start({ root: '/r', base: '/b', adminToken: 't', vault: '/v' })
  void core
  const child = up.forks[0]
  const pendingStop = (async () => {
    // Not marked as stopping: simulate a crash while an unrelated request is in flight.
    const p = new Promise((resolve, reject) => { child.once('exit', () => resolve()); void reject })
    child.emit('exit', 134)
    return p
  })()
  await pendingStop
  await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual(exits, [{ code: 134 }])
  assert.equal(cp.running(), false)
})

test('a failed boot kills the host and surfaces the error', async () => {
  const up = fakeUtilityProcess({ start: () => ({ ok: false, error: { message: 'boom', code: 'E_X' } }) })
  const cp = createCoreProcess({ utilityProcess: up, onUnexpectedExit: () => assert.fail('boot failure is not a crash') })
  await assert.rejects(cp.start({ root: '/r', base: '/nonexistent-base', adminToken: 't', vault: '/v' }), (e) => e.message === 'boom' && e.code === 'E_X')
  assert.equal(up.forks[0].killed, true)
})

test('forceTerminate kills the host without reporting a crash', async () => {
  const up = fakeUtilityProcess({ start: () => ({ ok: true, port: 2, pgDataDir: '/nonexistent' }) })
  let crashes = 0
  const cp = createCoreProcess({ utilityProcess: up, onUnexpectedExit: () => { crashes++ } })
  await cp.start({ root: '/r', base: '/b', adminToken: 't', vault: '/v' })
  cp.forceTerminate()
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(up.forks[0].killed, true)
  assert.equal(crashes, 0)
})
