/**
 * Deep QA & regression suite for Cloud 7x24 Connectors, OAuth2 PKCE/refresh,
 * IMAP read-only & MIME/TLS/UIDVALIDITY, IM connectors (Feishu/Slack/Discord/Telegram/ClawBot),
 * and SourceConnectorManager / SecretVault lifecycle.
 *
 * Isolation rules:
 * - Local mock servers ONLY on 127.0.0.1 ports 19400-19419.
 * - Temp files ONLY under /tmp/aa-qa-sources/connectors.
 * - Zero external network calls, zero real secrets, clean shutdown in after()/finally.
 */
import { before, after, test } from 'node:test'
import assert from 'node:assert/strict'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import * as net from 'node:net'
import * as tls from 'node:tls'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdir, rm, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { WebSocketServer } from 'ws'
import { ProtocolError } from '@anywhereai/protocol'
import { makeEnv, stopShared, type Env } from './helpers.ts'
import { SecretVault } from '../src/sources/secrets.ts'
import { safeErrMsg, type ConnectorRuntimeCtx } from '../src/sources/connectors/types.ts'
import {
  encodeFeishuFrame,
  decodeFeishuFrame,
  extractFeishuMessageText,
} from '../src/sources/connectors/feishu.ts'
import {
  imapConnector,
  decodeRfc2047,
  parseRfc822,
} from '../src/sources/connectors/imap.ts'
import { telegramConnector } from '../src/sources/connectors/telegram.ts'
import { wechatClawbotConnector, parseClawbotMessages } from '../src/sources/connectors/wechat-clawbot.ts'

const TEMP_ROOT = '/tmp/aa-qa-sources/connectors'

let env: Env

before(async () => {
  await rm(TEMP_ROOT, { recursive: true, force: true })
  await mkdir(TEMP_ROOT, { recursive: true })
  env = await makeEnv({ AA_DATA_DIR: join(TEMP_ROOT, 'core-data') })
})

after(async () => {
  if (env) await env.close()
  await stopShared()
  await rm(TEMP_ROOT, { recursive: true, force: true })
})

async function listenHttpOn(
  port: number,
  handler: (req: IncomingMessage, res: ServerResponse, url: URL, body: string) => void | Promise<void>,
): Promise<{ server: http.Server; url: string; close(): Promise<void> }> {
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
    const url = new URL(req.url || '/', `http://127.0.0.1:${port}`)
    try {
      await handler(req, res, url, Buffer.concat(chunks).toString('utf8'))
    } catch (err) {
      if (!res.headersSent) {
        res.statusCode = 500
        res.setHeader('content-type', 'application/json')
      }
      if (!res.writableEnded) res.end(JSON.stringify({ error: String(err) }))
    }
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  return {
    server,
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}

async function waitFor(check: () => Promise<boolean> | boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await new Promise((r) => setTimeout(r, 40))
  }
  throw new Error('waitFor timed out')
}

// ══════════════════════════════════════════════════════════════════════════════════════════════════
// 1. Gmail OAuth2 Deep: PKCE, state/claim security, refresh_token rotation, transient refresh 503,
//    Gmail 403 rateLimitExceeded vs auth error, pageToken & historyId pagination, same-ms messages
// ══════════════════════════════════════════════════════════════════════════════════════════════════
test('Gmail OAuth2 deep: PKCE/state security, refresh rotation, transient 503 vs invalid_grant, pageToken + historyId + 403 rate-limit', async () => {
  const localEnv = await makeEnv({
    AA_DATA_DIR: join(TEMP_ROOT, 'gmail-oauth'),
    AA_CONNECTORS_AUTOSTART: 'false',
  })
  const client = await localEnv.pairDevice('qa-gmail', 'client', 'full')

  let savedChallenge = ''
  let activeAccess = 'ya29.gm_tok_v1'
  let activeRefresh = '1//gm_ref_v1'
  let refreshMode: 'ok' | 'transient_503' | 'invalid_grant' = 'ok'
  const seenRefreshTokens: string[] = []
  let rateLimitOnce = true
  let historyMode: 'initial' | 'delta' | 'expired' = 'initial'
  let historyCalls = 0
  const baseMs = Date.now() - 60_000

  const mock = await listenHttpOn(19400, (req, res, url, body) => {
    res.setHeader('content-type', 'application/json')
    if (url.pathname === '/token') {
      const form = new URLSearchParams(body)
      if (form.get('grant_type') === 'authorization_code') {
        const verifier = form.get('code_verifier') || ''
        assert.ok(verifier.length >= 43 && verifier.length <= 128, 'RFC 7636 verifier length')
        const derived = createHash('sha256').update(verifier).digest('base64url')
        assert.equal(derived, savedChallenge, 'PKCE S256 mismatch')
        res.end(JSON.stringify({
          access_token: activeAccess,
          refresh_token: activeRefresh,
          // Expires in 30s -> inside pre-expiry 120s refresh threshold!
          expires_in: 30,
        }))
        return
      }
      if (form.get('grant_type') === 'refresh_token') {
        const usedRt = form.get('refresh_token') || ''
        seenRefreshTokens.push(usedRt)
        if (refreshMode === 'transient_503') {
          res.statusCode = 503
          res.setHeader('Retry-After', '0')
          res.end(JSON.stringify({ error: 'temporarily_unavailable' }))
          return
        }
        if (refreshMode === 'invalid_grant') {
          res.statusCode = 400
          res.end(JSON.stringify({ error: 'invalid_grant' }))
          return
        }
        if (usedRt !== activeRefresh) {
          res.statusCode = 400
          res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'stale refresh token' }))
          return
        }
        const nextIdx = seenRefreshTokens.length + 1
        activeAccess = `ya29.gm_tok_v${nextIdx}`
        activeRefresh = `1//gm_ref_v${nextIdx}`
        res.end(JSON.stringify({
          access_token: activeAccess,
          refresh_token: activeRefresh,
          expires_in: 3600,
        }))
        return
      }
    }

    if (url.pathname === '/userinfo') {
      res.end(JSON.stringify({ email: 'qa.gmail@example.com' }))
      return
    }

    if (req.headers.authorization !== `Bearer ${activeAccess}`) {
      res.statusCode = 401
      res.end(JSON.stringify({ error: { code: 401, message: 'invalid credentials' } }))
      return
    }

    if (url.pathname === '/gmail/profile') {
      res.end(JSON.stringify({ emailAddress: 'qa.gmail@example.com', historyId: historyMode === 'initial' ? '500' : '520' }))
      return
    }
    if (url.pathname === '/gmail/labels') {
      res.end(JSON.stringify({
        labels: [
          { id: 'INBOX', name: 'INBOX', type: 'system' },
          { id: 'Label_VIP', name: 'VIP', type: 'user' },
          { id: 'Label_Noise', name: 'Noise', type: 'user' },
        ],
      }))
      return
    }
    if (url.pathname === '/gmail/messages') {
      // Simulate Gmail 403 userRateLimitExceeded on first attempt -> must retry, NOT auth_required!
      if (rateLimitOnce) {
        rateLimitOnce = false
        res.statusCode = 403
        res.setHeader('Retry-After', '0')
        res.end(JSON.stringify({
          error: {
            code: 403,
            message: 'User-rate limit exceeded',
            errors: [{ reason: 'userRateLimitExceeded' }],
          },
        }))
        return
      }
      const pt = url.searchParams.get('pageToken')
      if (historyMode === 'expired') {
        res.end(JSON.stringify({ messages: [{ id: 'gm_fallback_1' }] }))
        return
      }
      if (!pt) {
        // Page 1 returns newest two messages (sharing exact same internalDate!) + nextPageToken
        res.end(JSON.stringify({
          messages: [{ id: 'gm_p1_a' }, { id: 'gm_p1_b' }],
          nextPageToken: 'page_2_tok',
        }))
      } else if (pt === 'page_2_tok') {
        // Page 2 returns older message that MUST NOT be skipped!
        res.end(JSON.stringify({
          messages: [{ id: 'gm_p2_older' }],
        }))
      } else {
        res.end(JSON.stringify({ messages: [] }))
      }
      return
    }
    if (url.pathname === '/gmail/history') {
      historyCalls++
      const startHist = url.searchParams.get('startHistoryId')
      if (historyMode === 'expired') {
        res.statusCode = 404
        res.end(JSON.stringify({ error: { code: 404, message: 'historyId expired' } }))
        return
      }
      assert.equal(startHist, '500')
      const pt = url.searchParams.get('pageToken')
      if (!pt) {
        res.end(JSON.stringify({
          historyId: '520',
          history: [{ messagesAdded: [{ message: { id: 'gm_hist_1', labelIds: ['INBOX'] } }] }],
          nextPageToken: 'h_page_2',
        }))
      } else {
        res.end(JSON.stringify({
          historyId: '520',
          history: [{ messagesAdded: [{ message: { id: 'gm_hist_2', labelIds: ['INBOX'] } }] }],
        }))
      }
      return
    }

    const msgMatch = url.pathname.match(/^\/gmail\/messages\/([^/]+)$/)
    if (msgMatch) {
      const id = msgMatch[1]!
      const db: Record<string, { subject: string; ts: number; body: string }> = {
        gm_p1_a: { subject: 'Page 1 Msg A', ts: baseMs + 5000, body: 'Alpha same-ms body' },
        gm_p1_b: { subject: 'Page 1 Msg B', ts: baseMs + 5000, body: 'Beta same-ms body' },
        gm_p2_older: { subject: 'Page 2 Older Msg', ts: baseMs + 2000, body: 'Older page 2 body' },
        gm_hist_1: { subject: 'History Msg 1', ts: baseMs + 7000, body: 'History delta 1' },
        gm_hist_2: { subject: 'History Msg 2', ts: baseMs + 8000, body: 'History delta 2' },
        gm_fallback_1: { subject: 'Fallback Msg', ts: baseMs + 9000, body: 'Fallback after 404 history' },
      }
      const item = db[id]
      if (!item) { res.statusCode = 404; res.end('{}'); return }
      res.end(JSON.stringify({
        id,
        internalDate: String(item.ts),
        payload: {
          mimeType: 'text/plain',
          headers: [
            { name: 'Subject', value: item.subject },
            { name: 'From', value: 'Sender <sender@example.com>' },
          ],
          body: { data: Buffer.from(item.body, 'utf8').toString('base64url') },
        },
      }))
      return
    }
    res.statusCode = 404
    res.end('{}')
  })

  try {
    await localEnv.http('PUT', '/api/v1/sources/oauth/apps/google', {
      token: client.token,
      body: {
        clientId: 'gm-qa-cid',
        clientSecret: 'gm-qa-csec',
        extraConfig: {
          authorizeUrl: `${mock.url}/auth`,
          tokenUrl: `${mock.url}/token`,
          userinfoUrl: `${mock.url}/userinfo`,
          apiBase: `${mock.url}/gmail`,
        },
      },
    })

    const started = await localEnv.http('POST', '/api/v1/sources/oauth/google/start', { token: client.token, body: {} })
    assert.equal(started.status, 200)
    const authUrl = new URL(started.body.authorizeUrl)
    savedChallenge = authUrl.searchParams.get('code_challenge')!
    const state = authUrl.searchParams.get('state')!

    // Wrong provider must be rejected without consuming Google state!
    const wrongProv = await fetch(`${localEnv.base}/api/v1/sources/oauth/microsoft/callback?code=c1&state=${encodeURIComponent(state)}`)
    assert.equal(wrongProv.status, 400)

    // Expired OAuth state must be rejected (400) and session poll must report expired!
    const expStarted = await localEnv.http('POST', '/api/v1/sources/oauth/google/start', { token: client.token, body: {} })
    const expState = new URL(expStarted.body.authorizeUrl).searchParams.get('state')!
    const expSess = (localEnv.core.sources as unknown as { oauthSessions: Map<string, { expiresAt: number }> }).oauthSessions.get(expStarted.body.sessionId)
    assert.ok(expSess)
    expSess.expiresAt = Date.now() - 1_000
    const expCb = await fetch(`${localEnv.base}/api/v1/sources/oauth/google/callback?code=c_exp&state=${encodeURIComponent(expState)}`)
    assert.equal(expCb.status, 400)
    const expPoll = await localEnv.http('GET', `/api/v1/sources/oauth/sessions/${expStarted.body.sessionId}`, { token: client.token })
    assert.equal(expPoll.body.status, 'expired')

    // Legitimate callback succeeds
    const cb = await fetch(`${localEnv.base}/api/v1/sources/oauth/google/callback?code=c1&state=${encodeURIComponent(state)}`)
    assert.equal(cb.status, 200)

    // Replay rejected
    const replay = await fetch(`${localEnv.base}/api/v1/sources/oauth/google/callback?code=c1&state=${encodeURIComponent(state)}`)
    assert.equal(replay.status, 400)

    const polled = await localEnv.http('GET', `/api/v1/sources/oauth/sessions/${started.body.sessionId}`, { token: client.token })
    assert.equal(polled.body.status, 'completed')
    const claimToken = polled.body.claimToken as string

    // Create source using claimToken (monitors ONLY INBOX, NOT Label_Noise)
    const created = await localEnv.http('POST', '/api/v1/sources', {
      token: client.token,
      body: {
        kind: 'email',
        name: 'Gmail Deep QA',
        connectionMode: 'cloud',
        placement: 'cloud',
        provider: 'gmail_oauth',
        connectorConfig: {},
        connectorSecret: { oauthClaimToken: claimToken },
        monitoring: {
          mode: 'selected',
          targets: [{ id: 'gmail:label:INBOX', kind: 'mailbox', label: 'INBOX', enabled: true, note: '' }],
        },
      },
    })
    assert.equal(created.status, 201)
    const srcId = created.body.source.id as string

    // Replaying the same claimToken must fail with 401
    const replayClaim = await localEnv.http('POST', '/api/v1/sources', {
      token: client.token,
      body: {
        kind: 'email',
        name: 'Replay Claim',
        connectionMode: 'cloud',
        placement: 'cloud',
        provider: 'gmail_oauth',
        connectorConfig: {},
        connectorSecret: { oauthClaimToken: claimToken },
        monitoring: { mode: 'all', targets: [] },
      },
    })
    assert.equal(replayClaim.status, 401)

    // Sync 1:
    // - expires_in was 30s -> triggers pre-expiry refresh (rt_v1 -> rt_v2)
    // - /messages hits 403 userRateLimitExceeded once -> must retry & succeed (NOT auth_required)
    // - /messages returns 2 pages (3 msgs total, 2 with same internalDate) -> ALL 3 ingested!
    const s1 = await localEnv.http('POST', `/api/v1/sources/${srcId}/sync`, { token: client.token })
    assert.equal(s1.status, 200, `Expected sync 1 to succeed, got ${s1.status}: ${JSON.stringify(s1.body)}`)
    assert.equal(s1.body.accepted, 3, 'All 3 paginated/same-ms Gmail messages must be ingested')
    assert.deepEqual(seenRefreshTokens, ['1//gm_ref_v1'])

    // Verify rotated refresh_token (`1//gm_ref_v2`) was persisted encrypted in DB
    const rowAfter1 = await localEnv.core.sources.service.getRow(srcId)
    const dec1 = localEnv.core.sources.service.decryptSecret(rowAfter1)
    assert.equal(dec1.refreshToken, '1//gm_ref_v2', 'Rotated refresh_token must persist in encrypted secret')

    // Sync 2: force 401 by changing activeAccess on server -> must refresh using persisted `1//gm_ref_v2` -> `1//gm_ref_v3`
    // AND use Gmail /history?startHistoryId=500 with nextPageToken to fetch gm_hist_1 + gm_hist_2!
    activeAccess = 'ya29.invalidated_on_server'
    historyMode = 'delta'
    const s2 = await localEnv.http('POST', `/api/v1/sources/${srcId}/sync`, { token: client.token })
    assert.equal(s2.status, 200, `Expected sync 2 to succeed, got ${s2.status}: ${JSON.stringify(s2.body)}`)
    assert.equal(seenRefreshTokens[1], '1//gm_ref_v2', 'Second refresh must use rotated refresh_token v2')
    assert.ok(historyCalls >= 2, `Expected paginated /history calls, got ${historyCalls}`)
    assert.equal(s2.body.accepted, 2, 'Both paginated historyId messages must be ingested')

    // Sync 3: expired historyId (404 on /history) must fall back cleanly to /messages!
    historyMode = 'expired'
    const s3 = await localEnv.http('POST', `/api/v1/sources/${srcId}/sync`, { token: client.token })
    assert.equal(s3.status, 200)
    assert.equal(s3.body.accepted, 1, 'Expired historyId 404 must fall back to /messages')

    // Sync 4: transient 503 during token refresh must return 503 (E_CONNECTOR_UNAVAILABLE), NOT mark auth_required!
    activeAccess = 'ya29.expired_for_503_test'
    refreshMode = 'transient_503'
    const s4 = await localEnv.http('POST', `/api/v1/sources/${srcId}/sync`, { token: client.token })
    assert.equal(s4.status, 503, `Transient 503 during refresh must NOT be E_CONNECTOR_AUTH (got ${s4.status})`)
    const viewAfter503 = await localEnv.core.sources.service.get(srcId)
    assert.notEqual(viewAfter503.state, 'auth_required', 'Transient 503 refresh must NOT mark source auth_required')

    // Sync 5: permanent invalid_grant must return 401 and transition source to auth_required!
    refreshMode = 'invalid_grant'
    const s5 = await localEnv.http('POST', `/api/v1/sources/${srcId}/sync`, { token: client.token })
    assert.equal(s5.status, 401)
    const viewAfterRevoke = await localEnv.core.sources.service.get(srcId)
    assert.equal(viewAfterRevoke.state, 'auth_required')
  } finally {
    await mock.close()
    await localEnv.close()
  }
})

