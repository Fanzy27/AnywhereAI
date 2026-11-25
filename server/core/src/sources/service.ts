/** Own durable source ingestion. Transaction/source lock makes batch replays atomic. */
import { randomBytes, createHash } from 'node:crypto'
import { ProtocolError } from '@anywhereai/protocol'
import type { Db } from '../db/pool.ts'
import {
  CreateSource,
  PatchSource,
  EventBatch,
  HeartbeatInput,
  sourceView,
  type SourceRow,
  type SourceView,
  CatalogInput,
  Monitoring,
} from './types.ts'
const hash = (s: string) => createHash('sha256').update(s).digest('hex')
const issueToken = () => 'aai_' + randomBytes(32).toString('base64url')
export async function purgeExpiredSources(
  db: Db,
  now = Date.now(),
): Promise<number> {
  return (
    (
      await db.query(
        `DELETE FROM source_events e USING information_sources s WHERE e.source_id=s.id AND e.received_at < $1 - s.retention_days::bigint*86400000`,
        [now],
      )
    ).rowCount ?? 0
  )
}
export class SourcesService {
  readonly db: Db
  constructor(db: Db) {
    this.db = db
  }
  async remove(id: string): Promise<{ ok: true }> {
    return this.db.tx(async (c) => {
      const source = await c.query(
        'SELECT id FROM information_sources WHERE id=$1 FOR UPDATE',
        [id],
      )
      if (!source.rowCount)
        throw new ProtocolError('E_NOT_FOUND', 'source not found')
      await c.query('DELETE FROM source_events WHERE source_id=$1', [id])
      await c.query('DELETE FROM source_event_receipts WHERE source_id=$1', [
        id,
      ])
      await c.query('DELETE FROM source_subject_catalog WHERE source_id=$1', [
        id,
      ])
      await c.query('DELETE FROM information_sources WHERE id=$1', [id])
      return { ok: true }
    })
  }
  async list(): Promise<SourceView[]> {
    const now = Date.now()
    return (
      await this.db.query<SourceRow>(
        `SELECT s.*, (SELECT count(*)::int FROM source_events e WHERE e.source_id=s.id) event_count,(SELECT count(*)::int FROM source_events e WHERE e.source_id=s.id AND e.received_at >= $1) events_24h FROM information_sources s ORDER BY s.created_at DESC,s.id`,
        [now - 86400000],
      )
    ).rows.map((r) => sourceView(r, now))
  }
  async get(id: string): Promise<SourceView> {
    const row = (await this.list()).find((s) => s.id === id)
    if (!row) throw new ProtocolError('E_NOT_FOUND', 'source not found')
    return row
  }
  async create(raw: unknown): Promise<{ source: SourceView; token: string }> {
    const a = CreateSource.parse(raw),
      now = Date.now(),
      id = 'src_' + randomBytes(12).toString('base64url'),
      token = issueToken()
    const r = (
      await this.db.query<SourceRow>(
        `INSERT INTO information_sources(id,kind,name,retention_days,stale_after_minutes,cloud_analysis,token_hash,created_at,updated_at,token_issued_at,connection_mode,monitoring) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$8,$8,$9,$10::jsonb) RETURNING *`,
        [
          id,
          a.kind,
          a.name,
          a.retentionDays,
          a.staleAfterMinutes,
          a.cloudAnalysis,
          hash(token),
          now,
          a.connectionMode,
          JSON.stringify(a.monitoring),
        ],
      )
    ).rows[0]!
    return { source: sourceView(r, now), token }
  }
  async patch(id: string, raw: unknown): Promise<SourceView> {
    const a = PatchSource.parse(raw)
    const r = await this.db.query(
      `UPDATE information_sources SET name=COALESCE($2,name),paused=COALESCE($3,paused),retention_days=COALESCE($4,retention_days),stale_after_minutes=COALESCE($5,stale_after_minutes),cloud_analysis=COALESCE($6,cloud_analysis),updated_at=$7,connection_mode=COALESCE($8,connection_mode),monitoring=COALESCE($9::jsonb,monitoring) WHERE id=$1`,
      [
        id,
        a.name ?? null,
        a.paused ?? null,
        a.retentionDays ?? null,
        a.staleAfterMinutes ?? null,
        a.cloudAnalysis ?? null,
        Date.now(),
        a.connectionMode ?? null,
        a.monitoring ? JSON.stringify(a.monitoring) : null,
      ],
    )
    if (!r.rowCount) throw new ProtocolError('E_NOT_FOUND', 'source not found')
    return this.get(id)
  }
  async config(id: string) {
    const source = await this.get(id)
    return {
      protocolVersion: '1',
      sourceId: id,
      connectionMode: source.connectionMode,
      monitoring: source.monitoring,
      paused: source.paused,
      updatedAt: source.updatedAt,
    }
  }
  async catalog(id: string) {
    await this.get(id)
    return {
      subjects: (
        await this.db.query<{ id: string; kind: string; label: string }>(
          'SELECT subject_id AS id,kind,label FROM source_subject_catalog WHERE source_id=$1 ORDER BY discovered_at,subject_id',
          [id],
        )
      ).rows,
    }
  }
  async publishCatalog(id: string, raw: unknown) {
    const a = CatalogInput.parse(raw)
    return this.db.tx(async (c) => {
      const source = (
        await c.query<SourceRow>(
          'SELECT * FROM information_sources WHERE id=$1 FOR UPDATE',
          [id],
        )
      ).rows[0]
      if (!source) throw new ProtocolError('E_NOT_FOUND', 'source not found')
      if (source.paused)
        throw new ProtocolError('E_FORBIDDEN', 'source is paused')
      for (const subject of a.subjects)
        await c.query(
          'INSERT INTO source_subject_catalog(source_id,subject_id,kind,label,discovered_at) VALUES($1,$2,$3,$4,$5) ON CONFLICT(source_id,subject_id) DO UPDATE SET kind=EXCLUDED.kind,label=EXCLUDED.label',
          [id, subject.id, subject.kind, subject.label, Date.now()],
        )
      const count = (
        await c.query<{ n: number }>(
          'SELECT count(*)::int n FROM source_subject_catalog WHERE source_id=$1',
          [id],
        )
      ).rows[0]!.n
      if (count > 2000)
        throw new ProtocolError('E_VALIDATION', 'catalog limit exceeded')
      return { ok: true, discovered: a.subjects.length }
    })
  }
  async rotate(id: string): Promise<{ token: string; issuedAt: number }> {
    const token = issueToken(),
      issuedAt = Date.now()
    const r = await this.db.query(
      `UPDATE information_sources SET token_hash=$2,token_issued_at=$3,updated_at=$3 WHERE id=$1`,
      [id, hash(token), issuedAt],
    )
    if (!r.rowCount) throw new ProtocolError('E_NOT_FOUND', 'source not found')
    return { token, issuedAt }
  }
  async tokenSource(token: string | undefined): Promise<string> {
    if (!token || token.length > 256)
      throw new ProtocolError('E_UNAUTHENTICATED', 'invalid source token')
    const r = await this.db.query<{ id: string }>(
      `SELECT id FROM information_sources WHERE token_hash=$1`,
      [hash(token)],
    )
    if (!r.rows[0])
      throw new ProtocolError('E_UNAUTHENTICATED', 'invalid source token')
    return r.rows[0].id
  }
  async ingest(
    id: string,
    raw: unknown,
  ): Promise<{
    accepted: number
    duplicates: number
    filtered: number
    sourceId: string
    receivedAt: number
  }> {
    const a = EventBatch.parse(raw),
      receivedAt = Date.now()
    return this.db.tx(async (c) => {
      const source = (
        await c.query<SourceRow>(
          'SELECT * FROM information_sources WHERE id=$1 FOR UPDATE',
          [id],
        )
      ).rows[0]
      if (!source) throw new ProtocolError('E_NOT_FOUND', 'source not found')
      if (source.paused)
        throw new ProtocolError('E_FORBIDDEN', 'source is paused')
      const monitoring = Monitoring.parse(source.monitoring)
      if (monitoring.mode === 'selected' && a.events.some((e) => !e.subject))
        throw new ProtocolError(
          'E_VALIDATION',
          'subject required for configured monitoring',
          {
            issues: [
              {
                path: 'events.subject',
                code: 'E_SUBJECT_REQUIRED',
                message: 'include stable subject identity',
              },
            ],
          },
        )
      const active = new Map(
        monitoring.targets.filter((t) => t.enabled).map((t) => [t.id, t.kind]),
      )
      let filtered = 0
      let accepted = 0,
        duplicates = 0,
        last = 0
      for (const e of a.events) {
        if (
          monitoring.mode === 'selected' &&
          active.get(e.subject!.id) !== e.subject!.kind
        ) {
          filtered++
          continue
        }
        const { subject, ...payload } = e
        const canonical = JSON.stringify(payload),
          h = hash(canonical)
        const receipt = await c.query(
          'INSERT INTO source_event_receipts(source_id,external_id,payload_hash,subject_id) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
          [id, e.externalId, h, subject?.id ?? null],
        )
        if (!receipt.rowCount) {
          const stored = (
            await c.query<{ payload_hash: string; subject_id: string | null }>(
              'SELECT payload_hash,subject_id FROM source_event_receipts WHERE source_id=$1 AND external_id=$2',
              [id, e.externalId],
            )
          ).rows[0]
          if (
            stored?.payload_hash !== h ||
            (stored?.subject_id && stored.subject_id !== subject?.id)
          )
            throw new ProtocolError(
              'E_CONFLICT',
              'external event id has different content',
              { externalId: e.externalId },
            )
          duplicates++
          last = Math.max(last, Date.parse(e.occurredAt))
          continue
        }
        const result = await c.query(
          `INSERT INTO source_events(source_id,external_id,payload_hash,occurred_at,received_at,kind,actor,conversation,title,text,subject_id,subject_kind,subject_label) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT(source_id,external_id) DO NOTHING`,
          [
            id,
            e.externalId,
            h,
            Date.parse(e.occurredAt),
            receivedAt,
            e.kind,
            e.actor,
            e.conversation,
            e.title,
            e.text,
            subject?.id ?? null,
            subject?.kind ?? null,
            subject?.label ?? null,
          ],
        )
        if (result.rowCount) accepted++
        else {
          const stored = (
            await c.query<{ payload_hash: string; subject_id: string | null }>(
              'SELECT payload_hash FROM source_events WHERE source_id=$1 AND external_id=$2',
              [id, e.externalId],
            )
          ).rows[0]
          if (stored?.payload_hash !== h)
            throw new ProtocolError(
              'E_CONFLICT',
              'external event id has different content',
              { externalId: e.externalId },
            )
          duplicates++
        }
        last = Math.max(last, Date.parse(e.occurredAt))
      }
      await c.query(
        `UPDATE information_sources SET last_received_at=$2,last_event_at=GREATEST(COALESCE(last_event_at,0),$3),error_code=NULL,updated_at=$2 WHERE id=$1`,
        [id, receivedAt, last],
      )
      return { accepted, duplicates, filtered, sourceId: id, receivedAt }
    })
  }
  async heartbeat(
    id: string,
    raw: unknown,
  ): Promise<{ ok: true; receivedAt: number }> {
    const a = HeartbeatInput.parse(raw),
      receivedAt = Date.now()
    const r = await this.db.query(
      `UPDATE information_sources SET last_heartbeat_at=$2,error_code=$3,updated_at=$2 WHERE id=$1 AND paused=false`,
      [
        id,
        receivedAt,
        a.status === 'error' ? (a.errorCode ?? 'E_BRIDGE_FAILED') : null,
      ],
    )
    if (!r.rowCount) throw new ProtocolError('E_FORBIDDEN', 'source is paused')
    return { ok: true, receivedAt }
  }
  async events(
    id: string,
    before: string | undefined,
    limit = 50,
  ): Promise<{ events: Record<string, unknown>[]; nextCursor: string | null }> {
    const source = await this.get(id)
    const rows = (
      await this.db.query<{
        id: string
        external_id: string
        occurred_at: number
        received_at: number
        kind: string
        actor: string
        conversation: string
        title: string
        text: string
        subject_id: string | null
      }>(
        `SELECT id::text,external_id,occurred_at,received_at,kind,actor,conversation,title,text,subject_id FROM source_events WHERE source_id=$1 AND ($2::bigint IS NULL OR id<$2::bigint) ORDER BY id DESC LIMIT $3`,
        [id, before ?? null, limit + 1],
      )
    ).rows
    const more = rows.length > limit,
      shown = rows.slice(0, limit)
    return {
      events: shown.map((e) => ({
        id: e.id,
        externalId: e.external_id,
        occurredAt: new Date(e.occurred_at).toISOString(),
        receivedAt: e.received_at,
        kind: e.kind,
        actor: e.actor,
        conversation: e.conversation,
        title: e.title,
        text: e.text,
        subjectId: e.subject_id,
        monitorNote:
          source.monitoring.targets.find((t) => t.id === e.subject_id)?.note ??
          '',
      })),
      nextCursor: more ? (shown.at(-1)?.id ?? null) : null,
    }
  }
}
