/**
 * Hub: registry of live device links + hub-initiated operations (deliver / stop / archive), presence and metrics. Own work.
 *  deliver(): idempotent per (session, clientMessageId) through the `deliveries` ledger; a call whose outcome is unknown (timeout/disconnect while in
 *  flight) is recorded as `unknown` and is NEVER re-sent automatically (dev-standards §4.7) - the caller must verify and use a new clientMessageId.
 */
import { randomUUID, createHash } from 'node:crypto'
import { ProtocolError, QUEUE_LIMIT, LeaseTakenDetailsSchema, utf8ByteLength, LIMITS, type SessionMeta, type DeliverParams, type DeliverResult, type NodeHello, type MethodName, type ParamsOf, type ResultOf, type Presence } from '@anywhereai/protocol'
import type { Db } from '../db/pool.ts'
import type { Log } from '../util/logger.ts'
import type { Config } from '../config.ts'
import type { AuthService } from '../auth/service.ts'
import type { SessionStore } from '../store/sessions.ts'
import type { Fanout } from './fanout.ts'
import { DeviceLink, CLOSE } from './link.ts'
import { TicketStore } from '../auth/tickets.ts'
import { leases } from '../store/leases.ts'
import { newId } from '../util/ids.ts'

export interface HubDeps { db: Db; log: Log; cfg: Config; auth: AuthService; store: SessionStore; fanout: Fanout; serverVersion: string }
export interface DeliverInput { text: string; when: DeliverParams['when']; inputId?: string | undefined; clientMessageId?: string | undefined; origin?: DeliverParams['origin'] | undefined; attachments?: DeliverParams['attachments'] | undefined }

export interface AnswerInput {
  requestId: string; by: 'user' | 'chief'
  decision?: 'allow_once' | 'allow_always' | 'deny' | undefined
  optionId?: string | undefined
  answers?: Record<string, string> | undefined
  idempotencyKey?: string | undefined
}

export interface OpenSessionInput {
  deviceId: string; agentId: string; mode: 'new' | 'resume' | 'attach'; cwd?: string | undefined; title?: string | undefined; writes?: boolean | undefined
  taskId?: string | undefined; engineRef?: string | undefined; sessionId?: string | undefined; startedBy?: 'you' | 'chief' | 'device' | undefined
}

export class Hub {
  readonly db: Db; readonly log: Log; readonly cfg: Config; readonly auth: AuthService; readonly store: SessionStore; readonly fanout: Fanout; readonly serverVersion: string
  readonly tickets = new TicketStore()
  readonly metrics = { slowDeviceSockets: 0, connects: 0, replacedLinks: 0 }
  private readonly links = new Map<string, DeviceLink>()
  private readonly presence = new Map<string, Presence>()
  /** wall-clock time this hub process started (a device never seen since then counts as offline since this instant) */
  readonly startedAt = Date.now()
  private readonly offlineSince = new Map<string, number>()
  private readonly onlineListeners = new Set<(deviceId: string, online: boolean) => void>()
  /** Digest store (core.digest.push); set by boot, undefined in unit setups that do not need it. */
  digest: { push(deviceId: string, p: ParamsOf<'core.digest.push'>): Promise<number> } | undefined

  constructor(d: HubDeps) {
    this.db = d.db; this.log = d.log; this.cfg = d.cfg; this.auth = d.auth; this.store = d.store; this.fanout = d.fanout; this.serverVersion = d.serverVersion
    d.auth.onRevoked((deviceId, reason) => this.kick(deviceId, reason))
    // post-commit fan-out to client streams
    d.store.addListener({
      onEvents: (c) => { for (const e of c.events) d.fanout.publish(c.sessionId, { type: 'event', event: e }) },
      onMeta: (m) => d.fanout.publish(m.id, { type: 'meta', session: m }),
      onQueue: (q) => d.fanout.publish(q.sessionId, { type: 'queue', queue: q }),
      onReset: (sid, seq) => d.fanout.publish(sid, { type: 'reset', resetSeq: seq }),
    })
  }

