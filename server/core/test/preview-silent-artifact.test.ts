import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { SessionEventDraft } from '@anywhereai/protocol'
import type { Db, Tx } from '../src/db/pool.ts'
import type { Log } from '../src/util/logger.ts'
import { isSilentNoReplyPrefix, isSilentNoReplyText, isSilentPreviewArtifact, rowToMeta, type SessionRow } from '../src/store/rows.ts'
import { extractRecentConversationTurns } from '../src/bots/handoff.ts'
import { SessionStore } from '../src/store/sessions.ts'

function makeSessionRow(overrides: Partial<SessionRow> = {}): SessionRow {
  return {
    id: 'ses_fwm_keeper',
    agent_id: 'bot_fwm',
    device_id: 'dev_1',
    title: 'fwm 管家',
    title_source: 'user',
    cwd: '/home/zhiyfan/projects/fwm',
    engine_ref: null,
    state: 'idle',
    started_by: 'you',
    writes: true,
    task_id: null,
    queued_count: 0,
    privacy: 'normal',
    kind: 'normal',
    parent_session_id: null,
    turn_count: 1,
    turn_active: false,
    last_seq: 4,
    reset_seq: 0,
    last_source: null,
    pending_requests: [],
    queue: [],
    queue_revision: 0,
    created_at: 1_000,
    last_at: 2_000,
    last_read_at: 2_000,
    last_unread_at: 0,
    last_turn_reason: 'done',
    last_preview: '已把任务派给 devcloud 执行',
    ...overrides,
  }
}

function makeInMemoryStore(initialRow: SessionRow): { store: SessionStore; row: SessionRow } {
  const row: SessionRow = { ...initialRow }
  const tx: Tx = {
    async query(sql: string, params: unknown[] = []) {
      if (sql.includes('FROM sessions WHERE id=$1 FOR UPDATE')) {
        return { rows: [{ ...row }], rowCount: 1 } as never
      }
      if (sql.includes('SELECT available_modes, commands FROM sessions')) {
        return { rows: [{ available_modes: null, commands: null }], rowCount: 1 } as never
      }
      if (sql.includes('UPDATE sessions SET last_seq=$2')) {
        row.last_seq = Number(params[1])
        row.last_at = Math.max(row.last_at, Number(params[2]))
        row.turn_active = Boolean(params[4])
        row.turn_count = Number(params[5])
        row.state = params[7] as SessionRow['state']
        row.last_turn_reason = (params[8] as string | null) ?? null
        row.last_preview = (params[10] as string | null) ?? null
        return { rows: [], rowCount: 1 } as never
      }
      return { rows: [], rowCount: 0 } as never
    },
  } as unknown as Tx
  const db = {
    query: tx.query,
    async tx<T>(fn: (c: Tx) => Promise<T>): Promise<T> { return fn(tx) },
  } as unknown as Db
  const log = {
    info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {},
    child() { return log },
  } as unknown as Log
  return { store: new SessionStore(db, log, { catchupMaxEvents: 500, now: () => 5_000 }), row }
}

const draft = (kind: string, extra: Record<string, unknown> = {}): SessionEventDraft =>
  ({ sessionId: 'ses_fwm_keeper', agentPath: [], receivedAt: 5_000, kind, ...extra }) as unknown as SessionEventDraft

test('isSilentPreviewArtifact & rowToMeta mask lone `[` and truncated [NO_REPLY]/[PASS] prefixes while preserving real replies', () => {
  for (const s of ['[', ' [ ', '`', '`[', '[N', '[NO', '[NO_', '[NO_REPLY', '[NO_REPLY]', '[NO_REPLY]根', '`[NO_REPLY]`', '[P', '[PA', '[PAS', '[PASS', '[PASS]']) {
    assert.equal(isSilentPreviewArtifact(s), true, `expected silent preview artifact for ${JSON.stringify(s)}`)
  }
  for (const s of ['[OK] 全部通过', '[1] 第一步', '[image.png]', 'NO', 'PASS', '[NO] 不要继续', '已派给 devcloud']) {
    assert.equal(isSilentPreviewArtifact(s), false, `must not mask real reply ${JSON.stringify(s)}`)
  }
  assert.equal(isSilentNoReplyText('[NO_REPLY]'), true)
  assert.equal(isSilentNoReplyPrefix('['), true)
  assert.equal(isSilentNoReplyPrefix('[OK]'), false)

  assert.equal(rowToMeta(makeSessionRow({ last_preview: '[' })).lastPreview, undefined)
  assert.equal(rowToMeta(makeSessionRow({ last_preview: '[NO_REPLY' })).lastPreview, undefined)
  assert.equal(rowToMeta(makeSessionRow({ last_preview: '[NO_REPLY]' })).lastPreview, undefined)
  assert.equal(rowToMeta(makeSessionRow({ last_preview: '[OK] 编译通过' })).lastPreview, '[OK] 编译通过')
})

