import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  isSuperAgentEligibleForMcp,
  RESERVED_MCP_SERVER_SLUGS,
  validateMcpServerSlug,
  sha256Hex,
  publicMcpToolName,
  McpUrlSchema,
  normalizeMcpUrlOrigin,
  McpHeaderSecretRowsInputSchema,
  McpEnvSecretRowsInputSchema,
  McpSecretRowInputSchema,
  McpSingleSecretInputSchema,
  McpSecretRowViewSchema,
  McpServerCreateSchema,
  McpServerPatchSchema,
  McpAgentBindingPutSchema,
  StreamMsgSchema,
  METHODS,
  parseRequest,
  parseResult,
} from '../src/index.ts'

describe('isSuperAgentEligibleForMcp', () => {
  test('allows super (chief) and user-created server-bots', () => {
    assert.equal(isSuperAgentEligibleForMcp({ id: 'chief', kind: 'super', name: 'Anywhere' }), true)
    assert.equal(isSuperAgentEligibleForMcp({ id: 'custom-super', kind: ' super ' }), true)
    assert.equal(isSuperAgentEligibleForMcp({ id: 'bot-1', kind: 'server-bot', name: 'Release Bot' }), true)
    assert.equal(isSuperAgentEligibleForMcp({ id: 'bot-2', kind: ' server-bot ', name: 'Researcher' }), true)
  })

  test('rejects built-in workers by id, name (new & legacy), or opts override', () => {
    assert.equal(isSuperAgentEligibleForMcp({ id: 'ag_monitor', kind: 'server-bot', name: 'Monitor' }), false)
    assert.equal(isSuperAgentEligibleForMcp({ id: 'ag_reporter', kind: 'server-bot', name: 'Reporter' }), false)
    assert.equal(isSuperAgentEligibleForMcp({ id: ' ag_monitor ', kind: 'server-bot' }), false)
    assert.equal(isSuperAgentEligibleForMcp({ id: 'bot-9', kind: 'server-bot', name: '信息源Bot' }), false)
    assert.equal(isSuperAgentEligibleForMcp({ id: 'bot-10', kind: 'server-bot', name: ' 简报Bot ' }), false)
    assert.equal(isSuperAgentEligibleForMcp({ id: 'bot-11', kind: 'server-bot', name: '监控员' }), false)
    assert.equal(isSuperAgentEligibleForMcp({ id: 'bot-12', kind: 'server-bot', name: ' 报告员 ' }), false)
    assert.equal(
      isSuperAgentEligibleForMcp(
        { id: 'custom_mon', kind: 'server-bot', name: 'Worker' },
        { monitorId: 'custom_mon', reporterId: 'custom_rep' },
      ),
      false,
    )
    assert.equal(
      isSuperAgentEligibleForMcp(
        { id: 'custom_rep', kind: 'server-bot', name: 'Worker' },
        { monitorId: 'custom_mon', reporterId: 'custom_rep' },
      ),
      false,
    )
  })

  test('rejects non-super/non-server-bot kinds and nullish values', () => {
    assert.equal(isSuperAgentEligibleForMcp(null), false)
    assert.equal(isSuperAgentEligibleForMcp(undefined), false)
    assert.equal(isSuperAgentEligibleForMcp({}), false)
    assert.equal(isSuperAgentEligibleForMcp({ id: 'agent-1', kind: 'cli', name: 'Claude' }), false)
    assert.equal(isSuperAgentEligibleForMcp({ id: 'ext-1', kind: 'external', name: 'Other' }), false)
  })
})

describe('validateMcpServerSlug', () => {
  test('accepts valid slugs and rejects reserved or malformed slugs', () => {
    assert.ok(RESERVED_MCP_SERVER_SLUGS.has('anywhere'))
    assert.deepEqual(validateMcpServerSlug('github'), { ok: true, slug: 'github' })
    assert.deepEqual(validateMcpServerSlug('A1_b-c'), { ok: true, slug: 'A1_b-c' })
    assert.deepEqual(validateMcpServerSlug('a'.repeat(32)), { ok: true, slug: 'a'.repeat(32) })

    const longRes = validateMcpServerSlug('a'.repeat(33))
    assert.equal(longRes.ok, false)
    assert.equal(longRes.ok ? null : longRes.reason, 'invalid_format')

    for (const bad of ['', '-abc', '_abc', 'has space', 'foo.bar', 'a/b']) {
      const r = validateMcpServerSlug(bad)
      assert.equal(r.ok, false, bad)
      assert.equal(r.ok ? null : r.reason, 'invalid_format')
    }

    for (const res of ['anywhere', 'Anywhere', 'ANYWHERE']) {
      const r = validateMcpServerSlug(res)
      assert.equal(r.ok, false, res)
      assert.equal(r.ok ? null : r.reason, 'reserved')
    }
  })
})

