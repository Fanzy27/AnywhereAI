/**
 * Background Web Push delivery service: subscription registry, quiet hours, sliding-window rate limits,
 * dedupe, RFC 8292/8291 delivery, and 404/410 cleanup. Own work.
 */
import { createHash } from 'node:crypto'
import { ProtocolError } from '@anywhereai/protocol'
import type { Db } from '../db/pool.ts'
import type { Log } from '../util/logger.ts'
import type { Config } from '../config.ts'
import type { ProactivityData, ProactivitySettings } from '../chief/proactivity.ts'
import { newId } from '../util/ids.ts'
import { createVapidAuthorization, loadOrInitVapidKeys, type VapidKeys } from './vapid.ts'
import { decodeSubscriptionKeys, encryptWebPushPayload } from './encrypt.ts'

export type WebPushKind = 'waiting_user' | 'task_review' | 'proposal' | 'reminder_due' | 'notice' | 'test'

export interface WebPushPayload {
  title: string
  body: string
  kind: WebPushKind
  tag: string
  url: string
  priority: number
  ts: number
}

export interface QuietOverride {
  enabled?: boolean | undefined
  quietStart?: string | undefined
  quietEnd?: string | undefined
}

export interface PushSubscriptionRow {
  id: string
  device_id: string | null
  endpoint: string
  p256dh: string
  auth: string
  user_agent: string | null
  label: string | null
  enabled: boolean
  kinds: Record<string, boolean>
  quiet_override: QuietOverride | null
  last_pushed_at: number | null
  last_error: string | null
  failure_count: number
  created_at: number
  updated_at: number
}

export interface PushSubscriptionView {
  id: string
  endpointOrigin: string
  endpointHash: string
  label: string | null
  enabled: boolean
  kinds: Record<string, boolean>
  quietOverride: QuietOverride | null
  lastPushedAt: number | null
  lastError: string | null
  failureCount: number
  createdAt: number
}

export interface PushDeliveryResult {
  id: string
  ok: boolean
  status?: number
  error?: string
}

export interface PushDispatchSummary {
  sent: number
  failed: number
  results: PushDeliveryResult[]
}

export interface DispatchPushOptions {
  payload: WebPushPayload
  dedupeKey?: string | undefined
  ttlSec?: number | undefined
  urgency?: 'high' | 'normal' | 'low' | undefined
  bypassQuiet?: boolean | undefined
  subscriptionId?: string | undefined
}

const MAX_FAILURE_COUNT = 10
const RATE_MIN_CAP = 12
const RATE_HOUR_CAP = 60
const URGENT_MIN_CAP = 24
const URGENT_HOUR_CAP = 120
const DEDUPE_TTL_MS = 7 * 86_400_000

const sha256Hex = (s: string): string => createHash('sha256').update(s).digest('hex')

function originOf(endpoint: string): string {
  try { return new URL(endpoint).origin } catch { return '' }
}

function rowToView(r: PushSubscriptionRow): PushSubscriptionView {
  return {
    id: r.id,
    endpointOrigin: originOf(r.endpoint),
    endpointHash: sha256Hex(r.endpoint),
    label: r.label,
    enabled: r.enabled,
    kinds: r.kinds ?? {},
    quietOverride: r.quiet_override ?? null,
    lastPushedAt: r.last_pushed_at,
    lastError: r.last_error,
    failureCount: r.failure_count,
    createdAt: r.created_at,
  }
}

export function validatePushEndpoint(endpoint: string): URL {
  let u: URL
  try {
    u = new URL(endpoint)
  } catch {
    throw new ProtocolError('E_VALIDATION', 'invalid push endpoint URL')
  }
  if (u.username || u.password) {
    throw new ProtocolError('E_VALIDATION', 'push endpoint URL must not contain credentials')
  }
  if (u.protocol === 'https:') return u
  if (u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1' || u.hostname === '[::1]')) {
    return u
  }
  throw new ProtocolError('E_VALIDATION', 'push endpoint must use https:// (or http://localhost / http://127.0.0.1)')
}

function boundPayloadJson(payload: WebPushPayload): string {
  const candidate: WebPushPayload = {
    ...payload,
    title: payload.title.slice(0, 120),
    body: payload.body.slice(0, 500),
    tag: payload.tag.slice(0, 64),
    url: payload.url.slice(0, 500),
  }
  let json = JSON.stringify(candidate)
  if (Buffer.byteLength(json, 'utf8') <= 3_800) return json
  candidate.body = candidate.body.slice(0, 140)
  json = JSON.stringify(candidate)
  return json
}