test('SessionStore.append never corrupts last_preview to `[` across token-split [NO_REPLY]/[PASS] batches and heals historical `[`', async () => {
  const { store, row } = makeInMemoryStore(makeSessionRow({ last_preview: '已把任务派给 devcloud 执行' }))

  // Split silent [NO_REPLY] across 3 separate append() batches: `[` -> `NO` -> `_REPLY]`
  await store.append('dev_1', 'ses_fwm_keeper', [draft('turn_started', { turn: 2 }), draft('text_delta', { text: '[', messageId: 'm1' })])
  assert.equal(row.last_preview, '已把任务派给 devcloud 执行', 'lone `[` token must not overwrite last_preview')

  await store.append('dev_1', 'ses_fwm_keeper', [draft('text_delta', { text: 'NO', messageId: 'm1' })])
  assert.equal(row.last_preview, '已把任务派给 devcloud 执行', '`[NO` prefix must not overwrite last_preview')

  await store.append('dev_1', 'ses_fwm_keeper', [draft('text_delta', { text: '_REPLY]', messageId: 'm1' }), draft('turn_ended', { turn: 2, outcome: { kind: 'completed' } })])
  assert.equal(row.last_preview, '已把任务派给 devcloud 执行', 'completed split [NO_REPLY] must preserve prior last_preview')

  // Backtick-wrapped split [PASS]
  await store.append('dev_1', 'ses_fwm_keeper', [draft('turn_started', { turn: 3 }), draft('text_delta', { text: '`[', messageId: 'm2' })])
  await store.append('dev_1', 'ses_fwm_keeper', [draft('text_delta', { text: 'PASS]`', messageId: 'm2' }), draft('turn_ended', { turn: 3, outcome: { kind: 'completed' } })])
  assert.equal(row.last_preview, '已把任务派给 devcloud 执行')

  // Legitimate bracketed reply (`[` -> `OK] 全部通过`): defers `[`, commits full visible text once diverged
  await store.append('dev_1', 'ses_fwm_keeper', [draft('turn_started', { turn: 4 }), draft('text_delta', { text: '[', messageId: 'm3' })])
  assert.equal(row.last_preview, '已把任务派给 devcloud 执行')
  await store.append('dev_1', 'ses_fwm_keeper', [draft('text_delta', { text: 'OK] 全部通过', messageId: 'm3' }), draft('turn_ended', { turn: 4, outcome: { kind: 'completed' } })])
  assert.equal(row.last_preview, '[OK] 全部通过')

  // Historical corrupted `[` in DB self-heals to null on the next silent turn
  row.last_preview = '['
  await store.append('dev_1', 'ses_fwm_keeper', [draft('turn_started', { turn: 5 }), draft('text_delta', { text: '[NO_REPLY]', messageId: 'm4' }), draft('turn_ended', { turn: 5, outcome: { kind: 'completed' } })])
  assert.equal(row.last_preview, null)
})

const DEGENERATE_SCREENSHOT_SAMPLE = [
  '[NO_REPLY]advance [NO_REPLY]',
  '',
  '```',
  'Inside thought – emit strictly `[NO_REPLY]`.',
  '```',
  '',
  '[NO_REPLY]',
].join('\n')