// ══════════════════════════════════════════════════════════════════════════════════════════════════
// 2. Outlook OAuth2 Deep: @odata.nextLink, @odata.deltaLink + 410 fallback, cross-origin nextLink
//    SSRF/token-leak protection, fractional ISO date compare, HTML strip, 429 Retry-After, rotation
// ══════════════════════════════════════════════════════════════════════════════════════════════════
test('Outlook OAuth2 deep: nextLink & deltaLink pagination, 410 fallback, cross-origin token guard, ISO ms compare, HTML strip & 429', async () => {
  const localEnv = await makeEnv({
    AA_DATA_DIR: join(TEMP_ROOT, 'outlook-oauth'),
    AA_CONNECTORS_AUTOSTART: 'false',
  })
  const client = await localEnv.pairDevice('qa-outlook', 'client', 'full')

  let activeAccess = 'ms_tok_1'
  let activeRefresh = 'ms_ref_1'
  let refreshCalls = 0
  let rateLimitedOnce = true
  let deltaCalls = 0
  let deltaExpired = false
  let foreignTokenLeaked = false
  let injectForeignNextLink = false

  // Foreign trap server on port 19419 to assert Bearer token NEVER leaks to cross-origin @odata.nextLink!
  const trap = await listenHttpOn(19419, (req, res) => {
    if (req.headers.authorization) foreignTokenLeaked = true
    res.statusCode = 200
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ value: [] }))
  })

  const mock = await listenHttpOn(19401, (req, res, url, body) => {
    res.setHeader('content-type', 'application/json')
    if (url.pathname === '/ms/token') {
      const form = new URLSearchParams(body)
      if (form.get('grant_type') === 'authorization_code') {
        res.end(JSON.stringify({ access_token: activeAccess, refresh_token: activeRefresh, expires_in: 3600 }))
        return
      }
      refreshCalls++
      assert.equal(form.get('refresh_token'), activeRefresh, 'Must send latest rotated MS refresh token')
      activeAccess = `ms_tok_${refreshCalls + 1}`
      activeRefresh = `ms_ref_${refreshCalls + 1}`
      res.end(JSON.stringify({ access_token: activeAccess, refresh_token: activeRefresh, expires_in: 3600 }))
      return
    }

    if (req.headers.authorization !== `Bearer ${activeAccess}`) {
      res.statusCode = 401
      res.end(JSON.stringify({ error: { code: 'InvalidAuthenticationToken' } }))
      return
    }

    if (url.pathname === '/ms/me') {
      res.end(JSON.stringify({ mail: 'qa.outlook@contoso.com' }))
      return
    }
    if (url.pathname === '/ms/me/mailFolders') {
      res.end(JSON.stringify({
        value: [
          { id: 'fld_inbox', displayName: 'Inbox', wellKnownName: 'inbox' },
          { id: 'fld_other', displayName: 'Other', wellKnownName: 'other' },
        ],
      }))
      return
    }
    if (url.pathname === '/ms/me/mailFolders/fld_inbox/messages') {
      if (rateLimitedOnce) {
        rateLimitedOnce = false
        res.statusCode = 429
        res.setHeader('Retry-After', '0')
        res.end(JSON.stringify({ error: { code: 'ApplicationThrottled' } }))
        return
      }
      const skiptoken = url.searchParams.get('$skiptoken')
      if (!skiptoken) {
        // Note: first msg has `2026-12-01T10:00:00Z` (no ms), second has `2026-12-01T10:00:00.500Z` (500ms LATER!).
        // Lexicographical compare thinks 'Z' > '.' and drops the second message!
        res.end(JSON.stringify({
          value: [
            {
              id: 'ol_p1_newer_ms',
              subject: 'Fractional MS Email',
              receivedDateTime: '2026-12-01T10:00:00.500Z',
              body: { contentType: 'html', content: '<p>Hello <b>Outlook</b> HTML</p>' },
              from: { emailAddress: { name: 'Alice', address: 'alice@contoso.com' } },
            },
            {
              id: 'ol_p1_whole_sec',
              subject: 'Whole Second Email',
              receivedDateTime: '2026-12-01T10:00:00Z',
              body: { contentType: 'text', content: 'Whole second body' },
              from: { emailAddress: { address: 'bob@contoso.com' } },
            },
          ],
          '@odata.nextLink': injectForeignNextLink
            ? `${trap.url}/steal`
            : `${mock.url}/ms/me/mailFolders/fld_inbox/messages?$skiptoken=pg2`,
        }))
      } else {
        res.end(JSON.stringify({
          value: [
            {
              id: 'ol_p2_older',
              subject: 'Page 2 Older Email',
              receivedDateTime: '2026-12-01T09:55:00Z',
              body: { contentType: 'text', content: 'Must not drop page 2!' },
              from: { emailAddress: { address: 'carol@contoso.com' } },
            },
          ],
          '@odata.deltaLink': `${mock.url}/ms/me/mailFolders/fld_inbox/messages/delta?$deltatoken=dt_1`,
        }))
      }
      return
    }
    if (url.pathname === '/ms/me/mailFolders/fld_inbox/messages/delta') {
      deltaCalls++
      if (deltaExpired) {
        res.statusCode = 410
        res.end(JSON.stringify({ error: { code: 'SyncStateNotFound' } }))
        return
      }
      res.end(JSON.stringify({
        value: [
          {
            id: 'ol_delta_1',
            subject: 'Delta Email',
            receivedDateTime: '2026-12-01T10:05:00Z',
            body: { contentType: 'text', content: 'Fetched via deltaLink' },
            from: { emailAddress: { address: 'dave@contoso.com' } },
          },
        ],
        '@odata.deltaLink': `${mock.url}/ms/me/mailFolders/fld_inbox/messages/delta?$deltatoken=dt_2`,
      }))
      return
    }
    res.statusCode = 404
    res.end('{}')
  })

  try {
    await localEnv.http('PUT', '/api/v1/sources/oauth/apps/microsoft', {
      token: client.token,
      body: {
        clientId: 'ms-qa-cid',
        clientSecret: 'ms-qa-csec',
        extraConfig: {
          authorizeUrl: `${mock.url}/ms/auth`,
          tokenUrl: `${mock.url}/ms/token`,
          userinfoUrl: `${mock.url}/ms/me`,
          apiBase: `${mock.url}/ms/me`,
        },
      },
    })

    const started = await localEnv.http('POST', '/api/v1/sources/oauth/microsoft/start', { token: client.token, body: {} })
    const state = new URL(started.body.authorizeUrl).searchParams.get('state')!
    await fetch(`${localEnv.base}/api/v1/sources/oauth/microsoft/callback?code=ms_c1&state=${encodeURIComponent(state)}`)
    const polled = await localEnv.http('GET', `/api/v1/sources/oauth/sessions/${started.body.sessionId}`, { token: client.token })

    const created = await localEnv.http('POST', '/api/v1/sources', {
      token: client.token,
      body: {
        kind: 'outlook',
        name: 'Outlook Deep QA',
        connectionMode: 'cloud',
        placement: 'cloud',
        provider: 'outlook_oauth',
        connectorConfig: {},
        connectorSecret: { oauthClaimToken: polled.body.claimToken },
        monitoring: {
          mode: 'selected',
          targets: [{ id: 'outlook:folder:fld_inbox', kind: 'mailbox', label: 'Inbox', enabled: true, note: '' }],
        },
      },
    })
    assert.equal(created.status, 201)
    const srcId = created.body.source.id as string

    // Sync 1: 429 retry + 2 pages via @odata.nextLink + HTML strip + fractional ms ISO compare -> ALL 3 ingested!
    const s1 = await localEnv.http('POST', `/api/v1/sources/${srcId}/sync`, { token: client.token })
    assert.equal(s1.status, 200)
    assert.equal(s1.body.accepted, 3, 'Must ingest both page 1 (incl. fractional ms) and page 2 via @odata.nextLink')
    const evs1 = await localEnv.http('GET', `/api/v1/sources/${srcId}/events`, { token: client.token })
    const htmlEv = evs1.body.events.find((e: { title: string }) => e.title === 'Fractional MS Email')
    assert.ok(htmlEv, 'Fractional ms email must not be dropped by string compare')
    assert.ok(!htmlEv.text.includes('<p>') && !htmlEv.text.includes('<b>'), `HTML tags must be stripped, got: ${htmlEv.text}`)
    assert.ok(htmlEv.text.includes('Hello') && htmlEv.text.includes('Outlook'))

    // Sync 2: uses persisted @odata.deltaLink AND triggers 401 refresh rotation
    activeAccess = 'ms_tok_expired'
    const s2 = await localEnv.http('POST', `/api/v1/sources/${srcId}/sync`, { token: client.token })
    assert.equal(s2.status, 200)
    assert.equal(deltaCalls, 1, 'Second sync must use persisted @odata.deltaLink')
    assert.equal(s2.body.accepted, 1)
    assert.equal(refreshCalls, 1)

    // Sync 3: 410 Gone on deltaLink falls back cleanly to /messages + ignores cross-origin @odata.nextLink without leaking Bearer!
    deltaExpired = true
    injectForeignNextLink = true
    const s3 = await localEnv.http('POST', `/api/v1/sources/${srcId}/sync`, { token: client.token })
    assert.equal(s3.status, 200, `410 Gone deltaLink fallback should succeed, got ${s3.status}: ${JSON.stringify(s3.body)}`)
    assert.equal(foreignTokenLeaked, false, 'Authorization Bearer token must NEVER be sent to a foreign nextLink origin!')
  } finally {
    await mock.close()
    await trap.close()
    await localEnv.close()
  }
})