  // ── registry ──────────────────────────────────────────────────────────────────────────────────────────────
  attach(link: DeviceLink, deviceId: string): void {
    const old = this.links.get(deviceId)
    this.links.set(deviceId, link)
    this.metrics.connects++
    if (old && old !== link) { this.metrics.replacedLinks++; old.close(CLOSE.replaced, 'replaced by a newer connection') }
    this.presence.set(deviceId, { state: 'online' })
    this.offlineSince.delete(deviceId)
    this.fireOnline(deviceId, true)
  }
  detach(link: DeviceLink): void {
    const id = link.deviceId
    if (id !== undefined && this.links.get(id) === link) { this.links.delete(id); this.presence.set(id, { state: 'offline' }); this.offlineSince.set(id, Date.now()); this.fireOnline(id, false) }
  }
  /** Subscribe to device online/offline transitions (a replaced link does not count as offline). */
  onOnlineChange(fn: (deviceId: string, online: boolean) => void): () => void { this.onlineListeners.add(fn); return () => this.onlineListeners.delete(fn) }
  private fireOnline(deviceId: string, online: boolean): void {
    for (const l of this.onlineListeners) { try { l(deviceId, online) } catch (e) { this.log.error({ err: (e as Error).message }, 'online listener failed') } }
  }
  /** Since when the device has been offline (epoch ms); undefined while online. */
  offlineSinceOf(deviceId: string): number | undefined { return this.isOnline(deviceId) ? undefined : (this.offlineSince.get(deviceId) ?? this.startedAt) }
  isOnline(deviceId: string): boolean { return this.links.get(deviceId)?.isOpen === true }
  get onlineDevices(): string[] { return [...this.links.keys()] }
  presenceOf(deviceId: string): Presence { return this.presence.get(deviceId) ?? { state: this.isOnline(deviceId) ? 'online' : 'offline' } }
  setPresence(deviceId: string, p: unknown): void { if (p && typeof p === 'object') this.presence.set(deviceId, p as Presence) }

  kick(deviceId: string, reason: 'revoked' | 'device_removed'): void {
    const l = this.links.get(deviceId)
    if (!l) return
    l.notify('node.auth.revoked', { reason })
    // give the notification a moment to flush, then close
    setTimeout(() => l.close(CLOSE.revoked, 'token revoked'), 50).unref()
  }

  async saveNodeHello(deviceId: string, node: NodeHello): Promise<number> {
    const r = await this.db.query<{ node_rev: number }>(
      `UPDATE devices SET node_hello = CASE WHEN $3 >= node_rev THEN $2::jsonb ELSE node_hello END, node_rev = GREATEST(node_rev, $3), name = CASE WHEN $3 >= node_rev THEN $4 ELSE name END
        WHERE id=$1 AND revoked_at IS NULL RETURNING node_rev`, [deviceId, JSON.stringify(node), node.revision, node.device.name])
    if (!r.rows[0]) throw new ProtocolError('E_TOKEN_REVOKED', 'device was revoked')
    return r.rows[0].node_rev
  }

  // ── hub -> device ────────────────────────────────────────────────────────────────────────────────────────
  callDevice<M extends MethodName>(deviceId: string, method: M, params: ParamsOf<M>, timeoutMs?: number): Promise<ResultOf<M>> {
    const l = this.links.get(deviceId)
    if (!l || !l.isOpen) return Promise.reject(new ProtocolError('E_DEVICE_OFFLINE', 'device is not connected', { deviceId }))
    return l.call(method, params, timeoutMs)
  }