export async function purgePushDedupe(db: Db, now = Date.now()): Promise<number> {
  const r = await db.query(`DELETE FROM push_dedupe WHERE expires_at < $1`, [now])
  return r.rowCount ?? 0
}

export class PushService {
  private readonly db: Db
  private readonly log: Log
  private readonly cfg: Config
  private readonly now: () => number
  private proactivity: ProactivitySettings | undefined
  private keysPromise: Promise<VapidKeys> | undefined
  private readonly rateHistory = new Map<string, number[]>()

  constructor(opts: { db: Db; log: Log; cfg: Config; proactivity?: ProactivitySettings; now?: () => number }) {
    this.db = opts.db
    this.log = opts.log
    this.cfg = opts.cfg
    this.proactivity = opts.proactivity
    this.now = opts.now ?? Date.now
  }

  setProactivity(p: ProactivitySettings | undefined): void {
    this.proactivity = p
  }

  async init(): Promise<VapidKeys> {
    this.keysPromise ??= loadOrInitVapidKeys(this.db, this.cfg, this.now())
    return this.keysPromise
  }

  async publicKey(): Promise<string> {
    return (await this.init()).publicKey
  }

  async listSubscriptions(): Promise<PushSubscriptionView[]> {
    const rows = (await this.db.query<PushSubscriptionRow>(
      `SELECT * FROM push_subscriptions ORDER BY created_at DESC`,
    )).rows
    return rows.map(rowToView)
  }