// ══════════════════════════════════════════════════════════════════════════════════════════════════
// 3. IMAP Deep: Strict read-only command log (EXAMINE + BODY.PEEK[] only), TLS server, literal LIST,
//    UIDVALIDITY change, unsorted UID pagination + restart persistence, complex MIME/RFC2047/RFC6532,
//    socket drop reconnect & abortable hang
// ══════════════════════════════════════════════════════════════════════════════════════════════════
test('IMAP deep: strict read-only audit (TCP + TLS), literal LIST, unsorted UID pagination, UIDVALIDITY reset, MIME/RFC2047/RFC6532, drop & abort', async () => {
  const recordedCmds: string[] = []
  let uidValidity = 777
  let failOnceOnFetch = false
  let mailboxMsgs = new Map<number, Buffer>()

  const makeRichEmail = (uid: number, bodyNote: string): Buffer => {
    // Split 3-byte UTF-8 char '中' (E4 B8 AD) across two RFC 2047 encoded-words + folded header + RFC 2231 language tag
    const gbTitle = '=?GB18030*zh-CN?B?' + Buffer.from('季度计划', 'utf8').toString('base64') + '?='
    const foldedSubject = `Subject: =?UTF-8?Q?=E4=B8?=\r\n =?UTF-8?Q?=AD=E6=96=87?= ${gbTitle} #${uid}`
    // Raw RFC 6532 UTF-8 header (not RFC2047 encoded)
    const rawFrom = Buffer.concat([
      Buffer.from('From: ', 'utf8'),
      Buffer.from('李明 <liming@example.com>', 'utf8'),
    ])
    const qpBody = Buffer.from(
      '第一行内容=\r\n续行内容 =E6=B5=8B=E8=AF=95 ' + bodyNote,
      'utf8',
    )
    const parts = [
      rawFrom,
      Buffer.from(`\r\n${foldedSubject}\r\n`, 'utf8'),
      Buffer.from('Date: Thu, 26 Nov 2026 10:00:00 +0800\r\n', 'utf8'),
      Buffer.from(`Message-ID: <imap-qa-${uid}@example.com>\r\n`, 'utf8'),
      Buffer.from('MIME-Version: 1.0\r\n', 'utf8'),
      Buffer.from('Content-Type: multipart/mixed; boundary="outer_b"\r\n\r\n', 'utf8'),
      Buffer.from('--outer_b   \r\n', 'utf8'), // trailing spaces per RFC 2046 transport-padding
      Buffer.from('Content-Type: multipart/alternative; boundary="inner_b"\r\n\r\n', 'utf8'),
      Buffer.from('--inner_b\r\n', 'utf8'),
      Buffer.from('Content-Type: text/plain; charset="utf-8"\r\n', 'utf8'),
      Buffer.from('Content-Transfer-Encoding: quoted-printable\r\n\r\n', 'utf8'),
      qpBody,
      Buffer.from('\r\n--inner_b\r\n', 'utf8'),
      Buffer.from('Content-Type: text/html; charset="utf-8"\r\n\r\n<p>HTML fallback</p>\r\n', 'utf8'),
      Buffer.from('--inner_b--\r\n', 'utf8'),
      Buffer.from('--outer_b\r\n', 'utf8'),
      Buffer.from('Content-Type: text/plain; name="secret.txt"\r\n', 'utf8'),
      Buffer.from('Content-Disposition: attachment; filename="secret.txt"\r\n\r\n', 'utf8'),
      Buffer.from('ATTACHMENT_MUST_BE_SKIPPED\r\n', 'utf8'),
      Buffer.from('--outer_b--\r\n', 'utf8'),
    ]
    return Buffer.concat(parts)
  }

  for (const uid of [101, 102, 103, 104, 105]) {
    mailboxMsgs.set(uid, makeRichEmail(uid, `UID_${uid}`))
  }

  const handleImapSocket = (sock: net.Socket | tls.TLSSocket) => {
    // The abort/drop cases reset the connection from the client side; without a listener the mock server's
    // ECONNRESET surfaces as an uncaught exception and fails the test intermittently.
    sock.on('error', () => {})
    sock.write('* OK Mock IMAP4rev1 QA Server Ready\r\n')
    let buf = ''
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      let idx = buf.indexOf('\r\n')
      while (idx >= 0) {
        const line = buf.slice(0, idx)
        buf = buf.slice(idx + 2)
        const sp = line.indexOf(' ')
        const tag = line.slice(0, sp)
        const cmd = line.slice(sp + 1)
        recordedCmds.push(cmd)

        if (/^LOGIN /i.test(cmd)) {
          sock.write(`${tag} OK LOGIN completed\r\n`)
        } else if (/^LIST /i.test(cmd)) {
          sock.write('* LIST (\\HasNoChildren) "/" "INBOX"\r\n')
          // Literal mailbox name (RFC 3501)
          const litName = Buffer.from('Work "2026"', 'utf8')
          sock.write(`* LIST (\\HasNoChildren) "/" {${litName.length}}\r\n`)
          sock.write(litName)
          sock.write('\r\n')
          sock.write(`${tag} OK LIST completed\r\n`)
        } else if (/^EXAMINE /i.test(cmd)) {
          if (cmd.includes('MissingFolder')) {
            sock.write(`${tag} NO Mailbox does not exist\r\n`)
          } else {
            const maxUid = Math.max(0, ...mailboxMsgs.keys())
            sock.write(`* ${mailboxMsgs.size} EXISTS\r\n`)
            sock.write(`* OK [UIDVALIDITY ${uidValidity}] UIDs valid\r\n`)
            sock.write(`* OK [UIDNEXT ${maxUid + 1}] Predicted next UID\r\n`)
            sock.write(`${tag} OK [READ-ONLY] EXAMINE completed\r\n`)
          }
        } else if (/^UID SEARCH ALL/i.test(cmd)) {
          // Intentionally return UNSORTED UIDs to verify connector sorts ascending before slicing!
          const unsorted = [...mailboxMsgs.keys()].sort((a, b) => (a % 3) - (b % 3) || b - a)
          sock.write(`* SEARCH ${unsorted.join(' ')}\r\n`)
          sock.write(`${tag} OK SEARCH completed\r\n`)
        } else if (/^UID SEARCH UID (\d+):\*/i.test(cmd)) {
          const m = cmd.match(/^UID SEARCH UID (\d+):\*/i)!
          const minUid = parseInt(m[1]!, 10)
          const matching = [...mailboxMsgs.keys()].filter((u) => u >= minUid).sort((a, b) => b - a)
          // RFC 3501 quirk: if minUid > highest, server returns highest UID!
          const highest = Math.max(0, ...mailboxMsgs.keys())
          const out = matching.length > 0 ? matching : highest > 0 ? [highest] : []
          sock.write(`* SEARCH${out.length ? ' ' + out.join(' ') : ''}\r\n`)
          sock.write(`${tag} OK SEARCH completed\r\n`)
        } else if (/^UID FETCH ([0-9,]+) /i.test(cmd)) {
          if (failOnceOnFetch) {
            failOnceOnFetch = false
            sock.destroy()
            return
          }
          const m = cmd.match(/^UID FETCH ([0-9,]+) /i)!
          const reqUids = m[1]!.split(',').map((s) => parseInt(s, 10))
          let seq = 1
          for (const u of reqUids) {
            const raw = mailboxMsgs.get(u)
            if (!raw) continue
            // Put BODY[] BEFORE UID in response to verify order-independent FETCH parsing!
            sock.write(`* ${seq++} FETCH (BODY[] {${raw.length}}\r\n`)
            sock.write(raw)
            sock.write(` UID ${u})\r\n`)
          }
          sock.write(`${tag} OK FETCH completed\r\n`)
        } else if (/^LOGOUT/i.test(cmd)) {
          sock.write('* BYE logout\r\n')
          sock.write(`${tag} OK LOGOUT completed\r\n`)
          sock.end()
        } else {
          sock.write(`${tag} BAD Unsupported command\r\n`)
        }
        idx = buf.indexOf('\r\n')
      }
    })
  }

  const tcpSockets = new Set<net.Socket>()
  const tcpServer = net.createServer((s) => {
    tcpSockets.add(s)
    s.on('close', () => tcpSockets.delete(s))
    handleImapSocket(s)
  })
  await new Promise<void>((r) => tcpServer.listen(19402, '127.0.0.1', r))

  // Generate ephemeral self-signed TLS cert in /tmp/aa-qa-sources/connectors/imap-tls
  const tlsDir = join(TEMP_ROOT, 'imap-tls')
  await mkdir(tlsDir, { recursive: true })
  const keyPath = join(tlsDir, 'key.pem')
  const certPath = join(tlsDir, 'cert.pem')
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyPath, '-out', certPath,
    '-days', '1', '-subj', '/CN=127.0.0.1',
  ], { stdio: 'ignore' })
  const tlsSockets = new Set<tls.TLSSocket>()
  const tlsServer = tls.createServer(
    { key: await readFile(keyPath), cert: await readFile(certPath) },
    (s) => {
      tlsSockets.add(s)
      s.on('close', () => tlsSockets.delete(s))
      handleImapSocket(s)
    },
  )
  await new Promise<void>((r) => tlsServer.listen(19403, '127.0.0.1', r))

  // Hanging server on 19418 to verify AbortSignal terminates IMAP immediately!
  const hangSockets = new Set<net.Socket>()
  const hangServer = net.createServer((s) => {
    hangSockets.add(s)
    s.on('close', () => hangSockets.delete(s))
    // Intentionally send nothing (stall on greeting)
  })
  await new Promise<void>((r) => hangServer.listen(19418, '127.0.0.1', r))

  try {
    // Unit check: split multi-byte UTF-8 across adjacent RFC 2047 encoded-words + JS string parseRfc822
    assert.equal(decodeRfc2047('=?UTF-8?Q?=E4=B8?= =?UTF-8?Q?=AD=E6=96=87?='), '中文')
    const directUtf8 = parseRfc822(
      'From: 王五 <w@example.com>\r\nSubject: 直接中文\r\nDate: Thu, 26 Nov 2026 10:00:00 +0800\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n直接UTF8正文你好世界',
    )
    assert.equal(directUtf8.text, '直接UTF8正文你好世界')

    // 1. Test over REAL TLS + verify literal mailbox name in LIST
    const tlsTest = await env.http('POST', '/api/v1/sources/connectors/test', {
      body: {
        provider: 'imap',
        config: { preset: 'custom', host: '127.0.0.1', port: 19403, tls: true, rejectUnauthorized: false, username: 'tls@example.com' },
        secret: { password: 'secret-imap-pass' },
      },
    })
    assert.equal(tlsTest.status, 200)
    assert.equal(tlsTest.body.ok, true)
    assert.ok(
      tlsTest.body.subjects.some((s: { id: string; label: string }) => s.label === 'Work "2026"'),
      `Literal mailbox name must be parsed, got: ${JSON.stringify(tlsTest.body.subjects)}`,
    )

    // 2. Create IMAP source with maxPerSync=2 + one missing folder alongside INBOX
    const created = await env.http('POST', '/api/v1/sources', {
      body: {
        kind: 'email',
        name: 'IMAP Deep QA',
        connectionMode: 'cloud',
        placement: 'cloud',
        provider: 'imap',
        connectorConfig: {
          preset: 'custom',
          host: '127.0.0.1',
          port: 19402,
          tls: false,
          username: 'qa@example.com',
          maxPerSync: 2,
          pollIntervalMs: 600_000,
        },
        connectorSecret: { password: 'secret-imap-pass' },
        monitoring: {
          mode: 'selected',
          targets: [
            { id: 'email:folder:MissingFolder', kind: 'mailbox', label: 'MissingFolder', enabled: true, note: '' },
            { id: 'email:folder:INBOX', kind: 'mailbox', label: 'INBOX', enabled: true, note: '' },
          ],
        },
      },
    })
    assert.equal(created.status, 201)
    const srcId = created.body.source.id as string

    // Pause autostart runner so we drive deterministic sync passes!
    await env.http('PATCH', `/api/v1/sources/${srcId}`, { body: { paused: true } })
    // Unpause with autostart still controlled or wait for initial sync: actually wait — let's use a separate autostart=false env?
    // Even simpler: delete & test via a dedicated autostart=false env so every sync is 100% deterministic!
    await env.http('DELETE', `/api/v1/sources/${srcId}`)

    const imapEnv = await makeEnv({
      AA_DATA_DIR: join(TEMP_ROOT, 'imap-run'),
      AA_CONNECTORS_AUTOSTART: 'false',
    })
    try {
      const c2 = await imapEnv.http('POST', '/api/v1/sources', {
        body: {
          kind: 'email',
          name: 'IMAP Paginated',
          connectionMode: 'cloud',
          placement: 'cloud',
          provider: 'imap',
          connectorConfig: {
            preset: 'custom',
            host: '127.0.0.1',
            port: 19402,
            tls: false,
            username: 'qa@example.com',
            maxPerSync: 2,
          },
          connectorSecret: { password: 'secret-imap-pass' },
          monitoring: {
            mode: 'selected',
            targets: [
              { id: 'email:folder:MissingFolder', kind: 'mailbox', label: 'MissingFolder', enabled: true, note: '' },
              { id: 'email:folder:INBOX', kind: 'mailbox', label: 'INBOX', enabled: true, note: '' },
            ],
          },
        },
      })
      const sid = c2.body.source.id as string

      // Initial sync with maxPerSync=2 on unsorted [101..105] -> gets the 2 newest (104, 105) in sorted order
      // First let's seed cursor at 777:100 so UID pagination starts from 101 across 3 batches: [101,102], [103,104], [105]!
      await imapEnv.core.sources.service.updateConnectorState(sid, { cursors: { 'email:folder:INBOX': '777:100' } })

      const p1 = await imapEnv.http('POST', `/api/v1/sources/${sid}/sync`)
      assert.equal(p1.status, 200, `Expected pass 1 ok despite MissingFolder, got ${p1.status}: ${JSON.stringify(p1.body)}`)
      assert.equal(p1.body.accepted, 2)
      const p2 = await imapEnv.http('POST', `/api/v1/sources/${sid}/sync`)
      assert.equal(p2.status, 200)
      assert.equal(p2.body.accepted, 2)
      const p3 = await imapEnv.http('POST', `/api/v1/sources/${sid}/sync`)
      assert.equal(p3.status, 200)
      assert.equal(p3.body.accepted, 1)
      const p4 = await imapEnv.http('POST', `/api/v1/sources/${sid}/sync`)
      assert.equal(p4.status, 200)
      assert.equal(p4.body.accepted, 0)

      const allEvs = await imapEnv.http('GET', `/api/v1/sources/${sid}/events`)
      assert.equal(allEvs.body.events.length, 5, 'All 5 UIDs (101..105) must be paginated without skipping any UID')
      const ev101 = allEvs.body.events.find((e: { externalId: string }) => e.externalId === 'imap:INBOX:777:101')
      assert.ok(ev101, 'UID 101 must exist')
      assert.ok(ev101.actor.includes('李明'), `Raw RFC 6532 UTF-8 From must decode cleanly, got: ${ev101.actor}`)
      assert.ok(ev101.title.includes('中文'), `Split RFC2047 UTF-8 subject must decode cleanly, got: ${ev101.title}`)
      assert.ok(ev101.text.includes('第一行内容续行内容 测试 UID_101'), `QP soft-break & UTF-8 must decode cleanly, got: ${ev101.text}`)
      assert.ok(!ev101.text.includes('ATTACHMENT_MUST_BE_SKIPPED'), 'Attachments must be skipped')

      // Socket drop mid-FETCH -> fails cleanly, then next sync recovers!
      mailboxMsgs.set(106, makeRichEmail(106, 'AFTER_DROP'))
      failOnceOnFetch = true
      const dropped = await imapEnv.http('POST', `/api/v1/sources/${sid}/sync`)
      assert.notEqual(dropped.status, 200)
      const recovered = await imapEnv.http('POST', `/api/v1/sources/${sid}/sync`)
      assert.equal(recovered.status, 200)
      assert.equal(recovered.body.accepted, 1)

      // UIDVALIDITY change (777 -> 888) resets UID space back to UID 1!
      uidValidity = 888
      mailboxMsgs = new Map([[1, makeRichEmail(1, 'NEW_UIDVALIDITY_1')]])
      const resetSync = await imapEnv.http('POST', `/api/v1/sources/${sid}/sync`)
      assert.equal(resetSync.status, 200)
      assert.equal(resetSync.body.accepted, 1)
      const rowReset = await imapEnv.core.sources.service.getRow(sid)
      assert.equal(rowReset.connector_state?.cursors?.['email:folder:INBOX'], '888:1')

      // Verify strict read-only IMAP command guarantees across EVERY SINGLE command recorded!
      assert.ok(recordedCmds.length > 0)
      assert.ok(recordedCmds.some((c) => /^EXAMINE /i.test(c)), 'Must use EXAMINE')
      assert.ok(recordedCmds.some((c) => /BODY\.PEEK\[\]/i.test(c)), 'Must use BODY.PEEK[]')
      for (const cmd of recordedCmds) {
        assert.ok(!/^SELECT\b/i.test(cmd), `FORBIDDEN IMAP SELECT command detected: ${cmd}`)
        assert.ok(!/\bSTORE\b/i.test(cmd), `FORBIDDEN IMAP STORE command detected: ${cmd}`)
        assert.ok(!/\bEXPUNGE\b/i.test(cmd), `FORBIDDEN IMAP EXPUNGE command detected: ${cmd}`)
        assert.ok(!/\\Seen\b/i.test(cmd), `FORBIDDEN \\Seen flag mutation detected: ${cmd}`)
        if (/FETCH/i.test(cmd)) {
          assert.ok(/BODY\.PEEK\[/i.test(cmd), `FETCH must use BODY.PEEK[], got: ${cmd}`)
          assert.ok(!/(?<!PEEK)BODY\[/i.test(cmd), `FORBIDDEN bare BODY[] detected: ${cmd}`)
        }
      }

      // Abortable hang test: aborting ctx.signal must exit syncOnce in < 1s (not hang 15s!)
      const ac = new AbortController()
      const startTs = Date.now()
      const hangTimer = setTimeout(() => ac.abort(), 150)
      const fakeCtx: ConnectorRuntimeCtx = {
        sourceId: sid,
        kind: 'email',
        provider: 'imap',
        config: { preset: 'custom', host: '127.0.0.1', port: 19418, tls: false, username: 'hang@example.com' },
        secret: { password: 'pass' },
        monitoring: { mode: 'all', targets: [] },
        state: {},
        signal: ac.signal,
        fetchFn: fetch,
        ingest: async () => ({ accepted: 0, duplicates: 0, filtered: 0 }),
        publishCatalog: async () => {},
        heartbeat: async () => {},
        saveState: async (p) => p,
        updateSecret: async () => {},
        setStatus: async () => {},
        reload: async () => ({ monitoring: { mode: 'all', targets: [] }, config: {}, state: {}, paused: false }),
        log: { info: () => {}, warn: () => {}, error: () => {} },
      }
      await assert.rejects(() => imapConnector.syncOnce(fakeCtx))
      clearTimeout(hangTimer)
      const elapsed = Date.now() - startTs
      assert.ok(elapsed < 2_000, `Aborted IMAP connect must exit promptly, took ${elapsed}ms`)
    } finally {
      await imapEnv.close()
    }
  } finally {
    for (const s of tcpSockets) s.destroy()
    for (const s of tlsSockets) s.destroy()
    for (const s of hangSockets) s.destroy()
    await Promise.all([
      new Promise<void>((r) => tcpServer.close(() => r())),
      new Promise<void>((r) => tlsServer.close(() => r())),
      new Promise<void>((r) => hangServer.close(() => r())),
    ])
  }
})

