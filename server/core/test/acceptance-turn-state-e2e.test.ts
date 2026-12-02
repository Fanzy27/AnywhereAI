/**
 * Real E2E verification (embedded Postgres + full HTTP/MCP Core) for Acceptance / Blocker Turn State & Stale Reminders:
 *  1. Full turn-state lifecycle:
 *     - Created card starts active (`turnState: 'needs_user'`).
 *     - User replies (`action: 'reply'`) -> `turnState: 'waiting_agent'`, `userRepliedAt` set, old card notifications marked read.
 *     - Assistant updates via MCP `review_request` (both explicit reply and metadata-only update) -> immediately re-activates to
 *       `turnState: 'needs_user'`, clears `userRepliedAt` / `readAt`, appends agent reply.
 *     - User replies again -> back to `waiting_agent`, timer resets.
 *     - Clock advances past default 4h threshold -> `proactive.tick()` re-activates card to `stale_no_reply` (status stays `'pending'`,
 *       NEVER auto-closed) and emits EXACTLY ONE `acceptance_stale` notification pointing to `#/inbox/<id>`.
 *     - Clock advances another 6h + multiple ticks/fetches -> STILL only 1 notification (never nags hourly).
 *     - User replies again on stale card -> immediately back to `waiting_agent`, stale notification marked read on server, timer resets.
 *  2. Configurable timeout (1–24h, default 4h):
 *     - `PATCH /api/v1/proactivity` `{ acceptanceReplyTimeoutHours: 2 }` takes effect IMMEDIATELY (re-activates cards already waiting >= 2h).
 *     - Rejects out-of-range values (0, 25).
 *  3. Server restart + multi-device consistency:
 *     - Pair two independent client tokens (desktop + mobile), update timeout setting, have cards across all 3 turn states, mark a card read.
 *     - Stop Core completely and boot a brand-new Core instance against the SAME Postgres database.
 *     - Query from BOTH desktop and mobile tokens -> timeout setting, turn states, readAt, and unread notifications are 100% identical,
 *       and running `proactive.tick()` after restart does NOT duplicate already-fired stale alerts.
 */
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { ADMIN } from './helpers.ts'
import { createRootLogger } from '../src/util/logger.ts'
import { Db } from '../src/db/pool.ts'
import { startEmbedded, createDatabase, type EmbeddedDb } from '../src/db/embedded.ts'
import { bootCore, type Core } from '../src/boot.ts'
import { loadConfig } from '../src/config.ts'

const HOUR_MS = 3_600_000

let sharedPg: EmbeddedDb | undefined

async function allocDbUrl(): Promise<string> {
  let url = process.env['AA_TEST_PG_URL']
  if (!url) {
    sharedPg ??= await startEmbedded()
    url = sharedPg.url
  }
  return createDatabase(url, 'ts' + randomBytes(5).toString('hex'))
}

interface CoreHarness {
  core: Core
  base: string
  http(method: string, path: string, opts?: { body?: unknown; token?: string; query?: Record<string, string | number> }): Promise<{ status: number; body: any }>
  pairClient(name: string): Promise<string>
  pairAgent(): Promise<string>
  mcpCall(token: string, name: string, args: Record<string, unknown>): Promise<any>
  stop(): Promise<void>
}

