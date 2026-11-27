/** Own durable source ingestion & connector credential store. Transaction/source lock makes batch replays atomic. */
import { randomBytes, createHash } from 'node:crypto'
import { ProtocolError } from '@anywhereai/protocol'
import type { Db } from '../db/pool.ts'
import { SecretVault } from './secrets.ts'
import {
  CreateSource,
  PatchSource,
  EventBatch,
  HeartbeatInput,
  sourceView,
  inferPlacement,
  inferProvider,
  type ConnectorState,
  type SourceRow,
  type SourceView,
  type SourceViewContext,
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

function cleanSecretInput(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined || v === null) continue
    if (typeof v === 'string' && v.trim() === '') continue
    out[k] = v
  }
  return out
}

export class SourcesService {
  readonly db: Db
  readonly vault: SecretVault
  viewCtx?: SourceViewContext

  constructor(db: Db, opts?: { vault?: SecretVault; viewCtx?: SourceViewContext }) {
    this.db = db
    this.vault = opts?.vault ?? SecretVault.ephemeral()
    this.viewCtx = opts?.viewCtx
  }

  decryptSecret(row: Pick<SourceRow, 'connector_secret_enc'>): Record<string, unknown> {
    if (!row.connector_secret_enc) return {}
    try {
      return this.vault.decryptJson(row.connector_secret_enc)
    } catch {
      return {}
    }
  }

  async getRow(id: string): Promise<SourceRow> {
    const r = await this.db.query<SourceRow>(
      `SELECT * FROM information_sources WHERE id=$1`,
      [id],
    )
    if (!r.rows[0]) throw new ProtocolError('E_NOT_FOUND', 'source not found')
    return r.rows[0]
  }

  async listActiveCloud(): Promise<SourceRow[]> {
    return (
      await this.db.query<SourceRow>(
        `SELECT * FROM information_sources WHERE placement='cloud' AND paused=false ORDER BY created_at ASC`,
      )
    ).rows
  }

  async listByDevice(deviceId: string): Promise<SourceRow[]> {
    return (
      await this.db.query<SourceRow>(
        `SELECT * FROM information_sources WHERE placement='local_device' AND device_id=$1 ORDER BY created_at ASC`,
        [deviceId],
      )
    ).rows
  }

  async remove(id: string): Promise<{ ok: true; deviceId?: string | null }> {
    return this.db.tx(async (c) => {
      const source = await c.query<{ id: string; device_id: string | null }>(
        'SELECT id, device_id FROM information_sources WHERE id=$1 FOR UPDATE',
        [id],
      )
      if (!source.rowCount) {
        throw new ProtocolError('E_NOT_FOUND', 'source not found')
      }
      const deviceId = source.rows[0]!.device_id
      await c.query('DELETE FROM source_events WHERE source_id=$1', [id])
      await c.query('DELETE FROM source_event_receipts WHERE source_id=$1', [id])
      await c.query('DELETE FROM source_subject_catalog WHERE source_id=$1', [id])
      await c.query('DELETE FROM information_sources WHERE id=$1', [id])
      return { ok: true, ...(deviceId ? { deviceId } : {}) }
    })
  }

  async list(): Promise<SourceView[]> {
    const now = Date.now()
    return (
      await this.db.query<SourceRow>(
        `SELECT s.*, (SELECT count(*)::int FROM source_events e WHERE e.source_id=s.id) event_count,(SELECT count(*)::int FROM source_events e WHERE e.source_id=s.id AND e.received_at >= $1) events_24h FROM information_sources s ORDER BY s.created_at DESC,s.id`,
        [now - 86400000],
      )
    ).rows.map((r) => sourceView(r, now, this.viewCtx))
  }

  async get(id: string): Promise<SourceView> {
    const now = Date.now()
    const r = await this.db.query<SourceRow>(
      `SELECT s.*, (SELECT count(*)::int FROM source_events e WHERE e.source_id=s.id) event_count,(SELECT count(*)::int FROM source_events e WHERE e.source_id=s.id AND e.received_at >= $2) events_24h FROM information_sources s WHERE s.id=$1`,
      [id, now - 86400000],
    )
    if (!r.rows[0]) throw new ProtocolError('E_NOT_FOUND', 'source not found')
    return sourceView(r.rows[0], now, this.viewCtx)
  }

