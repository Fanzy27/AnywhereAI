import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { SessionEventDraft } from '@anywhereai/protocol'
import type { Db, Tx } from '../src/db/pool.ts'
import type { Log } from '../src/util/logger.ts'
import { isSilentNoReplyPrefix, isSilentNoReplyText, isSilentPreviewArtifact, rowToMeta, type SessionRow } from '../src/store/rows.ts'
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
