/**
 * Hub: registry of live device links + hub-initiated operations (deliver / stop / archive), presence and metrics. Own work.
 *  deliver(): idempotent per (session, clientMessageId) through the `deliveries` ledger; a call whose outcome is unknown (timeout/disconnect while in
 *  flight) is recorded as `unknown` and is NEVER re-sent automatically (dev-standards §4.7) - the caller must verify and use a new clientMessageId.
 */
import { randomUUID, createHash } from 'node:crypto'
import { ProtocolError, QUEUE_LIMIT, type DeliverParams, type DeliverResult, type NodeHello, type MethodName, type ParamsOf, type ResultOf, type Presence } from '@anywhereai/protocol'
import type { Db } from '../db/pool.ts'
import type { Log } from '../util/logger.ts'
import type { Config } from '../config.ts'
import type { AuthService } from '../auth/service.ts'
import type { SessionStore } from '../store/sessions.ts'
import type { Fanout } from './fanout.ts'
import { DeviceLink, CLOSE } from './link.ts'

export interface HubDeps { db: Db; log: Log; cfg: Config; auth: AuthService; store: SessionStore; fanout: Fanout; serverVersion: string }
export interface DeliverInput { text: string; when: DeliverParams['when']; inputId?: string | undefined; clientMessageId?: string | undefined; origin?: DeliverParams['origin'] | undefined; attachments?: DeliverParams['attachments'] | undefined }

export class Hub {
  readonly db: Db; readonly log: Log; readonly cfg: Config; readonly auth: AuthService; readonly store: SessionStore; readonly fanout: Fanout; readonly serverVersion: string
  readonly metrics = { slowDeviceSockets: 0, connects: 0, replacedLinks: 0 }
  private readonly links = new Map<string, DeviceLink>()
  private readonly presence = new Map<string, Presence>()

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
  }
  detach(link: DeviceLink): void {
    const id = link.deviceId
    if (id !== undefined && this.links.get(id) === link) { this.links.delete(id); this.presence.set(id, { state: 'offline' }) }
  }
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

  async stopSession(sessionId: string, dropQueue: boolean, reason?: string): Promise<ResultOf<'node.session.stop'>> {
    const s = await this.store.require(sessionId)
    if (!s.device_id) throw new ProtocolError('E_DEVICE_OFFLINE', 'session has no device')
    return this.callDevice(s.device_id, 'node.session.stop', { sessionId, dropQueue, ...(reason ? { reason } : {}) })
  }

  /** Archive on the device first (it owns the process and the lease), then mark it archived in the hub. */
  async archiveSession(sessionId: string): Promise<{ archived: boolean }> {
    const s = await this.store.require(sessionId)
    if (s.state === 'archived') return { archived: true }
    if (!s.device_id) throw new ProtocolError('E_DEVICE_OFFLINE', 'session has no device')
    const r = await this.callDevice(s.device_id, 'node.session.archive', { sessionId })
    if (r.archived) await this.store.archive(sessionId)
    return { archived: r.archived }
  }

  async shutdown(): Promise<void> {
    for (const l of this.links.values()) { l.notify('node.hub.closing', { reason: 'shutdown', reconnectAfterMs: 2000 }); l.close(CLOSE.shutdown, 'server shutdown') }
    this.fanout.closeAll('shutdown')
  }
}