  async deliver(sessionId: string, input: DeliverInput): Promise<DeliverResult & { delivery: 'landed' | 'rejected' }> {
    const s = await this.store.require(sessionId)
    if (s.state === 'archived') throw new ProtocolError('E_CONFLICT', 'session is archived')
    if (!s.device_id) throw new ProtocolError('E_DEVICE_OFFLINE', 'session has no device')
    if (!this.isOnline(s.device_id)) throw new ProtocolError('E_DEVICE_OFFLINE', 'device is not connected', { deviceId: s.device_id })
    const inputId = input.inputId ?? randomUUID()
    const cmid = input.clientMessageId ?? inputId
    const params: DeliverParams = { sessionId, inputId, text: input.text, when: input.when, ...(input.attachments ? { attachments: input.attachments } : {}), ...(input.origin ? { origin: input.origin } : {}), clientMessageId: cmid }
    const ph = createHash('sha256').update(JSON.stringify({ t: input.text, w: input.when, a: input.attachments ?? null, o: input.origin ?? null, i: input.inputId ?? null })).digest('hex')
    const now = Date.now()

    // ledger: insert-or-read
    const ins = await this.db.query(
      `INSERT INTO deliveries(session_id, client_message_id, input_id, params_hash, status, created_at, updated_at) VALUES ($1,$2,$3,$4,'sending',$5,$5) ON CONFLICT DO NOTHING`, [sessionId, cmid, inputId, ph, now])
    if ((ins.rowCount ?? 0) === 0) {
      const ex = (await this.db.query<{ input_id: string; params_hash: string; status: string; result: DeliverResult | null }>(`SELECT input_id, params_hash, status, result FROM deliveries WHERE session_id=$1 AND client_message_id=$2`, [sessionId, cmid])).rows[0]
      if (!ex) throw new ProtocolError('E_INTERNAL', 'delivery ledger race')
      if (ex.params_hash !== ph) throw new ProtocolError('E_CONFLICT', 'clientMessageId reused with different content')
      if ((ex.status === 'landed' || ex.status === 'rejected') && ex.result) return { ...ex.result, delivery: ex.status }
      if (ex.status === 'unknown') throw new ProtocolError('E_OUTCOME_UNKNOWN', 'an earlier attempt with this clientMessageId has an unknown outcome; verify, then send with a new clientMessageId')
      if (ex.status === 'sending') throw new ProtocolError('E_CONFLICT', 'a delivery with this clientMessageId is still in flight')
      // status 'failed' = provably not executed => safe to retry with the original inputId
      params.inputId = ex.input_id
      const up = await this.db.query(`UPDATE deliveries SET status='sending', updated_at=$3 WHERE session_id=$1 AND client_message_id=$2 AND status='failed'`, [sessionId, cmid, now])
      if ((up.rowCount ?? 0) === 0) throw new ProtocolError('E_CONFLICT', 'a delivery with this clientMessageId is still in flight')
    } else if (s.queued_count >= QUEUE_LIMIT && input.when !== 'interrupt') {
      await this.db.query(`UPDATE deliveries SET status='failed', updated_at=$3 WHERE session_id=$1 AND client_message_id=$2`, [sessionId, cmid, Date.now()])
      throw new ProtocolError('E_INPUT_REJECTED', 'message queue is full', { code: 'queue_full', limit: QUEUE_LIMIT })
    }

    try {
      const res = await this.callDevice(s.device_id, 'node.session.send', params)
      const status = res.landed === 'rejected' ? 'rejected' : 'landed'
      await this.db.query(`UPDATE deliveries SET status=$3, result=$4, updated_at=$5 WHERE session_id=$1 AND client_message_id=$2`, [sessionId, cmid, status, JSON.stringify(res), Date.now()])
      return { ...res, delivery: status }
    } catch (e) {
      const unknown = e instanceof ProtocolError && e.code === 'E_OUTCOME_UNKNOWN'
      // E_DEVICE_OFFLINE from callDevice/send => nothing was written => retryable; an explicit device error => not executed.
      await this.db.query(`UPDATE deliveries SET status=$3, updated_at=$4 WHERE session_id=$1 AND client_message_id=$2`, [sessionId, cmid, unknown ? 'unknown' : 'failed', Date.now()])
      throw e
    }
  }

