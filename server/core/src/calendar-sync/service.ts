/**
 * Bidirectional external calendar sync orchestrator (ICS / CalDAV / Feishu).
 * Writes through the single `commit()` pipeline (`source: 'sync'`), prevents sync echo via `activeSyncPaths` + canonical hashes,
 * detects concurrent local/remote edits + 412 preconditions, and resolves conflicts via `keep_local | keep_remote | keep_both`. Own work.
 */
import {
  appendEvent,
  applyEventPatch,
  calendarEventHash,
  deterministicSyncEventId,
  eventDocPath,
  newCalendarDoc,
  parseEvents,
  removeEvent,
  type CalEvent,
} from '@anywhereai/docs'
import { ProtocolError, type JsonValue } from '@anywhereai/protocol'
import type { Config } from '../config.ts'
import type { Db } from '../db/pool.ts'
import type { Log } from '../util/logger.ts'
import type { Hub } from '../hub/hub.ts'
import { KeyedQueue } from '../util/sync.ts'
import { newId } from '../util/ids.ts'
import { commit, onDocCommitted, type DocDeps } from '../docs/commit.ts'
import { getDoc } from '../docs/query.ts'
import { SecretVault } from '../kernel/secrets.ts'
import { safeErrMsg } from '../util/http.ts'
import { inboxBus } from '../kernel/event-bus.ts'
import { validateCalendarUrl } from './http-guard.ts'
import { pullIcsFeed, type IcsCredentials } from './providers/ics.ts'
import {
  CaldavPreconditionError,
  deleteCaldavEvent,
  discoverCaldav,
  getCaldavResource,
  pullCaldav,
  putCaldavEvent,
  type CaldavCredentials,
} from './providers/caldav.ts'
import {
  createFeishuEvent,
  deleteFeishuEvent,
  FeishuPreconditionError,
  getFeishuEvent,
  pullFeishuEvents,
  resolveAccountFeishuContext,
  resolveFeishuCalendarId,
  updateFeishuEvent,
  type FeishuTokenContext,
} from './providers/feishu-cal.ts'

export type CalendarProvider = 'ics' | 'caldav' | 'feishu'
export type CalendarDirection = 'pull' | 'bidirectional'
export type ConflictResolution = 'keep_local' | 'keep_remote' | 'keep_both'

export interface CalendarSyncAccountRow {
  id: string
  provider: CalendarProvider
  name: string
  url: string | null
  calendar_id: string | null
  source_id: string | null
  credentials_enc: string | null
  direction: CalendarDirection
  push_new_local_events: boolean
  timezone: string
  sync_token: string | null
  ctag: string | null
  etag: string | null
  last_modified: string | null
  poll_interval_sec: number
  paused: boolean
  last_sync_at: number | null
  status: 'idle' | 'syncing' | 'connected' | 'auth_required' | 'error' | 'paused'
  last_error_code: string | null
  last_error: string | null
  created_at: number
  updated_at: number
}

export interface CalendarSyncAccountView {
  id: string
  provider: CalendarProvider
  name: string
  url: string | null
  calendarId: string | null
  sourceId: string | null
  direction: CalendarDirection
  pushNewLocalEvents: boolean
  timezone: string
  pollIntervalSec: number
  paused: boolean
  lastSyncAt: number | null
  status: CalendarSyncAccountRow['status']
  lastErrorCode: string | null
  lastError: string | null
  hasCredentials: boolean
  conflictCount: number
  createdAt: number
  updatedAt: number
}

export interface CalendarEventLinkRow {
  id: string
  account_id: string
  external_uid: string
  remote_href: string | null
  remote_etag: string | null
  remote_seq: number
  vault_path: string
  event_id: string
  local_hash: string
  remote_hash: string
  conflict_state: 'clean' | 'conflict' | 'pending_push'
  last_synced_at: number
}

export interface CalendarConflictSide {
  title: string
  start: string
  end: string
  allDay?: boolean
  location?: string
  people?: string[]
  status: 'confirmed' | 'pending' | 'cancelled'
  deleted?: boolean
}

export interface CalendarSyncConflictRow {
  id: string
  account_id: string
  link_id: string
  vault_path: string
  event_id: string
  external_uid: string
  base_snapshot: CalendarConflictSide | null
  local_snapshot: CalendarConflictSide
  remote_snapshot: CalendarConflictSide
  remote_etag: string | null
  remote_href: string | null
  status: 'pending' | 'resolved'
  resolution: ConflictResolution | null
  created_at: number
  resolved_at: number | null
}

export interface CalendarSyncConflictView {
  id: string
  accountId: string
  accountName: string
  provider: CalendarProvider
  linkId: string
  vaultPath: string
  eventId: string
  externalUid: string
  base: CalendarConflictSide | null
  local: CalendarConflictSide
  remote: CalendarConflictSide
  status: 'pending' | 'resolved'
  resolution: ConflictResolution | null
  createdAt: number
  resolvedAt: number | null
}

export interface CreateCalendarAccountInput {
  provider: CalendarProvider
  name: string
  url?: string
  calendarId?: string
  sourceId?: string
  direction?: CalendarDirection
  pushNewLocalEvents?: boolean
  timezone?: string
  pollIntervalSec?: number
  credentials?: Record<string, unknown>
}

export interface PatchCalendarAccountInput {
  name?: string
  url?: string | null
  calendarId?: string | null
  sourceId?: string | null
  direction?: CalendarDirection
  pushNewLocalEvents?: boolean
  timezone?: string
  pollIntervalSec?: number
  paused?: boolean
  credentials?: Record<string, unknown>
}

export interface SyncAccountResult {
  ok: true
  accountId: string
  pulled: number
  created: number
  updated: number
  pushed: number
  conflicts: number
  syncedAt: number
}

interface NormalizedRemoteEvent {
  externalUid: string
  rawUid: string
  remoteHref: string | null
  remoteEtag: string | null
  event: Omit<CalEvent, 'id' | 'doc'>
}

function toSnapshot(ev: Pick<CalEvent, 'title' | 'start' | 'end' | 'allDay' | 'location' | 'people' | 'status'>): CalendarConflictSide {
  return {
    title: ev.title,
    start: ev.start,
    end: ev.end,
    ...(ev.allDay ? { allDay: true } : {}),
    ...(ev.location ? { location: ev.location } : {}),
    ...(ev.people?.length ? { people: [...ev.people] } : {}),
    status: ev.status,
  }
}

function snapshotHash(s: CalendarConflictSide): string {
  return calendarEventHash({
    title: s.title,
    start: s.start,
    end: s.end,
    allDay: s.allDay,
    location: s.location,
    people: s.people,
    status: s.deleted ? 'cancelled' : s.status,
  })
}

/**
 * Compute the exact `calendarEventHash` produced after Markdown serialization & re-parsing,
 * preventing echo loops and false conflicts when external titles/locations contain newlines,
 * consecutive spaces, or comment markers normalized by `serializeEvent`.
 */
function roundTrippedLocalHash(ev: CalEvent, vaultPath: string): string {
  const line = appendEvent('', ev, { docPath: vaultPath })
  const parsed = parseEvents(vaultPath, line)[0]
  return calendarEventHash(parsed ?? ev)
}

function cleanCreds(raw: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!raw) return {}
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined || v === null) continue
    if (typeof v === 'string' && v.trim() === '') continue
    out[k] = v
  }
  return out
}

export interface CalendarSyncDeps {
  db: Db
  cfg: Config
  log: Log
  hub?: Hub | undefined
  vault?: SecretVault | undefined
  docDeps: DocDeps
  fetchFn?: typeof fetch | undefined
  now?: (() => number) | undefined
}

export class CalendarSyncService {
  private readonly db: Db
  private readonly cfg: Config
  private readonly log: Log
  private readonly hub: Hub | undefined
  private readonly vault: SecretVault
  private readonly docDeps: DocDeps
  private readonly fetchFn: typeof fetch
  private readonly now: () => number
  private readonly queue = new KeyedQueue()
  private readonly activeSyncPaths = new Map<string, number>()
  private readonly inflightJobs = new Set<Promise<unknown>>()
  private timer: ReturnType<typeof setInterval> | undefined
  private offCommit: (() => void) | undefined
  private pollBusy = false
  private ac: AbortController | undefined

  private enterSyncPath(path: string): void {
    this.activeSyncPaths.set(path, (this.activeSyncPaths.get(path) ?? 0) + 1)
  }

  private leaveSyncPath(path: string): void {
    const next = (this.activeSyncPaths.get(path) ?? 0) - 1
    if (next <= 0) this.activeSyncPaths.delete(path)
    else this.activeSyncPaths.set(path, next)
  }

  constructor(deps: CalendarSyncDeps) {
    this.db = deps.db
    this.cfg = deps.cfg
    this.log = deps.log
    this.hub = deps.hub
    this.vault = deps.vault ?? SecretVault.fromDataDir(deps.cfg.AA_DATA_DIR, deps.cfg.AA_SOURCE_SECRET_KEY)
    this.docDeps = deps.docDeps
    this.fetchFn = deps.fetchFn ?? fetch
    this.now = deps.now ?? Date.now
  }

  private get urlOpts() {
    return {
      allowInsecureHttp: this.cfg.AA_CALENDAR_ALLOW_INSECURE_HTTP,
      allowLoopback: this.cfg.AA_CALENDAR_ALLOW_LOOPBACK,
    }
  }

  private track<T>(p: Promise<T>): Promise<T> {
    this.inflightJobs.add(p)
    void p.finally(() => this.inflightJobs.delete(p))
    return p
  }

