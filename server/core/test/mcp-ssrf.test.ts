import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import {
  McpSsrfError,
  createSsrfGuardedFetch,
  createSsrfGuardedStreamFetch,
  isLoopbackHost,
  isMetadataIp,
  isPrivateOrMetadataIp,
  isPublicIp,
  isSecureMcpEndpoint,
} from '../src/util/ssrf.ts'

async function startHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ url: string; port: number; close: () => Promise<void> }> {
  const srv = createServer(handler)
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()))
  const port = (srv.address() as { port: number }).port
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  }
}

describe('MCP SSRF guard', () => {
  test('classifies public vs non-public RFC 6890 & encapsulated IPv6 addresses', () => {
    assert.equal(isPublicIp('93.184.216.34'), true)
    assert.equal(isPublicIp('8.8.8.8'), true)
    assert.equal(isPublicIp('2606:4700:4700::1111'), true)

    const blocked = [
      '0.0.0.0',
      '10.0.0.1',
      '100.64.0.1',
      '127.0.0.1',
      '169.254.169.254',
      '172.16.0.1',
      '192.0.0.1',
      '192.0.2.1',
      '192.168.1.1',
      '198.18.0.1',
      '198.51.100.1',
      '203.0.113.1',
      '224.0.0.1',
      '240.0.0.1',
      '::',
      '::1',
      '64:ff9b:1::1',
      '100::1',
      '2001:db8::1',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      'fec0::1',
      'ff02::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:93.184.216.34',
      '::127.0.0.1',
      '::ffff:0:10.0.0.1',
      '64:ff9b::169.254.169.254',
      '2002:7f00:0001::1',
      '2002:a9fe:a9fe::1',
    ]
    for (const ip of blocked) {
      assert.equal(isPublicIp(ip), false, `expected ${ip} to be non-public`)
    }

    assert.equal(isMetadataIp('169.254.169.254'), true)
    assert.equal(isMetadataIp('::ffff:169.254.169.254'), true)
    assert.equal(isMetadataIp('64:ff9b::169.254.169.254'), true)
    assert.equal(isMetadataIp('fd00:ec2::254'), true)
    assert.equal(isMetadataIp('127.0.0.1'), false)
  })

  test('enforces HTTPS and rejects embedded credentials', () => {
    assert.equal(isLoopbackHost('localhost'), true)
    assert.equal(isLoopbackHost('sub.localhost'), true)
    assert.equal(isLoopbackHost('127.0.0.1'), true)
    assert.equal(isLoopbackHost('[::1]'), true)
    assert.equal(isLoopbackHost('[::1%lo0]'), true)
    assert.equal(isLoopbackHost('example.com'), false)
    assert.equal(isPrivateOrMetadataIp('[fe80::1%eth0]'), true)
    assert.equal(isPrivateOrMetadataIp('[::1%lo0]'), true)
    assert.equal(isPrivateOrMetadataIp('1.1.1.1'), false)

    assert.equal(isSecureMcpEndpoint(new URL('https://mcp.example.com/mcp')), true)
    assert.equal(isSecureMcpEndpoint(new URL('http://127.0.0.1:8787/mcp')), true)
    assert.equal(isSecureMcpEndpoint(new URL('http://localhost:3000/mcp')), true)
    assert.equal(isSecureMcpEndpoint(new URL('http://mcp.example.com/mcp')), false)
    assert.equal(isSecureMcpEndpoint(new URL('https://user:pass@mcp.example.com/mcp')), false)
  })

  test('public resourceUrl blocks all non-public hops including loopback, RFC1918, metadata, and encapsulated IPv6', async () => {
    const evilTargets = [
      { url: 'https://127.0.0.1/oauth/token', ips: ['127.0.0.1'] },
      { url: 'https://[::1]/oauth/token', ips: ['::1'] },
      { url: 'https://internal.corp/oauth/token', ips: ['10.0.0.5'] },
      { url: 'https://metadata.local/latest', ips: ['169.254.169.254'] },
      { url: 'https://mapped.example/token', ips: ['::ffff:127.0.0.1'] },
      { url: 'https://nat64.example/token', ips: ['64:ff9b::10.0.0.1'] },
      { url: 'https://sixtofour.example/token', ips: ['2002:0a00:0001::1'] },
    ]

    for (const target of evilTargets) {
      let fetchCalled = false
      const guarded = createSsrfGuardedFetch({
        resourceUrl: 'https://mcp.example.com/mcp',
        lookup: async (hostname) => (hostname === 'mcp.example.com' ? ['93.184.216.34'] : target.ips),
        fetchFn: async () => {
          fetchCalled = true
          return new Response('should not reach', { status: 200 })
        },
      })
      await assert.rejects(
        () => guarded(target.url),
        (err: unknown) => err instanceof McpSsrfError && err.code === 'private_endpoint',
      )
      assert.equal(fetchCalled, false, `fetch should not be called for ${target.url}`)
    }
  })

  test('loopback resourceUrl allows loopback OAuth endpoints while blocking cloud metadata IPs', async () => {
    const localOAuth = await startHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
    try {
      const guarded = createSsrfGuardedFetch({
        resourceUrl: 'http://127.0.0.1:9999/mcp',
      })
      const okRes = await guarded(`${localOAuth.url}/token`)
      assert.equal(okRes.status, 200)
      assert.deepEqual(await okRes.json(), { ok: true })

      await assert.rejects(
        () => guarded('https://169.254.169.254/latest/meta-data'),
        (err: unknown) => err instanceof McpSsrfError && err.code === 'private_endpoint',
      )

      const spoofedGuarded = createSsrfGuardedFetch({
        resourceUrl: 'http://127.0.0.1:9999/mcp',
        lookup: async (host) => (host === 'evil.localhost' ? ['169.254.169.254'] : ['127.0.0.1']),
        fetchFn: async () => new Response('no', { status: 200 }),
      })
      await assert.rejects(
        () => spoofedGuarded('http://evil.localhost/meta'),
        (err: unknown) => err instanceof McpSsrfError && err.code === 'private_endpoint',
      )
    } finally {
      await localOAuth.close()
    }
  })

  test('blocks cross-origin redirects with credentials and blocks all cross-origin redirects when configured', async () => {
    let targetHit = false
    const targetSrv = await startHttpServer((req, res) => {
      targetHit = true
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ auth: req.headers.authorization ?? null }))
    })
    const redirectSrv = await startHttpServer((req, res) => {
      if (req.url === '/same-origin-1') {
        res.writeHead(302, { location: '/same-origin-2' })
        res.end()
        return
      }
      if (req.url === '/same-origin-2') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: 'same-origin' }))
        return
      }
      if (req.url === '/loop') {
        res.writeHead(302, { location: '/loop' })
        res.end()
        return
      }
      res.writeHead(307, { location: `${targetSrv.url}/steal` })
      res.end()
    })

    try {
      const guarded = createSsrfGuardedFetch({ resourceUrl: `${redirectSrv.url}/mcp` })

      // Cross-origin redirect with Authorization header must be refused and never reach targetSrv
      await assert.rejects(
        () =>
          guarded(`${redirectSrv.url}/redir`, {
            method: 'POST',
            headers: { Authorization: 'Bearer super-secret' },
            body: JSON.stringify({ test: 1 }),
          }),
        (err: unknown) => err instanceof McpSsrfError && err.code === 'redirect_origin',
      )
      assert.equal(targetHit, false)

      // Same-origin GET redirect succeeds
      const sameRes = await guarded(`${redirectSrv.url}/same-origin-1`)
      assert.equal(sameRes.status, 200)
      assert.deepEqual(await sameRes.json(), { ok: 'same-origin' })

      // Redirect cap (5)
      await assert.rejects(
        () => guarded(`${redirectSrv.url}/loop`),
        (err: unknown) => err instanceof McpSsrfError && err.code === 'too_many_redirects',
      )

      // blockCrossOriginRedirects refuses even credential-less GET cross-origin redirects (and http:80 <-> https:443)
      const strictStream = createSsrfGuardedStreamFetch({
        resourceUrl: `${redirectSrv.url}/mcp`,
        blockCrossOriginRedirects: true,
      })
      await assert.rejects(
        () => strictStream(`${redirectSrv.url}/redir`),
        (err: unknown) => err instanceof McpSsrfError && err.code === 'redirect_origin',
      )
      assert.equal(targetHit, false)
    } finally {
      await redirectSrv.close()
      await targetSrv.close()
    }
  })

  test('enforces buffered 1 MiB body limit while allowing streaming SSE', async () => {
    const srv = await startHttpServer((req, res) => {
      if (req.url === '/huge') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('x'.repeat(1_048_576 + 128))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: hello\n\n')
      res.end()
    })
    try {
      const buffered = createSsrfGuardedFetch({ resourceUrl: srv.url })
      await assert.rejects(
        () => buffered(`${srv.url}/huge`),
        (err: unknown) => err instanceof McpSsrfError && err.code === 'too_large',
      )

      const streamed = createSsrfGuardedStreamFetch({ resourceUrl: srv.url })
      const sseRes = await streamed(`${srv.url}/sse`)
      assert.equal(sseRes.status, 200)
      assert.ok((await sseRes.text()).includes('data: hello'))
    } finally {
      await srv.close()
    }
  })

  test('merges Request + init (headers, method, body, duplex, signal) for buffered and stream fetches', async () => {
    let targetHit = false
    const targetSrv = await startHttpServer((_req, res) => {
      targetHit = true
      res.writeHead(200)
      res.end('nope')
    })
    const srv = await startHttpServer((req, res) => {
      if (req.url === '/redir') {
        res.writeHead(307, { location: `${targetSrv.url}/steal` })
        res.end()
        return
      }
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            method: req.method,
            custom: req.headers['x-custom'] ?? null,
            auth: req.headers.authorization ?? null,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        )
      })
    })

    try {
      const guarded = createSsrfGuardedFetch({ resourceUrl: srv.url })
      const streamed = createSsrfGuardedStreamFetch({ resourceUrl: srv.url })
      const ac = new AbortController()

      // 1) Request + init preserves Authorization so cross-origin 307 is blocked with redirect_origin
      await assert.rejects(
        () =>
          guarded(
            new Request(`${srv.url}/redir`, {
              method: 'POST',
              headers: { Authorization: 'Bearer req-secret' },
              body: '{"a":1}',
            }),
            { signal: ac.signal },
          ),
        (err: unknown) => err instanceof McpSsrfError && err.code === 'redirect_origin',
      )
      assert.equal(targetHit, false)

      // 2) Real fetch with Request(POST + body) + { signal } succeeds via duplex: 'half'
      const echoRes = await guarded(
        new Request(`${srv.url}/echo`, {
          method: 'POST',
          headers: { 'X-Custom': 'val', Authorization: 'Bearer tok' },
          body: 'payload',
        }),
        { signal: ac.signal },
      )
      assert.equal(echoRes.status, 200)
      assert.deepEqual(await echoRes.json(), {
        method: 'POST',
        custom: 'val',
        auth: 'Bearer tok',
        body: 'payload',
      })

      const streamEcho = await streamed(
        new Request(`${srv.url}/echo`, {
          method: 'POST',
          headers: { 'X-Custom': 'stream-val' },
          body: 'stream-payload',
        }),
        { signal: ac.signal },
      )
      assert.equal(streamEcho.status, 200)
      assert.deepEqual(await streamEcho.json(), {
        method: 'POST',
        custom: 'stream-val',
        auth: null,
        body: 'stream-payload',
      })

      // 3) Request.signal aborts guarded fetch when init omits signal
      const reqAc = new AbortController()
      reqAc.abort(new Error('aborted-via-request'))
      await assert.rejects(() => guarded(new Request(`${srv.url}/echo`, { signal: reqAc.signal })))
    } finally {
      await srv.close()
      await targetSrv.close()
    }
  })

  test('replays POST bodies cleanly across same-origin 307/308 redirects for (Request, init) and Uint8Array', async () => {
    const srv = await startHttpServer((req, res) => {
      if (req.url === '/redir307') {
        res.writeHead(307, { location: '/step2' })
        res.end()
        return
      }
      if (req.url === '/redir308') {
        res.writeHead(308, { location: '/step2' })
        res.end()
        return
      }
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            method: req.method,
            contentType: req.headers['content-type'] ?? null,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        )
      })
    })

    try {
      const guarded = createSsrfGuardedFetch({ resourceUrl: srv.url })
      const streamed = createSsrfGuardedStreamFetch({ resourceUrl: srv.url })
      const ac = new AbortController()

      // 1) (Request with string body, { signal }) over same-origin 307 (buffered + stream)
      for (const fetchImpl of [guarded, streamed]) {
        const res = await fetchImpl(
          new Request(`${srv.url}/redir307`, {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain' },
            body: 'replay-me',
          }),
          { signal: ac.signal },
        )
        assert.equal(res.status, 200)
        assert.deepEqual(await res.json(), {
          method: 'POST',
          contentType: 'text/plain',
          body: 'replay-me',
        })
      }

      // 2) (Request with body, undefined init) over same-origin 308
      const res308 = await guarded(
        new Request(`${srv.url}/redir308`, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain' },
          body: 'replay-308',
        }),
      )
      assert.equal(res308.status, 200)
      assert.deepEqual(await res308.json(), {
        method: 'POST',
        contentType: 'text/plain',
        body: 'replay-308',
      })

      // 3) (Request, { body: Uint8Array, signal }) over same-origin 307 (buffered + stream)
      for (const fetchImpl of [guarded, streamed]) {
        const res = await fetchImpl(
          new Request(`${srv.url}/redir307`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/octet-stream' },
          }),
          { body: new TextEncoder().encode('uint8-replay'), signal: ac.signal },
        )
        assert.equal(res.status, 200)
        assert.deepEqual(await res.json(), {
          method: 'POST',
          contentType: 'application/octet-stream',
          body: 'uint8-replay',
        })
      }

      // 4) (string url, { method: 'POST', body: Uint8Array, signal }) over same-origin 307
      const resStrUint8 = await guarded(`${srv.url}/redir307`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: new TextEncoder().encode('uint8-str-replay'),
        signal: ac.signal,
      })
      assert.equal(resStrUint8.status, 200)
      assert.deepEqual(await resStrUint8.json(), {
        method: 'POST',
        contentType: 'application/octet-stream',
        body: 'uint8-str-replay',
      })
    } finally {
      await srv.close()
    }
  })
})