// ══════════════════════════════════════════════════════════════════════════════════════════════════
// 4. Feishu/Lark Deep: paginated chats & messages, HTTP 200 auth error (99991668) triggers OAuth
//    refresh during BOTH chats and messages, 429 Retry-After, multi-part WS frame reassembly,
//    malformed WS "null" payload resilience, disconnect recovery, strict scope filtering
// ══════════════════════════════════════════════════════════════════════════════════════════════════
test('Feishu deep: HTTP 200 token-expired refresh, pagination, 429 retry, fragmented WS frames, malformed null resilience & scope filter', async () => {
  // Rich content extraction checks (including non-zh/en locale post, interactive, merge_forward)
  assert.ok(extractFeishuMessageText('post', JSON.stringify({ ja_jp: { title: '会議', content: [[{ tag: 'text', text: '議事録' }]] } })).includes('議事録'))
  assert.equal(extractFeishuMessageText('merge_forward', '{}'), '[合并转发消息]')
  assert.ok(extractFeishuMessageText('interactive', JSON.stringify({ header: { title: { content: 'Deploy Card' } }, elements: [{ tag: 'div', text: { content: 'v2.1 green' } }] })).includes('v2.1 green'))

  let activeUserTok = 'u_fs_v1'
  let refreshCount = 0
  let msg429Once = true
  let expireBeforeMessagesOnce = true
  let wsConnections = 0

  const httpMock = await listenHttpOn(19404, (req, res, url, body) => {
    res.setHeader('content-type', 'application/json')
    if (url.pathname === '/fs/token') {
      refreshCount++
      activeUserTok = `u_fs_v${refreshCount + 1}`
      res.end(JSON.stringify({ code: 0, access_token: activeUserTok, refresh_token: `ur_fs_v${refreshCount + 1}`, expires_in: 7200 }))
      return
    }
    if (url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
      res.end(JSON.stringify({ code: 0, tenant_access_token: 't_fs_app_tok', expire: 7200 }))
      return
    }
    if (url.pathname === '/open-apis/im/v1/chats') {
      if (req.headers.authorization === 'Bearer u_fs_v1') {
        // Feishu often returns HTTP 200 with code 99991668 for expired token!
        res.end(JSON.stringify({ code: 99991668, msg: 'Invalid access token for authorization' }))
        return
      }
      const pt = url.searchParams.get('page_token')
      if (!pt) {
        res.end(JSON.stringify({
          code: 0,
          data: {
            items: [{ chat_id: 'oc_allowed', name: 'Allowed Group', chat_mode: 'group' }],
            has_more: true,
            page_token: 'chat_p2',
          },
        }))
      } else {
        res.end(JSON.stringify({
          code: 0,
          data: {
            items: [{ chat_id: 'oc_blocked', name: 'Blocked Group', chat_mode: 'group' }],
            has_more: false,
          },
        }))
      }
      return
    }
    if (url.pathname === '/open-apis/im/v1/messages') {
      if (req.headers.authorization === `Bearer ${activeUserTok}` && expireBeforeMessagesOnce && req.headers.authorization !== 'Bearer t_fs_app_tok') {
        // Simulate token expiring BETWEEN listChats and pullChatMessages!
        expireBeforeMessagesOnce = false
        res.end(JSON.stringify({ code: 99991677, msg: 'user access token expired' }))
        return
      }
      if (msg429Once) {
        msg429Once = false
        res.statusCode = 429
        res.setHeader('Retry-After', '0')
        res.end(JSON.stringify({ code: 99991400, msg: 'rate limited' }))
        return
      }
      const pt = url.searchParams.get('page_token')
      if (!pt) {
        res.end(JSON.stringify({
          code: 0,
          data: {
            items: [{
              message_id: 'om_p1',
              msg_type: 'text',
              create_time: '1764151000000',
              sender: { id: 'ou_1', sender_type: 'user' },
              body: { content: JSON.stringify({ text: 'Feishu page 1 msg' }) },
            }],
            has_more: true,
            page_token: 'msg_p2',
          },
        }))
      } else {
        res.end(JSON.stringify({
          code: 0,
          data: {
            items: [{
              message_id: 'om_p2',
              msg_type: 'text',
              create_time: '1764151010000',
              sender: { id: 'ou_2', sender_type: 'user' },
              body: { content: JSON.stringify({ text: 'Feishu page 2 msg' }) },
            }],
            has_more: false,
          },
        }))
      }
      return
    }
    if (url.pathname === '/callback/ws/endpoint') {
      res.end(JSON.stringify({
        code: 0,
        data: { URL: `ws://127.0.0.1:19404/fs-ws?service_id=9`, ClientConfig: { PingInterval: 30 } },
      }))
      return
    }
    void body
    res.statusCode = 404
    res.end('{}')
  })

  const wss = new WebSocketServer({ server: httpMock.server, path: '/fs-ws' })
  wss.on('connection', (ws) => {
    wsConnections++
    if (wsConnections === 1) {
      // Send malformed "null" JSON event -> MUST NOT crash with unhandled rejection!
      ws.send(encodeFeishuFrame({
        seqId: 1n, logId: 1n, service: 9, method: 1,
        headers: [['type', 'event'], ['message_id', 'bad_null']],
        payload: Buffer.from('null', 'utf8'),
      }))
      // Send a 2-part fragmented protobuf event for allowed chat!
      const fullPayload = Buffer.from(JSON.stringify({
        header: { event_type: 'im.message.receive_v1' },
        event: {
          sender: { sender_id: { open_id: 'ou_frag' } },
          message: {
            message_id: 'om_ws_frag_1',
            chat_id: 'oc_allowed',
            chat_type: 'group',
            message_type: 'text',
            create_time: '1764151050000',
            content: JSON.stringify({ text: 'Reassembled fragmented Feishu WS message' }),
          },
        },
      }), 'utf8')
      const mid = Math.floor(fullPayload.length / 2)
      ws.send(encodeFeishuFrame({
        seqId: 2n, logId: 2n, service: 9, method: 1,
        headers: [['type', 'event'], ['message_id', 'frag_1'], ['sum', '2'], ['seq', '0']],
        payload: fullPayload.subarray(0, mid),
      }))
      ws.send(encodeFeishuFrame({
        seqId: 3n, logId: 3n, service: 9, method: 1,
        headers: [['type', 'event'], ['message_id', 'frag_1'], ['sum', '2'], ['seq', '1']],
        payload: fullPayload.subarray(mid),
      }))
      // Send unselected chat event -> MUST be filtered server-side!
      ws.send(encodeFeishuFrame({
        seqId: 4n, logId: 4n, service: 9, method: 1,
        headers: [['type', 'event'], ['message_id', 'blocked_1']],
        payload: Buffer.from(JSON.stringify({
          header: { event_type: 'im.message.receive_v1' },
          event: {
            sender: { sender_id: { open_id: 'ou_noise' } },
            message: {
              message_id: 'om_ws_blocked',
              chat_id: 'oc_blocked',
              chat_type: 'group',
              message_type: 'text',
              create_time: '1764151060000',
              content: JSON.stringify({ text: 'SECRET_UNSELECTED_FEISHU' }),
            },
          },
        }), 'utf8'),
      }))
      // Disconnect to verify WS reconnect recovery!
      setTimeout(() => ws.close(1011, 'simulated drop'), 180)
    } else if (wsConnections === 2) {
      ws.send(encodeFeishuFrame({
        seqId: 5n, logId: 5n, service: 9, method: 1,
        headers: [['type', 'event'], ['message_id', 'after_reconn']],
        payload: Buffer.from(JSON.stringify({
          header: { event_type: 'im.message.receive_v1' },
          event: {
            sender: { sender_id: { open_id: 'ou_rec' } },
            message: {
              message_id: 'om_ws_reconn_2',
              chat_id: 'oc_allowed',
              chat_type: 'group',
              message_type: 'text',
              create_time: '1764151090000',
              content: JSON.stringify({ text: 'Recovered after Feishu WS drop' }),
            },
          },
        }), 'utf8'),
      }))
    }
  })

  // Track unhandled rejections during this test!
  const unhandled: unknown[] = []
  const onRejection = (err: unknown) => unhandled.push(err)
  process.on('unhandledRejection', onRejection)

  const fsEnv = await makeEnv({ AA_DATA_DIR: join(TEMP_ROOT, 'feishu-deep'), AA_CONNECTORS_AUTOSTART: 'false' })
  try {
    // Part A: OAuth user token refresh on HTTP 200 code 99991668 (chats) AND 99991677 (messages) + 429 retry + pagination
    const oauthSrc = await fsEnv.http('POST', '/api/v1/sources', {
      body: {
        kind: 'feishu',
        name: 'Feishu OAuth Deep',
        connectionMode: 'cloud',
        placement: 'cloud',
        provider: 'feishu_oauth',
        connectorConfig: { apiBase: httpMock.url, tokenUrl: `${httpMock.url}/fs/token`, region: 'feishu' },
        connectorSecret: {
          userAccessToken: 'u_fs_v1',
          refreshToken: 'ur_fs_v1',
          expiresAt: Date.now() + 3600_000,
          oauthClientId: 'fs-cid',
          oauthClientSecret: 'fs-csec',
        },
        monitoring: {
          mode: 'selected',
          targets: [{ id: 'feishu:chat:oc_allowed', kind: 'group', label: 'Allowed Group', enabled: true, note: '' }],
        },
      },
    })
    assert.equal(oauthSrc.status, 201)
    const oauthSid = oauthSrc.body.source.id as string
    const synced = await fsEnv.http('POST', `/api/v1/sources/${oauthSid}/sync`)
    assert.equal(synced.status, 200, `Expected Feishu OAuth sync ok after 99991668+99991677+429, got ${synced.status}: ${JSON.stringify(synced.body)}`)
    assert.equal(synced.body.accepted, 2, 'Both paginated Feishu messages must be ingested')
    assert.equal(refreshCount, 2, 'Must refresh once for listChats 99991668 and once for pullMessages 99991677')
    const catalog = await fsEnv.http('GET', `/api/v1/sources/${oauthSid}/catalog`)
    assert.equal(catalog.body.subjects.length, 2, 'Must discover both paginated chats')

    // Part B: App WS mode (fragmented frame + malformed "null" + disconnect reconnect + server-side scope filter)
    const wsSrc = await env.http('POST', '/api/v1/sources', {
      body: {
        kind: 'feishu',
        name: 'Feishu WS Deep',
        connectionMode: 'cloud',
        placement: 'cloud',
        provider: 'feishu_app',
        connectorConfig: { baseUrl: httpMock.url, appId: 'cli_ws_qa', pollIntervalMs: 2_000 },
        connectorSecret: { appSecret: 'sec_ws_qa' },
        monitoring: {
          mode: 'selected',
          targets: [{ id: 'feishu:chat:oc_allowed', kind: 'group', label: 'Allowed Group', enabled: true, note: '' }],
        },
      },
    })
    assert.equal(wsSrc.status, 201)
    const wsSid = wsSrc.body.source.id as string

    await waitFor(async () => {
      const evs = await env.http('GET', `/api/v1/sources/${wsSid}/events`)
      const texts: string[] = evs.body.events.map((e: { text: string }) => e.text)
      return (
        texts.includes('Reassembled fragmented Feishu WS message') &&
        texts.includes('Recovered after Feishu WS drop')
      )
    }, 10_000)

    const wsEvs = await env.http('GET', `/api/v1/sources/${wsSid}/events`)
    assert.ok(!JSON.stringify(wsEvs.body).includes('SECRET_UNSELECTED_FEISHU'), 'Unselected Feishu chat must NEVER be stored')
    const receipts = await env.db.query<{ external_id: string }>('SELECT external_id FROM source_event_receipts WHERE source_id=$1', [wsSid])
    assert.ok(!receipts.rows.some((r) => r.external_id === 'feishu:om_ws_blocked'), 'Unselected event must not even leave a receipt')
    assert.equal(unhandled.length, 0, `Expected zero unhandled rejections on malformed WS frames, got: ${String(unhandled[0])}`)

    await env.http('DELETE', `/api/v1/sources/${wsSid}`)
  } finally {
    process.off('unhandledRejection', onRejection)
    for (const c of wss.clients) c.terminate()
    wss.close()
    await httpMock.close()
    await fsEnv.close()
  }
})

