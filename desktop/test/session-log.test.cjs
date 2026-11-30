'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createSessionLog } = require('../src/session-log.cjs')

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