  /**
   * Open a session on a device. For a write session the device lease is acquired FIRST (the device is the final arbiter; the hub's lease rows are a
   * mirror that is reconciled to what the device granted). A refusal surfaces as E_WRITE_LEASE_TAKEN (holder info when the device sends it) and no
   * session is created; an unanswered acquire is E_OUTCOME_UNKNOWN (best-effort release is attempted so a half-granted lease does not linger).
   */
  async openSession(input: OpenSessionInput): Promise<{ session: SessionMeta }> {
    const dev = await this.auth.getDevice(input.deviceId)
    if (!dev || dev.revoked_at !== null) throw new ProtocolError('E_NOT_FOUND', 'device not found')
    const writes = input.writes === true
    if (writes && !input.cwd) throw new ProtocolError('E_VALIDATION', 'a write session needs a cwd')
    if (!this.isOnline(input.deviceId)) throw new ProtocolError('E_DEVICE_OFFLINE', 'device is not connected', { deviceId: input.deviceId })
    const sessionId = input.sessionId ?? newId('ses')
    if (writes) {
      try { await this.callDevice(input.deviceId, 'node.lease.acquire', { cwd: input.cwd as string, sessionId }) }
      catch (e) {
        if (e instanceof ProtocolError && e.code === 'E_WRITE_LEASE_TAKEN') {
          const h = LeaseTakenDetailsSchema.safeParse(e.details)
          throw new ProtocolError('E_WRITE_LEASE_TAKEN', 'the device refused the write lease: the directory already has a writer', h.success ? { holder: { sessionId: h.data.holder.sessionId, ...(h.data.holder.title ? { title: h.data.holder.title } : {}), ...(h.data.holder.leaseId ? { leaseId: h.data.holder.leaseId } : {}) } } : undefined)
        }
        if (e instanceof ProtocolError && e.code === 'E_OUTCOME_UNKNOWN') await this.releaseOnDevice(input.deviceId, sessionId, 'manual')
        throw e
      }
    }
    try {
      const res = await this.callDevice(input.deviceId, 'node.session.open', {
        agentId: input.agentId, mode: input.mode, writes, sessionId,
        ...(input.cwd ? { cwd: input.cwd } : {}), ...(input.title ? { title: input.title } : {}), ...(input.taskId ? { taskId: input.taskId } : {}),
        ...(input.engineRef ? { engineRef: input.engineRef } : {}), startedBy: input.startedBy ?? 'you',
      })
      if (res.session.id !== sessionId) throw new ProtocolError('E_INTERNAL', 'device opened a different session id than requested', { expected: sessionId })
      const meta: SessionMeta = { ...res.session, writes, ...(input.cwd && !res.session.cwd ? { cwd: input.cwd } : {}) }
      const mirror = { acquire: (c: Parameters<typeof leases.acquire>[0], d: string, cwd: string, sid: string, title: string) => leases.acquire(c, d, cwd, sid, title, Date.now(), true), release: leases.release }
      return { session: await this.store.upsertSession(input.deviceId, meta, mirror) }
    } catch (e) {
      // outcome unknown: the session may exist on the device, so keep its lease; otherwise nothing was created and the lease must not linger
      if (writes && !(e instanceof ProtocolError && e.code === 'E_OUTCOME_UNKNOWN')) await this.releaseOnDevice(input.deviceId, sessionId, 'manual')
      throw e
    }
  }

  /** Best-effort `node.lease.release`; never throws (the caller's primary operation already decided the outcome). */
  private async releaseOnDevice(deviceId: string, sessionId: string, reason: 'archived' | 'manual' | 'session_ended'): Promise<boolean> {
    try { return (await this.callDevice(deviceId, 'node.lease.release', { sessionId, reason })).released }
    catch (e) { this.log.warn({ deviceId, sessionId, code: (e as { code?: string }).code }, 'node.lease.release failed'); return false }
  }

  /** Stop the session's turn on the device; a write session also gives up its directory lease (device first, then the hub mirror). */
  async stopSession(sessionId: string, dropQueue: boolean, reason?: string): Promise<ResultOf<'node.session.stop'>> {
    const s = await this.store.require(sessionId)
    if (!s.device_id) throw new ProtocolError('E_DEVICE_OFFLINE', 'session has no device')
    const r = await this.callDevice(s.device_id, 'node.session.stop', { sessionId, dropQueue, ...(reason ? { reason } : {}) })
    if (s.writes) {
      if (await this.releaseOnDevice(s.device_id, sessionId, 'session_ended')) await this.store.releaseWrites(sessionId, 'session_ended')
    }
    return r
  }

  /** Archive on the device first (it owns the process and the lease), then mark it archived in the hub. */
  async archiveSession(sessionId: string): Promise<{ archived: boolean }> {
    const s = await this.store.require(sessionId)
    if (s.state === 'archived') return { archived: true }
    if (!s.device_id) throw new ProtocolError('E_DEVICE_OFFLINE', 'session has no device')
    const r = await this.callDevice(s.device_id, 'node.session.archive', { sessionId })
    if (r.archived) {
      if (s.writes) await this.releaseOnDevice(s.device_id, sessionId, 'archived')
      await this.store.archive(sessionId)
    }
    return { archived: r.archived }
  }