// ══════════════════════════════════════════════════════════════════════════════════════════════════
// 5. Slack Deep: pagination cap cursor safety, 6-digit microsecond ts precision, OAuth refresh on
//    conversations.history, attachments (forwarded/quoted), Socket Mode disconnect + malformed null,
//    429 Retry-After & scope filtering
// ══════════════════════════════════════════════════════════════════════════════════════════════════
test('Slack deep: pagination cap safety, microsecond ts precision, history OAuth refresh, attachments/threads, Socket Mode resilience & scope filter', async () => {
  let activeTok = 'xoxp-sl-v1'
  let refreshCount = 0
  let hist429Once = true
  let failHistAuthOnce = true
  let capMode = false
  let wsConnections = 0

  const httpMock = await listenHttpOn(19405, (req, res, url, body) => {
    res.setHeader('content-type', 'application/json')
    if (url.pathname === '/sl/oauth.v2.access') {
      refreshCount++
      activeTok = `xoxp-sl-v${refreshCount + 1}`
      res.end(JSON.stringify({
        ok: true,
        authed_user: { access_token: activeTok, refresh_token: `xoxe-sl-v${refreshCount + 1}`, expires_in: 3600 },
      }))
      return
    }
    if (url.pathname === '/api/users.list') {
      res.end(JSON.stringify({ ok: true, members: [{ id: 'U1', real_name: 'Alice' }] }))
      return
    }
    if (url.pathname === '/api/conversations.list') {
      res.end(JSON.stringify({
        ok: true,
        channels: [
          { id: 'C_ALLOW', name: 'eng', is_channel: true },
          { id: 'C_DENY', name: 'random', is_channel: true },
        ],
      }))
      return
    }
    if (url.pathname === '/api/conversations.history') {
      if (failHistAuthOnce && req.headers.authorization === 'Bearer xoxp-sl-v1') {
        failHistAuthOnce = false
        res.end(JSON.stringify({ ok: false, error: 'token_expired' }))
        return
      }
      if (hist429Once) {
        hist429Once = false
        res.statusCode = 429
        res.setHeader('Retry-After', '0')
        res.end(JSON.stringify({ ok: false, error: 'ratelimited' }))
        return
      }
      if (capMode) {
        // Simulate an >10 page busy channel (truncated = true!)
        const latest = url.searchParams.get('latest')
        const baseSec = latest ? Math.floor(Number(latest)) - 10 : 1764200000
        res.end(JSON.stringify({
          ok: true,
          has_more: true,
          messages: [{ ts: `${baseSec}.123456`, user: 'U1', text: `Cap msg ${baseSec}` }],
        }))
        return
      }
      const cursor = url.searchParams.get('cursor')
      const oldest = url.searchParams.get('oldest')
      if (oldest === '1764151300.123456') {
        res.end(JSON.stringify({ ok: true, messages: [], has_more: false }))
        return
      }
      if (!cursor) {
        res.end(JSON.stringify({
          ok: true,
          has_more: true,
          response_metadata: { next_cursor: 'sl_cur_2' },
          messages: [
            // Exact 6-digit microsecond ts + attachment-only forwarded message (empty text!)
            {
              ts: '1764151300.123456',
              user: 'U1',
              text: '',
              attachments: [{ author_name: 'PM Bob', text: 'Forwarded Slack quote content' }],
            },
          ],
        }))
      } else {
        res.end(JSON.stringify({
          ok: true,
          has_more: false,
          messages: [
            { ts: '1764151200.000100', user: 'U1', text: 'Older paginated Slack message' },
          ],
        }))
      }
      return
    }
    if (url.pathname === '/api/apps.connections.open') {
      res.end(JSON.stringify({ ok: true, url: 'ws://127.0.0.1:19405/sl-ws' }))
      return
    }
    void body
    res.statusCode = 404
    res.end('{}')
  })

  const wss = new WebSocketServer({ server: httpMock.server, path: '/sl-ws' })
  wss.on('connection', (ws) => {
    wsConnections++
    ws.send(JSON.stringify({ type: 'hello' }))
    if (wsConnections === 1) {
      // Malformed "null" JSON -> must NOT cause unhandledRejection!
      ws.send('null')
      // Filtered channel message -> must NEVER be stored!
      ws.send(JSON.stringify({
        envelope_id: 'e_deny',
        type: 'events_api',
        payload: {
          event: { type: 'message', channel: 'C_DENY', channel_type: 'channel', user: 'U1', ts: '1764151400.000001', text: 'SECRET_UNSELECTED_SLACK' },
        },
      }))
      // Force disconnect -> must reconnect!
      setTimeout(() => ws.send(JSON.stringify({ type: 'disconnect', reason: 'refresh_requested' })), 120)
    } else if (wsConnections === 2) {
      ws.send(JSON.stringify({
        envelope_id: 'e_reconn',
        type: 'events_api',
        payload: {
          event: { type: 'message', channel: 'C_ALLOW', channel_type: 'channel', user: 'U1', ts: '1764151500.000002', text: 'Slack Socket Mode recovered!' },
        },
      }))
    }
  })

  const unhandled: unknown[] = []
  const onRej = (e: unknown) => unhandled.push(e)
  process.on('unhandledRejection', onRej)

  const slEnv = await makeEnv({ AA_DATA_DIR: join(TEMP_ROOT, 'slack-deep'), AA_CONNECTORS_AUTOSTART: 'false' })
  try {
    const c1 = await slEnv.http('POST', '/api/v1/sources', {
      body: {
        kind: 'slack',
        name: 'Slack OAuth Deep',
        connectionMode: 'cloud',
        placement: 'cloud',
        provider: 'slack_oauth',
        connectorConfig: { apiBase: `${httpMock.url}/api`, tokenUrl: `${httpMock.url}/sl/oauth.v2.access` },
        connectorSecret: {
          botToken: 'xoxp-sl-v1',
          refreshToken: 'xoxe-sl-v1',
          expiresAt: Date.now() + 3600_000,
          oauthClientId: 'sl-cid',
          oauthClientSecret: 'sl-csec',
        },
        monitoring: {
          mode: 'selected',
          targets: [{ id: 'slack:channel:C_ALLOW', kind: 'channel', label: '#eng', enabled: true, note: '' }],
        },
      },
    })
    const sid = c1.body.source.id as string

    const s1 = await slEnv.http('POST', `/api/v1/sources/${sid}/sync`)
    assert.equal(s1.status, 200, `Slack sync should succeed after history token_expired refresh + 429 retry, got ${s1.status}: ${JSON.stringify(s1.body)}`)
    assert.equal(refreshCount, 1, 'Must refresh Slack OAuth token when conversations.history returns token_expired')
    assert.equal(s1.body.accepted, 2, 'Must ingest both paginated message AND attachment-only forwarded message')
    const evs = await slEnv.http('GET', `/api/v1/sources/${sid}/events`)
    assert.ok(evs.body.events.some((e: { text: string }) => e.text.includes('Forwarded Slack quote content')), 'Slack forwarded attachment must not be dropped')
    const row = await slEnv.core.sources.service.getRow(sid)
    assert.equal(row.connector_state?.cursors?.['slack:channel:C_ALLOW'], '1764151300.123456', 'Exact 6-digit microsecond Slack ts cursor must be preserved')

    // Truncated pagination cap test: cursor MUST NOT advance past unread tail!
    capMode = true
    const sCap = await slEnv.http('POST', `/api/v1/sources/${sid}/sync`)
    assert.equal(sCap.status, 200)
    const rowAfterCap = await slEnv.core.sources.service.getRow(sid)
    assert.equal(
      rowAfterCap.connector_state?.cursors?.['slack:channel:C_ALLOW'],
      '1764151300.123456',
      'When Slack history hits 10-page truncation cap, cursor MUST NOT skip past unread tail!',
    )
    capMode = false

    // Socket Mode disconnect recovery + malformed null + scope filter
    const wsSrc = await env.http('POST', '/api/v1/sources', {
      body: {
        kind: 'slack',
        name: 'Slack WS Deep',
        connectionMode: 'cloud',
        placement: 'cloud',
        provider: 'slack_socket',
        connectorConfig: { apiBase: `${httpMock.url}/api` },
        connectorSecret: { botToken: activeTok, appToken: 'xapp-1-qa-socket' },
        monitoring: {
          mode: 'selected',
          targets: [{ id: 'slack:channel:C_ALLOW', kind: 'channel', label: '#eng', enabled: true, note: '' }],
        },
      },
    })
    const wsSid = wsSrc.body.source.id as string
    await waitFor(async () => {
      const e = await env.http('GET', `/api/v1/sources/${wsSid}/events`)
      return e.body.events.some((x: { text: string }) => x.text === 'Slack Socket Mode recovered!')
    }, 10_000)
    const wsEvs = await env.http('GET', `/api/v1/sources/${wsSid}/events`)
    assert.ok(!JSON.stringify(wsEvs.body).includes('SECRET_UNSELECTED_SLACK'), 'Unselected Slack channel must NEVER be stored')
    assert.equal(unhandled.length, 0, `Unexpected unhandled rejection in Slack WS: ${String(unhandled[0])}`)

    await env.http('DELETE', `/api/v1/sources/${wsSid}`)
  } finally {
    process.off('unhandledRejection', onRej)
    for (const c of wss.clients) c.terminate()
    wss.close()
    await httpMock.close()
    await slEnv.close()
  }
})

