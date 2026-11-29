import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { parseMcpPaste } from '../src/mcp/paste.ts'

describe('parseMcpPaste', () => {
  test('parses bare http(s) URLs and infers streamable-http vs sse', () => {
    const httpRes = parseMcpPaste('https://api.githubcopilot.com/mcp/')
    assert.equal(httpRes.servers.length, 1)
    assert.equal(httpRes.servers[0]?.transport, 'streamable-http')
    assert.equal(httpRes.servers[0]?.url, 'https://api.githubcopilot.com/mcp/')

    const sseRes = parseMcpPaste('https://mcp.example.com/v1/sse')
    assert.equal(sseRes.servers[0]?.transport, 'sse')

    const smithery = parseMcpPaste('https://server.smithery.ai/@owner/mcp')
    assert.equal(smithery.servers[0]?.transport, 'streamable-http')
    assert.equal(smithery.servers[0]?.url, 'https://server.smithery.ai/@owner/mcp')

    assert.throws(() => parseMcpPaste('https://user:pass@example.com/mcp'), /E_VALIDATION|invalid/)
    assert.throws(() => parseMcpPaste('ftp://example.com/mcp'), /E_VALIDATION|invalid/)
  })

  test('parses shell command lines with leading env, quoting, and Windows paths', () => {
    const posix = parseMcpPaste(
      `API_KEY=tok123 NODE_ENV='prod' npx -y @modelcontextprotocol/server-filesystem /tmp/dir`,
    )
    assert.equal(posix.servers.length, 1)
    const s = posix.servers[0]!
    assert.equal(s.transport, 'stdio')
    assert.equal(s.command, 'npx')
    assert.deepEqual(s.args, ['-y', '@modelcontextprotocol/server-filesystem', '/tmp/dir'])
    assert.deepEqual(s.env, [
      { key: 'API_KEY', value: 'tok123' },
      { key: 'NODE_ENV', value: 'prod' },
    ])

    const win = parseMcpPaste(`"C:\\Program Files\\mcp\\server.exe" --stdio`, { platform: 'win32' })
    assert.equal(win.servers[0]?.transport, 'stdio')
    assert.equal(win.servers[0]?.command, 'C:\\Program Files\\mcp\\server.exe')
    assert.deepEqual(win.servers[0]?.args, ['--stdio'])

    // Windows quoted & unquoted paths after leading KEY=VAL on POSIX platforms
    const winEnvPosix = parseMcpPaste(`TOKEN=abc "C:\\Program Files\\mcp\\server.exe" --stdio`, {
      platform: 'darwin',
    })
    assert.equal(winEnvPosix.servers[0]?.command, 'C:\\Program Files\\mcp\\server.exe')
    assert.deepEqual(winEnvPosix.servers[0]?.args, ['--stdio'])
    assert.deepEqual(winEnvPosix.servers[0]?.env, [{ key: 'TOKEN', value: 'abc' }])

    // Non-Windows tokens still enforce POSIX backslash rules on POSIX platforms
    assert.throws(() => parseMcpPaste(`npx mcp-server "bad\\escape"`, { platform: 'darwin' }))

    // Reject shell metacharacters, unquoted/double-quoted $VAR, and numeric/special shell parameters
    assert.throws(() => parseMcpPaste('npx server && rm -rf /'))
    assert.throws(() => parseMcpPaste('npx server; id'))
    assert.throws(() => parseMcpPaste('TOKEN=$MY_SECRET npx server'))
    for (const param of ['$1', '$0', '$$', '$?', '$!', '$*', '$@', '$-', '$#']) {
      assert.throws(() => parseMcpPaste(`npx mcp-server "${param}"`), `must reject "${param}"`)
      assert.throws(() => parseMcpPaste(`npx mcp-server ${param}`), `must reject ${param}`)
    }
    assert.throws(() => parseMcpPaste(`npx mcp-server "it's $1"`))

    // Single-quoted numeric/special parameters remain literal
    const singleParam = parseMcpPaste(`npx mcp-server 'val$1'`)
    assert.deepEqual(singleParam.servers[0]?.args, ['mcp-server', 'val$1'])

    // Trailing backslash in Windows drive-letter quoted path must not desync expandsVariable
    const winTrailingBackslashEnv = parseMcpPaste(
      `DIR="C:\\Program Files\\mcp\\" "C:\\mcp\\srv.exe" 'val$1'`,
      { platform: 'darwin' },
    )
    assert.deepEqual(winTrailingBackslashEnv.servers[0]?.env, [
      { key: 'DIR', value: 'C:\\Program Files\\mcp\\' },
    ])
    assert.equal(winTrailingBackslashEnv.servers[0]?.command, 'C:\\mcp\\srv.exe')
    assert.deepEqual(winTrailingBackslashEnv.servers[0]?.args, ['val$1'])

    assert.throws(
      () => parseMcpPaste(`"C:\\Program Files\\mcp\\$1"`, { platform: 'darwin' }),
      /shell variable expansion/,
    )
  })

  test('parses JSON / JSONC mcpServers, servers, fragments, single objects, and comments', () => {
    const jsonc = `{
      // Remote + local MCP servers
      "mcpServers": {
        "github": {
          "url": "https://api.githubcopilot.com/mcp/",
          "headers": {
            "Authorization": "Bearer ghp_secret123"
          },
        },
        "legacySse": {
          "type": "sse",
          "url": "https://legacy.example.com/events",
          "headers": {
            "X-API-Key": "k1",
            "X-Org": "acme"
          }
        },
        "localFs": {
          "command": "npx",
          "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
          "env": { "LOG_LEVEL": "info" },
        },
      }, /* trailing comma above */
    }`
    const res = parseMcpPaste(jsonc)
    assert.equal(res.servers.length, 3)

    const [gh, sse, fs] = res.servers
    assert.equal(gh?.slug, 'github')
    assert.equal(gh?.transport, 'streamable-http')
    assert.equal(gh?.authType, 'bearer')
    assert.equal(gh?.bearerToken, 'ghp_secret123')

    assert.equal(sse?.slug, 'legacysse')
    assert.equal(sse?.transport, 'sse')
    assert.equal(sse?.authType, 'headers')
    assert.deepEqual(sse?.headers, [
      { key: 'X-API-Key', value: 'k1' },
      { key: 'X-Org', value: 'acme' },
    ])

    assert.equal(fs?.slug, 'localfs')
    assert.equal(fs?.transport, 'stdio')
    assert.equal(fs?.command, 'npx')
    assert.deepEqual(fs?.env, [{ key: 'LOG_LEVEL', value: 'info' }])

    // Copied `"name": {...}` fragment (including escaped quotes in key)
    const frag = parseMcpPaste(`"my.server": { "httpUrl": "https://mcp.example.com/mcp" }`)
    assert.equal(frag.servers.length, 1)
    assert.equal(frag.servers[0]?.slug, 'my-server')
    assert.equal(frag.servers[0]?.transport, 'streamable-http')

    const escapedKeyFrag = parseMcpPaste(`"my\\"srv": { "url": "https://example.com/mcp" }`)
    assert.equal(escapedKeyFrag.servers.length, 1)
    assert.equal(escapedKeyFrag.servers[0]?.name, 'my"srv')
    assert.equal(escapedKeyFrag.servers[0]?.transport, 'streamable-http')

    // Leading line and block comments before JSONC `{` or `"name": {...}` fragment
    const leadingLineComment = parseMcpPaste(`// comment before root brace\n{\n  "mcpServers": {\n    "github": { "url": "https://api.github.com/mcp" }\n  }\n}`)
    assert.equal(leadingLineComment.servers.length, 1)
    assert.equal(leadingLineComment.servers[0]?.slug, 'github')
    assert.equal(leadingLineComment.servers[0]?.transport, 'streamable-http')

    const leadingBlockComment = parseMcpPaste(`/* block comment */ // line comment\n{\n  "mcpServers": {\n    "linear": { "url": "https://mcp.linear.app/sse" }\n  }\n}`)
    assert.equal(leadingBlockComment.servers.length, 1)
    assert.equal(leadingBlockComment.servers[0]?.slug, 'linear')
    assert.equal(leadingBlockComment.servers[0]?.transport, 'sse')

    const leadingCommentFrag = parseMcpPaste(`/* frag */ "my\\"srv": { "url": "https://example.com/mcp" }`)
    assert.equal(leadingCommentFrag.servers.length, 1)
    assert.equal(leadingCommentFrag.servers[0]?.transport, 'streamable-http')

    // Fragment ending with a trailing `//` comment
    const trailingCommentFrag = parseMcpPaste(
      `"github": { "url": "https://api.github.com/mcp" }, // trailing comment\n`,
    )
    assert.equal(trailingCommentFrag.servers.length, 1)
    assert.equal(trailingCommentFrag.servers[0]?.slug, 'github')
    assert.equal(trailingCommentFrag.servers[0]?.url, 'https://api.github.com/mcp')

    // Bare single-server object
    const bare = parseMcpPaste(`{ "command": "uvx", "args": ["mcp-server-git"] }`)
    assert.equal(bare.servers.length, 1)
    assert.equal(bare.servers[0]?.transport, 'stdio')
    assert.equal(bare.servers[0]?.command, 'uvx')

    // Reject ${VAR} template substitution
    assert.throws(() =>
      parseMcpPaste(`{"mcpServers":{"gh":{"url":"https://x.dev","headers":{"Authorization":"Bearer \${TOK}"}}}}`),
    )
  })

  test('parses claude mcp add (including sse) and claude mcp add-json', () => {
    const sse = parseMcpPaste(
      `$ claude mcp add --transport sse sentry-sse \\\n  https://mcp.sentry.dev/sse -H "Authorization: Bearer snt_123"`,
    )
    assert.equal(sse.servers.length, 1)
    assert.equal(sse.servers[0]?.slug, 'sentry-sse')
    assert.equal(sse.servers[0]?.transport, 'sse')
    assert.equal(sse.servers[0]?.authType, 'bearer')
    assert.equal(sse.servers[0]?.bearerToken, 'snt_123')

    // Header before URL must not swallow the URL or colon-containing server name
    const headerFirst = parseMcpPaste(
      `claude mcp add -s user -H "X-Key: abc" myapi https://api.example.com/mcp`,
    )
    assert.equal(headerFirst.servers[0]?.url, 'https://api.example.com/mcp')
    assert.equal(headerFirst.servers[0]?.authType, 'headers')

    const colonName = parseMcpPaste(`claude mcp add -H "X-Key: 1" my:srv https://example.com/sse`)
    assert.equal(colonName.servers[0]?.name, 'my:srv')
    assert.equal(colonName.servers[0]?.transport, 'sse')
    assert.deepEqual(colonName.servers[0]?.headers, [{ key: 'X-Key', value: '1' }])

    const multiFlagHeaders = parseMcpPaste(
      `claude mcp add -H "A: 1" -H "B: 2" srv https://example.com/mcp`,
    )
    assert.equal(multiFlagHeaders.servers[0]?.name, 'srv')
    assert.deepEqual(multiFlagHeaders.servers[0]?.headers, [
      { key: 'A', value: '1' },
      { key: 'B', value: '2' },
    ])

    const variadicHeaders = parseMcpPaste(
      `claude mcp add -H "A: 1" "B: 2" srv https://example.com/mcp`,
    )
    assert.equal(variadicHeaders.servers[0]?.name, 'srv')
    assert.deepEqual(variadicHeaders.servers[0]?.headers, [
      { key: 'A', value: '1' },
      { key: 'B', value: '2' },
    ])

    // Colon-containing <name> before a subsequent variadic -H flag must not be swallowed
    const colonNameBeforeMultiVariadicH = parseMcpPaste(
      `claude mcp add -H "A: 1" my:srv -H "B: 2" "C: 3" https://example.com/mcp`,
    )
    assert.equal(colonNameBeforeMultiVariadicH.servers[0]?.name, 'my:srv')
    assert.deepEqual(colonNameBeforeMultiVariadicH.servers[0]?.headers, [
      { key: 'A', value: '1' },
      { key: 'B', value: '2' },
      { key: 'C', value: '3' },
    ])

    const multiVariadicHWithColonName = parseMcpPaste(
      `claude mcp add -H "A: 1" "B: 2" -H "C: 3" "D: 4" my:srv https://example.com/mcp`,
    )
    assert.equal(multiVariadicHWithColonName.servers[0]?.name, 'my:srv')
    assert.deepEqual(multiVariadicHWithColonName.servers[0]?.headers, [
      { key: 'A', value: '1' },
      { key: 'B', value: '2' },
      { key: 'C', value: '3' },
      { key: 'D', value: '4' },
    ])

    const noSpaceVariadicHWithColonName = parseMcpPaste(
      `claude mcp add -H "A:1" "B:2" my:srv https://example.com/mcp`,
    )
    assert.equal(noSpaceVariadicHWithColonName.servers[0]?.name, 'my:srv')
    assert.deepEqual(noSpaceVariadicHWithColonName.servers[0]?.headers, [
      { key: 'A', value: '1' },
      { key: 'B', value: '2' },
    ])

    // Missing <name> with multiple variadic -H flags must fail instead of promoting last header
    assert.throws(
      () => parseMcpPaste(`claude mcp add -H "A: 1" "B: 2" -H "C: 3" "D: 4" https://example.com/mcp`),
      /claude mcp add requires <name> and <url\|command>/,
    )

    // Windows quoted path inside claude mcp add on POSIX host
    const claudeWin = parseMcpPaste(
      `claude mcp add winmcp "C:\\Program Files\\mcp\\server.exe" --stdio`,
      { platform: 'darwin' },
    )
    assert.equal(claudeWin.servers[0]?.transport, 'stdio')
    assert.equal(claudeWin.servers[0]?.command, 'C:\\Program Files\\mcp\\server.exe')
    assert.deepEqual(claudeWin.servers[0]?.args, ['--stdio'])

    // Trailing backslash in Windows drive-letter quoted path followed by single-quoted $1
    const claudeWinTrailingBs = parseMcpPaste(
      `claude mcp add winbs "C:\\Program Files\\mcp\\" 'val$1'`,
      { platform: 'darwin' },
    )
    assert.equal(claudeWinTrailingBs.servers[0]?.command, 'C:\\Program Files\\mcp\\')
    assert.deepEqual(claudeWinTrailingBs.servers[0]?.args, ['val$1'])
    assert.throws(
      () => parseMcpPaste(`claude mcp add winbs "C:\\Program Files\\mcp\\$1"`, { platform: 'darwin' }),
      /shell variable expansion/,
    )

    // Stdio with -e env and command flags
    const stdio = parseMcpPaste(
      `claude mcp add -e TOKEN=xyz fs npx -y @modelcontextprotocol/server-filesystem /tmp`,
    )
    assert.equal(stdio.servers[0]?.transport, 'stdio')
    assert.equal(stdio.servers[0]?.command, 'npx')
    assert.deepEqual(stdio.servers[0]?.args, ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'])
    assert.deepEqual(stdio.servers[0]?.env, [{ key: 'TOKEN', value: 'xyz' }])

    // Single-quoted $PAT is literal and allowed; double-quoted $PAT is rejected
    const literalDollar = parseMcpPaste(
      `claude mcp add -H 'Authorization: Bearer $PAT' gh https://x.dev/mcp`,
    )
    assert.equal(literalDollar.servers[0]?.bearerToken, '$PAT')
    assert.throws(() =>
      parseMcpPaste(`claude mcp add -H "Authorization: Bearer $PAT" gh https://x.dev/mcp`),
    )

    // add-json
    const addJson = parseMcpPaste(
      `claude mcp add-json -s local my-json '{"type":"sse","url":"https://x.dev/sse"}'`,
    )
    assert.equal(addJson.servers[0]?.slug, 'my-json')
    assert.equal(addJson.servers[0]?.transport, 'sse')
  })

  test('parses codex mcp add and enforces slug constraints', () => {
    const remote = parseMcpPaste(`codex mcp add linear --url https://mcp.linear.app/mcp`)
    assert.equal(remote.servers[0]?.slug, 'linear')
    assert.equal(remote.servers[0]?.transport, 'streamable-http')
    assert.deepEqual(remote.warnings, [])

    const remoteWithEnv = parseMcpPaste(
      `codex mcp add my-remote --env A=1 --url https://example.com/mcp`,
    )
    assert.equal(remoteWithEnv.servers[0]?.slug, 'my-remote')
    assert.equal(remoteWithEnv.servers[0]?.transport, 'streamable-http')
    assert.ok(remoteWithEnv.warnings.length > 0, 'must warn when --env is passed with --url')

    const stdio = parseMcpPaste(`codex mcp add fs --env ROOT=/tmp -- npx -y mcp-fs`)
    assert.equal(stdio.servers[0]?.transport, 'stdio')
    assert.equal(stdio.servers[0]?.command, 'npx')
    assert.deepEqual(stdio.servers[0]?.args, ['-y', 'mcp-fs'])
    assert.deepEqual(stdio.servers[0]?.env, [{ key: 'ROOT', value: '/tmp' }])

    assert.throws(() => parseMcpPaste(`codex mcp add x --bearer-token-env-var TOK --url https://x.dev`))
    assert.throws(() => parseMcpPaste(`codex mcp add x --url https://x.dev -- npx foo`))

    // Avoids reserved slug 'anywhere' and truncates > 32 chars
    const reserved = parseMcpPaste(`{"mcpServers":{"anywhere":{"url":"https://a.example.com/mcp"}}}`)
    assert.notEqual(reserved.servers[0]?.slug.toLowerCase(), 'anywhere')
    assert.ok((reserved.servers[0]?.slug.length ?? 99) <= 32)

    const longName = 'very-long-mcp-server-name-that-exceeds-thirty-two-characters'
    const truncated = parseMcpPaste(`{"mcpServers":{"${longName}":{"url":"https://b.example.com/mcp"}}}`)
    assert.ok((truncated.servers[0]?.slug.length ?? 99) <= 32)
  })
})