  start(): void {
    if (this.timer) return
    this.ac = new AbortController()
    this.offCommit = onDocCommitted(this.db, (paths) => {
      const relevant = paths.filter((p) => !this.activeSyncPaths.has(p) && (p.startsWith('calendar/') || /^calendar\/\d{4}-\d{2}$/.test(p)))
      if (relevant.length === 0) return
      for (const p of relevant) {
        void this.track(
          this.queue.run(`push:${p}`, () => this.pushVaultPath(p)).catch((err: unknown) => {
            this.log.warn({ path: p, err: safeErrMsg(err) }, 'calendar outbound push failed')
          }),
        )
      }
    })
    this.timer = setInterval(() => {
      void this.pollDueAccounts()
    }, 30_000)
    this.timer.unref()
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    this.offCommit?.()
    this.offCommit = undefined
    this.ac?.abort()
    this.ac = undefined
    await Promise.allSettled([...this.inflightJobs])
  }

  private async pollDueAccounts(): Promise<void> {
    if (this.pollBusy || this.ac?.signal.aborted) return
    this.pollBusy = true
    try {
      const now = this.now()
      const rows = (
        await this.db.query<CalendarSyncAccountRow>(
          `SELECT * FROM calendar_sync_accounts WHERE paused = false AND (last_sync_at IS NULL OR last_sync_at + poll_interval_sec::bigint * 1000 <= $1) ORDER BY COALESCE(last_sync_at, 0) ASC`,
          [now],
        )
      ).rows
      for (const acc of rows) {
        if (this.ac?.signal.aborted) break
        await this.track(
          this.syncAccount(acc.id).catch((err: unknown) => {
            this.log.warn({ accountId: acc.id, provider: acc.provider, err: safeErrMsg(err) }, 'scheduled calendar sync failed')
          }),
        )
      }
    } finally {
      this.pollBusy = false
    }
  }

