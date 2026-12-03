import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadBridgeConfig, runWeFlowSyncCycle } from '../weflow-bridge.mjs'

test('weflow-bridge loadBridgeConfig reads downloaded anywhereai-source.json via AA_SOURCE_CONFIG_FILE and --config', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-weflow-cfg-'))
  try {
    const cfgFile = join(dir, 'anywhereai-source.json')
    writeFileSync(
      cfgFile,
      JSON.stringify({
        protocolVersion: '1',
        hubUrl: 'https://hub.example.invalid/',
        sourceId: 'src_demo',
        token: 'aai_test_token_12345',
        format: 'chatlab',
      }),
    )

    const fromEnvFile = loadBridgeConfig([], { AA_SOURCE_CONFIG_FILE: cfgFile, WEFLOW_API_TOKEN: 'wf_api_tok' })
    assert.equal(fromEnvFile.baseUrl, 'https://hub.example.invalid')
    assert.equal(fromEnvFile.sourceToken, 'aai_test_token_12345')
    assert.equal(fromEnvFile.weflowUrl, 'http://127.0.0.1:5031')
    assert.equal(fromEnvFile.weflowToken, 'wf_api_tok')

    // CLI --config & env overrides (AA_HUB_URL / AA_BASE_URL / WEFLOW_TOKEN)
    const fromCli = loadBridgeConfig(
      ['--config', cfgFile, '--once', '--weflow-url', 'http://localhost:5031', '--interval', '15'],
      { AA_HUB_URL: 'http://127.0.0.1:8787', WEFLOW_TOKEN: 'wf_legacy_tok' },
    )
    assert.equal(fromCli.baseUrl, 'http://127.0.0.1:8787')
    assert.equal(fromCli.sourceToken, 'aai_test_token_12345')
    assert.equal(fromCli.weflowUrl, 'http://localhost:5031')
    assert.equal(fromCli.weflowToken, 'wf_legacy_tok')
    assert.equal(fromCli.once, true)
    assert.equal(fromCli.intervalSec, 15)

    // Backwards-compatible AA_BASE_URL without config file
    const legacyEnv = loadBridgeConfig([], { AA_BASE_URL: 'https://hub.example.invalid', AA_SOURCE_TOKEN: 'aai_env_tok' })
    assert.equal(legacyEnv.baseUrl, 'https://hub.example.invalid')
    assert.equal(legacyEnv.sourceToken, 'aai_env_tok')

    // Security checks: reject plain HTTP off-loopback, credentials in URL, non-loopback WeFlow, bad protocolVersion
    assert.throws(() => loadBridgeConfig([], { AA_HUB_URL: 'http://evil.example.invalid', AA_SOURCE_TOKEN: 'aai_1' }), /E_HTTPS_REQUIRED/)
    assert.throws(() => loadBridgeConfig([], { AA_HUB_URL: 'https://user:pass@hub.example.invalid', AA_SOURCE_TOKEN: 'aai_1' }), /E_HTTPS_REQUIRED/)
    assert.throws(() => loadBridgeConfig(['--weflow-url', 'http://10.0.0.5:5031'], { AA_SOURCE_CONFIG_FILE: cfgFile }), /loopback/)

    const badVer = join(dir, 'bad-ver.json')
    writeFileSync(badVer, JSON.stringify({ protocolVersion: '99', hubUrl: 'https://hub.example.invalid', token: 'aai_1' }))
    assert.throws(() => loadBridgeConfig([], { AA_SOURCE_CONFIG_FILE: badVer }), /E_PROTOCOL_UNSUPPORTED/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('weflow-bridge runWeFlowSyncCycle ignores placeholder serverId "0", preserves quote.content, and detects sessionType="group"', async () => {
  const pushedBatches = []
  const discoveredCatalogs = []
  const fakeFetch = async (url, opts = {}) => {
    const u = String(url)
    if (u.endsWith('/api/v1/ingest/config')) {
      return new Response(JSON.stringify({ paused: false, monitoring: { mode: 'all', targets: [] } }), { status: 200 })
    }
    if (u.endsWith('/api/v1/sessions?limit=500')) {
      return new Response(JSON.stringify({
        sessions: [{ talker: 'room_1', displayName: 'Release Sync', sessionType: 'group' }],
      }), { status: 200 })
    }
    if (u.endsWith('/api/v1/ingest/catalog')) {
      discoveredCatalogs.push(JSON.parse(opts.body))
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }
    if (u.includes('/api/v1/messages?')) {
      return new Response(JSON.stringify({
        messages: [
          {
            serverId: '0',
            createTime: 1764150010,
            isSend: false,
            senderName: 'Alice',
            quote: { content: 'Original question' },
            parsedContent: 'First reply with serverId 0',
          },
          {
            serverId: '0',
            createTime: 1764150012,
            isSend: false,
            senderName: 'Alice',
            parsedContent: 'Second reply with serverId 0',
          },
        ],
        hasMore: false,
      }), { status: 200 })
    }
    if (u.endsWith('/api/v1/ingest/events')) {
      const body = JSON.parse(opts.body)
      pushedBatches.push(body.events)
      return new Response(JSON.stringify({ accepted: body.events.length }), { status: 200 })
    }
    if (u.endsWith('/api/v1/ingest/heartbeat')) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }
    return new Response('not found', { status: 404 })
  }

  const cursors = {}
  const res = await runWeFlowSyncCycle({
    baseUrl: 'https://hub.example.invalid',
    sourceToken: 'aai_tok',
    weflowUrl: 'http://127.0.0.1:5031',
    weflowToken: 'wf_tok',
    cursors,
    fetchFn: fakeFetch,
  })
  assert.equal(res.discovered, 1)
  assert.equal(res.accepted, 2)
  assert.equal(discoveredCatalogs[0].subjects[0].id, 'wechat:group:room_1')
  assert.equal(pushedBatches[0].length, 2)
  assert.ok(pushedBatches[0][0].externalId.includes(':h_'))
  assert.notEqual(pushedBatches[0][0].externalId, pushedBatches[0][1].externalId)
  assert.ok(pushedBatches[0][0].text.startsWith('> Original question\n'))
  assert.equal(cursors['wechat:group:room_1'], '1764150012')
})
