import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ConfigError, describeConfig, resolveConfig } from '../src/config.ts'
import { mcpServerConfig } from '../src/hub-client.ts'

test('inert without hub settings; error on half-configured; env and input both work', () => {
  assert.equal(resolveConfig({}, {}), undefined)
  assert.throws(() => resolveConfig({}, { ANYWHERE_HUB_URL: 'http://h' }), ConfigError)
  assert.throws(() => resolveConfig({ hubUrl: 'ftp://h', token: 't' }, {}), ConfigError)
  const c = resolveConfig({}, { ANYWHERE_HUB_URL: 'https://hub.example/', ANYWHERE_AGENT_TOKEN: 'secret-token', DSH_HOME: '/data/dsh/' })
  assert.ok(c !== undefined)
  assert.equal(c.hubUrl, 'https://hub.example')
  assert.equal(c.statePath, '/data/dsh/bot/state.json')
  assert.equal(c.boardMaxChars, 2500)
})

test('describeConfig never contains the token; MCP descriptor carries it only in the header', () => {
  const c = resolveConfig({ hubUrl: 'http://127.0.0.1:9', token: 'secret-token' }, {})!
  assert.ok(!describeConfig(c).includes('secret-token'))
  const mcp = mcpServerConfig(c)
  assert.equal(mcp.url, 'http://127.0.0.1:9/api/v1/mcp')
  assert.equal(mcp.headers.authorization, 'Bearer secret-token')
  assert.equal(mcp.serverName, 'anywhere')
  assert.equal(mcp.failOnStartupError, false)
  assert.ok(!JSON.stringify({ ...mcp, headers: undefined }).includes('secret-token'))
})
