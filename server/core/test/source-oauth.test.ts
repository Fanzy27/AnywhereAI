import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createHash } from 'node:crypto'
import { makeEnv } from './helpers.ts'

async function startHttpMock(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, url: URL, body: string) => void | Promise<void>,
): Promise<{ url: string; close(): Promise<void> }> {
  const srv = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    try {
      await handler(req, res, url, Buffer.concat(chunks).toString('utf8'))
    } catch (err) {
      res.statusCode = 500
      res.end(JSON.stringify({ error: String(err) }))
    }
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
  const { port } = srv.address() as { port: number }
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((r) => {
        srv.closeAllConnections()
        srv.close(() => r())
      }),
  }
}

test('Gmail OAuth2 popup flow: PKCE, single-use state, server-held tokens, REST sync, auto refresh & revoke detection', async () => {
  const env = await makeEnv({ AA_CONNECTORS_AUTOSTART: 'false' })
  let savedChallenge = ''
  let activeAccessToken = 'ya29.initial_access_token_xyz'
  let refreshCount = 0
  let revokeRefresh = false

  const mockGoogle = await startHttpMock((req, res, url, body) => {
    res.setHeader('content-type', 'application/json')
    if (url.pathname === '/token') {
      const form = new URLSearchParams(body)
      if (form.get('grant_type') === 'authorization_code') {
        const verifier = form.get('code_verifier') || ''
        const derived = createHash('sha256').update(verifier).digest('base64url')
        assert.equal(derived, savedChallenge, 'PKCE S256 verifier must match challenge')
        res.end(JSON.stringify({
          access_token: activeAccessToken,
          refresh_token: '1//google_refresh_token_secret',
          expires_in: 3600,
        }))
        return
      }
      if (form.get('grant_type') === 'refresh_token') {
        if (revokeRefresh) {
          res.statusCode = 400
          res.end(JSON.stringify({ error: 'invalid_grant' }))
          return
        }
        refreshCount++
        activeAccessToken = `ya29.refreshed_access_token_${refreshCount}`
        res.end(JSON.stringify({
          access_token: activeAccessToken,
          expires_in: 3600,
        }))
        return
      }
    }
    if (url.pathname === '/userinfo') {
      assert.equal(req.headers.authorization, `Bearer ${activeAccessToken}`)
      res.end(JSON.stringify({ email: 'alice@gmail.com' }))
      return
    }
    if (url.pathname === '/gmail/profile') {
      if (req.headers.authorization !== `Bearer ${activeAccessToken}`) {
        res.statusCode = 401
        res.end(JSON.stringify({ error: 'unauthorized' }))
        return
      }
      res.end(JSON.stringify({ emailAddress: 'alice@gmail.com' }))
      return
    }
    if (url.pathname === '/gmail/labels') {
      res.end(JSON.stringify({
        labels: [
          { id: 'INBOX', name: 'INBOX', type: 'system' },
          { id: 'Label_1', name: 'VIP Clients', type: 'user' },
          { id: 'SPAM', name: 'SPAM', type: 'system' },
        ],
      }))
      return
    }
    if (url.pathname === '/gmail/messages') {
      res.end(JSON.stringify({ messages: [{ id: 'gm_101' }] }))
      return
    }
    if (url.pathname === '/gmail/messages/gm_101') {
      res.end(JSON.stringify({
        id: 'gm_101',
        threadId: 'th_1',
        internalDate: String(Date.now() - 10_000),
        payload: {
          mimeType: 'multipart/alternative',
          headers: [
            { name: 'Subject', value: 'Q4 Contract Signed' },
            { name: 'From', value: 'Bob <bob@partner.com>' },
          ],
          parts: [
            {
              mimeType: 'text/plain',
              body: { data: Buffer.from('Hi Alice, the Q4 contract is finalized.', 'utf8').toString('base64url') },
            },
          ],
        },
      }))
      return
    }
    res.statusCode = 404
    res.end('{}')
  })

  try {
    const client = await env.pairDevice('qa-client', 'client', 'full')

    // 1. Admin configures Google OAuth app via encrypted DB API (never returns clientSecret)
    const saveApp = await env.http('PUT', '/api/v1/sources/oauth/apps/google', {
      token: client.token,
      body: {
        clientId: 'google-client-id-demo',
        clientSecret: 'google-client-secret-topsecret',
        extraConfig: {
          authorizeUrl: `${mockGoogle.url}/authorize`,
          tokenUrl: `${mockGoogle.url}/token`,
          userinfoUrl: `${mockGoogle.url}/userinfo`,
          apiBase: `${mockGoogle.url}/gmail`,
        },
      },
    })
    assert.equal(saveApp.status, 200)
    assert.equal(saveApp.body.app.configured, true)
    assert.equal(saveApp.body.app.source, 'db')
    assert.ok(!JSON.stringify(saveApp.body).includes('google-client-secret-topsecret'))

    // 2. Start popup OAuth session
    const started = await env.http('POST', '/api/v1/sources/oauth/google/start', {
      token: client.token,
      body: {},
    })
    assert.equal(started.status, 200)
    const authUrl = new URL(started.body.authorizeUrl)
    assert.equal(authUrl.searchParams.get('client_id'), 'google-client-id-demo')
    assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256')
    assert.ok(authUrl.searchParams.get('scope')?.includes('gmail.readonly'))
    savedChallenge = authUrl.searchParams.get('code_challenge') || ''
    const state = authUrl.searchParams.get('state') || ''

    // 3. Simulate browser redirect to public callback endpoint (no Authorization header!)
    const cbRes = await fetch(
      `${env.base}/api/v1/sources/oauth/google/callback?code=google_auth_code_1&state=${encodeURIComponent(state)}`,
    )
    assert.equal(cbRes.status, 200)
    const html = await cbRes.text()
    assert.match(html, /anywhereai:oauth/)
    assert.match(html, /alice@gmail\.com/)

    // Replay of same state must be rejected!
    const replayRes = await fetch(
      `${env.base}/api/v1/sources/oauth/google/callback?code=google_auth_code_1&state=${encodeURIComponent(state)}`,
    )
    assert.equal(replayRes.status, 400)

    // 4. Frontend polls session: receives opaque claimToken + auto-discovered labels (NEVER raw tokens!)
    const polled = await env.http('GET', `/api/v1/sources/oauth/sessions/${started.body.sessionId}`, {
      token: client.token,
    })
    assert.equal(polled.status, 200)
    assert.equal(polled.body.status, 'completed')
    assert.equal(polled.body.accountLabel, 'alice@gmail.com')
    assert.ok(polled.body.claimToken.startsWith('oaclaim_'))
    assert.ok(!JSON.stringify(polled.body).includes('ya29.'))
    assert.ok(!JSON.stringify(polled.body).includes('google_refresh_token_secret'))
    assert.ok(polled.body.subjects.some((s: any) => s.id === 'gmail:label:INBOX'))
    assert.ok(polled.body.subjects.some((s: any) => s.id === 'gmail:label:Label_1'))
    assert.ok(!polled.body.subjects.some((s: any) => s.id === 'gmail:label:SPAM'))

    // 5. Create source with default mode:'all' (Inbox auto-monitored without manual target ID!) and sync emails
    const createdAll = await env.http('POST', '/api/v1/sources', {
      token: client.token,
      body: {
        kind: 'email',
        name: 'Gmail Default All · alice@gmail.com',
        retentionDays: 30,
        staleAfterMinutes: 60,
        cloudAnalysis: true,
        connectionMode: 'cloud',
        placement: 'cloud',
        provider: 'gmail_oauth',
        connectorConfig: {},
        connectorSecret: { oauthClaimToken: polled.body.claimToken },
        monitoring: { mode: 'all', targets: [] },
      },
    })
    assert.equal(createdAll.status, 201)
    const srcId = createdAll.body.source.id

    // Force an expired token scenario: invalidate active token on mock server so Gmail connector refreshes automatically!
    activeAccessToken = 'ya29.expired_old'
    const synced = await env.http('POST', `/api/v1/sources/${srcId}/sync`, { token: client.token })
    assert.equal(synced.status, 200)
    assert.equal(refreshCount, 1, 'Connector must automatically refresh expired access token')
    assert.equal(synced.body.accepted, 1)

    const evs = await env.http('GET', `/api/v1/sources/${srcId}/events`, { token: client.token })
    assert.equal(evs.body.events.length, 1)
    assert.match(evs.body.events[0].text, /Q4 Contract Signed/)
    assert.match(evs.body.events[0].text, /finalized/)

    // 6. Revoked refresh token must fail cleanly with E_CONNECTOR_AUTH
    activeAccessToken = 'ya29.expired_again'
    revokeRefresh = true
    const failedSync = await env.http('POST', `/api/v1/sources/${srcId}/sync`, { token: client.token })
    assert.equal(failedSync.status, 401)
  } finally {
    await mockGoogle.close()
    await env.close()
  }
})

