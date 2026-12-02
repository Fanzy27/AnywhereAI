import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadBridgeConfig } from '../weflow-bridge.mjs'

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