async function bootHarness(dbUrl: string, clock: () => number): Promise<CoreHarness> {
  const log = createRootLogger({ level: 'error', destination: { write: () => true } as unknown as NodeJS.WritableStream })
  const cfg = loadConfig({
    AA_DATA_DIR: '/tmp/aa-test-turn-state',
    AA_ADMIN_TOKEN: ADMIN,
    AA_PORT: '0',
    AA_HEARTBEAT_MS: '60000',
    AA_MAINT_INTERVAL_MS: '3600000',
  })
  const db = new Db(dbUrl, log)
  const core = await bootCore(cfg, log, db, { tokenizer: false, chiefNow: clock })
  const port = (core.app.server.address() as { port: number }).port
  const base = `http://127.0.0.1:${port}`

  const http: CoreHarness['http'] = async (method, path, opts = {}) => {
    const headers: Record<string, string> = { authorization: `Bearer ${opts.token ?? ADMIN}` }
    if (opts.body !== undefined) headers['content-type'] = 'application/json'
    const qs = opts.query
      ? Object.entries(opts.query).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join('&')
      : ''
    const r = await fetch(base + path + (qs ? (path.includes('?') ? '&' : '?') + qs : ''), {
      method,
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    })
    const text = await r.text()
    let body: unknown = text
    try { body = JSON.parse(text) } catch { /* ignore */ }
    return { status: r.status, body }
  }

  const pairClient = async (name: string): Promise<string> => {
    const code = await core.auth.createPairingCode({ kind: 'admin' }, { role: 'client', scope: 'full' })
    const r = await core.auth.pair(
      {
        protocolVersions: ['1.0'],
        pairingCode: code.pairingCode,
        device: { id: `${name}-${randomBytes(3).toString('hex')}`, name, platform: 'macos', os: { name: 'macos' }, app: { name: 'test', version: '0' } },
        client: { kind: 'web', version: '0' },
      },
      '127.0.0.1',
    )
    return r.deviceToken
  }

  const pairAgent = async (): Promise<string> => {
    const code = await core.auth.createPairingCode({ kind: 'admin' }, { role: 'client', agent: true })
    const r = await core.auth.pair(
      {
        protocolVersions: ['1.0'],
        pairingCode: code.pairingCode,
        device: { id: `chief-${randomBytes(3).toString('hex')}`, name: 'chief-test', platform: 'macos', os: { name: 'macos' }, app: { name: 'test', version: '0' } },
        client: { kind: 'node', version: '0' },
      },
      '127.0.0.1',
    )
    return r.deviceToken
  }

  const mcpCall: CoreHarness['mcpCall'] = async (token, name, args) => {
    const r = await http('POST', '/api/v1/mcp', {
      token,
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    if (r.body?.result?.structuredContent !== undefined) return r.body.result.structuredContent
    return JSON.parse(r.body.result.content[0].text)
  }

  return {
    core,
    base,
    http,
    pairClient,
    pairAgent,
    mcpCall,
    async stop() { await core.stop() },
  }
}

describe('Acceptance turn-state lifecycle, timeout alerts, restart & multi-device sync', () => {
  test('full lifecycle: reply -> waiting_agent -> agent update -> active -> timeout stale alert once -> reply resets -> config immediate effect', async () => {
    const dbUrl = await allocDbUrl()
    let nowMs = Date.parse('2026-12-02T09:00:00Z')
    const h = await bootHarness(dbUrl, () => nowMs)
    try {
      const agentToken = await h.pairAgent()
      const clientToken = await h.pairClient('desktop-1')

      // Default timeout is 4 hours
      const pro0 = await h.http('GET', '/api/v1/proactivity', { token: clientToken })
      assert.equal(pro0.status, 200)
      assert.equal(pro0.body.settings.acceptanceReplyTimeoutHours, 4)

      // Out-of-range timeout rejected
      const badLow = await h.http('PATCH', '/api/v1/proactivity', { token: clientToken, body: { acceptanceReplyTimeoutHours: 0 } })
      assert.equal(badLow.status, 400)
      const badHigh = await h.http('PATCH', '/api/v1/proactivity', { token: clientToken, body: { acceptanceReplyTimeoutHours: 25 } })
      assert.equal(badHigh.status, 400)

      // 1. Assistant creates acceptance card -> starts active (`needs_user`)
      const created = await h.mcpCall(agentToken, 'review_request', {
        title: '收件箱状态流转验证',
        result: '初版改动已提交，请检查。',
      })
      const cardId = created.acceptance_id as string
      assert.ok(cardId.startsWith('acc_'))
      assert.equal(created.acceptance.turnState, 'needs_user')

      // 2. User replies -> enters `waiting_agent`, timer starts at nowMs
      nowMs += 5 * 60_000
      const reply1At = nowMs
      const rep1 = await h.http('POST', `/api/v1/acceptances/${cardId}/decide`, {
        token: clientToken,
        body: { action: 'reply', note: '请补充深色模式和手机端截图' },
      })
      assert.equal(rep1.status, 200)
      assert.equal(rep1.body.acceptance.status, 'pending')
      assert.equal(rep1.body.acceptance.turnState, 'waiting_agent')
      assert.equal(rep1.body.acceptance.userRepliedAt, reply1At)
      assert.equal(rep1.body.acceptance.staleNotifiedAt, undefined)

      // 3. Advance 3h59m (< 4h default) -> still `waiting_agent`, 0 stale notifications
      nowMs = reply1At + 4 * HOUR_MS - 60_000
      await h.core.hub.proactive!.tick()
      const inboxBeforeTimeout = await h.http('GET', '/api/v1/extraction/inbox', { token: clientToken })
      assert.equal(inboxBeforeTimeout.status, 200)
      const cardBefore = inboxBeforeTimeout.body.acceptances.find((a: any) => a.id === cardId)
      assert.equal(cardBefore.turnState, 'waiting_agent')
      const notifsBefore = await h.http('GET', '/api/v1/notifications', { token: clientToken, query: { status: 'unread' } })
      assert.equal(notifsBefore.body.notifications.filter((n: any) => n.kind === 'acceptance_stale').length, 0)

      // 4. Assistant responds via review_request -> re-activates to `needs_user`, clears userRepliedAt & readAt
      nowMs += 30_000
      const updated = await h.mcpCall(agentToken, 'review_request', {
        acceptance: cardId,
        reply: '已补充深色模式和手机端截图，请再次确认。',
        result: '已更新 v2 交付说明',
      })
      assert.equal(updated.updated, true)
      assert.equal(updated.acceptance.turnState, 'needs_user')
      assert.equal(updated.acceptance.userRepliedAt, undefined)
      assert.equal(updated.acceptance.readAt, undefined)
      assert.equal(updated.acceptance.replies.at(-1).by, 'agent')

      // 5. User replies again -> back to `waiting_agent`, fresh timer
      nowMs += 10 * 60_000
      const reply2At = nowMs
      const rep2 = await h.http('POST', `/api/v1/acceptances/${cardId}/decide`, {
        token: clientToken,
        body: { action: 'reply', note: '还有一个边界 case 请确认下' },
      })
      assert.equal(rep2.status, 200)
      assert.equal(rep2.body.acceptance.turnState, 'waiting_agent')
      assert.equal(rep2.body.acceptance.userRepliedAt, reply2At)

      // 6. Advance clock past 4h -> card re-activates to `stale_no_reply` (status stays 'pending'!) + EXACTLY ONE notification
      nowMs = reply2At + 4 * HOUR_MS + 60_000
      await h.core.hub.proactive!.tick()
      const inboxStale = await h.http('GET', '/api/v1/extraction/inbox', { token: clientToken })
      const cardStale = inboxStale.body.acceptances.find((a: any) => a.id === cardId)
      assert.equal(cardStale.status, 'pending')
      assert.equal(cardStale.turnState, 'stale_no_reply')
      assert.equal(cardStale.staleNotifiedAt, nowMs)

      const notifsStale1 = await h.http('GET', '/api/v1/notifications', { token: clientToken, query: { status: 'unread' } })
      const staleRows1 = notifsStale1.body.notifications.filter((n: any) => n.kind === 'acceptance_stale')
      assert.equal(staleRows1.length, 1)
      assert.equal(staleRows1[0].ref, `#/inbox/${cardId}`)
      assert.match(staleRows1[0].body, /你回复过的这条已超过 4 小时仍无/)

      // 7. Advance another 6 hours & tick/fetch repeatedly -> NEVER sends a 2nd hourly notification!
      for (let i = 1; i <= 6; i++) {
        nowMs += HOUR_MS
        await h.core.hub.proactive!.tick()
        await h.http('GET', '/api/v1/extraction/inbox', { token: clientToken })
      }
      const notifsStaleAfter6h = await h.http('GET', '/api/v1/notifications', { token: clientToken, query: { status: 'all' } })
      const allStaleRows = notifsStaleAfter6h.body.notifications.filter((n: any) => n.kind === 'acceptance_stale')
      assert.equal(allStaleRows.length, 1, 'stale reminder must fire strictly once per wait cycle')

      // 8. User replies again on stale card -> back to `waiting_agent`, old stale notification automatically marked read!
      nowMs += 60_000
      const reply3At = nowMs
      const rep3 = await h.http('POST', `/api/v1/acceptances/${cardId}/decide`, {
        token: clientToken,
        body: { action: 'reply', note: '再催一下，请今天内给结果' },
      })
      assert.equal(rep3.status, 200)
      assert.equal(rep3.body.acceptance.turnState, 'waiting_agent')
      assert.equal(rep3.body.acceptance.userRepliedAt, reply3At)
      assert.equal(rep3.body.acceptance.staleNotifiedAt, undefined)
      const notifsAfterRep3 = await h.http('GET', '/api/v1/notifications', { token: clientToken, query: { status: 'unread' } })
      assert.equal(notifsAfterRep3.body.notifications.filter((n: any) => n.kind === 'acceptance_stale').length, 0)

      // 9. Advance 2h05m (under 4h -> still waiting), then lower timeout to 2h -> IMMEDIATE EFFECT!
      nowMs = reply3At + 2 * HOUR_MS + 5 * 60_000
      const beforePatch = await h.http('GET', `/api/v1/acceptances/${cardId}`, { token: clientToken })
      assert.equal(beforePatch.body.acceptance.turnState, 'waiting_agent')

      const patched = await h.http('PATCH', '/api/v1/proactivity', {
        token: clientToken,
        body: { acceptanceReplyTimeoutHours: 2 },
      })
      assert.equal(patched.status, 200)
      assert.equal(patched.body.settings.acceptanceReplyTimeoutHours, 2)

      // Immediately re-activated to stale_no_reply without waiting for scheduler tick!
      const afterPatch = await h.http('GET', `/api/v1/acceptances/${cardId}`, { token: clientToken })
      assert.equal(afterPatch.body.acceptance.turnState, 'stale_no_reply')
      const notifsAfterPatch = await h.http('GET', '/api/v1/notifications', { token: clientToken, query: { status: 'unread' } })
      const newStaleRows = notifsAfterPatch.body.notifications.filter((n: any) => n.kind === 'acceptance_stale')
      assert.equal(newStaleRows.length, 1)
      assert.match(newStaleRows[0].body, /超过 2 小时/)

      // 10. Metadata-only assistant update (e.g. title only, no explicit reply) ALSO re-activates & marks stale notification read!
      nowMs += 60_000
      const metaUpdate = await h.mcpCall(agentToken, 'review_request', {
        acceptance: cardId,
        title: '收件箱状态流转验证（已补全）',
      })
      assert.equal(metaUpdate.acceptance.turnState, 'needs_user')
      assert.equal(metaUpdate.acceptance.replies.at(-1).by, 'agent')
      const notifsAfterAgent = await h.http('GET', '/api/v1/notifications', { token: clientToken, query: { status: 'unread' } })
      assert.equal(notifsAfterAgent.body.notifications.filter((n: any) => n.kind === 'acceptance_stale').length, 0)
    } finally {
      await h.stop()
    }
  })

  test('server restart + multi-device consistency (desktop & mobile tokens see identical server truth)', async () => {
    const dbUrl = await allocDbUrl()
    let nowMs = Date.parse('2026-12-02T10:00:00Z')
    let desktopToken = ''
    let mobileToken = ''
    let activeId = ''
    let waitingId = ''
    let staleId = ''

    // Boot Core #1
    const h1 = await bootHarness(dbUrl, () => nowMs)
    try {
      const agentToken = await h1.pairAgent()
      desktopToken = await h1.pairClient('desktop-mac')
      mobileToken = await h1.pairClient('mobile-ios')

      // Desktop changes timeout to 3h
      const p = await h1.http('PATCH', '/api/v1/proactivity', {
        token: desktopToken,
        body: { acceptanceReplyTimeoutHours: 3 },
      })
      assert.equal(p.status, 200)
      assert.equal(p.body.settings.acceptanceReplyTimeoutHours, 3)

      // Create 3 cards: active, waiting, stale
      activeId = (await h1.mcpCall(agentToken, 'review_request', { title: '待验收-活跃卡', result: '已交付' })).acceptance_id
      waitingId = (await h1.mcpCall(agentToken, 'inbox_request', { title: '阻塞-等待卡', need: '请提供参数' })).card_id
      staleId = (await h1.mcpCall(agentToken, 'review_request', { title: '待验收-超时卡', result: '初版交付' })).acceptance_id

      // Reply on staleId at t=0, advance 3h10m so it becomes stale_no_reply
      await h1.http('POST', `/api/v1/acceptances/${staleId}/decide`, {
        token: desktopToken,
        body: { action: 'reply', note: '帮我确认性能数据' },
      })
      nowMs += 3 * HOUR_MS + 10 * 60_000
      await h1.core.hub.proactive!.tick()

      // Reply on waitingId at t=3h10m (fresh wait cycle -> stays waiting_agent)
      await h1.http('POST', `/api/v1/acceptances/${waitingId}/decide`, {
        token: mobileToken,
        body: { action: 'reply', note: '先按灰度参数走，请确认影响面' },
      })

      // Desktop marks activeId as read via server API
      const readRes = await h1.http('POST', `/api/v1/acceptances/${activeId}/read`, { token: desktopToken })
      assert.equal(readRes.status, 200)
      assert.equal(readRes.body.ok, true)
    } finally {
      await h1.stop()
    }

    // Boot Core #2 against the EXACT SAME Postgres database (simulating full server restart)
    nowMs += 10 * 60_000
    const h2 = await bootHarness(dbUrl, () => nowMs)
    try {
      // Run tick right after restart -> MUST NOT duplicate the already-fired stale notification
      await h2.core.hub.proactive!.tick()

      const [deskPro, mobPro, deskInbox, mobInbox, deskNotif, mobNotif] = await Promise.all([
        h2.http('GET', '/api/v1/proactivity', { token: desktopToken }),
        h2.http('GET', '/api/v1/proactivity', { token: mobileToken }),
        h2.http('GET', '/api/v1/extraction/inbox', { token: desktopToken }),
        h2.http('GET', '/api/v1/extraction/inbox', { token: mobileToken }),
        h2.http('GET', '/api/v1/notifications', { token: desktopToken, query: { status: 'unread' } }),
        h2.http('GET', '/api/v1/notifications', { token: mobileToken, query: { status: 'unread' } }),
      ])

      // Setting persisted across restart & identical on both devices
      assert.equal(deskPro.body.settings.acceptanceReplyTimeoutHours, 3)
      assert.equal(mobPro.body.settings.acceptanceReplyTimeoutHours, 3)

      // Acceptance states persisted across restart & identical on both devices
      const summarize = (list: any[]) =>
        list
          .map((a) => ({
            id: a.id,
            status: a.status,
            turnState: a.turnState,
            userRepliedAt: a.userRepliedAt ?? null,
            staleNotifiedAt: a.staleNotifiedAt ?? null,
            readAt: a.readAt ?? null,
          }))
          .sort((a, b) => a.id.localeCompare(b.id))

      const deskSum = summarize(deskInbox.body.acceptances)
      const mobSum = summarize(mobInbox.body.acceptances)
      assert.deepEqual(deskSum, mobSum)

      const byId = new Map(deskSum.map((x) => [x.id, x]))
      assert.equal(byId.get(activeId)?.turnState, 'needs_user')
      assert.ok(typeof byId.get(activeId)?.readAt === 'number', 'server readAt must survive restart and sync to mobile')
      assert.equal(byId.get(waitingId)?.turnState, 'waiting_agent')
      assert.equal(byId.get(staleId)?.turnState, 'stale_no_reply')
      assert.ok(typeof byId.get(staleId)?.staleNotifiedAt === 'number')

      // Notifications identical across devices, still exactly 1 stale notification after restart
      assert.equal(deskNotif.body.unread, 1)
      assert.equal(mobNotif.body.unread, 1)
      assert.deepEqual(deskNotif.body.notifications, mobNotif.body.notifications)
      assert.equal(deskNotif.body.notifications[0].kind, 'acceptance_stale')
      assert.equal(deskNotif.body.notifications[0].ref, `#/inbox/${staleId}`)

      // Mobile replies on staleId -> BOTH mobile and desktop immediately see waiting_agent + 0 unread notifications!
      const mobRep = await h2.http('POST', `/api/v1/acceptances/${staleId}/decide`, {
        token: mobileToken,
        body: { action: 'reply', note: '手机端再次追问' },
      })
      assert.equal(mobRep.status, 200)
      assert.equal(mobRep.body.acceptance.turnState, 'waiting_agent')

      const [deskAfterInbox, deskAfterNotif] = await Promise.all([
        h2.http('GET', '/api/v1/extraction/inbox', { token: desktopToken }),
        h2.http('GET', '/api/v1/notifications', { token: desktopToken, query: { status: 'unread' } }),
      ])
      assert.equal(deskAfterInbox.body.acceptances.find((a: any) => a.id === staleId).turnState, 'waiting_agent')
      assert.equal(deskAfterNotif.body.unread, 0)
    } finally {
      await h2.stop()
      if (sharedPg) {
        await sharedPg.stop()
        sharedPg = undefined
      }
    }
  })
})