test('isSilentNoReplyText & isSilentPreviewArtifact catch degenerate [NO_REPLY] + Inside thought residue while strictly preserving real content', () => {
  const positives = [
    DEGENERATE_SCREENSHOT_SAMPLE,
    DEGENERATE_SCREENSHOT_SAMPLE.replace('`[NO_REPLY]`', '`[N0_REPLY]`'),
    '[NO_REPLY]advance [NO_REPLY] ``` Inside thought – emit strictly `[NO_REPLY]`. ``` [NO_REPLY]',
    '[NO_REPLY]advance [NO_REPLY]\n\n```markdown\nInside thought – emit strictly `[NO_REPLY]`.\n```\n\n[NO_REPLY]',
    '[NO_REPLY]advance [NO_REPLY] ```markdown Inside thought – emit strictly `[NO_REPLY]`. ``` [NO_REPLY]',
    '[NO_REPLY]\n[NO_REPLY]',
    '[PASS] [NO_REPLY]',
    '[NO_REPLY]advance [NO_REPLY]根',
    '[NO_REPLY]\nInternal thought: stay silent.\n[NO_REPLY]',
    '[NO_REPLY]\nThought: strictly return [PASS]\n[PASS]',
    '[NO_REPLY] continue\nInside thought - no reply needed.\n[NO_REPLY]',
  ]
  for (const s of positives) {
    assert.equal(isSilentNoReplyText(s), true, `expected degenerate silent text for ${JSON.stringify(s)}`)
    assert.equal(isSilentPreviewArtifact(s), true, `expected silent preview artifact for ${JSON.stringify(s)}`)
    assert.equal(rowToMeta(makeSessionRow({ last_preview: s })).lastPreview, undefined)
  }

  // Strict anti-false-positive negative cases: any real business content MUST remain visible
  const strictNegatives = [
    '[NO_REPLY] 还有别的事',
    '[NO_REPLY] 还有别的事 [NO_REPLY]',
    '[NO_REPLY]\n\n任务完成了，改动如下……',
    '[NO_REPLY] Fixed the bug in auth.ts [NO_REPLY]',
    '[NO_REPLY]\n```\nconst x = 1\n```\n[NO_REPLY]',
    '[NO_REPLY]\n```markdown\nconst x = 1\n```\n[NO_REPLY]',
    '[NO_REPLY]\n```\nreturn null;\n```\n[NO_REPLY]',
    '[NO_REPLY]\n```\ncontinue\n```\n[NO_REPLY]',
    '[NO_REPLY] ```FAILED [NO_REPLY]',
    '[NO_REPLY]\nInside thought – user must approve PR #42.\n[NO_REPLY]',
    '[NO_REPLY]\nInside thought – no problem, deploying now.\n[NO_REPLY]',
    '[NO_REPLY] advance [NO_REPLY]',
    '[NO_REPLY] continue [NO_REPLY]',
    '[NO_REPLY] done [NO_REPLY]',
    '[NO_REPLY] wait [NO_REPLY]',
    '[NO_REPLY] stop [NO_REPLY]',
    '[NO_REPLY] pass [NO_REPLY]',
    '[NO_REPLY] skip [NO_REPLY]',
    '[NO_REPLY] return null; [NO_REPLY]',
    '[NO_REPLY] continue silent advance [NO_REPLY]',
    '`[NO_REPLY]` / `[PASS]`',
    '`[NO_REPLY]`, `[PASS]`',
    '`[NO_REPLY]`: strictly emit `[NO_REPLY]` / `[PASS]`',
    '[NO_REPLY]\nNote: strictly emit [NO_REPLY].\n[NO_REPLY]',
    '[NO_REPLY] [NO_REPLY]\n\n好',
    '[NO_REPLY] [NO_REPLY] Y',
    '请用 [NO_REPLY] 表示静默',
    '[NO_REPLY] 的用法说明：无需回复时输出 [NO_REPLY]',
    '[NO_REPLY] ok [NO_REPLY]',
    `[NO_REPLY] ${'advance '.repeat(45)}[NO_REPLY]`,
  ]
  for (const s of strictNegatives) {
    assert.equal(isSilentNoReplyText(s), false, `must NOT swallow business content in isSilentNoReplyText: ${JSON.stringify(s)}`)
    assert.equal(isSilentPreviewArtifact(s), false, `must NOT mask business content in isSilentPreviewArtifact: ${JSON.stringify(s)}`)
    assert.equal(rowToMeta(makeSessionRow({ last_preview: s })).lastPreview, s)
  }

  // Exact 320-char boundary vs 321-char overflow
  const exact320 = '[NO_REPLY]' + ' '.repeat(300) + '[NO_REPLY]'
  const over321 = '[NO_REPLY]' + ' '.repeat(301) + '[NO_REPLY]'
  assert.equal(exact320.length, 320)
  assert.equal(over321.length, 321)
  assert.equal(isSilentNoReplyText(exact320), true)
  assert.equal(isSilentNoReplyText(over321), false)

  // Non-string inputs must safely return false without throwing
  for (const bad of [null, undefined, 0, 42, {}, []]) {
    assert.equal(isSilentNoReplyText(bad as unknown as string), false)
    assert.equal(isSilentNoReplyPrefix(bad as unknown as string), false)
    assert.equal(isSilentPreviewArtifact(bad as unknown as string), false)
  }

  // Unclosed control word without closing marker is NOT considered a complete silent reply
  assert.equal(isSilentNoReplyText('[NO_REPLY]advance'), false)
  assert.equal(isSilentNoReplyText('[NO_REPLY]\nInside thought – emit strictly `[NO_REPLY]`.'), false)
  // Mid-stream prefixes of degenerate thought leakage ARE masked during preview streaming
  for (const p of [
    '[NO_REPLY]adv',
    '[NO_REPLY]advance [NO_REPLY] ``` In',
    '[NO_REPLY]advance [NO_REPLY] ``` Inside th',
    '[NO_REPLY]advance [NO_REPLY] ``` Inside thought – em',
    '[NO_REPLY]advance [NO_REPLY] ``` Inside thought – emit str',
    '[NO_REPLY]advance [NO_REPLY] ``` Inside thought – emit strictly `[NO_',
    '[NO_REPLY] thought: emit strictly [NO_',
    '[NO_REPLY] ```mark',
  ]) {
    assert.equal(isSilentPreviewArtifact(p), true, `expected mid-stream silent preview mask for ${JSON.stringify(p)}`)
  }
  // Diverged non-silent prefixes immediately stop being masked
  for (const p of [
    '[NO_REPLY] In summary',
    '[NO_REPLY] Inside the box',
    '[NO_REPLY] Inside thought – emit hello',
    '[NO_REPLY] Inside thought – user must approve PR #42',
    '[NO_REPLY] thought: please check the logs',
    '[NO_REPLY] done',
    '[NO_REPLY] wait',
    '[NO_REPLY] stop',
    '[NO_REPLY] only',
    '[NO_REPLY] note',
    '[NO_REPLY] Note: strictly emit [NO_REPLY].',
    '[NO_REPLY]\n```c',
    '[NO_REPLY] advance',
  ]) {
    assert.equal(isSilentPreviewArtifact(p), false, `diverged content must not be masked: ${JSON.stringify(p)}`)
  }
})