  /**
   * Answer a pending app_request by calling node.session.answer on the owning device.
   * Idempotent by idempotencyKey (same key+params replays first response; same key different params => E_CONFLICT).
   * Device offline => E_DEVICE_OFFLINE (never queued). Timeout/disconnect mid-call => E_OUTCOME_UNKNOWN
   * (side-effecting, no auto-retry; the client must wait for the app_resolved timeline event).
   * The requestId must be a currently pending request for the session (unknown/already-resolved => E_CONFLICT).
   */
  async answerRequest(sessionId: string, input: AnswerInput): Promise<{ accepted: boolean }> {
    const s = await this.store.require(sessionId)
    if (!s.device_id) throw new ProtocolError('E_DEVICE_OFFLINE', 'session has no device')
    if (!this.isOnline(s.device_id)) throw new ProtocolError('E_DEVICE_OFFLINE', 'device is not connected', { deviceId: s.device_id })

    // Validate requestId is a currently pending request
    const pending: string[] = s.pending_requests
    if (!pending.includes(input.requestId)) throw new ProtocolError('E_CONFLICT', `requestId ${input.requestId} is not a pending app_request for this session (unknown or already resolved)`)

    // Enforce answer text size limits (question answers: each value <= LIMITS.answerValueMaxBytes bytes UTF-8)
    if (input.answers) {
      for (const [k, v] of Object.entries(input.answers)) {
        if (utf8ByteLength(v) > LIMITS.answerValueMaxBytes) throw new ProtocolError('E_PAYLOAD_TOO_LARGE', `answer value for "${k}" exceeds the size limit`)
      }
    }

    const params: ParamsOf<'node.session.answer'> = {
      sessionId, requestId: input.requestId, by: input.by,
      ...(input.decision ? { decision: input.decision } : {}),
      ...(input.optionId ? { optionId: input.optionId } : {}),
      ...(input.answers ? { answers: input.answers } : {}),
    }
    const ph = createHash('sha256').update(JSON.stringify({ r: input.requestId, by: input.by, d: input.decision ?? null, o: input.optionId ?? null, a: input.answers ?? null })).digest('hex')
    const now = Date.now()

    // ledger: insert-or-read (idempotencyKey)
    if (input.idempotencyKey) {
      const ins = await this.db.query(
        `INSERT INTO answer_ledger(session_id, idempotency_key, request_id, params_hash, status, created_at, updated_at) VALUES ($1,$2,$3,$4,'sending',$5,$5) ON CONFLICT DO NOTHING`,
        [sessionId, input.idempotencyKey, input.requestId, ph, now])
      if ((ins.rowCount ?? 0) === 0) {
        const ex = (await this.db.query<{ params_hash: string; status: string; result: { accepted: boolean } | null }>(
          `SELECT params_hash, status, result FROM answer_ledger WHERE session_id=$1 AND idempotency_key=$2`, [sessionId, input.idempotencyKey])).rows[0]
        if (!ex) throw new ProtocolError('E_INTERNAL', 'answer ledger race')
        if (ex.params_hash !== ph) throw new ProtocolError('E_CONFLICT', 'idempotency key reused with different parameters')
        if (ex.status === 'acked' && ex.result) return { accepted: ex.result.accepted }
        if (ex.status === 'unknown') throw new ProtocolError('E_OUTCOME_UNKNOWN', 'an earlier attempt with this idempotency key has an unknown outcome; verify the app_resolved event, then retry with a new key')
        // status 'sending' => still in flight
        throw new ProtocolError('E_CONFLICT', 'an answer with this idempotency key is still in flight')
      }
    }

    try {
      const res = await this.callDevice(s.device_id, 'node.session.answer', params)
      if (input.idempotencyKey) await this.db.query(`UPDATE answer_ledger SET status='acked', result=$3, updated_at=$4 WHERE session_id=$1 AND idempotency_key=$2`, [sessionId, input.idempotencyKey, JSON.stringify(res), Date.now()])
      return { accepted: res.accepted }
    } catch (e) {
      const unknown = e instanceof ProtocolError && e.code === 'E_OUTCOME_UNKNOWN'
      if (input.idempotencyKey) await this.db.query(`UPDATE answer_ledger SET status=$3, updated_at=$4 WHERE session_id=$1 AND idempotency_key=$2`, [sessionId, input.idempotencyKey, unknown ? 'unknown' : 'sending', Date.now()])
      throw e
    }
  }

  async shutdown(): Promise<void> {
    for (const l of this.links.values()) { l.notify('node.hub.closing', { reason: 'shutdown', reconnectAfterMs: 2000 }); l.close(CLOSE.shutdown, 'server shutdown') }
    this.fanout.closeAll('shutdown')
  }
}