  private accountView(row: CalendarSyncAccountRow, conflictCount: number): CalendarSyncAccountView {
    return {
      id: row.id,
      provider: row.provider,
      name: row.name,
      url: row.url,
      calendarId: row.calendar_id,
      sourceId: row.source_id,
      direction: row.direction,
      pushNewLocalEvents: row.push_new_local_events,
      timezone: row.timezone,
      pollIntervalSec: row.poll_interval_sec,
      paused: row.paused,
      lastSyncAt: row.last_sync_at,
      status: row.paused ? 'paused' : row.status,
      lastErrorCode: row.last_error_code,
      lastError: row.last_error,
      hasCredentials: Boolean(row.credentials_enc) || Boolean(row.source_id),
      conflictCount,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  async listAccounts(): Promise<CalendarSyncAccountView[]> {
    const rows = (
      await this.db.query<CalendarSyncAccountRow & { conflict_count: number }>(
        `SELECT a.*,
                COALESCE((SELECT count(*)::int FROM calendar_sync_conflicts c WHERE c.account_id = a.id AND c.status = 'pending'), 0) AS conflict_count
           FROM calendar_sync_accounts a
          ORDER BY a.created_at DESC, a.id`,
      )
    ).rows
    return rows.map((r) => this.accountView(r, r.conflict_count))
  }

  async getAccountView(id: string): Promise<CalendarSyncAccountView> {
    const row = (
      await this.db.query<CalendarSyncAccountRow & { conflict_count: number }>(
        `SELECT a.*,
                COALESCE((SELECT count(*)::int FROM calendar_sync_conflicts c WHERE c.account_id = a.id AND c.status = 'pending'), 0) AS conflict_count
           FROM calendar_sync_accounts a
          WHERE a.id = $1`,
        [id],
      )
    ).rows[0]
    if (!row) throw new ProtocolError('E_NOT_FOUND', 'calendar sync account not found')
    return this.accountView(row, row.conflict_count)
  }

  private redeemClaimIfPresent(rawCreds: Record<string, unknown> | undefined): Record<string, unknown> {
    const creds = cleanCreds(rawCreds)
    const token = typeof creds['claimToken'] === 'string' ? creds['claimToken'].trim() : ''
    let merged: Record<string, unknown>
    if (token) {
      delete creds['claimToken']
      if (!this.hub?.sources) {
        throw new ProtocolError('E_CONNECTOR_CONFIG', 'OAuth claim redemption is unavailable')
      }
      const redeemed = this.hub.sources.redeemOAuthClaim(token)
      merged = {
        ...redeemed.config,
        ...redeemed.secret,
        ...creds,
      }
    } else {
      merged = creds
    }
    if (typeof merged['apiBase'] === 'string') {
      merged['apiBase'] = validateCalendarUrl(merged['apiBase'], this.urlOpts).toString().replace(/\/+$/, '')
    }
    if (typeof merged['tokenUrl'] === 'string') {
      merged['tokenUrl'] = validateCalendarUrl(merged['tokenUrl'], this.urlOpts).toString()
    }
    return merged
  }

  async createAccount(input: CreateCalendarAccountInput): Promise<CalendarSyncAccountView> {
    const direction: CalendarDirection = input.provider === 'ics' ? 'pull' : (input.direction ?? 'bidirectional')
    let normalizedUrl: string | null = null
    if (input.provider === 'ics' || input.provider === 'caldav') {
      if (!input.url) throw new ProtocolError('E_VALIDATION', `${input.provider} account requires url`)
      normalizedUrl = validateCalendarUrl(input.url, this.urlOpts).toString()
    } else if (input.url) {
      normalizedUrl = validateCalendarUrl(input.url, this.urlOpts).toString()
    }
    if (input.provider === 'feishu' && input.sourceId) {
      const src = (await this.db.query(`SELECT id FROM information_sources WHERE id = $1`, [input.sourceId])).rows[0]
      if (!src) throw new ProtocolError('E_NOT_FOUND', 'linked Feishu source not found')
    }
    const creds = this.redeemClaimIfPresent(input.credentials)
    const credsEnc = Object.keys(creds).length > 0 ? this.vault.encryptJson(creds) : null
    const id = newId('calacc')
    const now = this.now()
    await this.db.query(
      `INSERT INTO calendar_sync_accounts(
         id, provider, name, url, calendar_id, source_id, credentials_enc,
         direction, push_new_local_events, timezone, poll_interval_sec, paused, status, created_at, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,false,'idle',$12,$12)`,
      [
        id,
        input.provider,
        input.name.trim(),
        normalizedUrl,
        input.calendarId?.trim() || (input.provider === 'feishu' ? 'primary' : null),
        input.sourceId ?? null,
        credsEnc,
        direction,
        input.pushNewLocalEvents ?? false,
        input.timezone?.trim() || 'Asia/Shanghai',
        input.pollIntervalSec ?? 300,
        now,
      ],
    )
    return this.getAccountView(id)
  }

  async patchAccount(id: string, input: PatchCalendarAccountInput): Promise<CalendarSyncAccountView> {
    const cur = (await this.db.query<CalendarSyncAccountRow>(`SELECT * FROM calendar_sync_accounts WHERE id = $1`, [id])).rows[0]
    if (!cur) throw new ProtocolError('E_NOT_FOUND', 'calendar sync account not found')

    let nextUrl = cur.url
    if (input.url !== undefined) {
      if (input.url === null) {
        if (cur.provider === 'ics' || cur.provider === 'caldav') {
          throw new ProtocolError('E_VALIDATION', `${cur.provider} account requires url`)
        }
        nextUrl = null
      } else {
        nextUrl = validateCalendarUrl(input.url, this.urlOpts).toString()
      }
    }
    if (input.sourceId !== undefined && input.sourceId !== null) {
      const src = (await this.db.query(`SELECT id FROM information_sources WHERE id = $1`, [input.sourceId])).rows[0]
      if (!src) throw new ProtocolError('E_NOT_FOUND', 'linked source not found')
    }
    let nextCredsEnc = cur.credentials_enc
    if (input.credentials !== undefined) {
      const existingCreds = cur.credentials_enc ? this.vault.decryptJson(cur.credentials_enc) : {}
      const merged = { ...existingCreds, ...this.redeemClaimIfPresent(input.credentials) }
      nextCredsEnc = Object.keys(merged).length > 0 ? this.vault.encryptJson(merged) : null
    }
    const nextCalendarId = input.calendarId === undefined ? cur.calendar_id : input.calendarId
    const resetCursors = nextUrl !== cur.url || nextCalendarId !== cur.calendar_id
    const nextDirection: CalendarDirection =
      cur.provider === 'ics' ? 'pull' : (input.direction ?? cur.direction)
    const nextPaused = input.paused ?? cur.paused
    const nextStatus = nextPaused ? 'paused' : cur.status === 'paused' ? 'idle' : cur.status

    await this.db.query(
      `UPDATE calendar_sync_accounts
          SET name = $2,
              url = $3,
              calendar_id = $4,
              source_id = $5,
              credentials_enc = $6,
              direction = $7,
              push_new_local_events = $8,
              timezone = $9,
              poll_interval_sec = $10,
              paused = $11,
              status = $12,
              etag = CASE WHEN $14 THEN NULL ELSE etag END,
              last_modified = CASE WHEN $14 THEN NULL ELSE last_modified END,
              ctag = CASE WHEN $14 THEN NULL ELSE ctag END,
              sync_token = CASE WHEN $14 THEN NULL ELSE sync_token END,
              updated_at = $13
        WHERE id = $1`,
      [
        id,
        input.name?.trim() || cur.name,
        nextUrl,
        nextCalendarId,
        input.sourceId === undefined ? cur.source_id : input.sourceId,
        nextCredsEnc,
        nextDirection,
        input.pushNewLocalEvents ?? cur.push_new_local_events,
        input.timezone?.trim() || cur.timezone,
        input.pollIntervalSec ?? cur.poll_interval_sec,
        nextPaused,
        nextStatus,
        this.now(),
        resetCursors,
      ],
    )
    // Keep `daily_oauth_tokens` in sync when Feishu credentials are rotated or cleared via `patchAccount()`,
    // so stale migrated tokens never shadow newly saved account credentials.
    if (cur.provider === 'feishu' && input.credentials !== undefined) {
      if (nextCredsEnc) {
        const cfgObj = nextUrl ? { apiBase: nextUrl } : {}
        await this.db.query(
          `INSERT INTO daily_oauth_tokens (id, provider, account_id, config_json, secret_enc, created_at, updated_at)
           VALUES ($1, 'feishu', $2, $3::jsonb, $4, $5, $5)
           ON CONFLICT (provider, account_id) WHERE account_id IS NOT NULL DO UPDATE SET
             config_json = COALESCE(daily_oauth_tokens.config_json, '{}'::jsonb) || EXCLUDED.config_json,
             secret_enc = EXCLUDED.secret_enc,
             updated_at = EXCLUDED.updated_at`,
          [newId('dot'), id, JSON.stringify(cfgObj), nextCredsEnc, this.now()],
        ).catch(() => undefined)
      } else {
        await this.db.query(
          `DELETE FROM daily_oauth_tokens WHERE provider = 'feishu' AND account_id = $1`,
          [id],
        ).catch(() => undefined)
      }
    }
    return this.getAccountView(id)
  }

  async deleteAccount(id: string): Promise<void> {
    await this.queue.run(`acc:${id}`, async () => {
      const acc = (
        await this.db.query<{ id: string; provider: CalendarProvider; name: string }>(
          `SELECT id, provider, name FROM calendar_sync_accounts WHERE id = $1`,
          [id],
        )
      ).rows[0]
      if (!acc) throw new ProtocolError('E_NOT_FOUND', 'calendar sync account not found')

      const conflictedLinks = (
        await this.db.query<{ vault_path: string; event_id: string }>(
          `SELECT vault_path, event_id FROM calendar_event_links WHERE account_id = $1 AND conflict_state = 'conflict'`,
          [id],
        )
      ).rows

      await this.db.query(`DELETE FROM calendar_sync_accounts WHERE id = $1`, [id])

      if (conflictedLinks.length > 0) {
        const byPath = new Map<string, string[]>()
        for (const l of conflictedLinks) {
          const arr = byPath.get(l.vault_path) ?? []
          arr.push(l.event_id)
          byPath.set(l.vault_path, arr)
        }
        for (const [vaultPath, eventIds] of byPath) {
          for (let attempt = 0; attempt < 3; attempt++) {
            const doc = await getDoc(this.db, vaultPath)
            if (!doc) break
            let nextBody = doc.body
            for (const eid of eventIds) {
              nextBody = applyEventPatch(nextBody, eid, { conflictWith: undefined }, { docPath: vaultPath })
            }
            if (nextBody === doc.body) break
            const ok = await this.commitSyncDoc(acc.provider, acc.name, vaultPath, nextBody, doc.revision, doc.lang).catch(() => true)
            if (ok) break
          }
        }
      }
      inboxBus.emit()
    })
  }

  async syncAccount(accountId: string): Promise<SyncAccountResult> {
    return this.queue.run(`acc:${accountId}`, () => this.syncAccountLocked(accountId))
  }

  private decryptCreds(row: CalendarSyncAccountRow): Record<string, unknown> {
    if (!row.credentials_enc) return {}
    try {
      return this.vault.decryptJson(row.credentials_enc)
    } catch {
      return {}
    }
  }

  private async syncAccountLocked(accountId: string): Promise<SyncAccountResult> {
    const acc = (
      await this.db.query<CalendarSyncAccountRow>(`SELECT * FROM calendar_sync_accounts WHERE id = $1`, [accountId])
    ).rows[0]
    if (!acc) throw new ProtocolError('E_NOT_FOUND', 'calendar sync account not found')

    await this.db.query(`UPDATE calendar_sync_accounts SET status = 'syncing', updated_at = $2 WHERE id = $1`, [
      accountId,
      this.now(),
    ])

    const signal = this.ac?.signal
    const tag = `${acc.provider}:${acc.id}`
    let pulled = 0
    let created = 0
    let updated = 0
    let pushed = 0
    let conflicts = 0

    try {
      const creds = this.decryptCreds(acc)
      let rawRemoteEvents: NormalizedRemoteEvent[] = []
      let remoteRawUids = new Set<string>()
      let deletedHrefs = new Set<string>()
      let deletionScope: 'none' | 'all' | 'time-range' = 'none'
      let expandWindow: { startDay: string; endDay: string } | null = null
      let nextEtag = acc.etag
      let nextLastModified = acc.last_modified
      let nextCtag = acc.ctag
      let nextSyncToken = acc.sync_token
      let resolvedCalId = acc.calendar_id

      if (acc.provider === 'ics') {
        if (!acc.url) throw new ProtocolError('E_CONNECTOR_CONFIG', 'ICS account missing url')
        const res = await pullIcsFeed({
          url: acc.url,
          timezone: acc.timezone,
          etag: acc.etag,
          lastModified: acc.last_modified,
          creds: creds as IcsCredentials,
          ...this.urlOpts,
          signal,
          fetchFn: this.fetchFn,
          now: this.now(),
        })
        if (!res.notModified) {
          nextEtag = res.etag
          nextLastModified = res.lastModified
          remoteRawUids = new Set(res.calendar.rawUids)
          deletionScope = 'all'
          expandWindow = res.expandWindow
          rawRemoteEvents = res.calendar.events.map((ev) => ({
            externalUid: ev.occurrenceKey,
            rawUid: ev.uid,
            remoteHref: null,
            remoteEtag: null,
            event: {
              title: ev.summary,
              start: ev.start,
              end: ev.end,
              ...(ev.allDay ? { allDay: true } : {}),
              status: ev.status,
              ...(ev.location ? { location: ev.location } : {}),
              ...(ev.attendees?.length ? { people: ev.attendees } : {}),
              by: 'sync',
              syncedTo: tag,
            },
          }))
        }
      } else if (acc.provider === 'caldav') {
        if (!acc.url) throw new ProtocolError('E_CONNECTOR_CONFIG', 'CalDAV account missing url')
        const res = await pullCaldav({
          url: acc.url,
          creds: creds as CaldavCredentials,
          ctag: acc.ctag,
          syncToken: acc.sync_token,
          timezone: acc.timezone,
          ...this.urlOpts,
          signal,
          fetchFn: this.fetchFn,
          now: this.now(),
        })
        if (!res.unchanged) {
          nextCtag = res.ctag
          nextSyncToken = res.syncToken
          deletedHrefs = new Set(res.deletedHrefs)
          expandWindow = res.expandWindow
          deletionScope = res.syncMode === 'incremental' ? 'none' : res.syncMode === 'time-range' ? 'time-range' : 'all'
          for (const r of res.resources) {
            for (const u of r.rawUids) remoteRawUids.add(u)
            for (const ev of r.events) {
              rawRemoteEvents.push({
                externalUid: ev.occurrenceKey,
                rawUid: ev.uid,
                remoteHref: r.href,
                remoteEtag: r.etag,
                event: {
                  title: ev.summary,
                  start: ev.start,
                  end: ev.end,
                  ...(ev.allDay ? { allDay: true } : {}),
                  status: ev.status,
                  ...(ev.location ? { location: ev.location } : {}),
                  ...(ev.attendees?.length ? { people: ev.attendees } : {}),
                  by: 'sync',
                  syncedTo: tag,
                },
              })
            }
          }
        }
      } else if (acc.provider === 'feishu') {
        const ctx = await resolveAccountFeishuContext({
          db: this.db,
          vault: this.vault,
          accountId: acc.id,
          sourceId: acc.source_id,
          url: acc.url,
          credentialsEnc: acc.credentials_enc,
          ...this.urlOpts,
          signal,
          fetchFn: this.fetchFn,
        })
        resolvedCalId = await resolveFeishuCalendarId(ctx, acc.calendar_id, {
          ...this.urlOpts,
          signal,
          fetchFn: this.fetchFn,
        })
        const res = await pullFeishuEvents(ctx, {
          calendarId: resolvedCalId,
          syncToken: acc.sync_token,
          timezone: acc.timezone,
          ...this.urlOpts,
          signal,
          fetchFn: this.fetchFn,
          now: this.now(),
        })
        nextSyncToken = res.syncToken
        deletedHrefs = new Set(res.deletedEventIds)
        rawRemoteEvents = res.events.map((ev) => ({
          externalUid: ev.externalUid,
          rawUid: ev.externalUid,
          remoteHref: ev.remoteHref,
          remoteEtag: ev.remoteEtag,
          event: {
            title: ev.title,
            start: ev.start,
            end: ev.end,
            ...(ev.allDay ? { allDay: true } : {}),
            status: ev.status,
            ...(ev.location ? { location: ev.location } : {}),
            by: 'sync',
            syncedTo: tag,
          },
        }))
      }

      // Deduplicate by externalUid (last-write-wins) so duplicate UIDs in a single feed/paginated pull never orphan duplicate Markdown lines.
      const dedupMap = new Map<string, NormalizedRemoteEvent>()
      for (const item of rawRemoteEvents) dedupMap.set(item.externalUid, item)
      const remoteEvents = [...dedupMap.values()]

      pulled = remoteEvents.length

      // Load existing links for this account
      const existingLinks = (
        await this.db.query<CalendarEventLinkRow>(`SELECT * FROM calendar_event_links WHERE account_id = $1`, [accountId])
      ).rows
      const linkByUid = new Map(existingLinks.map((l) => [l.external_uid, l]))

      // Lazy doc cache for checking whether a CalDAV time-range link falls inside `expandWindow`
      const cachedDocEvents = new Map<string, Map<string, CalEvent>>()
      const getCachedLocalEv = async (vp: string, eid: string): Promise<CalEvent | undefined> => {
        let map = cachedDocEvents.get(vp)
        if (!map) {
          const d = await getDoc(this.db, vp)
          map = new Map((d ? parseEvents(vp, d.body) : []).map((e) => [e.id, e]))
          cachedDocEvents.set(vp, map)
        }
        return map.get(eid)
      }

      // Synthesize remote cancellations for deleted resources, full-feed removals, or EXDATE'd in-window RRULE occurrences
      const seenRemoteUids = new Set(remoteEvents.map((r) => r.externalUid))
      const cancelPaths = new Set<string>()
      const pendingCancellations = new Map<string, CalendarEventLinkRow[]>()

      for (const link of existingLinks) {
        if (seenRemoteUids.has(link.external_uid)) continue
        const hashIdx = link.external_uid.indexOf('#')
        const baseUid = hashIdx >= 0 ? link.external_uid.slice(0, hashIdx) : link.external_uid
        const occDay = hashIdx >= 0 ? link.external_uid.slice(hashIdx + 1, hashIdx + 11) : null
        const hasValidOccDay = Boolean(occDay && /^\d{4}-\d{2}-\d{2}$/.test(occDay))
        const isOccInWindow = Boolean(hasValidOccDay && expandWindow && occDay! >= expandWindow.startDay && occDay! <= expandWindow.endDay)

        const isDeletedHref =
          (link.remote_href !== null && deletedHrefs.has(link.remote_href)) ||
          (acc.provider === 'feishu' && deletedHrefs.has(link.external_uid))

        let isMissing = false
        if (remoteRawUids.has(baseUid)) {
          // Recurring master still exists remotely, but this specific in-window occurrence disappeared (e.g. EXDATE / RRULE edit).
          if (isOccInWindow) isMissing = true
        } else if (deletionScope === 'all') {
          isMissing = true
        } else if (deletionScope === 'time-range' && expandWindow) {
          // CalDAV REPORT calendar-query only returns events overlapping [expandWindow.startDay, expandWindow.endDay].
          // NEVER cancel historical or far-future events outside that queried time-range!
          if (hasValidOccDay) {
            isMissing = isOccInWindow
          } else {
            const localEv = await getCachedLocalEv(link.vault_path, link.event_id)
            if (localEv) {
              const evStartDay = localEv.start.slice(0, 10)
              const evEndDay = localEv.end.slice(0, 10)
              isMissing = evEndDay >= expandWindow.startDay && evStartDay <= expandWindow.endDay
            } else {
              const month = link.vault_path.startsWith('calendar/') ? link.vault_path.slice('calendar/'.length) : ''
              isMissing = Boolean(month && month >= expandWindow.startDay.slice(0, 7) && month <= expandWindow.endDay.slice(0, 7))
            }
          }
        }

        if (isDeletedHref || isMissing) {
          cancelPaths.add(link.vault_path)
          const arr = pendingCancellations.get(link.vault_path) ?? []
          arr.push(link)
          pendingCancellations.set(link.vault_path, arr)
        }
      }

      // Handle cross-month reschedules before per-month inbound writes so moving an event from YYYY-MM to another YYYY-MM
      // migrates cleanly instead of triggering a bogus local-deleted conflict.
      const remainingRemote: NormalizedRemoteEvent[] = []
      for (const r of remoteEvents) {
        const vp = eventDocPath(r.event)
        const existing = linkByUid.get(r.externalUid)
        if (existing && existing.vault_path !== vp) {
          const moved = await this.moveEventAcrossMonths(acc, tag, existing, r, vp)
          if (moved.handled) {
            updated += moved.updated
            conflicts += moved.conflicts
            continue
          }
        }
        remainingRemote.push(r)
      }

      // Group incoming events by target vault path (`calendar/YYYY-MM`)
      const byPath = new Map<string, NormalizedRemoteEvent[]>()
      for (const r of remainingRemote) {
        const vp = eventDocPath(r.event)
        const arr = byPath.get(vp) ?? []
        arr.push(r)
        byPath.set(vp, arr)
      }
      const allPaths = new Set<string>([...byPath.keys(), ...cancelPaths])

      for (const vaultPath of allPaths) {
        const items = byPath.get(vaultPath) ?? []
        const cancels = pendingCancellations.get(vaultPath) ?? []
        const res = await this.applyPathInbound(acc, tag, vaultPath, items, cancels, linkByUid)
        created += res.created
        updated += res.updated
        conflicts += res.conflicts
      }

      // Bidirectional outbound push for locally modified clean links (and new local events if opted in)
      if (acc.direction === 'bidirectional') {
        const refreshedLinks = (
          await this.db.query<CalendarEventLinkRow>(
            `SELECT * FROM calendar_event_links WHERE account_id = $1 AND conflict_state = 'clean'`,
            [accountId],
          )
        ).rows
        const pushPaths = new Set(refreshedLinks.map((l) => l.vault_path))
        if (acc.push_new_local_events) {
          const docRows = (
            await this.db.query<{ path: string }>(`SELECT path FROM documents WHERE path LIKE 'calendar/%'`)
          ).rows
          for (const d of docRows) {
            if (/^calendar\/\d{4}-\d{2}$/.test(d.path)) pushPaths.add(d.path)
          }
        }
        for (const p of pushPaths) {
          const pRes = await this.pushPathForAccount(acc, p, resolvedCalId ?? acc.calendar_id)
          pushed += pRes.pushed
          conflicts += pRes.conflicts
        }
      }

      const syncedAt = this.now()
      await this.db.query(
        `UPDATE calendar_sync_accounts
            SET calendar_id = COALESCE($2, calendar_id),
                etag = $3,
                last_modified = $4,
                ctag = $5,
                sync_token = $6,
                last_sync_at = $7,
                status = CASE WHEN paused THEN 'paused' ELSE 'connected' END,
                last_error_code = NULL,
                last_error = NULL,
                updated_at = $7
          WHERE id = $1`,
        [accountId, resolvedCalId, nextEtag, nextLastModified, nextCtag, nextSyncToken, syncedAt],
      )

      return { ok: true, accountId, pulled, created, updated, pushed, conflicts, syncedAt }
    } catch (err) {
      const code = err instanceof ProtocolError ? err.code : 'E_CONNECTOR_UNAVAILABLE'
      const msg = safeErrMsg(err)
      const nextStatus = code === 'E_CONNECTOR_AUTH' ? 'auth_required' : 'error'
      await this.db.query(
        `UPDATE calendar_sync_accounts
            SET status = $2, last_error_code = $3, last_error = $4, updated_at = $5
          WHERE id = $1`,
        [accountId, nextStatus, code, msg, this.now()],
      ).catch(() => {})
      throw err
    }
  }

  private async commitSyncDoc(
    provider: CalendarProvider,
    accountName: string,
    vaultPath: string,
    body: string,
    baseRevision: number,
    lang: 'zh' | 'en',
  ): Promise<boolean> {
    this.enterSyncPath(vaultPath)
    try {
      const r = await commit(
        {
          session: `sync:${provider}`,
          lang,
          source: 'sync',
          writes: [{ path: vaultPath, body, base_revision: baseRevision }],
          description: `Calendar sync (${accountName})`,
          docScope: [],
        },
        this.docDeps,
      )
      if (!r.ok) {
        if (r.code === 'E_CONFLICT') return false
        throw new ProtocolError('E_INTERNAL', `calendar sync commit failed (${r.code})`, { issues: r.issues as unknown as JsonValue })
      }
      return true
    } finally {
      this.leaveSyncPath(vaultPath)
    }
  }

  private async moveEventAcrossMonths(
    acc: CalendarSyncAccountRow,
    tag: string,
    existing: CalendarEventLinkRow,
    item: NormalizedRemoteEvent,
    targetPath: string,
  ): Promise<{ handled: boolean; updated: number; conflicts: number }> {
    const oldDoc = await getDoc(this.db, existing.vault_path)
    const oldEvents = oldDoc ? parseEvents(existing.vault_path, oldDoc.body) : []
    const oldLocalEv = oldEvents.find((e) => e.id === existing.event_id)
    if (!oldLocalEv) return { handled: false, updated: 0, conflicts: 0 }

    const rHash = calendarEventHash(item.event)
    const lHash = calendarEventHash(oldLocalEv)
    const localChanged = lHash !== existing.local_hash
    const now = this.now()

    if (localChanged && lHash !== rHash) {
      // Concurrent local edit in old month + remote reschedule to new month -> conflict on old path
      await this.annotateConflictWithRetry(acc, existing.vault_path, oldLocalEv.id, existing.id)
      await this.recordConflict(
        acc,
        existing,
        existing.vault_path,
        oldLocalEv.id,
        toSnapshot(oldLocalEv),
        toSnapshot(item.event),
        item.remoteEtag,
        item.remoteHref,
      )
      inboxBus.emit()
      return { handled: true, updated: 0, conflicts: 1 }
    }

    // Remove from old month doc
    for (let attempt = 0; attempt < 5; attempt++) {
      const curOld = await getDoc(this.db, existing.vault_path)
      if (!curOld) break
      const removedBody = removeEvent(curOld.body, existing.event_id, { docPath: existing.vault_path })
      if (removedBody === curOld.body) break
      const ok = await this.commitSyncDoc(acc.provider, acc.name, existing.vault_path, removedBody, curOld.revision, curOld.lang)
      if (ok) break
    }

    // Append to new month doc
    const targetMonth = targetPath.startsWith('calendar/') ? targetPath.slice('calendar/'.length) : new Date(now).toISOString().slice(0, 7)
    const today = new Date(now).toISOString().slice(0, 10)
    let nextEventId = existing.event_id
    let storedLocalHash = rHash
    for (let attempt = 0; attempt < 5; attempt++) {
      const curNew = await getDoc(this.db, targetPath)
      const baseRev = curNew?.revision ?? 0
      const origBody = curNew?.body ?? ''
      let nextBody = origBody || newCalendarDoc(targetMonth, targetMonth, today)
      const existingIds = new Set(parseEvents(targetPath, nextBody).map((e) => e.id))
      nextEventId = existing.event_id
      let suffix = 1
      while (existingIds.has(nextEventId)) {
        nextEventId = `${deterministicSyncEventId(acc.id, item.externalUid)}_${String(suffix++)}`
      }
      const ev: CalEvent = { ...item.event, id: nextEventId, by: 'sync', syncedTo: tag }
      nextBody = appendEvent(nextBody, ev, { docPath: targetPath })
      storedLocalHash = roundTrippedLocalHash(ev, targetPath)
      const ok = await this.commitSyncDoc(acc.provider, acc.name, targetPath, nextBody, baseRev, curNew?.lang ?? 'zh')
      if (ok) break
    }

    await this.db.query(
      `UPDATE calendar_event_links
          SET vault_path = $2,
              event_id = $3,
              remote_href = $4,
              remote_etag = $5,
              local_hash = $6,
              remote_hash = $7,
              conflict_state = 'clean',
              last_synced_at = $8
        WHERE id = $1`,
      [existing.id, targetPath, nextEventId, item.remoteHref, item.remoteEtag, storedLocalHash, rHash, now],
    )
    if (existing.conflict_state === 'conflict') {
      await this.db.query(`DELETE FROM calendar_sync_conflicts WHERE link_id = $1 AND status = 'pending'`, [existing.id])
    }
    return { handled: true, updated: 1, conflicts: 0 }
  }

  private async applyPathInbound(
    acc: CalendarSyncAccountRow,
    tag: string,
    vaultPath: string,
    items: NormalizedRemoteEvent[],
    cancellations: CalendarEventLinkRow[],
    linkByUid: Map<string, CalendarEventLinkRow>,
  ): Promise<{ created: number; updated: number; conflicts: number }> {
    const month = vaultPath.startsWith('calendar/') ? vaultPath.slice('calendar/'.length) : new Date(this.now()).toISOString().slice(0, 7)
    const today = new Date(this.now()).toISOString().slice(0, 10)

    for (let attempt = 0; attempt < 5; attempt++) {
      const current = await getDoc(this.db, vaultPath)
      const baseRev = current?.revision ?? 0
      const origBody = current?.body ?? ''
      let nextBody = origBody || newCalendarDoc(month, month, today)
      const localEvents = parseEvents(vaultPath, nextBody)
      const localById = new Map(localEvents.map((e) => [e.id, e]))

      let created = 0
      let updated = 0
      let conflicts = 0
      const dbOps: Array<() => Promise<void>> = []

      for (const item of items) {
        const rHash = calendarEventHash(item.event)
        const existing = linkByUid.get(item.externalUid)
        const now = this.now()

        if (!existing) {
          if (item.event.status === 'cancelled') continue
          let eventId = deterministicSyncEventId(acc.id, item.externalUid)
          let suffix = 1
          while (localById.has(eventId)) {
            eventId = `${deterministicSyncEventId(acc.id, item.externalUid)}_${String(suffix++)}`
          }
          const ev: CalEvent = { ...item.event, id: eventId, by: 'sync', syncedTo: tag }
          nextBody = appendEvent(nextBody, ev, { docPath: vaultPath })
          localById.set(eventId, ev)
          const storedLocalHash = roundTrippedLocalHash(ev, vaultPath)
          created++
          const linkId = newId('calnk')
          dbOps.push(async () => {
            await this.db.query(
              `INSERT INTO calendar_event_links(id, account_id, external_uid, remote_href, remote_etag, vault_path, event_id, local_hash, remote_hash, conflict_state, last_synced_at)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'clean',$10)
               ON CONFLICT (account_id, external_uid) DO UPDATE
               SET remote_href = EXCLUDED.remote_href, remote_etag = EXCLUDED.remote_etag, vault_path = EXCLUDED.vault_path,
                   event_id = EXCLUDED.event_id, local_hash = EXCLUDED.local_hash, remote_hash = EXCLUDED.remote_hash,
                   conflict_state = 'clean', last_synced_at = EXCLUDED.last_synced_at`,
              [linkId, acc.id, item.externalUid, item.remoteHref, item.remoteEtag, vaultPath, eventId, storedLocalHash, rHash, now],
            )
          })
          continue
        }

        const localEv = localById.get(existing.event_id)
        if (!localEv) {
          // Local event was removed from Markdown by human/agent.
          const remoteChanged = rHash !== existing.remote_hash
          if (remoteChanged && item.event.status !== 'cancelled') {
            conflicts++
            const remoteSnap = toSnapshot(item.event)
            const localSnap: CalendarConflictSide = { ...remoteSnap, status: 'cancelled', deleted: true }
            dbOps.push(() => this.recordConflict(acc, existing, vaultPath, existing.event_id, localSnap, remoteSnap, item.remoteEtag, item.remoteHref))
          } else if (acc.direction === 'pull' && item.event.status !== 'cancelled') {
            // Re-materialize if pull-only and still active? Or leave suppressed unless explicitly resolved.
          }
          continue
        }

        const lHash = calendarEventHash(localEv)
        const localChanged = lHash !== existing.local_hash
        const remoteChanged = rHash !== existing.remote_hash

        if (!localChanged && !remoteChanged) {
          if (existing.remote_etag !== item.remoteEtag || existing.remote_href !== item.remoteHref) {
            dbOps.push(async () => {
              await this.db.query(
                `UPDATE calendar_event_links SET remote_href = $2, remote_etag = $3, last_synced_at = $4 WHERE id = $1`,
                [existing.id, item.remoteHref, item.remoteEtag, now],
              )
            })
          }
          continue
        }

        const remoteRoundedHash = roundTrippedLocalHash({ ...item.event, id: localEv.id, by: 'sync', syncedTo: tag }, vaultPath)

        if (remoteChanged && !localChanged) {
          nextBody = applyEventPatch(
            nextBody,
            localEv.id,
            {
              title: item.event.title,
              start: item.event.start,
              end: item.event.end,
              allDay: item.event.allDay,
              status: item.event.status,
              location: item.event.location,
              people: item.event.people,
              by: 'sync',
              syncedTo: tag,
              conflictWith: undefined,
            },
            { docPath: vaultPath },
          )
          updated++
          dbOps.push(async () => {
            await this.db.query(
              `UPDATE calendar_event_links
                  SET remote_href = $2, remote_etag = $3, local_hash = $4, remote_hash = $5, conflict_state = 'clean', last_synced_at = $6
                WHERE id = $1`,
              [existing.id, item.remoteHref, item.remoteEtag, remoteRoundedHash, rHash, now],
            )
            if (existing.conflict_state === 'conflict') {
              await this.db.query(`DELETE FROM calendar_sync_conflicts WHERE link_id = $1 AND status = 'pending'`, [existing.id])
            }
          })
          continue
        }

        if (remoteChanged && localChanged) {
          // If both sides independently converged to the identical canonical event, do NOT create a false conflict!
          if (lHash === rHash || lHash === remoteRoundedHash) {
            if (localEv.conflictWith) {
              nextBody = applyEventPatch(nextBody, localEv.id, { conflictWith: undefined }, { docPath: vaultPath })
            }
            dbOps.push(async () => {
              await this.db.query(
                `UPDATE calendar_event_links
                    SET remote_href = $2, remote_etag = $3, local_hash = $4, remote_hash = $5, conflict_state = 'clean', last_synced_at = $6
                  WHERE id = $1`,
                [existing.id, item.remoteHref, item.remoteEtag, lHash, rHash, now],
              )
              if (existing.conflict_state === 'conflict') {
                await this.db.query(`DELETE FROM calendar_sync_conflicts WHERE link_id = $1 AND status = 'pending'`, [existing.id])
              }
            })
            continue
          }
          // Both changed divergently -> CONFLICT! Preserve human/agent edits and annotate conflictWith.
          nextBody = applyEventPatch(nextBody, localEv.id, { conflictWith: existing.id }, { docPath: vaultPath })
          conflicts++
          const localSnap = toSnapshot(localEv)
          const remoteSnap = toSnapshot(item.event)
          dbOps.push(() => this.recordConflict(acc, existing, vaultPath, localEv.id, localSnap, remoteSnap, item.remoteEtag, item.remoteHref))
        }
      }

      // Remote removals / cancellations
      for (const link of cancellations) {
        const localEv = localById.get(link.event_id)
        if (!localEv || localEv.status === 'cancelled' || localEv.local) continue
        const lHash = calendarEventHash(localEv)
        const localChanged = lHash !== link.local_hash
        if (!localChanged) {
          const cancelledEv = { ...localEv, status: 'cancelled' as const, by: 'sync' as const, syncedTo: tag, conflictWith: undefined }
          const cHash = calendarEventHash(cancelledEv)
          nextBody = applyEventPatch(nextBody, localEv.id, { status: 'cancelled', by: 'sync', syncedTo: tag, conflictWith: undefined }, { docPath: vaultPath })
          updated++
          dbOps.push(async () => {
            await this.db.query(
              `UPDATE calendar_event_links SET local_hash = $2, remote_hash = $2, conflict_state = 'clean', last_synced_at = $3 WHERE id = $1`,
              [link.id, cHash, this.now()],
            )
          })
        } else {
          nextBody = applyEventPatch(nextBody, localEv.id, { conflictWith: link.id }, { docPath: vaultPath })
          conflicts++
          const localSnap = toSnapshot(localEv)
          const remoteSnap: CalendarConflictSide = { ...localSnap, status: 'cancelled', deleted: true }
          dbOps.push(() => this.recordConflict(acc, link, vaultPath, localEv.id, localSnap, remoteSnap, link.remote_etag, link.remote_href))
        }
      }

      if (nextBody !== origBody) {
        const committed = await this.commitSyncDoc(
          acc.provider,
          acc.name,
          vaultPath,
          nextBody,
          baseRev,
          current?.lang ?? 'zh',
        )
        if (!committed) continue // retry on E_CONFLICT
      }

      for (const op of dbOps) await op()
      if (conflicts > 0) inboxBus.emit()
      return { created, updated, conflicts }
    }

    throw new ProtocolError('E_CONFLICT', `calendar sync conflict retrying ${vaultPath}`)
  }

  private async recordConflict(
    acc: CalendarSyncAccountRow,
    link: CalendarEventLinkRow,
    vaultPath: string,
    eventId: string,
    localSnap: CalendarConflictSide,
    remoteSnap: CalendarConflictSide,
    remoteEtag: string | null,
    remoteHref: string | null,
  ): Promise<void> {
    const now = this.now()
    const confId = newId('calconf')
    await this.db.query(
      `UPDATE calendar_event_links SET conflict_state = 'conflict', remote_etag = COALESCE($2, remote_etag), remote_href = COALESCE($3, remote_href) WHERE id = $1`,
      [link.id, remoteEtag, remoteHref, ],
    )
    await this.db.query(
      `INSERT INTO calendar_sync_conflicts(
         id, account_id, link_id, vault_path, event_id, external_uid,
         local_snapshot, remote_snapshot, remote_etag, remote_href, status, created_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10,'pending',$11)
       ON CONFLICT (link_id) WHERE status = 'pending' DO UPDATE
       SET local_snapshot = EXCLUDED.local_snapshot,
           remote_snapshot = EXCLUDED.remote_snapshot,
           remote_etag = EXCLUDED.remote_etag,
           remote_href = EXCLUDED.remote_href`,
      [confId, acc.id, link.id, vaultPath, eventId, link.external_uid, JSON.stringify(localSnap), JSON.stringify(remoteSnap), remoteEtag, remoteHref, now],
    )
    if (this.hub?.notifications) {
      await this.hub.notifications.create({
        kind: 'calendar_conflict',
        title: `日历同步冲突：${localSnap.title}`,
        body: `${acc.name}（${acc.provider}）与本地日程存在并发修改，请在收件箱确认保留哪一版。`,
        ref: `doc:${vaultPath}`,
        priority: 70,
        dedupeKey: `push:calconf:${link.id}`,
      }).catch(() => {})
    }
  }

  private async pushVaultPath(vaultPath: string): Promise<void> {
    const rows = (
      await this.db.query<CalendarSyncAccountRow>(
        `SELECT DISTINCT a.*
           FROM calendar_sync_accounts a
          WHERE a.paused = false AND a.direction = 'bidirectional'`,
      )
    ).rows
    for (const acc of rows) {
      await this.queue.run(`acc:${acc.id}`, () => this.pushPathForAccount(acc, vaultPath, acc.calendar_id))
    }
  }

  private async annotateConflictWithRetry(
    acc: CalendarSyncAccountRow,
    vaultPath: string,
    eventId: string,
    linkId: string,
  ): Promise<void> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const latestDoc = await getDoc(this.db, vaultPath)
      if (!latestDoc) return
      const patched = applyEventPatch(latestDoc.body, eventId, { conflictWith: linkId }, { docPath: vaultPath })
      if (patched === latestDoc.body) return
      const ok = await this.commitSyncDoc(acc.provider, acc.name, vaultPath, patched, latestDoc.revision, latestDoc.lang)
      if (ok) return
    }
  }