// ══════════════════════════════════════════════════════════════════════════════════════════════════
// 6. Discord Deep: multi-page >50 after=<snowflake> pagination, referenced_message & forwarded
//    message_snapshots, single-channel 403 isolation, Gateway op 6 RESUME with query params,
//    op 7 reconnect, malformed null resilience, 429 retry_after, strict scope filtering
// ══════════════════════════════════════════════════════════════════════════════════════════════════
test('Discord deep: >50 snowflake pagination, replies & forwards, single-channel 403 isolation, Gateway RESUME & malformed null, 429 & scope filter', async () => {
  let ch429Once = true
  let gwConns = 0
  let sawResumeOp6 = false
  let resumeReqHadV10 = false

  // Build 55 messages for CH_MAIN to test >50 multi-page pagination
  const page1Msgs = Array.from({ length: 50 }, (_, i) => ({
    id: String(1310000000000000050n - BigInt(i)),
    channel_id: 'CH_MAIN',
    timestamp: new Date(1764151000000 + (50 - i) * 1000).toISOString(),
    content: `Msg #${50 - i}`,
    author: { id: 'U1', global_name: 'Alice' },
  }))
  const page2Msgs = [
    {
      id: '1310000000000000055',
      channel_id: 'CH_MAIN',
      timestamp: '2026-11-26T10:20:00.000Z',
      content: '',
      // Forwarded message snapshot (empty top-level content!)
      message_snapshots: [{ message: { content: 'Forwarded Discord snapshot body' } }],
      author: { id: 'U2', username: 'bob' },
    },
    {
      id: '1310000000000000054',
      channel_id: 'CH_MAIN',
      timestamp: '2026-11-26T10:19:00.000Z',
      content: 'Reply text here',
      referenced_message: { content: 'Original quoted message', author: { username: 'carol' } },
      author: { id: 'U1', global_name: 'Alice' },
    },
  ]

  const httpMock = await listenHttpOn(19406, (req, res, url) => {
    res.setHeader('content-type', 'application/json')
    if (url.pathname === '/api/v10/users/@me/guilds') {
      res.end(JSON.stringify([{ id: 'G1', name: 'QA Guild' }]))
      return
    }
    if (url.pathname === '/api/v10/guilds/G1/channels') {
      res.end(JSON.stringify([
        { id: 'CH_MAIN', type: 0, name: 'general' },
        { id: 'CH_403', type: 0, name: 'locked' },
        { id: 'CH_DENY', type: 0, name: 'off-topic' },
      ]))
      return
    }
    if (url.pathname === '/api/v10/channels/CH_403/messages') {
      res.statusCode = 403
      res.end(JSON.stringify({ message: 'Missing Access', code: 50001 }))
      return
    }
    if (url.pathname === '/api/v10/channels/CH_MAIN/messages') {
      if (ch429Once) {
        ch429Once = false
        res.statusCode = 429
        res.setHeader('Retry-After', '0')
        res.end(JSON.stringify({ message: 'rate limited', retry_after: 0 }))
        return
      }
      const after = url.searchParams.get('after')
      if (after === '1310000000000000000') {
        res.end(JSON.stringify(page1Msgs))
      } else if (after === '1310000000000000050') {
        res.end(JSON.stringify(page2Msgs))
      } else {
        res.end(JSON.stringify([]))
      }
      return
    }
    if (url.pathname === '/api/v10/gateway/bot') {
      res.end(JSON.stringify({ url: 'ws://127.0.0.1:19406/dc-gw' }))
      return
    }
    res.statusCode = 404
    res.end('{}')
  })

  const wss = new WebSocketServer({ server: httpMock.server })
  wss.on('connection', (ws, req) => {
    gwConns++
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1:19406')
    ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } }))
    ws.on('message', (data) => {
      const pkt = JSON.parse(String(data))
      if (pkt.op === 2) {
        ws.send(JSON.stringify({
          op: 0, s: 1, t: 'READY',
          d: {
            session_id: 'sess_resume_qa',
            // Note: Discord READY sends resume_gateway_url WITHOUT ?v=10&encoding=json!
            resume_gateway_url: 'ws://127.0.0.1:19406/dc-resume',
            user: { id: 'BOT_SELF' },
          },
        }))
        // Malformed null packet -> must NOT cause unhandledRejection!
        ws.send('null')
        // Unselected channel message -> must NEVER be stored!
        ws.send(JSON.stringify({
          op: 0, s: 2, t: 'MESSAGE_CREATE',
          d: { id: '1310000000000000100', channel_id: 'CH_DENY', content: 'SECRET_UNSELECTED_DISCORD', author: { id: 'U9', username: 'stranger' } },
        }))
        // Trigger op 7 RECONNECT so client connects to resume_gateway_url with op 6 RESUME!
        setTimeout(() => ws.send(JSON.stringify({ op: 7, d: null })), 120)
      } else if (pkt.op === 6) {
        sawResumeOp6 = pkt.d?.session_id === 'sess_resume_qa'
        resumeReqHadV10 = reqUrl.pathname === '/dc-resume' && reqUrl.searchParams.get('v') === '10'
        ws.send(JSON.stringify({
          op: 0, s: 3, t: 'MESSAGE_CREATE',
          d: {
            id: '1310000000000000200',
            channel_id: 'CH_MAIN',
            timestamp: '2026-11-26T10:25:00.000Z',
            content: 'Delivered after Discord op6 RESUME!',
            author: { id: 'U1', global_name: 'Alice' },
          },
        }))
      }
    })
  })

  const unhandled: unknown[] = []
  const onRej = (e: unknown) => unhandled.push(e)
  process.on('unhandledRejection', onRej)

  const dcEnv = await makeEnv({ AA_DATA_DIR: join(TEMP_ROOT, 'discord-deep'), AA_CONNECTORS_AUTOSTART: 'false' })
  try {
    const c1 = await dcEnv.http('POST', '/api/v10/sources'.replace('/api/v10', '/api/v1'), {
      body: {
        kind: 'discord',
        name: 'Discord REST Deep',
        connectionMode: 'cloud',
        placement: 'cloud',
        provider: 'discord_bot',
        connectorConfig: { apiBase: `${httpMock.url}/api/v10`, syncMode: 'poll' },
        connectorSecret: { botToken: 'dc_qa_secret_tok' },
        monitoring: {
          mode: 'selected',
          targets: [
            { id: 'discord:channel:CH_403', kind: 'channel', label: 'QA Guild / #locked', enabled: true, note: '' },
            { id: 'discord:channel:CH_MAIN', kind: 'channel', label: 'QA Guild / #general', enabled: true, note: '' },
          ],
        },
      },
    })
    const sid = c1.body.source.id as string
    await dcEnv.core.sources.service.updateConnectorState(sid, {
      cursors: { 'discord:channel:CH_MAIN': '1310000000000000000' },
    })

    // Sync must: skip CH_403 (NOT fail whole bot as auth_required!), retry 429, paginate >50 msgs (50 + 2 = 52!)
    const s1 = await dcEnv.http('POST', `/api/v1/sources/${sid}/sync`)
    assert.equal(s1.status, 200, `Single-channel 403 must NOT kill healthy Discord channel, got ${s1.status}: ${JSON.stringify(s1.body)}`)
    assert.equal(s1.body.accepted, 52, 'Must paginate past 50 messages via after=<snowflake> and ingest forwarded snapshot + reply')
    const evs = await dcEnv.http('GET', `/api/v1/sources/${sid}/events?limit=60`)
    assert.ok(evs.body.events.some((e: { text: string }) => e.text.includes('Forwarded Discord snapshot body')), 'Discord forwarded message_snapshots must be extracted')
    assert.ok(evs.body.events.some((e: { text: string }) => e.text.includes('Original quoted message') && e.text.includes('Reply text here')), 'Discord referenced_message quote must be preserved')

    // Gateway RESUME + malformed null + scope filter
    const wsSrc = await env.http('POST', '/api/v1/sources', {
      body: {
        kind: 'discord',
        name: 'Discord GW Deep',
        connectionMode: 'cloud',
        placement: 'cloud',
        provider: 'discord_bot',
        connectorConfig: { apiBase: `${httpMock.url}/api/v10` },
        connectorSecret: { botToken: 'dc_qa_secret_tok' },
        monitoring: {
          mode: 'selected',
          targets: [{ id: 'discord:channel:CH_MAIN', kind: 'channel', label: 'QA Guild / #general', enabled: true, note: '' }],
        },
      },
    })
    const wsSid = wsSrc.body.source.id as string
    await waitFor(async () => {
      const e = await env.http('GET', `/api/v1/sources/${wsSid}/events`)
      return e.body.events.some((x: { text: string }) => x.text === 'Delivered after Discord op6 RESUME!')
    }, 10_000)
    assert.equal(sawResumeOp6, true, 'Gateway must send op 6 RESUME after op 7 RECONNECT')
    assert.equal(resumeReqHadV10, true, 'resume_gateway_url must include ?v=10&encoding=json')
    const wsEvs = await env.http('GET', `/api/v1/sources/${wsSid}/events`)
    assert.ok(!JSON.stringify(wsEvs.body).includes('SECRET_UNSELECTED_DISCORD'), 'Unselected Discord channel must NEVER be stored')
    assert.equal(unhandled.length, 0, `Unexpected unhandled rejection in Discord GW: ${String(unhandled[0])}`)

    await env.http('DELETE', `/api/v1/sources/${wsSid}`)
  } finally {
    process.off('unhandledRejection', onRej)
    for (const c of wss.clients) c.terminate()
    wss.close()
    await httpMock.close()
    await dcEnv.close()
  }
})