test('Outlook, Feishu, Slack, and Discord OAuth2 popup flows work end-to-end', async () => {
  const env = await makeEnv({ AA_CONNECTORS_AUTOSTART: 'false' })
  const client = await env.pairDevice('qa-client-2', 'client', 'full')

  const mock = await startHttpMock((req, res, url, body) => {
    res.setHeader('content-type', 'application/json')
    // Microsoft Outlook endpoints
    if (url.pathname === '/ms/token') {
      res.end(JSON.stringify({ access_token: 'ms_tok_1', refresh_token: 'ms_ref_1', expires_in: 3600 }))
      return
    }
    if (url.pathname === '/ms/me') {
      res.end(JSON.stringify({ mail: 'ceo@contoso.com', displayName: 'CEO' }))
      return
    }
    if (url.pathname === '/ms/me/mailFolders') {
      res.end(JSON.stringify({
        value: [
          { id: 'fld_archive', displayName: 'Archive', wellKnownName: 'archive' },
          { id: 'fld_inbox', displayName: 'Inbox', wellKnownName: 'inbox' },
        ],
      }))
      return
    }
    if (url.pathname === '/ms/me/mailFolders/fld_inbox/messages') {
      res.end(JSON.stringify({
        value: [{
          id: 'ms_msg_1',
          subject: 'Board Deck Review',
          receivedDateTime: new Date(Date.now() - 5000).toISOString(),
          body: { content: 'Please review slide 4 before Friday.' },
          from: { emailAddress: { name: 'CFO', address: 'cfo@contoso.com' } },
        }],
      }))
      return
    }

    // Feishu OAuth endpoints
    if (url.pathname === '/fs/token') {
      res.end(JSON.stringify({ code: 0, access_token: 'u-feishu-tok', refresh_token: 'ur-feishu-ref', expires_in: 7200 }))
      return
    }
    if (url.pathname === '/fs/userinfo') {
      res.end(JSON.stringify({ code: 0, data: { name: '张工程师' } }))
      return
    }
    if (url.pathname === '/fs/open-apis/im/v1/chats') {
      res.end(JSON.stringify({ code: 0, data: { items: [{ chat_id: 'oc_1', name: '核心研发群', chat_mode: 'group' }] } }))
      return
    }
    if (url.pathname === '/fs/open-apis/im/v1/messages') {
      res.end(JSON.stringify({ code: 0, data: { items: [] } }))
      return
    }

    // Slack OAuth endpoints
    if (url.pathname === '/sl/oauth.v2.access') {
      res.end(JSON.stringify({
        ok: true,
        team: { id: 'T1', name: 'Acme Workspace' },
        authed_user: { id: 'U1', access_token: 'xoxp-user-oauth-1', refresh_token: 'xoxe-ref-1', expires_in: 3600 },
      }))
      return
    }
    if (url.pathname === '/sl/auth.test') {
      res.end(JSON.stringify({ ok: true, team: 'Acme Workspace', user: 'alice' }))
      return
    }
    if (url.pathname === '/sl/users.list') {
      res.end(JSON.stringify({ ok: true, members: [{ id: 'U1', name: 'alice' }] }))
      return
    }
    if (url.pathname === '/sl/conversations.list') {
      res.end(JSON.stringify({ ok: true, channels: [{ id: 'C1', name: 'general', is_channel: true }] }))
      return
    }

    // Discord OAuth endpoints (guild-scoped bot)
    if (url.pathname === '/dc/token') {
      res.end(JSON.stringify({ access_token: 'dc_user_tok', guild: { id: '9001', name: 'Eng Guild' } }))
      return
    }
    if (url.pathname === '/dc/api/users/@me') {
      res.end(JSON.stringify({ id: 'bot1', username: 'AnywhereBot' }))
      return
    }
    if (url.pathname === '/dc/api/users/@me/guilds') {
      res.end(JSON.stringify([
        { id: '9001', name: 'Eng Guild' },
        { id: '9999', name: 'Other Unselected Guild' },
      ]))
      return
    }
    if (url.pathname === '/dc/api/guilds/9001/channels') {
      res.end(JSON.stringify([{ id: 'ch_9001', type: 0, name: 'releases' }]))
      return
    }
    if (url.pathname === '/dc/api/guilds/9999/channels') {
      res.end(JSON.stringify([{ id: 'ch_9999', type: 0, name: 'secret' }]))
      return
    }
    void body
    res.statusCode = 404
    res.end('{}')
  })

  try {
    // Configure all 4 apps
    await env.http('PUT', '/api/v1/sources/oauth/apps/microsoft', {
      token: client.token,
      body: {
        clientId: 'ms-id',
        clientSecret: 'ms-sec',
        extraConfig: {
          authorizeUrl: `${mock.url}/ms/auth`,
          tokenUrl: `${mock.url}/ms/token`,
          userinfoUrl: `${mock.url}/ms/me`,
          apiBase: `${mock.url}/ms/me`,
        },
      },
    })
    await env.http('PUT', '/api/v1/sources/oauth/apps/feishu', {
      token: client.token,
      body: {
        clientId: 'fs-id',
        clientSecret: 'fs-sec',
        extraConfig: {
          authorizeUrl: `${mock.url}/fs/auth`,
          tokenUrl: `${mock.url}/fs/token`,
          userinfoUrl: `${mock.url}/fs/userinfo`,
          apiBase: `${mock.url}/fs`,
        },
      },
    })
    await env.http('PUT', '/api/v1/sources/oauth/apps/slack', {
      token: client.token,
      body: {
        clientId: 'sl-id',
        clientSecret: 'sl-sec',
        extraConfig: {
          authorizeUrl: `${mock.url}/sl/auth`,
          tokenUrl: `${mock.url}/sl/oauth.v2.access`,
          apiBase: `${mock.url}/sl`,
        },
      },
    })
    await env.http('PUT', '/api/v1/sources/oauth/apps/discord', {
      token: client.token,
      body: {
        clientId: 'dc-id',
        clientSecret: 'dc-sec',
        botToken: 'dc-bot-token-shared',
        extraConfig: {
          authorizeUrl: `${mock.url}/dc/auth`,
          tokenUrl: `${mock.url}/dc/token`,
          apiBase: `${mock.url}/dc/api`,
        },
      },
    })

    // Helper to complete popup flow
    const completePopup = async (provider: string, extraQuery = '') => {
      const s = await env.http('POST', `/api/v1/sources/oauth/${provider}/start`, { token: client.token, body: {} })
      assert.equal(s.status, 200)
      const st = new URL(s.body.authorizeUrl).searchParams.get('state')!
      const cb = await fetch(
        `${env.base}/api/v1/sources/oauth/${provider}/callback?code=ok_code&state=${encodeURIComponent(st)}${extraQuery}`,
      )
      assert.equal(cb.status, 200)
      const p = await env.http('GET', `/api/v1/sources/oauth/sessions/${s.body.sessionId}`, { token: client.token })
      assert.equal(p.body.status, 'completed')
      return p.body
    }

    // Outlook popup + real sync (also verifies Inbox is prioritized first and mode:'all' picks Inbox automatically!)
    const ms = await completePopup('microsoft')
    assert.equal(ms.accountLabel, 'ceo@contoso.com')
    assert.equal(ms.subjects[0].id, 'outlook:folder:fld_inbox')
    const msCreated = await env.http('POST', '/api/v1/sources', {
      token: client.token,
      body: {
        kind: 'outlook',
        name: 'Outlook · CEO',
        retentionDays: 30,
        staleAfterMinutes: 60,
        cloudAnalysis: true,
        connectionMode: 'cloud',
        placement: 'cloud',
        provider: 'outlook_oauth',
        connectorConfig: {},
        connectorSecret: { oauthClaimToken: ms.claimToken },
        monitoring: { mode: 'all', targets: [] },
      },
    })
    assert.equal(msCreated.status, 201)
    const msSync = await env.http('POST', `/api/v1/sources/${msCreated.body.source.id}/sync`, { token: client.token })
    assert.equal(msSync.status, 200)
    assert.equal(msSync.body.accepted, 1)

    // Feishu popup
    const fsOut = await completePopup('feishu')
    assert.ok(fsOut.subjects.some((s: any) => s.id === 'feishu:chat:oc_1'))

    // Slack popup
    const slOut = await completePopup('slack')
    assert.ok(slOut.subjects.some((s: any) => s.id === 'slack:channel:C1'))

    // Discord popup (guild_id=9001 filters out unrelated guild 9999!)
    const dcOut = await completePopup('discord', '&guild_id=9001')
    assert.ok(dcOut.subjects.some((s: any) => s.id === 'discord:channel:ch_9001'))
    assert.ok(!dcOut.subjects.some((s: any) => s.id === 'discord:channel:ch_9999'))
  } finally {
    await mock.close()
    await env.close()
  }
})
