import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { McpServerCreateSchema } from '@anywhereai/protocol'
import { parseMcpPaste } from '../src/mcp/paste.ts'

describe('QA parseMcpPaste adversarial & multi-format edge cases', () => {
  test('parses Codex config.toml [mcp_servers.<name>] stdio and remote snippets cleanly', () => {
    const toml = `
# Codex MCP servers config
[mcp_servers.context7]
command = "npx"
args = ["-y", "@upstash/context7-mcp"]
cwd = "/tmp/work"
env = { LOG_LEVEL = "debug", API_KEY = "ctx_secret_1" }

[mcp_servers."my.linear"]
url = "https://mcp.linear.app/sse"
enabled = false

[mcp_servers."my.linear".http_headers]
Authorization = "Bearer lin_secret_2"

[mcp_servers.docs]
url = "https://docs.example.com/mcp"
http_headers = { "X-API-Key" = "dk_1", "X-Org" = "acme" }

[mcp_servers.local_py]
command = "uvx"
args = ["mcp-server-git"]

[mcp_servers.local_py.env]
PY_ENV = "prod"
`
    const res = parseMcpPaste(toml)
    assert.equal(res.servers.length, 4, JSON.stringify(res))

    const ctx7 = res.servers.find((s) => s.slug === 'context7')!
    assert.ok(ctx7)
    assert.equal(ctx7.transport, 'stdio')
    assert.equal(ctx7.command, 'npx')
    assert.deepEqual(ctx7.args, ['-y', '@upstash/context7-mcp'])
    assert.equal(ctx7.cwd, '/tmp/work')
    assert.deepEqual(ctx7.env, [
      { key: 'LOG_LEVEL', value: 'debug' },
      { key: 'API_KEY', value: 'ctx_secret_1' },
    ])

    const linear = res.servers.find((s) => s.slug === 'my-linear')!
    assert.ok(linear)
    assert.equal(linear.transport, 'sse')
    assert.equal(linear.url, 'https://mcp.linear.app/sse')
    assert.equal(linear.authType, 'bearer')
    assert.equal(linear.bearerToken, 'lin_secret_2')
    assert.equal(linear.disabled, true)

    const docs = res.servers.find((s) => s.slug === 'docs')!
    assert.ok(docs)
    assert.equal(docs.transport, 'streamable-http')
    assert.equal(docs.authType, 'headers')
    assert.deepEqual(docs.headers, [
      { key: 'X-API-Key', value: 'dk_1' },
      { key: 'X-Org', value: 'acme' },
    ])

    const localPy = res.servers.find((s) => s.slug === 'local_py')!
    assert.ok(localPy)
    assert.equal(localPy.transport, 'stdio')
    assert.equal(localPy.command, 'uvx')
    assert.deepEqual(localPy.env, [{ key: 'PY_ENV', value: 'prod' }])
  })

  test('rejects malformed Codex TOML and unsupported bearer_token_env_var instead of misparsing as shell commands', () => {
    assert.throws(
      () =>
        parseMcpPaste(`[mcp_servers.bad]\nurl = "https://mcp.example.com/mcp"\nbearer_token_env_var = "MY_TOKEN"`),
      /E_VALIDATION|bearer_token_env_var|unsupported/,
    )

    assert.throws(
      () => parseMcpPaste(`[mcp_servers.broken]\ncommand = ["unterminated`),
      /E_VALIDATION|invalid|TOML/,
    )

    assert.throws(
      () => parseMcpPaste(`[mcp_servers.empty_table]\n`),
      /E_VALIDATION|no valid MCP servers/,
    )

    // Deeply nested TOML arrays/inline tables must throw ProtocolError('E_VALIDATION'), never RangeError stack overflow
    const deepNestedArrays = `[mcp_servers.deep]\ncommand = "npx"\nargs = ${'['.repeat(100)}${']'.repeat(100)}`
    assert.throws(
      () => parseMcpPaste(deepNestedArrays),
      (err: unknown) => err instanceof Error && (err as { code?: string }).code === 'E_VALIDATION',
    )
    const deepNestedTables = `[mcp_servers.deep]\ncommand = "npx"\nenv = ${'{ a = '.repeat(40)}"1"${' }'.repeat(40)}`
    assert.throws(
      () => parseMcpPaste(deepNestedTables),
      (err: unknown) => err instanceof Error && (err as { code?: string }).code === 'E_VALIDATION',
    )

    // Forbidden prototype keys must be rejected cleanly in server names, inline tables, and subtables
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      assert.throws(
        () => parseMcpPaste(`[mcp_servers.${key}]\ncommand = "npx"`),
        (err: unknown) => err instanceof Error && (err as { code?: string }).code === 'E_VALIDATION',
      )
      assert.throws(
        () => parseMcpPaste(`[mcp_servers.safe]\ncommand = "npx"\nenv = { ${key} = "x" }`),
        (err: unknown) => err instanceof Error && (err as { code?: string }).code === 'E_VALIDATION',
      )
      assert.throws(
        () => parseMcpPaste(`[mcp_servers.safe]\ncommand = "npx"\n[mcp_servers.safe.env]\n${key} = "x"`),
        (err: unknown) => err instanceof Error && (err as { code?: string }).code === 'E_VALIDATION',
      )
    }
  })

  test('rejects whitespace-only Bearer header value instead of producing empty bearerToken', () => {
    // JSON with "Authorization": "Bearer   "
    assert.throws(
      () =>
        parseMcpPaste(
          JSON.stringify({
            mcpServers: {
              badAuth: {
                url: 'https://api.example.com/mcp',
                headers: { Authorization: 'Bearer   ' },
              },
            },
          }),
        ),
      /E_VALIDATION|no valid|invalid|empty/,
    )

    // CLI with -H "Authorization: Bearer   " (note splitHeaderLine trims value to "Bearer" -> falls through to headers,
    // while JSON preserves trailing spaces)
    const cli = parseMcpPaste(`claude mcp add -H "Authorization: Bearer   " srv https://api.example.com/mcp`)
    assert.notEqual(cli.servers[0]?.bearerToken, '')
  })

  test('deduplicates repeated env keys (last wins) so candidates always pass McpServerCreateSchema', () => {
    const inputs = [
      `FOO=old FOO=new BAR=1 npx mcp-server`,
      `claude mcp add -e FOO=old -e FOO=new srv npx mcp-server`,
      `codex mcp add srv --env FOO=old --env FOO=new -- npx mcp-server`,
    ]
    for (const input of inputs) {
      const parsed = parseMcpPaste(input)
      assert.equal(parsed.servers.length, 1)
      const s = parsed.servers[0]!
      const fooEntries = (s.env ?? []).filter((e) => e.key === 'FOO')
      assert.equal(fooEntries.length, 1, `duplicate env key FOO must be deduplicated for: ${input}`)
      assert.equal(fooEntries[0]!.value, 'new')

      // Must validate cleanly against McpServerCreateSchema (which rejects duplicate env keys!)
      const createPayload = {
        slug: s.slug,
        name: s.name,
        transport: s.transport,
        command: s.command,
        args: s.args,
        authType: s.authType,
        credentials: {
          env: (s.env ?? []).map((e) => ({ key: e.key, value: e.value })),
        },
      }
      const check = McpServerCreateSchema.safeParse(createPayload)
      assert.equal(check.success, true, `candidate from "${input}" must pass McpServerCreateSchema: ${JSON.stringify(check)}`)
    }
  })

  test('handles whitespace-only opts.name, malformed cwd, duplicate names, and takenSlugs cleanly', () => {
    // Whitespace-only opts.name must not overwrite derived name with empty string
    const blankName = parseMcpPaste('https://api.example.com/mcp', { name: '   ' })
    assert.equal(blankName.servers.length, 1)
    assert.ok(blankName.servers[0]!.name.length > 0)

    // Malformed cwd (non-string or NUL byte) in JSON entry must skip entry with warning, not silently drop cwd
    const badCwd = parseMcpPaste(
      JSON.stringify({
        mcpServers: {
          bad: { command: 'npx', args: ['a'], cwd: 12345 },
          good: { command: 'npx', args: ['b'], cwd: '/tmp' },
        },
      }),
    )
    assert.equal(badCwd.servers.length, 1)
    assert.equal(badCwd.servers[0]?.slug, 'good')
    assert.ok(badCwd.warnings.some((w) => w.includes('bad') && w.includes('cwd')))

    // Duplicate names across lines deduplicate (last wins), while distinct names colliding on slug allocate unique slugs
    const taken = new Set(['github', 'github-2'])
    const colliding = parseMcpPaste(
      JSON.stringify({
        mcpServers: {
          GitHub: { url: 'https://a.example.com/mcp' },
          github: { url: 'https://b.example.com/mcp' },
        },
      }),
      { takenSlugs: taken },
    )
    assert.equal(colliding.servers.length, 2)
    assert.deepEqual(
      colliding.servers.map((s) => s.slug),
      ['github-3', 'github-4'],
    )

    // Empty or whitespace-only command in claude/codex CLI rejected cleanly
    assert.throws(() => parseMcpPaste(`claude mcp add myname "   "`), /E_VALIDATION|command/)
    assert.throws(() => parseMcpPaste(`codex mcp add myname -- "   "`), /E_VALIDATION|command/)
  })
})
