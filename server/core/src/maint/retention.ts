/**
 * Bounded retention for append-only tables that had no cleanup (2026-12-04 perf scan). Own work.
 * Every statement works in small batches (`BATCH` rows, at most `MAX_BATCHES` per run) so one sweep never holds
 * long locks or bloats WAL; the next tick continues where this one stopped.
 *
 * Deliberately NOT deleted here, because other code still reads their full history:
 *  - `chief_wakes` rows, `user_notifications` and `message_ledger`: the cumulative analytics snapshot counts them over
 *    all time (`analytics/aggregator.ts`), and `chief_wakes.dedupe_key` existence suppresses repeat reminders. Old
 *    acked wakes only lose their prompt text.
 *  - `document_revisions` / `changeset_docs`: history, undo and revert read them. They are kept whole but stored
 *    compactly instead (reverse deltas and revision references, see `docs/history.ts`).
 */
import type { Db } from '../db/pool.ts'

const DAY = 86_400_000
const BATCH = 1_000
const MAX_BATCHES = 20

export interface RetentionOpts {
  /** Acked wake prompt text is blanked after this many days (rows and counts stay; failed/dropped wakes can still be retried, so they keep it). */
  wakeTextDays?: number
  /** Delivered / suppressed dispatch receipts are deleted after this many days. */
  dispatchReceiptDays?: number
  /** Internal LLM token usage rows are deleted after this many days (the usage view reads at most 90). */
  systemTokenUsageDays?: number
  /**
   * `document_changes.body` of a revision that a newer revision of the same path superseded is dropped after this many
   * milliseconds (default 1 hour). Until then a client that reconnects still receives every revision once; afterwards it
   * receives only the newest revision of each path, which is all convergence needs.
   */
  documentChangeBodyMs?: number
}

/** In-memory resume point for the document_changes body sweep (a restart rescans once). */
const changeCursor = new WeakMap<object, number>()

async function batched(run: () => Promise<number>): Promise<number> {
  let total = 0
  for (let i = 0; i < MAX_BATCHES; i++) {
    const n = await run()
    total += n
    if (n < BATCH) break
  }
  return total
}

export async function purgeRetention(db: Db, now: number, opts: RetentionOpts = {}): Promise<number> {
  const wakeCut = now - (opts.wakeTextDays ?? 30) * DAY
  const receiptCut = now - (opts.dispatchReceiptDays ?? 90) * DAY
  const usageCut = now - (opts.systemTokenUsageDays ?? 400) * DAY
  const changeCut = now - (opts.documentChangeBodyMs ?? 3_600_000)
  let total = 0

  total += await batched(async () => (await db.query(
    `UPDATE chief_wakes SET text = ''
      WHERE id IN (SELECT id FROM chief_wakes
                    WHERE created_at < $1 AND status = 'acked' AND text <> ''
                    ORDER BY created_at LIMIT ${String(BATCH)})`, [wakeCut])).rowCount ?? 0)

  total += await batched(async () => (await db.query(
    `DELETE FROM agent_dispatch_receipts
      WHERE (actor, request_id) IN (
        SELECT actor, request_id FROM agent_dispatch_receipts
         WHERE completed_at IS NOT NULL AND COALESCE(delivered_at, suppressed_at) < $1
         LIMIT ${String(BATCH)})`, [receiptCut])).rowCount ?? 0)

  total += await batched(async () => (await db.query(
    `DELETE FROM system_token_usage
      WHERE id IN (SELECT id FROM system_token_usage WHERE occurred_at < $1 ORDER BY occurred_at LIMIT ${String(BATCH)})`,
    [usageCut])).rowCount ?? 0)

  total += await batched(async () => (await db.query(
    `DELETE FROM deleted_session_token_usage
      WHERE id IN (SELECT id FROM deleted_session_token_usage WHERE occurred_at < $1 ORDER BY occurred_at LIMIT ${String(BATCH)})`,
    [usageCut]).catch(() => ({ rowCount: 0 }))).rowCount ?? 0)

  total += await compactDocumentChanges(db, changeCut)
  return total
}

/**
 * Drop the body of document_changes rows that a newer revision of the same path superseded and that are older than `cut`.
 * `/docs/changes` skips such rows (a later change for the path always follows), so clients converge on the latest revision
 * without the transient delete a NULL body would otherwise mean. `document_revisions` keeps the full history.
 */
export async function compactDocumentChanges(db: Db, cut: number): Promise<number> {
  const upper = Number((await db.query<{ s: string | null }>(
    `SELECT max(seq)::text AS s FROM document_changes WHERE received_at < $1`, [cut])).rows[0]?.s ?? 0)
  let from = changeCursor.get(db) ?? 0
  if (upper <= from) return 0
  let total = 0
  for (let i = 0; i < MAX_BATCHES && from < upper; i++) {
    const to = Math.min(upper, from + BATCH * 5)
    const r = await db.query(
      `UPDATE document_changes dc SET body = NULL
        WHERE dc.seq > $1 AND dc.seq <= $2 AND dc.body IS NOT NULL AND dc.change_type <> 'delete'
          AND EXISTS (SELECT 1 FROM document_changes n WHERE n.path = dc.path AND n.revision > dc.revision)`,
      [from, to])
    total += r.rowCount ?? 0
    from = to
    changeCursor.set(db, from)
  }
  return total
}