test('isSilentNoReplyText, isSilentNoReplyPrefix, and isSilentPreviewArtifact stay linear (< 10ms each) under 100KB ReDoS and Unicode adversarial inputs', () => {
  const payloads = [
    '`'.repeat(80) + 'x',
    '`'.repeat(100_000) + 'x',
    'a' + '`'.repeat(100_000) + 'b',
    '[NO_REPLY] '.repeat(10_000),
    '```'.repeat(30_000) + 'x',
    '```' + '_'.repeat(100_000) + 'x',
    '```FAILED',
    ' '.repeat(100_000),
    '👨‍👩‍👧‍👦'.repeat(20_000),
    '[NO_REPLY]\ud800\u202e\0',
  ]
  for (const s of payloads) {
    const t0 = performance.now()
    assert.equal(isSilentNoReplyText(s), false)
    assert.equal(isSilentNoReplyPrefix(s), false)
    assert.equal(isSilentPreviewArtifact(s), false)
    const dt = performance.now() - t0
    assert.ok(dt < 10, `adversarial payload (len=${s.length}) took ${dt.toFixed(2)}ms`)
  }
})

test('extractRecentConversationTurns strips degenerate [NO_REPLY] + Inside thought from both digested and tail turns while preserving real replies', async () => {
  const fakeDb = {
    async query(sql: string) {
      if (sql.includes('FROM session_digest_entry')) {
        // Query orders by turn DESC and extractRecentConversationTurns reverses them
        return {
          rows: [
            { turn: 3, query_summary: '问一下进度', reply_summary: '全部完成', outcome: 'done', turn_ref: { toSeq: 9 } },
            { turn: 2, query_summary: '定时巡检汇总', reply_summary: DEGENERATE_SCREENSHOT_SAMPLE, outcome: 'done', turn_ref: { toSeq: 6 } },
            { turn: 1, query_summary: '', reply_summary: DEGENERATE_SCREENSHOT_SAMPLE, outcome: 'done', turn_ref: { toSeq: 3 } },
          ],
        }
      }
      return {
        rows: [
          { seq: 10, kind: 'text_delta', payload: { text: DEGENERATE_SCREENSHOT_SAMPLE } },
          { seq: 11, kind: 'turn_ended', payload: { outcome: { kind: 'completed' } } },
          { seq: 12, kind: 'user_message', payload: { input: '还有事吗' } },
          { seq: 13, kind: 'text_delta', payload: { text: '[NO_REPLY] 还有别的事 [NO_REPLY]' } },
          { seq: 14, kind: 'turn_ended', payload: { outcome: { kind: 'completed' } } },
        ],
      }
    },
  } as unknown as Db
  const turns = await extractRecentConversationTurns(fakeDb, 'ses_handoff_deg')
  assert.equal(turns.length, 3)
  assert.equal(turns[0]!.user, '定时巡检汇总')
  assert.equal(turns[0]!.assistant, '', 'digested degenerate silent reply must be stripped to empty string')
  assert.equal(turns[1]!.assistant, '全部完成')
  assert.equal(turns[2]!.user, '还有事吗')
  assert.equal(turns[2]!.assistant, '[NO_REPLY] 还有别的事 [NO_REPLY]')
})

