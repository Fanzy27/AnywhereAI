/**
 * Unit + integration tests for v4 C2 Enhanced TurnFold:
 *  - Nested subagent file writes (`agentPath.length > 0`) captured in `files` / `files_touched`
 *    while subagent text, tool counts, and `turn_ended` stay strictly out of root digest.
 *  - Top-10 most-read / key files (`filesReadHot`) captured from root + subagent read/view/grep calls
 *    and persisted into `session_digest_entry.files_touched.readHot` (redacted for private sessions).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { TurnFold, MAX_FILES_READ_HOT, type TurnEvent } from '../src/digest/capture.ts'
import { makeEnv, TestDevice, ev } from './helpers.ts'

const mkEv = (
  seq: number,
  kind: string,
  payload: Record<string, unknown> = {},
  agentPath: string[] = [],
): TurnEvent => ({ seq, kind, payload, agentPath, receivedAt: 1_700_000_000_000 + seq * 100 })

test('TurnFold captures nested subagent file writes in filesTouched without leaking subagent text, tools, or turn_ended', () => {
  const fold = new TurnFold()
  fold.feed(mkEv(1, 'user_message', { input: 'refactor router and handoff', origin: { kind: 'user' } }))
  fold.feed(mkEv(2, 'turn_started'))

  // Root edits one file
  fold.feed(mkEv(3, 'tool_call_started', { callId: 'c1', tool: 'Edit', toolKind: 'edit', locations: [{ path: '/repo/src/root.ts' }] }))
  fold.feed(mkEv(4, 'tool_call_ended', { callId: 'c1' }))

  // Subagent 1 edits via locations + diff + tool_call_input + doc_written, and emits text/turn_ended
  fold.feed(mkEv(5, 'turn_started', {}, ['sub1']))
  fold.feed(mkEv(6, 'text_delta', { text: 'SUBAGENT INTERNAL NARRATION', messageId: 'sm1' }, ['sub1']))
  fold.feed(mkEv(7, 'tool_call_started', { callId: 'c1', tool: 'write_file', toolKind: 'edit', locations: [{ path: '/repo/src/sub-a.ts' }] }, ['sub1']))
  fold.feed(mkEv(8, 'tool_call_input', { callId: 'c1', input: JSON.stringify({ file_path: '/repo/src/sub-b.ts' }) }, ['sub1']))
  fold.feed(mkEv(9, 'tool_call_ended', { callId: 'c1', diff: [{ path: '/repo/src/sub-diff.ts' }] }, ['sub1']))
  fold.feed(mkEv(10, 'doc_written', { path: 'projects/alpha/design' }, ['sub1', 'nested2']))
  fold.feed(mkEv(11, 'tool_call_started', {
    callId: 'c2',
    tool: 'apply_patch',
    input: '*** Begin Patch\n*** Update File: /repo/src/patched.ts\n@@\n-a\n+b\n*** End Patch',
  }, ['sub1']))
  fold.feed(mkEv(12, 'turn_ended', { outcome: { kind: 'completed' } }, ['sub1']))

  // Before root turn_ended, TurnFold must NOT think the root turn has ended!
  assert.equal(fold.result(), undefined)

  fold.feed(mkEv(13, 'text_delta', { text: 'Root final summary.', messageId: 'rm1' }))
  fold.feed(mkEv(14, 'turn_ended', { outcome: { kind: 'completed' } }))

  const facts = fold.result()
  assert.ok(facts)
  assert.equal(facts.reply?.text, 'Root final summary.')
  assert.ok(!facts.reply?.text.includes('SUBAGENT'))
  // Root toolsUsed counts ONLY root calls (not subagent calls)
  assert.deepEqual(facts.toolsUsed, { Edit: 1 })
  // files includes root + all nested subagent writes
  assert.deepEqual(facts.files.paths, [
    '/repo/src/root.ts',
    '/repo/src/sub-a.ts',
    '/repo/src/sub-b.ts',
    '/repo/src/sub-diff.ts',
    'projects/alpha/design',
    '/repo/src/patched.ts',
  ])
  assert.equal(facts.files.total, 6)
})

test('TurnFold ranks top-10 filesReadHot by read frequency across root & subagent read/view/grep calls and filters noise', () => {
  const fold = new TurnFold()
  fold.feed(mkEv(1, 'user_message', { input: 'investigate routing', origin: { kind: 'user' } }))
  fold.feed(mkEv(2, 'turn_started'))

  let seq = 3
  // Read 12 distinct valid files with varying frequencies + noisy/dir paths
  const readCalls: Array<{ path: string; count: number; sub?: string[] }> = [
    { path: '/repo/src/hot-1.ts', count: 5 },
    { path: '/repo/src/hot-2.ts', count: 4, sub: ['explorer'] },
    { path: '/repo/src/hot-3.ts', count: 3 },
    { path: '/repo/src/mid-4.ts', count: 2 },
    { path: '/repo/src/mid-5.ts', count: 2 },
    { path: '/repo/src/low-6.ts', count: 1 },
    { path: '/repo/src/low-7.ts', count: 1 },
    { path: '/repo/src/low-8.ts', count: 1 },
    { path: '/repo/src/low-9.ts', count: 1 },
    { path: '/repo/src/low-10.ts', count: 1 },
    { path: '/repo/src/dropped-11.ts', count: 1 },
    { path: '/repo/src/dropped-12.ts', count: 1 },
  ]

  for (const rc of readCalls) {
    for (let i = 0; i < rc.count; i++) {
      const cid = `r_${String(seq)}`
      fold.feed(mkEv(seq++, 'tool_call_started', {
        callId: cid,
        tool: i % 2 === 0 ? 'read_file' : 'view_file',
        toolKind: 'read',
        input: { path: rc.path },
      }, rc.sub ?? []))
      fold.feed(mkEv(seq++, 'tool_call_ended', { callId: cid }, rc.sub ?? []))
    }
  }

  // Search/grep on a bare directory should be ignored, while grep hit on a concrete file counts!
  fold.feed(mkEv(seq++, 'tool_call_started', {
    callId: 'g1',
    tool: 'grep',
    toolKind: 'search',
    input: { path: '/repo/src' },
    locations: [{ path: '/repo/src/hot-1.ts' }],
  }))
  fold.feed(mkEv(seq++, 'tool_call_ended', { callId: 'g1' }))

  // Noisy paths must be excluded from filesReadHot
  for (const noisy of [
    '/repo/node_modules/pkg/index.js',
    '/repo/.git/HEAD',
    '/repo/dist/bundle.js',
    '/repo/src/',
    '.',
  ]) {
    fold.feed(mkEv(seq++, 'tool_call_started', {
      callId: `n_${String(seq)}`,
      tool: 'read',
      toolKind: 'read',
      input: { file_path: noisy },
    }))
  }

  fold.feed(mkEv(seq++, 'text_delta', { text: 'Explored codebase.', messageId: 'm1' }))
  fold.feed(mkEv(seq++, 'turn_ended', { outcome: { kind: 'completed' } }))

  const facts = fold.result()
  assert.ok(facts)
  assert.equal(facts.filesReadHot.length, MAX_FILES_READ_HOT)
  assert.equal(facts.filesReadHot[0], '/repo/src/hot-1.ts')
  assert.equal(facts.filesReadHot[1], '/repo/src/hot-2.ts')
  assert.equal(facts.filesReadHot[2], '/repo/src/hot-3.ts')
  assert.ok(!facts.filesReadHot.includes('/repo/src/dropped-11.ts'))
  assert.ok(!facts.filesReadHot.includes('/repo/src'))
  assert.ok(!facts.filesReadHot.some((p) => p.includes('node_modules') || p.includes('.git') || p.includes('/dist/')))
})

test('DigestService persists subagent writes and filesReadHot into session_digest_entry and redacts them for private sessions', async () => {
  const env = await makeEnv()
  const pair = await env.pairDevice('tf-dev')
  const dev = new TestDevice(env, pair.token, 'tf-dev')
  dev.handlers.set('node.session.digest_pull', (p: { sinceSeq: number }) => ({ entries: [], throughSeq: p.sinceSeq, hasMore: false }))
  await dev.connect()

  let src = 0
  const n = () => ++src
  const mkDraft = (sid: string, kind: string, extra: Record<string, unknown> = {}, agentPath: string[] = []) =>
    ({ ...ev(sid, kind, n(), extra), agentPath } as unknown as Parameters<typeof dev.append>[1][0])

  try {
    // 1) Normal session: persists both subagent edit and hot read files
    const sid = env.store.newId('ses')
    await dev.upsertSession(sid, { privacy: 'normal' })
    await dev.append(sid, [
      mkDraft(sid, 'user_message', { input: 'audit router', evidence: 'acknowledged', origin: { kind: 'user' } }),
      mkDraft(sid, 'turn_started'),
      mkDraft(sid, 'tool_call_started', { callId: 'r1', tool: 'read_file', toolKind: 'read', locations: [{ path: '/repo/src/router.ts' }] }),
      mkDraft(sid, 'tool_call_ended', { callId: 'r1' }),
      mkDraft(sid, 'tool_call_started', { callId: 'r2', tool: 'read_file', toolKind: 'read', locations: [{ path: '/repo/src/router.ts' }] }),
      mkDraft(sid, 'tool_call_ended', { callId: 'r2' }),
      mkDraft(sid, 'tool_call_started', { callId: 'sub_e1', tool: 'edit_file', toolKind: 'edit', locations: [{ path: '/repo/src/handoff.ts' }] }, ['sub-coder']),
      mkDraft(sid, 'tool_call_ended', { callId: 'sub_e1' }, ['sub-coder']),
      mkDraft(sid, 'text_delta', { text: 'Done auditing.', messageId: 'fin' }),
      mkDraft(sid, 'turn_ended', { outcome: { kind: 'completed' } }),
    ])
    await env.core.chief.digest.idle()

    const row = (await env.db.query<{ files_touched: { paths: string[]; total: number; readHot?: string[] } | null; tools_used: Record<string, number> | null }>(
      `SELECT files_touched, tools_used FROM session_digest_entry WHERE session_id = $1`,
      [sid],
    )).rows[0]
    assert.ok(row?.files_touched)
    assert.deepEqual(row.files_touched.paths, ['/repo/src/handoff.ts'])
    assert.equal(row.files_touched.total, 1)
    assert.deepEqual(row.files_touched.readHot, ['/repo/src/router.ts'])
    assert.deepEqual(row.tools_used, { read_file: 2 })

    // 2) Private session: strips all file paths including readHot
    const privSid = env.store.newId('ses')
    await dev.upsertSession(privSid, { privacy: 'private' })
    await dev.append(privSid, [
      mkDraft(privSid, 'user_message', { input: 'secret audit', evidence: 'acknowledged', origin: { kind: 'user' } }),
      mkDraft(privSid, 'turn_started'),
      mkDraft(privSid, 'tool_call_started', { callId: 'pr1', tool: 'read_file', toolKind: 'read', locations: [{ path: '/secret/key.ts' }] }),
      mkDraft(privSid, 'tool_call_ended', { callId: 'pr1' }),
      mkDraft(privSid, 'tool_call_started', { callId: 'pe1', tool: 'edit_file', toolKind: 'edit', locations: [{ path: '/secret/out.ts' }] }, ['sub1']),
      mkDraft(privSid, 'tool_call_ended', { callId: 'pe1' }, ['sub1']),
      mkDraft(privSid, 'text_delta', { text: 'Secret done.', messageId: 'pfin' }),
      mkDraft(privSid, 'turn_ended', { outcome: { kind: 'completed' } }),
    ])
    await env.core.chief.digest.idle()

    const privRow = (await env.db.query<{ files_touched: unknown }>(
      `SELECT files_touched FROM session_digest_entry WHERE session_id = $1`,
      [privSid],
    )).rows[0]
    assert.equal(privRow?.files_touched, null)
  } finally {
    dev.close()
    await env.close()
  }
})
