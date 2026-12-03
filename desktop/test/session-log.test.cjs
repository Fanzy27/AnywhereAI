'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createSessionLog, registerSessionLogIpc } = require('../src/session-log.cjs')

test('session-log compaction sorts by durable seq rather than append order so backfilled older seqs never evict newer events', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-sesslog-'))
  try {
    const log = createSessionLog(dir)
    const mk = (seq) => ({ sessionId: 'ses_1', seq, kind: 'text_delta', text: 'x'.repeat(450), receivedAt: 1000 + seq })

    // Append newer events 10001..22000 first (in 3 batches <= 5000)
    for (let start = 10001; start <= 22000; start += 4000) {
      const batch = []
      for (let s = start; s < Math.min(start + 4000, 22001); s++) batch.push(mk(s))
      log.append('hub1', 'ses_1', batch)
    }
    // Now backfill older events 1..10000 AFTER newer events (triggers >8MB & >20000 lines compaction)
    for (let start = 1; start <= 10000; start += 4000) {
      const batch = []
      for (let s = start; s < Math.min(start + 4000, 10001); s++) batch.push(mk(s))
      log.append('hub1', 'ses_1', batch)
    }

    const read = log.read('hub1', 'ses_1')
    assert.equal(read.length, 20000)
    assert.equal(read[0].seq, 2001, 'oldest 2000 seqs evicted, NOT the newer seqs')
    assert.equal(read[read.length - 1].seq, 22000, 'newest seq 22000 must survive compaction')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('session-log async API & IPC handlers serialize concurrent operations without blocking main loop', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-sesslog-async-'))
  try {
    const handlers = new Map()
    const ipcMain = { handle: (ch, fn) => handlers.set(ch, fn) }
    const app = { getPath: () => dir }
    const origHome = process.env.AA_HOME
    process.env.AA_HOME = dir
    try {
      registerSessionLogIpc({ app, ipcMain, trusted: () => {} })
    } finally {
      if (origHome === undefined) delete process.env.AA_HOME
      else process.env.AA_HOME = origHome
    }

    const invoke = (ch, arg) => handlers.get(ch)({}, arg)
    const mk = (seq) => ({ sessionId: 'ses_a', seq, kind: 'text_delta', text: `m${seq}`, receivedAt: 1000 + seq })

    // Fire overlapping async appends and setMeta calls on the same session: queue must preserve order cleanly.
    const [r1, r2, r3, m1] = await Promise.all([
      invoke('aa:sessionlog:append', { space: 'hub1', id: 'ses_a', events: [mk(1), mk(2)] }),
      invoke('aa:sessionlog:append', { space: 'hub1', id: 'ses_a', events: [mk(3), mk(4)] }),
      invoke('aa:sessionlog:append', { space: 'hub1', id: 'ses_a', events: [mk(2), mk(5)] }),
      invoke('aa:sessionlog:setmeta', { space: 'hub1', id: 'ses_a', meta: { lastSeq: 5, hasMoreBefore: true, beforeSeq: 1 } }),
    ])
    assert.equal(r1.ok, true)
    assert.equal(r2.ok, true)
    assert.equal(r3.ok, true)
    assert.equal(m1.ok, true)

    const readRes = await invoke('aa:sessionlog:read', { space: 'hub1', id: 'ses_a' })
    assert.equal(readRes.ok, true)
    assert.deepEqual(readRes.value.map((e) => e.seq), [1, 2, 3, 4, 5])

    const metaRes = await invoke('aa:sessionlog:meta', { space: 'hub1', id: 'ses_a' })
    assert.equal(metaRes.ok, true)
    assert.equal(metaRes.value.lastSeq, 5)
    assert.equal(metaRes.value.hasMoreBefore, true)

    const dropRes = await invoke('aa:sessionlog:drop', { space: 'hub1', id: 'ses_a' })
    assert.equal(dropRes.ok, true)
    const afterDrop = await invoke('aa:sessionlog:read', { space: 'hub1', id: 'ses_a' })
    assert.deepEqual(afterDrop.value, [])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('session-log read/readAsync self-heals overlapping coalescedFromSeq records and prefers complete raw DB upgrades', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-sesslog-coalesce-'))
  try {
    const log = createSessionLog(dir)
    const mk = (seq, text, extra = {}) => ({ sessionId: 'ses_c', seq, kind: 'text_delta', text, receivedAt: 1000 + seq, ...extra })

    // Simulate previously corrupted JSONL: coalesced [2..4] followed by partial raw [2, 3]
    log.append('hub1', 'ses_c', [
      mk(1, '你好'),
      mk(4, '，我在。', { coalescedFromSeq: 2 }),
      mk(2, '，'),
      mk(3, '我在'),
    ])
    const healed = await log.readAsync('hub1', 'ses_c')
    assert.equal(healed.map((e) => e.text).join(''), '你好，我在。', 'overlapping partial raw [2,3] must not duplicate coalesced [2..4]')
    assert.deepEqual(healed.map((e) => e.seq), [1, 4])

    // Once authoritative raw seq 4 is appended too, raw [2, 3, 4] supersede the coalesced frame cleanly
    await log.appendAsync('hub1', 'ses_c', [mk(4, '。')])
    const upgraded = log.read('hub1', 'ses_c')
    assert.equal(upgraded.map((e) => e.text).join(''), '你好，我在。')
    assert.deepEqual(upgraded.map((e) => e.seq), [1, 2, 3, 4])
    assert.equal(upgraded.some((e) => e.coalescedFromSeq !== undefined), false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