  async create(raw: unknown): Promise<{ source: SourceView; token: string }> {
    const a = CreateSource.parse(raw)
    const now = Date.now()
    const id = 'src_' + randomBytes(12).toString('base64url')
    const token = issueToken()
    const provider = inferProvider(a.kind, a.connectionMode, a.provider)
    const placement = a.placement ?? inferPlacement(a.connectionMode, provider)
    const cleanedSecret = a.connectorSecret ? cleanSecretInput(a.connectorSecret) : {}
    const secretEnc = Object.keys(cleanedSecret).length > 0 ? this.vault.encryptJson(cleanedSecret) : null
    const initialState: ConnectorState = {
      status: placement === 'cloud' ? 'connecting' : 'idle',
      ...(typeof a.connectorConfig?.accountLabel === 'string' ? { accountLabel: a.connectorConfig.accountLabel } : {}),
    }

    const r = (
      await this.db.query<SourceRow>(
        `INSERT INTO information_sources(
           id, kind, name, retention_days, stale_after_minutes, cloud_analysis,
           token_hash, created_at, updated_at, token_issued_at,
           connection_mode, monitoring, placement, provider, device_id,
           connector_config, connector_secret_enc, connector_state
         ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$8,$8,$9,$10::jsonb,$11,$12,$13,$14::jsonb,$15,$16::jsonb)
         RETURNING *`,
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
          placement,
          provider,
          a.deviceId ?? null,
          JSON.stringify(a.connectorConfig ?? {}),
          secretEnc,
          JSON.stringify(initialState),
        ],
      )
    ).rows[0]!

    // Seed catalog with explicitly selected targets so UI & bridges immediately see them.
    if (a.monitoring.targets.length > 0) {
      for (const t of a.monitoring.targets) {
        await this.db.query(
          'INSERT INTO source_subject_catalog(source_id,subject_id,kind,label,discovered_at) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
          [id, t.id, t.kind, t.label, now],
        )
      }
    }

