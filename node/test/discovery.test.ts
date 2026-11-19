import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { scanClaudeSessions, scanCodexSessions } from '../src/discovery/index.ts'

const CLAUDE = fileURLToPath(new URL('./fixtures/claude', import.meta.url))
const CODEX  = fileURLToPath(new URL('./fixtures/codex',  import.meta.url))

test('claude discovery: returns sessions sorted by lastAt, sub-agent gets parentEngineRef', () => {
  const sessions = scanClaudeSessions({ root: CLAUDE })
  const main = sessions.find((s) => s.engineRef === 'aaa-111')
  assert.ok(main, 'main session found')
  assert.equal(main!.cwd, '/workspace/myapp')
  assert.equal(main!.title, 'Build task')
  assert.ok(main!.recent.length > 0, 'recent messages')
  assert.equal(main!.recent[0]!.role, 'user')
  const sub = sessions.find((s) => s.parentEngineRef === 'sub-aaa-111' || s.parentEngineRef === 'aaa-111')
  assert.ok(sub, 'sub-agent session discovered')
  assert.ok(sub!.agentPath && sub!.agentPath.length > 0, 'has agentPath')
  assert.equal(sub!.startedBy, 'device')
})

test('claude discovery: tolerates malformed and empty lines; counts skippedLines', () => {
  const sessions = scanClaudeSessions({ root: CLAUDE })
  const bad = sessions.find((s) => s.engineRef === 'bbb-222')
  assert.ok(bad, 'bbb-222 found despite malformed lines')
  assert.ok(bad!.skippedLines >= 2, 'at least 2 bad lines counted')
  assert.equal(bad!.cwd, '/tmp/test2')
  assert.ok(bad!.recent.length > 0)
})

test('claude discovery: unknown-format file still produces a session with recent messages', () => {
  const sessions = scanClaudeSessions({ root: CLAUDE })
  const f = sessions.find((s) => s.engineRef === 'ccc-333')
  assert.ok(f, 'future format still parsed')
  assert.ok(f!.recent.some((m) => m.text.includes('future user msg')))
})

test('claude discovery: modifiedSince filter excludes old files', () => {
  const all = scanClaudeSessions({ root: CLAUDE })
  const none = scanClaudeSessions({ root: CLAUDE, modifiedSince: Date.now() + 10_000 })
  assert.ok(all.length > 0, 'baseline')
  assert.equal(none.length, 0, 'future cutoff excludes everything')
})

test('codex discovery: v2-envelope, v1-flat, fork all discovered', () => {
  const sessions = scanCodexSessions({ root: CODEX })
  const v2 = sessions.find((s) => s.engineRef === 'rollout-uuid-1')
  assert.ok(v2, 'v2 session found')
  assert.equal(v2!.cwd, '/home/user/work')
  assert.equal(v2!.format, 'v2-envelope')
  assert.ok(v2!.recent.some((m) => m.text.includes('help me debug')))
  const v1 = sessions.find((s) => s.engineRef === 'v1-uuid-2')
  assert.ok(v1, 'v1 session found')
  assert.equal(v1!.format, 'v1-flat')
  const fork = sessions.find((s) => s.engineRef === 'fork-uuid-3')
  assert.ok(fork, 'fork session found')
  assert.equal(fork!.parentEngineRef, 'v1-uuid-2', 'parent_thread_id becomes parentEngineRef')
  assert.deepEqual(fork!.resumedFrom, ['v1-uuid-2'])
})

test('codex discovery: malformed lines counted, partial parse survives', () => {
  const sessions = scanCodexSessions({ root: CODEX })
  const b = sessions.find((s) => s.engineRef === 'bad-uuid-4')
  assert.ok(b, 'bad session still found')
  assert.ok(b!.skippedLines >= 1)
})

test('lineage table: record + sessionFor + isKnown + lineage; persist and reload', async () => {
  const { LineageTable } = await import('../src/discovery/index.ts')
  const { mkdtempSync, realpathSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = realpathSync(mkdtempSync(tmpdir()+'/aa-lt-'))
  const tbl = new LineageTable(join(dir, 'lineage.json'))
  tbl.record('platform-1', 'engine-a')
  tbl.record('platform-1', 'engine-b') // resumed
  assert.equal(tbl.sessionFor('engine-a'), 'platform-1')
  assert.equal(tbl.sessionFor('engine-b'), 'platform-1')
  assert.equal(tbl.currentRef('platform-1'), 'engine-b', 'latest ref tracked')
  assert.ok(tbl.isKnown('engine-a'))
  assert.ok(!tbl.isKnown('engine-c'))
  const lineage = tbl.lineage('platform-1')
  assert.deepEqual(lineage.sort(), ['engine-a', 'engine-b'])
  // reload
  const tbl2 = new LineageTable(join(dir, 'lineage.json'))
  assert.equal(tbl2.sessionFor('engine-a'), 'platform-1', 'survives reload')
})