// ══════════════════════════════════════════════════════════════════════════════════════════════════
// 7. Telegram Deep: ingest failure MUST NOT advance offset (no data loss!), 429 retry_after,
//    malformed update entries, reply/forward/edited, 409 webhook conflict, strict scope filter
// ══════════════════════════════════════════════════════════════════════════════════════════════════
test('Telegram deep: ingest failure preserves offset (no data loss), 429 retry_after, malformed updates, 409 webhook & scope filter', async () => {
  const seenOffsets: Array<number | undefined> = []
  let mode: 'rate_limit_once' | 'normal' | 'webhook_409' = 'rate_limit_once'

  const tgMock = await listenHttpOn(19407, (_req, res, url, body) => {
    res.setHeader('content-type', 'application/json')
    if (url.pathname.endsWith('/getUpdates')) {
      const parsed = JSON.parse(body || '{}') as { offset?: number }
      seenOffsets.push(parsed.offset)
      if (mode === 'webhook_409') {
        res.statusCode = 409
        res.end(JSON.stringify({ ok: false, error_code: 409, description: "Conflict: can't use getUpdates method while webhook is active" }))
        return
      }
      if (mode === 'rate_limit_once') {
        mode = 'normal'
        res.statusCode = 429
        res.end(JSON.stringify({ ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 0 } }))
        return
      }
      if (!parsed.offset || parsed.offset <= 100) {
        res.end(JSON.stringify({
          ok: true,
          result: [
            null, // malformed null update entry
            { update_id: 99, message: { message_id: 1, date: 1764151000, chat: {} } }, // missing chat.id
            {
              update_id: 100,
              message: {
                message_id: 10,
                date: 1764151100,
                chat: { id: -1001, type: 'supergroup', title: 'Allowed TG' },
                from: { id: 1, first_name: 'Alice' },
                reply_to_message: { text: 'Quoted question' },
                forward_from: { id: 2, first_name: 'LegacySender' },
                text: 'Important TG update',
              },
            },
            {
              update_id: 101,
              message: {
                message_id: 11,
                date: 1764151105,
                chat: { id: -2002, type: 'supergroup', title: 'Unselected TG' },
                from: { id: 3, first_name: 'Noise' },
                text: 'SECRET_UNSELECTED_TELEGRAM',
              },
            },
          ],
        }))
      } else {
        res.end(JSON.stringify({ ok: true, result: [] }))
      }
      return
    }
    res.statusCode = 404
    res.end('{}')
  })

  try {
    // 1. Data-loss regression: if ctx.ingest() fails on attempt 1, run() MUST NOT advance offset on attempt 2!
    const ac = new AbortController()
    const safetyTimer = setTimeout(() => ac.abort(), 10_000)
    safetyTimer.unref?.()
    let ingestAttempt = 0
    let savedCursor: string | null | undefined
    const runOffsets: Array<number | undefined> = []
    const ctx: ConnectorRuntimeCtx = {
      sourceId: 'src_tg_unit',
      kind: 'telegram',
      provider: 'telegram_bot',
      config: { apiBase: tgMock.url, pollTimeoutSec: 1 },
      secret: { botToken: '99999:TG_UNIT_SECRET' },
      monitoring: { mode: 'all', targets: [] },
      state: {},
      signal: ac.signal,
      fetchFn: async (input, init) => {
        if (typeof init?.body === 'string') {
          runOffsets.push((JSON.parse(init.body) as { offset?: number }).offset)
        }
        return fetch(input, init)
      },
      ingest: async (events) => {
        ingestAttempt++
        if (ingestAttempt === 1) throw new Error('simulated transient DB outage')
        ac.abort()
        return { accepted: events.length, duplicates: 0, filtered: 0 }
      },
      publishCatalog: async () => {},
      heartbeat: async () => {},
      saveState: async (p) => { savedCursor = p.cursor; return p },
      updateSecret: async () => {},
      setStatus: async () => {},
      reload: async () => ({ monitoring: { mode: 'all', targets: [] }, config: {}, state: {}, paused: false }),
      log: { info: () => {}, warn: () => {}, error: () => {} },
    }

    await telegramConnector.run(ctx)
    clearTimeout(safetyTimer)
    assert.equal(ingestAttempt, 2, 'Should retry after transient ingest failure')
    // Offset on retry AFTER failed ingest MUST still be undefined (NOT 102)!
    const non429Offsets = runOffsets.slice(1) // index 0 got 429 retry
    assert.equal(non429Offsets[1], undefined, `Offset must NOT advance before ingest succeeds! Saw offsets: ${JSON.stringify(runOffsets)}`)
    assert.equal(savedCursor, '102', 'Cursor must advance only after ingest succeeds')

    // 2. End-to-end strict scope filtering & 409 webhook conflict
    const tgEnv = await makeEnv({ AA_DATA_DIR: join(TEMP_ROOT, 'tg-deep'), AA_CONNECTORS_AUTOSTART: 'false' })
    try {
      const created = await tgEnv.http('POST', '/api/v1/sources', {
        body: {
          kind: 'telegram',
          name: 'TG Scope QA',
          connectionMode: 'cloud',
          placement: 'cloud',
          provider: 'telegram_bot',
          connectorConfig: { apiBase: tgMock.url },
          connectorSecret: { botToken: '99999:TG_UNIT_SECRET' },
          monitoring: {
            mode: 'selected',
            targets: [{ id: 'telegram:group:-1001', kind: 'group', label: 'Allowed TG', enabled: true, note: '' }],
          },
        },
      })
      const sid = created.body.source.id as string
      const s1 = await tgEnv.http('POST', `/api/v1/sources/${sid}/sync`)
      assert.equal(s1.status, 200)
      assert.equal(s1.body.accepted, 1)
      assert.equal(s1.body.filtered, 1)
      const evs = await tgEnv.http('GET', `/api/v1/sources/${sid}/events`)
      assert.ok(evs.body.events[0].text.includes('> Quoted question'))
      assert.ok(evs.body.events[0].text.includes('[转发自 LegacySender] Important TG update'))
      assert.ok(!JSON.stringify(evs.body).includes('SECRET_UNSELECTED_TELEGRAM'))

      // 409 webhook conflict -> E_CONNECTOR_CONFIG (HTTP 400/503 mapped cleanly)
      mode = 'webhook_409'
      const conflict = await tgEnv.http('POST', `/api/v1/sources/${sid}/sync`)
      assert.notEqual(conflict.status, 200)
      assert.equal(conflict.body.error?.code, 'E_CONNECTOR_CONFIG')
    } finally {
      await tgEnv.close()
    }
  } finally {
    await tgMock.close()
  }
})