describe('sha256Hex & publicMcpToolName', () => {
  test('pure-TS sha256Hex matches node:crypto across edge inputs', () => {
    const vectors = [
      '',
      'abc',
      'a'.repeat(55),
      'a'.repeat(56),
      'a'.repeat(64),
      'a'.repeat(128),
      'srv\0admin.reset',
      '监控员\0报告员😀',
    ]
    for (const v of vectors) {
      assert.equal(sha256Hex(v), createHash('sha256').update(v, 'utf8').digest('hex'), v)
    }
  })

  test('publicMcpToolName matches dsh-mcp-client formula', () => {
    assert.equal(publicMcpToolName('github', 'create_issue'), 'mcp__github__create_issue')

    const dotHash = createHash('sha256').update('srv\0admin.reset').digest('hex').slice(0, 12)
    assert.equal(publicMcpToolName('srv', 'admin.reset'), `mcp__srv__admin_reset_${dotHash}`)
    assert.equal(publicMcpToolName('srv', 'admin_reset'), 'mcp__srv__admin_reset')
    assert.notEqual(publicMcpToolName('srv', 'admin.reset'), publicMcpToolName('srv', 'admin_reset'))

    const longRaw = 'a'.repeat(80)
    const longName = publicMcpToolName('srv', longRaw)
    const longHash = createHash('sha256').update(`srv\0${longRaw}`).digest('hex').slice(0, 12)
    assert.equal(longName.length, 64)
    assert.equal(longName, `${'mcp__srv__' + 'a'.repeat(41)}_${longHash}`)

    // NUL-delimited boundary prevents cross-boundary collisions
    assert.notEqual(publicMcpToolName('a_b', 'c.'), publicMcpToolName('a', 'b_c.'))
  })
})

describe('URL, header, env & secret row validation', () => {
  test('McpUrlSchema allows @ in path and rejects embedded userinfo & bad schemes', () => {
    assert.equal(McpUrlSchema.safeParse('https://server.smithery.ai/@owner/mcp').success, true)
    assert.equal(McpUrlSchema.safeParse('https://example.com/mcp?email=a@b.com').success, true)
    assert.equal(McpUrlSchema.safeParse('http://127.0.0.1:8080/mcp').success, true)
    assert.equal(McpUrlSchema.safeParse('https://user@example.com/mcp').success, false)
    assert.equal(McpUrlSchema.safeParse('https://user:pass@example.com/mcp').success, false)
    assert.equal(McpUrlSchema.safeParse('https://:pass@example.com/mcp').success, false)
    assert.equal(McpUrlSchema.safeParse('https://:@example.com/mcp').success, false)
    assert.equal(McpUrlSchema.safeParse('https://@example.com/mcp').success, false)
    assert.equal(McpUrlSchema.safeParse('http://:@127.0.0.1:8080/mcp').success, false)
    assert.equal(McpUrlSchema.safeParse('ftp://example.com/mcp').success, false)
    assert.equal(McpUrlSchema.safeParse('javascript:alert(1)').success, false)
    assert.equal(McpUrlSchema.safeParse('https://example.com/' + 'a'.repeat(2040)).success, false)
  })

  test('normalizeMcpUrlOrigin lowercases scheme/host and strips default ports', () => {
    assert.equal(normalizeMcpUrlOrigin('HTTPS://MCP.Example.COM:443/v1/sse'), 'https://mcp.example.com')
    assert.equal(normalizeMcpUrlOrigin('HTTP://LocalHost:80/mcp'), 'http://localhost')
    assert.equal(normalizeMcpUrlOrigin('https://mcp.example.com:8443/v1'), 'https://mcp.example.com:8443')
  })

  test('header and env validation reject CR/LF/NUL and duplicates', () => {
    assert.equal(
      McpHeaderSecretRowsInputSchema.safeParse([
        { key: 'X-Api-Key', value: 'secret' },
        { key: 'X-Custom', keep: true },
      ]).success,
      true,
    )
    assert.equal(
      McpHeaderSecretRowsInputSchema.safeParse([
        { key: 'Authorization', value: 'Bearer a' },
        { key: 'authorization', value: 'Bearer b' },
      ]).success,
      false,
    )
    assert.equal(
      McpHeaderSecretRowsInputSchema.safeParse([{ key: 'X-Bad', value: 'a\r\nb' }]).success,
      false,
    )
    assert.equal(
      McpHeaderSecretRowsInputSchema.safeParse([{ key: 'Bad Header', value: 'a' }]).success,
      false,
    )

    assert.equal(
      McpEnvSecretRowsInputSchema.safeParse([{ key: 'GITHUB_TOKEN', value: 'tok' }]).success,
      true,
    )
    assert.equal(
      McpEnvSecretRowsInputSchema.safeParse([
        { key: 'A', value: '1' },
        { key: 'A', keep: true },
      ]).success,
      false,
    )
    assert.equal(
      McpEnvSecretRowsInputSchema.safeParse([{ key: '1BAD', value: 'x' }]).success,
      false,
    )
    assert.equal(
      McpEnvSecretRowsInputSchema.safeParse([{ key: 'GOOD', value: 'a\0b' }]).success,
      false,
    )
  })

  test('secret row XOR and view schemas', () => {
    assert.equal(McpSecretRowInputSchema.safeParse({ key: 'k', value: 'v' }).success, true)
    assert.equal(McpSecretRowInputSchema.safeParse({ key: 'k', keep: true }).success, true)
    assert.equal(McpSecretRowInputSchema.safeParse({ key: 'k', value: 'v', keep: true }).success, false)
    assert.equal(McpSecretRowInputSchema.safeParse({ key: 'k' }).success, false)
    assert.equal(McpSecretRowInputSchema.safeParse({ key: 'k', keep: false }).success, false)

    assert.equal(McpSingleSecretInputSchema.safeParse({ value: 'tok' }).success, true)
    assert.equal(McpSingleSecretInputSchema.safeParse({ keep: true }).success, true)
    assert.equal(McpSingleSecretInputSchema.safeParse({ value: 'tok', keep: true }).success, false)
    assert.equal(McpSingleSecretInputSchema.safeParse({}).success, false)

    assert.equal(McpSecretRowViewSchema.safeParse({ key: 'Authorization', configured: true }).success, true)
  })

  test('server create/patch/binding schemas', () => {
    assert.equal(
      McpServerCreateSchema.safeParse({
        slug: 'github',
        name: 'GitHub',
        transport: 'streamable-http',
        url: 'https://api.githubcopilot.com/mcp/',
        authType: 'bearer',
      }).success,
      true,
    )
    assert.equal(
      McpServerCreateSchema.safeParse({
        slug: 'fs',
        name: 'Filesystem',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'],
      }).success,
      true,
    )
    // missing url for sse
    assert.equal(
      McpServerCreateSchema.safeParse({ slug: 's1', name: 'S1', transport: 'sse' }).success,
      false,
    )
    // missing command for stdio
    assert.equal(
      McpServerCreateSchema.safeParse({ slug: 's1', name: 'S1', transport: 'stdio' }).success,
      false,
    )
    // stdio rejects any authType !== 'none'
    for (const badAuth of ['api_key', 'bearer', 'headers', 'oauth2'] as const) {
      assert.equal(
        McpServerCreateSchema.safeParse({
          slug: 's1',
          name: 'S1',
          transport: 'stdio',
          command: 'npx',
          authType: badAuth,
        }).success,
        false,
      )
    }
    assert.equal(
      McpServerPatchSchema.safeParse({
        version: 1,
        transport: 'stdio',
        command: 'npx',
        authType: 'bearer',
      }).success,
      false,
    )
    // patch requires version >= 1
    assert.equal(McpServerPatchSchema.safeParse({ name: 'New' }).success, false)
    assert.equal(McpServerPatchSchema.safeParse({ version: 0, name: 'New' }).success, false)
    assert.equal(McpServerPatchSchema.safeParse({ version: 1, name: 'New' }).success, true)
    assert.equal(McpAgentBindingPutSchema.safeParse({ enabled: true, allowedTools: ['search'] }).success, true)
  })
})