  async upsertSubscription(input: {
    endpoint: string
    keys: { p256dh: string; auth: string }
    label?: string | undefined
    userAgent?: string | undefined
    kinds?: Record<string, boolean> | undefined
    quietOverride?: QuietOverride | undefined
    deviceId?: string | undefined
  }): Promise<PushSubscriptionView> {
    validatePushEndpoint(input.endpoint)
    try {
      decodeSubscriptionKeys(input.keys.p256dh, input.keys.auth)
    } catch (e) {
      throw new ProtocolError('E_VALIDATION', e instanceof Error ? e.message : 'invalid push subscription keys')
    }
    const now = this.now()
    const id = newId('psub')
    const r = await this.db.query<PushSubscriptionRow>(
      `INSERT INTO push_subscriptions(
         id, device_id, endpoint, p256dh, auth, user_agent, label, enabled, kinds, quiet_override,
         last_pushed_at, last_error, failure_count, created_at, updated_at
       )
       VALUES ($1,$2,$3,$4,$5,$6,$7,true,$8::jsonb,$9::jsonb,NULL,NULL,0,$10,$10)
       ON CONFLICT (endpoint) DO UPDATE SET
         device_id = COALESCE(EXCLUDED.device_id, push_subscriptions.device_id),
         p256dh = EXCLUDED.p256dh,
         auth = EXCLUDED.auth,
         user_agent = COALESCE(EXCLUDED.user_agent, push_subscriptions.user_agent),
         label = COALESCE(EXCLUDED.label, push_subscriptions.label),
         enabled = true,
         kinds = CASE WHEN $11::boolean THEN EXCLUDED.kinds ELSE push_subscriptions.kinds END,
         quiet_override = CASE WHEN $12::boolean THEN EXCLUDED.quiet_override ELSE push_subscriptions.quiet_override END,
         last_error = NULL,
         failure_count = 0,
         updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [
        id,
        input.deviceId ?? null,
        input.endpoint,
        input.keys.p256dh,
        input.keys.auth,
        input.userAgent ?? null,
        input.label ?? null,
        JSON.stringify(input.kinds ?? {}),
        input.quietOverride ? JSON.stringify(input.quietOverride) : null,
        now,
        input.kinds !== undefined,
        input.quietOverride !== undefined,
      ],
    )
    return rowToView(r.rows[0]!)
  }

  async patchSubscription(id: string, patch: {
    enabled?: boolean | undefined
    label?: string | null | undefined
    kinds?: Record<string, boolean> | undefined
    quietOverride?: QuietOverride | null | undefined
  }): Promise<PushSubscriptionView | undefined> {
    const sets: string[] = ['updated_at = $2']
    const args: unknown[] = [id, this.now()]
    const add = (col: string, val: unknown, cast = ''): void => {
      args.push(val)
      sets.push(`${col} = $${String(args.length)}${cast}`)
    }
    if (patch.enabled !== undefined) add('enabled', patch.enabled)
    if (patch.label !== undefined) add('label', patch.label)
    if (patch.kinds !== undefined) add('kinds', JSON.stringify(patch.kinds), '::jsonb')
    if (patch.quietOverride !== undefined) add('quiet_override', patch.quietOverride === null ? null : JSON.stringify(patch.quietOverride), '::jsonb')
    const r = await this.db.query<PushSubscriptionRow>(
      `UPDATE push_subscriptions SET ${sets.join(', ')} WHERE id = $1 RETURNING *`,
      args,
    )
    return r.rows[0] ? rowToView(r.rows[0]) : undefined
  }

  async deleteSubscription(id: string): Promise<boolean> {
    const r = await this.db.query(`DELETE FROM push_subscriptions WHERE id=$1`, [id])
    this.rateHistory.delete(id)
    return (r.rowCount ?? 0) > 0
  }

  async unsubscribeByEndpoint(endpoint: string): Promise<boolean> {
    const r = await this.db.query<{ id: string }>(`DELETE FROM push_subscriptions WHERE endpoint=$1 RETURNING id`, [endpoint])
    for (const row of r.rows) this.rateHistory.delete(row.id)
    return (r.rowCount ?? 0) > 0
  }

  dispatchAsync(opts: DispatchPushOptions): void {
    void this.dispatch(opts).catch((err: unknown) => {
      this.log.warn({ err: err instanceof Error ? err.message : String(err), kind: opts.payload.kind }, 'web push dispatch failed')
    })
  }

  async testPush(subscriptionId?: string): Promise<PushDispatchSummary> {
    return this.dispatch({
      payload: {
        title: 'AnywhereAI',
        body: '后台推送测试成功',
        kind: 'test',
        tag: 'aa-test',
        url: '#/settings/notifications',
        priority: 100,
        ts: this.now(),
      },
      bypassQuiet: true,
      ttlSec: 60,
      urgency: 'high',
      ...(subscriptionId !== undefined ? { subscriptionId } : {}),
    })
  }

  async dispatch(opts: DispatchPushOptions): Promise<PushDispatchSummary> {
    const now = this.now()
    if (opts.dedupeKey !== undefined) {
      const ins = await this.db.query(
        `INSERT INTO push_dedupe(dedupe_key, created_at, expires_at) VALUES ($1, $2, $3) ON CONFLICT (dedupe_key) DO NOTHING`,
        [opts.dedupeKey, now, now + DEDUPE_TTL_MS],
      )
      if ((ins.rowCount ?? 0) === 0) return { sent: 0, failed: 0, results: [] }
    }

    const subs = (await this.db.query<PushSubscriptionRow>(
      opts.subscriptionId !== undefined
        ? `SELECT * FROM push_subscriptions WHERE enabled = true AND id = $1 ORDER BY created_at DESC`
        : `SELECT * FROM push_subscriptions WHERE enabled = true ORDER BY created_at DESC`,
      opts.subscriptionId !== undefined ? [opts.subscriptionId] : [],
    )).rows
    if (subs.length === 0) return { sent: 0, failed: 0, results: [] }

    const pro = this.proactivity ? await this.proactivity.get() : undefined
    const keys = await this.init()
    const payloadJson = boundPayloadJson(opts.payload)
    const urgency = opts.urgency ?? (opts.payload.priority >= 80 ? 'high' : 'normal')
    const ttlSec = opts.ttlSec ?? 3600
    const topic = opts.payload.tag.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 32)

    const results: PushDeliveryResult[] = []
    let sent = 0
    let failed = 0

    for (const sub of subs) {
      if (!opts.bypassQuiet) {
        if (!this.kindAllowed(sub, opts.payload.kind)) continue
        if (this.inQuietHours(pro, sub, now, opts.payload.priority)) continue
        if (!this.allowRate(sub.id, now, opts.payload.kind === 'waiting_user')) continue
      }
      const res = await this.sendOne(sub, keys, payloadJson, { ttlSec, urgency, topic, now })
      results.push(res)
      if (res.ok) sent++
      else failed++
    }

    return { sent, failed, results }
  }

  private kindAllowed(sub: PushSubscriptionRow, kind: WebPushKind): boolean {
    if (kind === 'test') return true
    const kinds = sub.kinds ?? {}
    if (typeof kinds[kind] === 'boolean') return kinds[kind]
    if (kind === 'notice' && typeof kinds['other'] === 'boolean') return kinds['other']
    return true
  }

  private inQuietHours(pro: ProactivityData | undefined, sub: PushSubscriptionRow, now: number, priority: number): boolean {
    if (!pro || !this.proactivity) return false
    const ov = sub.quiet_override
    const effective: ProactivityData = ov
      ? {
          ...pro,
          ...(ov.enabled !== undefined ? { enabled: ov.enabled } : {}),
          ...(ov.quietStart !== undefined ? { quietStart: ov.quietStart } : {}),
          ...(ov.quietEnd !== undefined ? { quietEnd: ov.quietEnd } : {}),
        }
      : pro
    if (!effective.enabled) return false
    return this.proactivity.deferForQuiet(effective, now, priority) > now
  }

  private allowRate(subId: string, now: number, urgent: boolean): boolean {
    const arr = (this.rateHistory.get(subId) ?? []).filter((t) => now - t < 3_600_000)
    const minCount = arr.filter((t) => now - t < 60_000).length
    const minCap = urgent ? URGENT_MIN_CAP : RATE_MIN_CAP
    const hourCap = urgent ? URGENT_HOUR_CAP : RATE_HOUR_CAP
    if (minCount >= minCap || arr.length >= hourCap) {
      this.rateHistory.set(subId, arr)
      return false
    }
    arr.push(now)
    this.rateHistory.set(subId, arr)
    return true
  }

  private async sendOne(
    sub: PushSubscriptionRow,
    keys: VapidKeys,
    payloadJson: string,
    opts: { ttlSec: number; urgency: 'high' | 'normal' | 'low'; topic: string; now: number },
  ): Promise<PushDeliveryResult> {
    try {
      const body = encryptWebPushPayload(payloadJson, sub.p256dh, sub.auth)
      const authHeader = createVapidAuthorization({
        endpoint: sub.endpoint,
        subject: keys.subject,
        publicKey: keys.publicKey,
        privateKey: keys.privateKey,
        ttlSec: Math.max(opts.ttlSec, 60),
        nowMs: opts.now,
      })
      const headers: Record<string, string> = {
        Authorization: authHeader,
        'Content-Type': 'application/octet-stream',
        'Content-Encoding': 'aes128gcm',
        TTL: String(opts.ttlSec),
        Urgency: opts.urgency,
      }
      if (opts.topic !== '') headers['Topic'] = opts.topic

      const res = await fetch(sub.endpoint, {
        method: 'POST',
        headers,
        body: new Uint8Array(body),
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      })

      if (res.ok) {
        await this.db.query(
          `UPDATE push_subscriptions SET last_pushed_at=$2, last_error=NULL, failure_count=0, updated_at=$2 WHERE id=$1`,
          [sub.id, opts.now],
        )
        return { id: sub.id, ok: true, status: res.status }
      }

      if (res.status === 404 || res.status === 410) {
        await this.db.query(`DELETE FROM push_subscriptions WHERE id=$1`, [sub.id])
        this.rateHistory.delete(sub.id)
        return { id: sub.id, ok: false, status: res.status, error: `gone (${res.status})` }
      }

      const errMsg = `HTTP ${res.status}`
      await this.recordFailure(sub.id, errMsg, opts.now)
      return { id: sub.id, ok: false, status: res.status, error: errMsg }
    } catch (e) {
      const errMsg = e instanceof Error ? e.message : String(e)
      await this.recordFailure(sub.id, errMsg.slice(0, 400), opts.now)
      return { id: sub.id, ok: false, error: errMsg }
    }
  }

  private async recordFailure(id: string, errMsg: string, now: number): Promise<void> {
    const r = await this.db.query<{ failure_count: number }>(
      `UPDATE push_subscriptions
          SET failure_count = failure_count + 1, last_error = $2, updated_at = $3
        WHERE id = $1
        RETURNING failure_count`,
      [id, errMsg, now],
    )
    const count = r.rows[0]?.failure_count ?? 0
    if (count >= MAX_FAILURE_COUNT) {
      await this.db.query(`DELETE FROM push_subscriptions WHERE id=$1`, [id])
      this.rateHistory.delete(id)
    }
  }
}