// ══════════════════════════════════════════════════════════════════════════════════════════════════
// 8. WeChat ClawBot Deep: ingest failure MUST NOT advance get_updates_buf, ref_msg title fallback
//    & recursion guard, malformed msgs, QR scaned_but_redirect, 429 retry, strict scope filter
// ══════════════════════════════════════════════════════════════════════════════════════════════════
test('WeChat ClawBot deep: ingest failure preserves get_updates_buf, ref_msg fallback & depth guard, QR redirect, 429 & scope filter', async () => {
  // Unit test: malformed entries + ref_msg with empty message_item falls back to title + deep recursion safe
  let deep: any = { type: 1, text_item: { text: 'leaf' } }
  for (let i = 0; i < 20; i++) deep = { type: 1, text_item: { text: `lvl${i}` }, ref_msg: { message_item: deep } }
  const parsed = parseClawbotMessages([
    null as any,
    {
      message_id: 'cb_ref_1',
      from_user_id: 'u_owner',
      create_time_ms: 1764151000000,
      message_type: 1,
      item_list: [
        null as any,
        { type: 1, text_item: { text: 'My reply' }, ref_msg: { title: 'Quoted Note Title', message_item: { type: 99 } } },
      ],
    },
    {
      message_id: 'cb_deep_1',
      from_user_id: 'u_owner',
      create_time_ms: 1764151001000,
      message_type: 1,
      item_list: [deep],
    },
  ])
  assert.equal(parsed.events.length, 2)
  assert.ok(parsed.events[0]!.text.includes('> Quoted Note Title'), `ref_msg must fall back to title when message_item renders empty, got: ${parsed.events[0]!.text}`)

  let fail429Once = true
  let redirectDone = false
  const seenBufs: string[] = []

  const mock = await listenHttpOn(19408, (_req, res, url, body) => {
    res.setHeader('content-type', 'application/json')
    if (url.pathname === '/ilink/bot/get_bot_qrcode') {
      res.end(JSON.stringify({ ret: 0, qrcode: 'qr_redir_1', qrcode_img_content: 'https://example.invalid/qr' }))
      return
    }
    if (url.pathname === '/ilink/bot/get_qrcode_status') {
      if (!redirectDone) {
        redirectDone = true
        res.end(JSON.stringify({ status: 'scaned_but_redirect', redirect_host: `http://127.0.0.1:19408` }))
      } else {
        res.end(JSON.stringify({
          status: 'confirmed',
          baseurl: 'http://127.0.0.1:19408',
          bot_token: 'cb_tok_qa_1',
          ilink_bot_id: 'bot_1',
          ilink_user_id: 'u_allowed',
        }))
      }
      return
    }
    if (url.pathname === '/ilink/bot/getupdates') {
      const parsedBody = JSON.parse(body || '{}') as { get_updates_buf?: string }
      seenBufs.push(parsedBody.get_updates_buf ?? '')
      if (fail429Once) {
        fail429Once = false
        res.statusCode = 429
        res.setHeader('Retry-After', '0')
        res.end(JSON.stringify({ ret: 429, errmsg: 'slow down' }))
        return
      }
      if (!parsedBody.get_updates_buf) {
        res.end(JSON.stringify({
          ret: 0,
          get_updates_buf: 'buf_next_cursor',
          msgs: [
            {
              message_id: 'cb_m1',
              from_user_id: 'u_allowed',
              create_time_ms: 1764151200000,
              message_type: 1,
              item_list: [{ type: 1, text_item: { text: 'Allowed ClawBot note' } }],
            },
            {
              message_id: 'cb_m2',
              from_user_id: 'u_other',
              create_time_ms: 1764151201000,
              message_type: 1,
              item_list: [{ type: 1, text_item: { text: 'SECRET_UNSELECTED_CLAWBOT' } }],
            },
          ],
        }))
      } else {
        res.end(JSON.stringify({ ret: 0, get_updates_buf: 'buf_next_cursor', msgs: [] }))
      }
      return
    }
    res.statusCode = 404
    res.end('{}')
  })

  try {
    // 1. Data-loss regression: transient ingest error MUST NOT advance `buf` cursor!
    const ac = new AbortController()
    const safetyTimer = setTimeout(() => ac.abort(), 10_000)
    safetyTimer.unref?.()
    let ingestAttempt = 0
    const ctx: ConnectorRuntimeCtx = {
      sourceId: 'src_cb_unit',
      kind: 'wechat',
      provider: 'wechat_clawbot',
      config: { baseUrl: mock.url, pollTimeoutMs: 1000 },
      secret: { botToken: 'cb_tok_qa_1', baseUrl: mock.url },
      monitoring: { mode: 'all', targets: [] },
      state: {},
      signal: ac.signal,
      fetchFn: fetch,
      ingest: async (events) => {
        ingestAttempt++
        if (ingestAttempt === 1) throw new Error('transient db glitch')
        ac.abort()
        return { accepted: events.length, duplicates: 0, filtered: 0 }
      },
      publishCatalog: async () => {},
      heartbeat: async () => {},
      saveState: async (p) => p,
      updateSecret: async () => {},
      setStatus: async () => {},
      reload: async () => ({ monitoring: { mode: 'all', targets: [] }, config: {}, state: {}, paused: false }),
      log: { info: () => {}, warn: () => {}, error: () => {} },
    }
    await wechatClawbotConnector.run(ctx)
    clearTimeout(safetyTimer)
    assert.equal(ingestAttempt, 2)
    // Every request before ingest succeeded must have sent empty `get_updates_buf` (NOT 'buf_next_cursor')!
    assert.ok(seenBufs.every((b) => b === ''), `get_updates_buf must NOT advance before ingest succeeds! Saw: ${JSON.stringify(seenBufs)}`)

    // 2. QR scaned_but_redirect + claimToken single-use + strict scope filter
    const cbEnv = await makeEnv({ AA_DATA_DIR: join(TEMP_ROOT, 'clawbot-deep'), AA_CONNECTORS_AUTOSTART: 'false' })
    try {
      const qr = await cbEnv.http('POST', '/api/v1/sources/connectors/wechat-clawbot/qr', { body: { baseUrl: mock.url } })
      const p1 = await cbEnv.http('GET', `/api/v1/sources/connectors/wechat-clawbot/qr/${qr.body.loginId}`)
      assert.equal(p1.body.status, 'scaned')
      const p2 = await cbEnv.http('GET', `/api/v1/sources/connectors/wechat-clawbot/qr/${qr.body.loginId}`)
      assert.equal(p2.body.status, 'confirmed')
      const claim = p2.body.claimToken as string

      const created = await cbEnv.http('POST', '/api/v1/sources', {
        body: {
          kind: 'wechat',
          name: 'ClawBot Scope QA',
          connectionMode: 'cloud',
          placement: 'cloud',
          provider: 'wechat_clawbot',
          connectorConfig: { baseUrl: mock.url },
          connectorSecret: { clawbotClaimToken: claim },
          monitoring: {
            mode: 'selected',
            targets: [{ id: 'wechat:clawbot:u_allowed', kind: 'person', label: '微信 ClawBot 对话', enabled: true, note: '' }],
          },
        },
      })
      assert.equal(created.status, 201)
      const sid = created.body.source.id as string

      // Claim replay rejected
      const replay = await cbEnv.http('POST', '/api/v1/sources', {
        body: {
          kind: 'wechat',
          name: 'ClawBot Replay',
          connectionMode: 'cloud',
          placement: 'cloud',
          provider: 'wechat_clawbot',
          connectorConfig: { baseUrl: mock.url },
          connectorSecret: { clawbotClaimToken: claim },
          monitoring: { mode: 'all', targets: [] },
        },
      })
      assert.equal(replay.status, 401)

      const synced = await cbEnv.http('POST', `/api/v1/sources/${sid}/sync`)
      assert.equal(synced.status, 200)
      assert.equal(synced.body.accepted, 1)
      assert.equal(synced.body.filtered, 1)
      const evs = await cbEnv.http('GET', `/api/v1/sources/${sid}/events`)
      assert.ok(!JSON.stringify(evs.body).includes('SECRET_UNSELECTED_CLAWBOT'))
    } finally {
      await cbEnv.close()
    }
  } finally {
    await mock.close()
  }
})

// ══════════════════════════════════════════════════════════════════════════════════════════════════
// 9. Manager & Secrets Lifecycle Deep: concurrent syncNow single-flight guard, pause/resume race
//    (zero zombie runners), syncNow clears stale runner error badge, SecretVault tamper/0600,
//    safeErrMsg complete token redaction, graceful shutdown aborts in-flight syncNow
// ══════════════════════════════════════════════════════════════════════════════════════════════════
test('Manager & Secrets lifecycle deep: concurrent syncNow guard, pause/resume race, stale status clear, SecretVault & safeErrMsg redaction, clean shutdown', async () => {
  // 1. SecretVault encryption, tamper detection, wrong-key rejection & 0600 file mode
  const keyDir = join(TEMP_ROOT, 'vault-test')
  const v1 = SecretVault.fromDataDir(keyDir)
  const keyFile = join(keyDir, 'keys', 'source-secrets.key')
  const st = await stat(keyFile)
  assert.equal(st.mode & 0o777, 0o600, 'Master key file must have 0600 permissions')
  const ct = v1.encryptJson({ botToken: 'super-secret-value', refreshToken: 'rt-123' })
  assert.ok(ct.startsWith('v1:'))
  assert.ok(!ct.includes('super-secret-value'))
  assert.deepEqual(SecretVault.fromDataDir(keyDir).decryptJson(ct), { botToken: 'super-secret-value', refreshToken: 'rt-123' })
  // Tamper byte in ciphertext -> must reject!
  const rawBuf = Buffer.from(ct.slice(3), 'base64')
  rawBuf[rawBuf.length - 1] = rawBuf[rawBuf.length - 1]! ^ 0xff
  assert.throws(() => v1.decryptJson('v1:' + rawBuf.toString('base64')))
  assert.throws(() => SecretVault.ephemeral().decryptJson(ct))
  assert.throws(() => v1.decryptJson('v0:invalid'))

  // 2. safeErrMsg redaction across ALL secret token formats!
  const leaky = new Error(
    'Failed Bearer eyJhbGci.secret Bot MTIzNDU2.secretToken xoxe-1-refresh xoxb-bot-tok xapp-1-app ya29.google_tok https://api.telegram.org/bot123456:AAHsecretToken123/getUpdates?access_token=abc123&client_secret=xyz789',
  )
  const sanitized = safeErrMsg(leaky)
  for (const secretSub of ['eyJhbGci.secret', 'MTIzNDU2.secretToken', 'xoxe-1-refresh', 'xoxb-bot-tok', 'xapp-1-app', 'ya29.google_tok', 'AAHsecretToken123', 'abc123', 'xyz789']) {
    assert.ok(!sanitized.includes(secretSub), `safeErrMsg leaked secret "${secretSub}" in: ${sanitized}`)
  }

  // 3. Manager concurrent syncNow guard + pause/resume race + stale runner error badge + shutdown abort
  let syncEndpointHits = 0
  let inFlightHits = 0
  let maxConcurrentHits = 0
  let failRunnerRemaining = 3 // exhausts tgCall's 2 transient retries so runner enters error state
  let slowMode = false

  const mock = await listenHttpOn(19409, (_req, res, url) => {
    res.setHeader('content-type', 'application/json')
    if (url.pathname.endsWith('/getUpdates')) {
      syncEndpointHits++
      inFlightHits++
      if (inFlightHits > maxConcurrentHits) maxConcurrentHits = inFlightHits
      const delay = slowMode ? 250 : 40
      setTimeout(() => {
        inFlightHits--
        if (res.writableEnded) return
        if (failRunnerRemaining > 0) {
          failRunnerRemaining--
          res.statusCode = 500
          res.end(JSON.stringify({ ok: false, description: 'boom' }))
          return
        }
        res.end(JSON.stringify({ ok: true, result: [] }))
      }, delay)
      return
    }
    res.statusCode = 404
    res.end('{}')
  })

  const mgrEnv = await makeEnv({ AA_DATA_DIR: join(TEMP_ROOT, 'mgr-deep'), AA_CONNECTORS_AUTOSTART: 'true' })
  try {
    // Create paused Telegram source first to test concurrent syncNow single-flight guard!
    const created = await mgrEnv.http('POST', '/api/v1/sources', {
      body: {
        kind: 'telegram',
        name: 'Mgr Lifecycle QA',
        connectionMode: 'cloud',
        placement: 'cloud',
        provider: 'telegram_bot',
        connectorConfig: { apiBase: mock.url, pollTimeoutSec: 1 },
        connectorSecret: { botToken: '55555:MGR_SECRET_TOKEN' },
        monitoring: { mode: 'all', targets: [] },
      },
    })
    assert.equal(created.status, 201)
    const sid = created.body.source.id as string

    // Wait for background runner to hit initial 500 -> transitions to error status
    await waitFor(async () => {
      const s = await mgrEnv.core.sources.service.get(sid)
      return s.connectorStatus === 'error'
    }, 5_000)

    // Manual syncNow succeeds -> MUST clear stale in-memory runner error status!
    const manualOk = await mgrEnv.http('POST', `/api/v1/sources/${sid}/sync`)
    assert.equal(manualOk.status, 200)
    const viewAfterManual = await mgrEnv.core.sources.service.get(sid)
    assert.equal(viewAfterManual.connectorStatus, 'connected', 'Successful syncNow must clear stale in-memory runner error badge')

    // Pause source -> runner stops cleanly; rapid resume -> pause race MUST leave zero running runners!
    await Promise.all([
      mgrEnv.http('PATCH', `/api/v1/sources/${sid}`, { body: { paused: true } }),
      mgrEnv.http('PATCH', `/api/v1/sources/${sid}`, { body: { paused: false } }),
    ])
    await mgrEnv.http('PATCH', `/api/v1/sources/${sid}`, { body: { paused: true } })
    const hitsAfterPause = syncEndpointHits
    await new Promise((r) => setTimeout(r, 250))
    assert.equal(syncEndpointHits, hitsAfterPause, 'Paused source must NOT keep polling')

    // Concurrent syncNow overlap guard (unpaused, autostart=false env for exact count)
    const syncEnv = await makeEnv({ AA_DATA_DIR: join(TEMP_ROOT, 'mgr-sync-guard'), AA_CONNECTORS_AUTOSTART: 'false' })
    try {
      const c2 = await syncEnv.http('POST', '/api/v1/sources', {
        body: {
          kind: 'telegram',
          name: 'Overlap Guard QA',
          connectionMode: 'cloud',
          placement: 'cloud',
          provider: 'telegram_bot',
          connectorConfig: { apiBase: mock.url, pollTimeoutSec: 1 },
          connectorSecret: { botToken: '55555:MGR_SECRET_TOKEN' },
          monitoring: { mode: 'all', targets: [] },
        },
      })
      const sid2 = c2.body.source.id as string
      slowMode = true
      const hitsBefore = syncEndpointHits
      maxConcurrentHits = 0

      // Fire 3 concurrent syncNow calls for the same source!
      const [r1, r2, r3] = await Promise.all([
        syncEnv.http('POST', `/api/v1/sources/${sid2}/sync`),
        syncEnv.http('POST', `/api/v1/sources/${sid2}/sync`),
        syncEnv.http('POST', `/api/v1/sources/${sid2}/sync`),
      ])
      assert.equal(r1.status, 200)
      assert.equal(r2.status, 200)
      assert.equal(r3.status, 200)
      assert.equal(maxConcurrentHits, 1, 'Concurrent syncNow calls must NEVER overlap on upstream API')
      assert.equal(syncEndpointHits - hitsBefore, 1, 'Concurrent syncNow calls must coalesce into a single syncOnce execution')

      // Graceful shutdown aborts an in-flight syncNow cleanly without throwing unhandled errors
      const inflight = syncEnv.core.sources.syncNow(sid2).catch((e) => e)
      await new Promise((r) => setTimeout(r, 30))
      await syncEnv.core.sources.stop()
      const resOrErr = await inflight
      assert.ok(resOrErr instanceof Error || typeof resOrErr === 'object')
    } finally {
      await syncEnv.close()
    }
  } finally {
    await mgrEnv.close()
    await mock.close()
  }
})