    return { source: sourceView(r, now, this.viewCtx), token }
  }

  async patch(id: string, raw: unknown): Promise<SourceView> {
    const a = PatchSource.parse(raw)
    await this.db.tx(async (c) => {
      const prev = (
        await c.query<SourceRow>('SELECT * FROM information_sources WHERE id=$1 FOR UPDATE', [id])
      ).rows[0]
      if (!prev) throw new ProtocolError('E_NOT_FOUND', 'source not found')

      let nextSecretEnc = prev.connector_secret_enc ?? null
      let clearAuthError = false
      if (a.connectorSecret) {
        const merged = {
          ...this.decryptSecret(prev),
          ...cleanSecretInput(a.connectorSecret),
        }
        nextSecretEnc = Object.keys(merged).length > 0 ? this.vault.encryptJson(merged) : null
        clearAuthError = true
      }

      const nextConfig = a.connectorConfig
        ? { ...(prev.connector_config ?? {}), ...a.connectorConfig }
        : (prev.connector_config ?? {})

      const nextMode = a.connectionMode ?? prev.connection_mode
      const nextProvider = a.provider ?? prev.provider ?? inferProvider(prev.kind, nextMode)
      const nextPlacement = a.placement ?? (a.connectionMode || a.provider ? inferPlacement(nextMode, nextProvider) : (prev.placement ?? inferPlacement(nextMode, nextProvider)))
      const nextDeviceId = a.deviceId === undefined ? (prev.device_id ?? null) : a.deviceId

      await c.query(
        `UPDATE information_sources
         SET name=COALESCE($2,name),
             paused=COALESCE($3,paused),
             retention_days=COALESCE($4,retention_days),
             stale_after_minutes=COALESCE($5,stale_after_minutes),
             cloud_analysis=COALESCE($6,cloud_analysis),
             updated_at=$7,
             connection_mode=$8,
             monitoring=COALESCE($9::jsonb,monitoring),
             placement=$10,
             provider=$11,
             device_id=$12,
             connector_config=$13::jsonb,
             connector_secret_enc=$14,
             error_code=CASE WHEN $15 THEN NULL ELSE error_code END
         WHERE id=$1`,
        [
          id,
          a.name ?? null,
          a.paused ?? null,
          a.retentionDays ?? null,
          a.staleAfterMinutes ?? null,
          a.cloudAnalysis ?? null,
          Date.now(),
          nextMode,
          a.monitoring ? JSON.stringify(a.monitoring) : null,
          nextPlacement,
          nextProvider,
          nextDeviceId,
          JSON.stringify(nextConfig),
          nextSecretEnc,
          clearAuthError,
        ],
      )
    })
    return this.get(id)
  }

  async updateConnectorState(
    id: string,
    patch: Partial<ConnectorState>,
    opts?: { errorCode?: string | null; touchHeartbeat?: boolean },
  ): Promise<ConnectorState> {
    return this.db.tx(async (c) => {
      const prev = (
        await c.query<{ connector_state: ConnectorState | null }>(
          'SELECT connector_state FROM information_sources WHERE id=$1 FOR UPDATE',
          [id],
        )
      ).rows[0]
      if (!prev) throw new ProtocolError('E_NOT_FOUND', 'source not found')
      const base: ConnectorState = prev.connector_state && typeof prev.connector_state === 'object' ? prev.connector_state : {}
      const merged: ConnectorState = {
        ...base,
        ...patch,
        ...(patch.cursors ? { cursors: { ...(base.cursors ?? {}), ...patch.cursors } } : {}),
      }
      const now = Date.now()
      await c.query(
        `UPDATE information_sources
         SET connector_state=$2::jsonb,
             updated_at=$3,
             last_heartbeat_at=CASE WHEN $4 THEN $3 ELSE last_heartbeat_at END,
             error_code=CASE WHEN $5 THEN $6 ELSE error_code END
         WHERE id=$1`,
        [
          id,
          JSON.stringify(merged),
          now,
          Boolean(opts?.touchHeartbeat),
          opts?.errorCode !== undefined,
          opts?.errorCode ?? null,
        ],
      )
      return merged
    })
  }

  async config(id: string) {
    const source = await this.get(id)
    return {
      protocolVersion: '1',
      sourceId: id,
      connectionMode: source.connectionMode,
      placement: source.placement,
      provider: source.provider,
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
      if (source.paused) {
        throw new ProtocolError('E_FORBIDDEN', 'source is paused')
      }
      const now = Date.now()
      for (const subject of a.subjects) {
        await c.query(
          'INSERT INTO source_subject_catalog(source_id,subject_id,kind,label,discovered_at) VALUES($1,$2,$3,$4,$5) ON CONFLICT(source_id,subject_id) DO UPDATE SET kind=EXCLUDED.kind,label=EXCLUDED.label',
          [id, subject.id, subject.kind, subject.label, now],
        )
      }
      const count = (
        await c.query<{ n: number }>(
          'SELECT count(*)::int n FROM source_subject_catalog WHERE source_id=$1',
          [id],
        )
      ).rows[0]!.n
      if (count > 2000) {
        throw new ProtocolError('E_VALIDATION', 'catalog limit exceeded')
      }
      return { ok: true, discovered: a.subjects.length }
    })
  }

  async rotate(id: string): Promise<{ token: string; issuedAt: number }> {
    const token = issueToken()
    const issuedAt = Date.now()
    const r = await this.db.query(
      `UPDATE information_sources SET token_hash=$2,token_issued_at=$3,updated_at=$3 WHERE id=$1`,
      [id, hash(token), issuedAt],
    )
    if (!r.rowCount) throw new ProtocolError('E_NOT_FOUND', 'source not found')
    return { token, issuedAt }
  }

  async tokenSource(token: string | undefined): Promise<string> {
    if (!token || token.length > 256) {
      throw new ProtocolError('E_UNAUTHENTICATED', 'invalid source token')
    }
    const r = await this.db.query<{ id: string }>(
      `SELECT id FROM information_sources WHERE token_hash=$1`,
      [hash(token)],
    )
    if (!r.rows[0]) {
      throw new ProtocolError('E_UNAUTHENTICATED', 'invalid source token')
    }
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
    const a = EventBatch.parse(raw)
    const receivedAt = Date.now()
    return this.db.tx(async (c) => {
      const source = (
        await c.query<SourceRow>(
          'SELECT * FROM information_sources WHERE id=$1 FOR UPDATE',
          [id],
        )
      ).rows[0]
      if (!source) throw new ProtocolError('E_NOT_FOUND', 'source not found')
      if (source.paused) {
        throw new ProtocolError('E_FORBIDDEN', 'source is paused')
      }
      const monitoring = Monitoring.parse(source.monitoring)
      if (monitoring.mode === 'selected' && a.events.some((e) => !e.subject)) {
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
      }
      const active = new Map(
        monitoring.targets.filter((t) => t.enabled).map((t) => [t.id, t.kind]),
      )
      let filtered = 0
      let accepted = 0
      let duplicates = 0
      let last = 0
      for (const e of a.events) {
        if (
          monitoring.mode === 'selected' &&
          active.get(e.subject!.id) !== e.subject!.kind
        ) {
          filtered++
          continue
        }
        const { subject, ...payload } = e
        const canonical = JSON.stringify(payload)
        const h = hash(canonical)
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
          ) {
            throw new ProtocolError(
              'E_CONFLICT',
              'external event id has different content',
              { externalId: e.externalId },
            )
          }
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
          if (stored?.payload_hash !== h) {
            throw new ProtocolError(
              'E_CONFLICT',
              'external event id has different content',
              { externalId: e.externalId },
            )
          }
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
    const a = HeartbeatInput.parse(raw)
    const receivedAt = Date.now()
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
    const more = rows.length > limit
    const shown = rows.slice(0, limit)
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