test('SessionStore.append never poisons last_preview across mid-stream chunks of degenerate [NO_REPLY] + Inside thought and commits diverged replies', async () => {
  const { store, row } = makeInMemoryStore(makeSessionRow({ last_preview: '上一轮真实回复' }))
  const chunks = [
    '[',
    'NO_REPLY]',
    'adv',
    'ance ',
    '[NO_REPLY]\n\n```\nIn',
    'side th',
    'ought – em',
    'it str',
    'ictly `[NO_',
    'REPLY]`.\n```\n\n',
    '[NO_REPLY]',
  ]
  assert.equal(chunks.join(''), DEGENERATE_SCREENSHOT_SAMPLE)

  await store.append('dev_1', 'ses_fwm_keeper', [draft('turn_started', { turn: 2 })])
  for (const chunk of chunks) {
    await store.append('dev_1', 'ses_fwm_keeper', [draft('text_delta', { text: chunk, messageId: 'm_deg' })])
    assert.equal(row.last_preview, '上一轮真实回复', `mid-stream chunk ${JSON.stringify(chunk)} must not overwrite last_preview`)
  }
  await store.append('dev_1', 'ses_fwm_keeper', [draft('turn_ended', { turn: 2, outcome: { kind: 'completed' } })])
  assert.equal(row.last_preview, '上一轮真实回复', 'completed degenerate silent turn must preserve prior last_preview')

  // Diverged reply starting with `[NO_REPLY] In` defers only the ambiguous prefix, then commits full visible preview
  await store.append('dev_1', 'ses_fwm_keeper', [
    draft('turn_started', { turn: 3 }),
    draft('text_delta', { text: '[NO_REPLY] In', messageId: 'm_real' }),
  ])
  assert.equal(row.last_preview, '上一轮真实回复')
  await store.append('dev_1', 'ses_fwm_keeper', [
    draft('text_delta', { text: ' summary, all 3 tests passed.', messageId: 'm_real' }),
    draft('turn_ended', { turn: 3, outcome: { kind: 'completed' } }),
  ])
  assert.equal(row.last_preview, '[NO_REPLY] In summary, all 3 tests passed.')
})