  private async fetchRemoteConflictState(
    acc: CalendarSyncAccountRow,
    creds: Record<string, unknown>,
    link: CalendarEventLinkRow,
    fallback: CalendarConflictSide,
    ensureFeishu: () => Promise<{ ctx: FeishuTokenContext; calId: string } | null>,
  ): Promise<{ deleted: boolean; remoteSnap: CalendarConflictSide; latestEtag: string | null }> {
    const signal = this.ac?.signal
    if (acc.provider === 'caldav' && acc.url) {
      if (link.remote_href) {
        const direct = await getCaldavResource({
          collectionUrl: acc.url,
          remoteHref: link.remote_href,
          timezone: acc.timezone,
          creds: creds as CaldavCredentials,
          ...this.urlOpts,
          signal,
          fetchFn: this.fetchFn,
          now: this.now(),
        }).catch(() => null)
        if (direct) {
          if (direct.deleted) {
            return { deleted: true, remoteSnap: { ...fallback, status: 'cancelled', deleted: true }, latestEtag: null }
          }
          const match = direct.events.find((e) => e.occurrenceKey === link.external_uid || e.uid === link.external_uid) ?? direct.events[0]
          if (match) {
            return {
              deleted: false,
              remoteSnap: {
                title: match.summary,
                start: match.start,
                end: match.end,
                ...(match.allDay ? { allDay: true } : {}),
                ...(match.location ? { location: match.location } : {}),
                ...(match.attendees?.length ? { people: match.attendees } : {}),
                status: match.status,
              },
              latestEtag: direct.etag,
            }
          }
        }
      }
      const pulled = await pullCaldav({
        url: acc.url,
        creds: creds as CaldavCredentials,
        timezone: acc.timezone,
        ...this.urlOpts,
        signal,
        fetchFn: this.fetchFn,
        now: this.now(),
      }).catch(() => null)
      if (pulled && !pulled.unchanged) {
        for (const r of pulled.resources) {
          const match = r.events.find((e) => e.occurrenceKey === link.external_uid || e.uid === link.external_uid)
          if (match) {
            return {
              deleted: false,
              remoteSnap: {
                title: match.summary,
                start: match.start,
                end: match.end,
                ...(match.allDay ? { allDay: true } : {}),
                ...(match.location ? { location: match.location } : {}),
                ...(match.attendees?.length ? { people: match.attendees } : {}),
                status: match.status,
              },
              latestEtag: r.etag,
            }
          }
        }
        const baseUid = link.external_uid.split('#')[0]!
        if ((link.remote_href && pulled.deletedHrefs.includes(link.remote_href)) || !pulled.resources.some((r) => r.rawUids.includes(baseUid))) {
          return { deleted: true, remoteSnap: { ...fallback, status: 'cancelled', deleted: true }, latestEtag: null }
        }
      }
    } else if (acc.provider === 'feishu') {
      const fs = await ensureFeishu().catch(() => null)
      if (fs) {
        const fetched = await getFeishuEvent(fs.ctx, {
          calendarId: fs.calId,
          eventId: link.remote_href ?? link.external_uid,
          timezone: acc.timezone,
          ...this.urlOpts,
          signal,
          fetchFn: this.fetchFn,
        }).catch(() => null)
        if (fetched) {
          if (fetched.deleted) {
            return { deleted: true, remoteSnap: { ...fallback, status: 'cancelled', deleted: true }, latestEtag: null }
          }
          const ev = fetched.event
          return {
            deleted: false,
            remoteSnap: {
              title: ev.title,
              start: ev.start,
              end: ev.end,
              ...(ev.allDay ? { allDay: true } : {}),
              ...(ev.location ? { location: ev.location } : {}),
              status: ev.status,
            },
            latestEtag: ev.remoteEtag,
          }
        }
      }
    }
    return { deleted: false, remoteSnap: fallback, latestEtag: null }
  }