describe('node.mcp.* methods and mcp_changed stream message', () => {
  test('node.mcp.test and node.mcp.sync validate params and results', () => {
    assert.equal(METHODS['node.mcp.test'].direction, 'hub_to_device')
    assert.equal(METHODS['node.mcp.sync'].direction, 'hub_to_device')

    const reqTest = parseRequest(
      {
        type: 'request',
        id: 'r1',
        method: 'node.mcp.test',
        params: { transport: 'stdio', command: 'npx', args: ['-y', 'srv'] },
      },
      'hub_to_device',
    )
    assert.equal(reqTest.ok, true)

    const resTest = parseResult('node.mcp.test', {
      ok: true,
      latencyMs: 42,
      tools: [{ name: 'ping', publicName: 'mcp__srv__ping' }],
    })
    assert.equal(resTest.ok, true)

    const reqSync = parseRequest(
      {
        type: 'request',
        id: 'r2',
        method: 'node.mcp.sync',
        params: {
          revision: 'rev-1',
          agents: {
            chief: [
              {
                serverId: 'mcp_1',
                slug: 'github',
                name: 'GitHub',
                transport: 'streamable-http',
                url: 'https://mcp.example.com/mcp',
                allowedTools: null,
              },
            ],
          },
        },
      },
      'hub_to_device',
    )
    assert.equal(reqSync.ok, true)
    assert.equal(parseResult('node.mcp.sync', { applied: true, agentCount: 1, revision: 'rev-1' }).ok, true)
  })

  test('StreamMsgSchema accepts mcp_changed', () => {
    const parsed = StreamMsgSchema.safeParse({
      type: 'mcp_changed',
      serverId: 'mcp_1',
      agentId: 'chief',
      action: 'binding_changed',
      at: 1_700_000_000_000,
    })
    assert.equal(parsed.success, true)
  })
})