  private async pushPathForAccount(
    acc: CalendarSyncAccountRow,
    vaultPath: string,
    calendarId: string | null,
  ): Promise<{ pushed: number; conflicts: number }> {
    const doc = await getDoc(this.db, vaultPath)
    const localEvents = doc ? parseEvents(vaultPath, doc.body) : []
    const localById = new Map(localEvents.map((e) => [e.id, e]))
    const links = (
      await this.db.query<CalendarEventLinkRow>(
        `SELECT * FROM calendar_event_links WHERE account_id = $1 AND vault_path = $2 AND conflict_state = 'clean'`,
        [acc.id, vaultPath],
      )
    ).rows

    let pushed = 0
    let conflicts = 0
    const creds = this.decryptCreds(acc)
    const signal = this.ac?.signal
    let feishuResolved: { ctx: FeishuTokenContext; calId: string } | null | undefined
    const ensureFeishu = async (): Promise<{ ctx: FeishuTokenContext; calId: string } | null> => {
      if (acc.provider !== 'feishu') return null
      if (feishuResolved !== undefined) return feishuResolved
      const ctx = await resolveAccountFeishuContext({
        db: this.db,
        vault: this.vault,
        accountId: acc.id,
        sourceId: acc.source_id,
        url: acc.url,
        credentialsEnc: acc.credentials_enc,
        ...this.urlOpts,
        signal,
        fetchFn: this.fetchFn,
      })
      const calId = await resolveFeishuCalendarId(ctx, calendarId ?? acc.calendar_id, {
        ...this.urlOpts,
        signal,
        fetchFn: this.fetchFn,
      })
      feishuResolved = { ctx, calId }
      return feishuResolved
    }

    const linkedEventIds = new Set(links.map((l) => l.event_id))

    for (const link of links) {
      const localEv = localById.get(link.event_id)
      if (!localEv) {
        // Local deletion -> push delete to remote
        try {
          if (acc.provider === 'caldav' && acc.url && link.remote_href) {
            await deleteCaldavEvent({
              collectionUrl: acc.url,
              remoteHref: link.remote_href,
              etag: link.remote_etag,
              creds: creds as CaldavCredentials,
              ...this.urlOpts,
              signal,
              fetchFn: this.fetchFn,
            })
          } else if (acc.provider === 'feishu' && link.remote_href) {
            const fs = await ensureFeishu()
            if (fs) {
              await deleteFeishuEvent(fs.ctx, {
                calendarId: fs.calId,
                eventId: link.remote_href,
                ...this.urlOpts,
                signal,
                fetchFn: this.fetchFn,
              })
            }
          }
          await this.db.query(`DELETE FROM calendar_event_links WHERE id = $1`, [link.id])
          pushed++
        } catch (err) {
          if (err instanceof CaldavPreconditionError || err instanceof FeishuPreconditionError) {
            const monthStr = /^calendar\/\d{4}-\d{2}$/.test(vaultPath) ? vaultPath.slice(9) : new Date(this.now()).toISOString().slice(0, 7)
            const fallbackRemote: CalendarConflictSide = {
              title: link.external_uid,
              start: `${monthStr}-01T09:00:00`,
              end: `${monthStr}-01T10:00:00`,
              status: 'confirmed',
            }
            const fetched = await this.fetchRemoteConflictState(acc, creds, link, fallbackRemote, ensureFeishu)
            if (fetched.deleted) {
              // Both sides deleted -> clean up link with no conflict
              await this.db.query(`DELETE FROM calendar_event_links WHERE id = $1`, [link.id])
              pushed++
            } else {
              conflicts++
              await this.recordConflict(
                acc,
                link,
                vaultPath,
                link.event_id,
                { ...fetched.remoteSnap, status: 'cancelled', deleted: true },
                fetched.remoteSnap,
                fetched.latestEtag,
                link.remote_href,
              )
              inboxBus.emit()
            }
          } else {
            throw err
          }
        }
        continue
      }

      if (localEv.local) continue
      const lHash = calendarEventHash(localEv)
      if (lHash === link.local_hash) continue // unchanged -> no-op (echo prevention)

      try {
        if (acc.provider === 'caldav' && acc.url) {
          const putRes = await putCaldavEvent({
            collectionUrl: acc.url,
            remoteHref: link.remote_href,
            uid: link.external_uid.split('#')[0]!,
            etag: link.remote_etag,
            event: localEv,
            timezone: acc.timezone,
            creds: creds as CaldavCredentials,
            ...this.urlOpts,
            signal,
            fetchFn: this.fetchFn,
          })
          await this.db.query(
            `UPDATE calendar_event_links SET remote_href = $2, remote_etag = $3, local_hash = $4, remote_hash = $4, last_synced_at = $5 WHERE id = $1`,
            [link.id, putRes.href, putRes.etag, lHash, this.now()],
          )
          pushed++
        } else if (acc.provider === 'feishu') {
          const fs = await ensureFeishu()
          if (fs) {
            const upd = await updateFeishuEvent(fs.ctx, {
              calendarId: fs.calId,
              eventId: link.remote_href ?? link.external_uid,
              event: localEv,
              timezone: acc.timezone,
              ...this.urlOpts,
              signal,
              fetchFn: this.fetchFn,
            })
            await this.db.query(
              `UPDATE calendar_event_links SET remote_etag = $2, local_hash = $3, remote_hash = $3, last_synced_at = $4 WHERE id = $1`,
              [link.id, upd.etag, lHash, this.now()],
            )
            pushed++
          }
        }
      } catch (err) {
        if (err instanceof CaldavPreconditionError || err instanceof FeishuPreconditionError) {
          conflicts++
          const localSnap = toSnapshot(localEv)
          const fetched = await this.fetchRemoteConflictState(acc, creds, link, localSnap, ensureFeishu)
          await this.annotateConflictWithRetry(acc, vaultPath, localEv.id, link.id)
          await this.recordConflict(acc, link, vaultPath, localEv.id, localSnap, fetched.remoteSnap, fetched.latestEtag, link.remote_href)
          inboxBus.emit()
        } else {
          throw err
        }
      }
    }

    // Opt-in pushing of brand-new unlinked local events
    if (acc.push_new_local_events && doc) {
      const tag = `${acc.provider}:${acc.id}`
      for (const localEv of localEvents) {
        if (linkedEventIds.has(localEv.id)) continue
        if (localEv.by === 'sync' || localEv.local || localEv.status === 'cancelled') continue
        if (localEv.syncedTo && localEv.syncedTo !== tag) continue
        const externalUid = `${localEv.id}@anywhereai`
        const lHash = calendarEventHash(localEv)
        if (acc.provider === 'caldav' && acc.url) {
          const putRes = await putCaldavEvent({
            collectionUrl: acc.url,
            uid: externalUid,
            isCreate: true,
            event: localEv,
            timezone: acc.timezone,
            creds: creds as CaldavCredentials,
            ...this.urlOpts,
            signal,
            fetchFn: this.fetchFn,
          })
          await this.db.query(
            `INSERT INTO calendar_event_links(id, account_id, external_uid, remote_href, remote_etag, vault_path, event_id, local_hash, remote_hash, conflict_state, last_synced_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8,'clean',$9)
             ON CONFLICT DO NOTHING`,
            [newId('calnk'), acc.id, externalUid, putRes.href, putRes.etag, vaultPath, localEv.id, lHash, this.now()],
          )
          pushed++
        } else if (acc.provider === 'feishu') {
          const fs = await ensureFeishu()
          if (fs) {
            const cr = await createFeishuEvent(fs.ctx, {
              calendarId: fs.calId,
              event: localEv,
              timezone: acc.timezone,
              ...this.urlOpts,
              signal,
              fetchFn: this.fetchFn,
            })
            await this.db.query(
              `INSERT INTO calendar_event_links(id, account_id, external_uid, remote_href, remote_etag, vault_path, event_id, local_hash, remote_hash, conflict_state, last_synced_at)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8,'clean',$9)
               ON CONFLICT DO NOTHING`,
              [newId('calnk'), acc.id, cr.eventId, cr.eventId, cr.etag, vaultPath, localEv.id, lHash, this.now()],
            )
            pushed++
          }
        }
      }
    }

    return { pushed, conflicts }
  }

  private conflictView(r: CalendarSyncConflictRow & { account_name: string; provider: CalendarProvider }): CalendarSyncConflictView {
    return {
      id: r.id,
      accountId: r.account_id,
      accountName: r.account_name,
      provider: r.provider,
      linkId: r.link_id,
      vaultPath: r.vault_path,
      eventId: r.event_id,
      externalUid: r.external_uid,
      base: r.base_snapshot,
      local: r.local_snapshot,
      remote: r.remote_snapshot,
      status: r.status,
      resolution: r.resolution,
      createdAt: r.created_at,
      resolvedAt: r.resolved_at,
    }
  }

  async listConflicts(opts: { status?: 'pending' | 'resolved' | 'all'; limit?: number } = {}): Promise<CalendarSyncConflictView[]> {
    const status = opts.status ?? 'pending'
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200)
    const where = status === 'all' ? '' : 'WHERE c.status = $1'
    const args: unknown[] = status === 'all' ? [limit] : [status, limit]
    const rows = (
      await this.db.query<CalendarSyncConflictRow & { account_name: string; provider: CalendarProvider }>(
        `SELECT c.*, a.name AS account_name, a.provider
           FROM calendar_sync_conflicts c
           JOIN calendar_sync_accounts a ON a.id = c.account_id
           ${where}
          ORDER BY c.created_at DESC, c.id
          LIMIT $${String(args.length)}`,
        args,
      )
    ).rows
    return rows.map((r) => this.conflictView(r))
  }

  private async getConflictView(conflictId: string): Promise<CalendarSyncConflictView> {
    const row = (
      await this.db.query<CalendarSyncConflictRow & { account_name: string; provider: CalendarProvider }>(
        `SELECT c.*, a.name AS account_name, a.provider
           FROM calendar_sync_conflicts c
           JOIN calendar_sync_accounts a ON a.id = c.account_id
          WHERE c.id = $1`,
        [conflictId],
      )
    ).rows[0]
    if (!row) throw new ProtocolError('E_NOT_FOUND', 'calendar conflict not found')
    return this.conflictView(row)
  }

  async resolveConflict(
    conflictId: string,
    resolution: ConflictResolution,
  ): Promise<{ conflict: CalendarSyncConflictView; changesetId?: string }> {
    const initial = (
      await this.db.query<CalendarSyncConflictRow>(
        `SELECT * FROM calendar_sync_conflicts WHERE id = $1`,
        [conflictId],
      )
    ).rows[0]
    if (!initial) throw new ProtocolError('E_NOT_FOUND', 'calendar conflict not found')
    if (initial.status !== 'pending') throw new ProtocolError('E_CONFLICT', 'calendar conflict already resolved')

    return this.queue.run(`acc:${initial.account_id}`, async () => {
      // Re-read conflict row under the account mutex to prevent concurrent double-resolution TOCTOU races.
      const row = (
        await this.db.query<CalendarSyncConflictRow>(
          `SELECT * FROM calendar_sync_conflicts WHERE id = $1`,
          [conflictId],
        )
      ).rows[0]
      if (!row) throw new ProtocolError('E_NOT_FOUND', 'calendar conflict not found')
      if (row.status !== 'pending') throw new ProtocolError('E_CONFLICT', 'calendar conflict already resolved')

      const acc = (
        await this.db.query<CalendarSyncAccountRow>(`SELECT * FROM calendar_sync_accounts WHERE id = $1`, [row.account_id])
      ).rows[0]
      if (!acc) throw new ProtocolError('E_NOT_FOUND', 'calendar sync account not found')

      const link = (
        await this.db.query<CalendarEventLinkRow>(`SELECT * FROM calendar_event_links WHERE id = $1`, [row.link_id])
      ).rows[0]
      if (!link) throw new ProtocolError('E_NOT_FOUND', 'calendar event link not found')

      const doc = await getDoc(this.db, row.vault_path)
      const currentEvents = doc ? parseEvents(row.vault_path, doc.body) : []
      const currentLocalEv = currentEvents.find((e) => e.id === row.event_id)
      const tag = `${acc.provider}:${acc.id}`
      let nextBody = doc?.body ?? newCalendarDoc(row.vault_path.slice(9), row.vault_path.slice(9), new Date(this.now()).toISOString().slice(0, 10))
      let changesetId: string | undefined
      let nextEventId = row.event_id
      let nextExternalUid = link.external_uid
      let nextLocalHash = snapshotHash(row.local_snapshot)
      let nextRemoteHash = nextLocalHash
      let nextRemoteEtag = row.remote_etag ?? link.remote_etag
      let nextRemoteHref = row.remote_href ?? link.remote_href

      const resolveFeishu = async () => {
        const ctx = await resolveAccountFeishuContext({
          db: this.db,
          vault: this.vault,
          accountId: acc.id,
          sourceId: acc.source_id,
          url: acc.url,
          credentialsEnc: acc.credentials_enc,
          ...this.urlOpts,
          signal: this.ac?.signal,
          fetchFn: this.fetchFn,
        })
        const calId = await resolveFeishuCalendarId(ctx, acc.calendar_id, {
          ...this.urlOpts,
          signal: this.ac?.signal,
          fetchFn: this.fetchFn,
        })
        return { ctx, calId }
      }

      if (resolution === 'keep_local') {
        if (currentLocalEv) {
          nextBody = applyEventPatch(nextBody, currentLocalEv.id, { conflictWith: undefined }, { docPath: row.vault_path })
          nextLocalHash = calendarEventHash(currentLocalEv)
          nextRemoteHash = nextLocalHash
          if (acc.direction === 'bidirectional') {
            const creds = this.decryptCreds(acc)
            if (acc.provider === 'caldav' && acc.url) {
              const putRes = await putCaldavEvent({
                collectionUrl: acc.url,
                remoteHref: nextRemoteHref,
                uid: row.external_uid.split('#')[0]!,
                etag: row.remote_snapshot.deleted ? null : nextRemoteEtag, // re-create if deleted remotely, else use latest remote_etag
                isCreate: Boolean(row.remote_snapshot.deleted),
                event: currentLocalEv,
                timezone: acc.timezone,
                creds: creds as CaldavCredentials,
                ...this.urlOpts,
                signal: this.ac?.signal,
                fetchFn: this.fetchFn,
              })
              nextRemoteHref = putRes.href
              nextRemoteEtag = putRes.etag
            } else if (acc.provider === 'feishu') {
              const { ctx, calId } = await resolveFeishu()
              if (row.remote_snapshot.deleted) {
                const cr = await createFeishuEvent(ctx, {
                  calendarId: calId,
                  event: currentLocalEv,
                  timezone: acc.timezone,
                  ...this.urlOpts,
                  signal: this.ac?.signal,
                  fetchFn: this.fetchFn,
                })
                nextExternalUid = cr.eventId
                nextRemoteHref = cr.eventId
                nextRemoteEtag = cr.etag
              } else {
                const upd = await updateFeishuEvent(ctx, {
                  calendarId: calId,
                  eventId: nextRemoteHref ?? row.external_uid,
                  event: currentLocalEv,
                  timezone: acc.timezone,
                  ...this.urlOpts,
                  signal: this.ac?.signal,
                  fetchFn: this.fetchFn,
                })
                nextRemoteEtag = upd.etag
              }
            }
          }
        } else if (row.local_snapshot.deleted && acc.direction === 'bidirectional') {
          const creds = this.decryptCreds(acc)
          if (acc.provider === 'caldav' && acc.url && nextRemoteHref) {
            await deleteCaldavEvent({
              collectionUrl: acc.url,
              remoteHref: nextRemoteHref,
              etag: nextRemoteEtag,
              creds: creds as CaldavCredentials,
              ...this.urlOpts,
              signal: this.ac?.signal,
              fetchFn: this.fetchFn,
            })
          } else if (acc.provider === 'feishu' && (nextRemoteHref ?? row.external_uid)) {
            const { ctx, calId } = await resolveFeishu()
            await deleteFeishuEvent(ctx, {
              calendarId: calId,
              eventId: nextRemoteHref ?? row.external_uid,
              ...this.urlOpts,
              signal: this.ac?.signal,
              fetchFn: this.fetchFn,
            })
          }
        }
      } else if (resolution === 'keep_remote') {
        const rem = row.remote_snapshot
        if (rem.deleted) {
          if (currentLocalEv) {
            nextLocalHash = calendarEventHash({ ...currentLocalEv, status: 'cancelled' })
            nextRemoteHash = nextLocalHash
            nextBody = applyEventPatch(
              nextBody,
              currentLocalEv.id,
              {
                status: 'cancelled',
                by: 'sync',
                syncedTo: tag,
                conflictWith: undefined,
              },
              { docPath: row.vault_path },
            )
          } else {
            nextLocalHash = snapshotHash(rem)
            nextRemoteHash = nextLocalHash
          }
        } else {
          nextRemoteHash = snapshotHash(rem)
          const evObj: CalEvent = {
            id: row.event_id,
            title: rem.title,
            start: rem.start,
            end: rem.end,
            ...(rem.allDay ? { allDay: true } : {}),
            status: rem.status,
            ...(rem.location ? { location: rem.location } : {}),
            ...(rem.people?.length ? { people: rem.people } : {}),
            by: 'sync',
            syncedTo: tag,
          }
          nextLocalHash = roundTrippedLocalHash(evObj, row.vault_path)
          if (currentLocalEv) {
            nextBody = applyEventPatch(
              nextBody,
              currentLocalEv.id,
              {
                title: rem.title,
                start: rem.start,
                end: rem.end,
                allDay: rem.allDay,
                status: rem.status,
                location: rem.location,
                people: rem.people,
                by: 'sync',
                syncedTo: tag,
                conflictWith: undefined,
              },
              { docPath: row.vault_path },
            )
          } else {
            nextBody = appendEvent(nextBody, evObj, { docPath: row.vault_path })
          }
        }
      } else if (resolution === 'keep_both') {
        if (currentLocalEv) {
          nextBody = applyEventPatch(
            nextBody,
            currentLocalEv.id,
            { conflictWith: undefined, syncedTo: undefined, local: true },
            { docPath: row.vault_path },
          )
        }
        const rem = row.remote_snapshot
        if (rem.deleted) {
          // Remote event was deleted; keep local event as local-only without appending a phantom cancelled remote copy.
          nextLocalHash = currentLocalEv ? calendarEventHash(currentLocalEv) : snapshotHash(rem)
          nextRemoteHash = nextLocalHash
        } else {
          nextRemoteHash = snapshotHash(rem)
          const existingIds = new Set(parseEvents(row.vault_path, nextBody).map((e) => e.id))
          let dupId = `${deterministicSyncEventId(acc.id, row.external_uid)}_remote`
          let n = 1
          while (existingIds.has(dupId)) dupId = `${deterministicSyncEventId(acc.id, row.external_uid)}_remote_${String(n++)}`
          nextEventId = dupId
          const dupEv: CalEvent = {
            id: dupId,
            title: rem.title,
            start: rem.start,
            end: rem.end,
            ...(rem.allDay ? { allDay: true } : {}),
            status: rem.status,
            ...(rem.location ? { location: rem.location } : {}),
            ...(rem.people?.length ? { people: rem.people } : {}),
            by: 'sync',
            syncedTo: tag,
          }
          nextLocalHash = roundTrippedLocalHash(dupEv, row.vault_path)
          nextBody = appendEvent(nextBody, dupEv, { docPath: row.vault_path })
        }
      }

      if (nextBody !== (doc?.body ?? '')) {
        this.enterSyncPath(row.vault_path)
        try {
          const cr = await commit(
            {
              session: 'ui',
              lang: doc?.lang ?? 'zh',
              source: 'human',
              writes: [{ path: row.vault_path, body: nextBody, base_revision: doc?.revision ?? 0 }],
              description: `Resolve calendar sync conflict (${resolution})`,
              docScope: [],
            },
            this.docDeps,
          )
          if (!cr.ok) throw new ProtocolError('E_CONFLICT', `failed to commit conflict resolution (${cr.code})`)
          changesetId = cr.changeset_id
        } finally {
          this.leaveSyncPath(row.vault_path)
        }
      }

      const now = this.now()
      await this.db.query(
        `UPDATE calendar_event_links
            SET event_id = $2,
                external_uid = $3,
                remote_href = $4,
                remote_etag = $5,
                local_hash = $6,
                remote_hash = $7,
                conflict_state = 'clean',
                last_synced_at = $8
          WHERE id = $1`,
        [link.id, nextEventId, nextExternalUid, nextRemoteHref, nextRemoteEtag, nextLocalHash, nextRemoteHash, now],
      )
      await this.db.query(
        `UPDATE calendar_sync_conflicts
            SET status = 'resolved', resolution = $2, resolved_at = $3
          WHERE id = $1`,
        [conflictId, resolution, now],
      )

      inboxBus.emit()
      const resolvedView = await this.getConflictView(conflictId)
      return { conflict: resolvedView, ...(changesetId ? { changesetId } : {}) }
    })
  }

  /** Optional CalDAV discovery helper for UI/testing. */
  async testConnection(input: { provider: CalendarProvider; url?: string; credentials?: Record<string, unknown>; sourceId?: string }) {
    if (input.provider === 'ics') {
      if (!input.url) throw new ProtocolError('E_VALIDATION', 'ICS requires url')
      const res = await pullIcsFeed({ url: input.url, timezone: 'Asia/Shanghai', creds: input.credentials as IcsCredentials, ...this.urlOpts, fetchFn: this.fetchFn })
      return { ok: true, count: res.notModified ? 0 : res.calendar.events.length, calName: res.notModified ? null : (res.calendar.calName ?? null) }
    }
    if (input.provider === 'caldav') {
      if (!input.url) throw new ProtocolError('E_VALIDATION', 'CalDAV requires url')
      const meta = await discoverCaldav({ url: input.url, creds: input.credentials as CaldavCredentials, ...this.urlOpts, fetchFn: this.fetchFn })
      return { ok: true, displayName: meta.displayName, ctag: meta.ctag }
    }
    return { ok: true }
  }
}
