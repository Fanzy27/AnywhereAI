import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { makeEnv, stopShared, ADMIN } from './helpers.ts'
import { createUpdateManifestProxy, isSafeManifestUrl } from '../src/http/updateManifest.ts'

after(async () => { await stopShared() })

describe('server version visibility & update manifest proxy', () => {
  test('createUpdateManifestProxy caches responses, supports refresh, falls back to mirrors and stale cache', async () => {
    assert.equal(isSafeManifestUrl('https://github.com/Fanzy27/AnywhereAI/releases/latest/download/update-manifest.json'), true)
    assert.equal(isSafeManifestUrl('http://github.com/evil'), false)
    assert.equal(isSafeManifestUrl('https://user:pass@github.com/evil'), false)
    assert.equal(isSafeManifestUrl('http://127.0.0.1:9999/update-manifest.json', false), false)
    assert.equal(isSafeManifestUrl('http://127.0.0.1:9999/update-manifest.json', true), true)

    let calls = 0
    let failAll = false
    const seenUrls: string[] = []
    let now = 1_000_000

    const proxy = createUpdateManifestProxy({
      env: { AA_GITHUB_REPO: 'Fanzy27/AnywhereAI' },
      cacheTtlMs: 60_000,
      nowFn: () => now,
      fetchImpl: (async (url: string | URL) => {
        const s = String(url)
        seenUrls.push(s)
        calls += 1
        if (failAll) throw new Error('network down')
        // Direct github.com fails -> mirror ghfast.top succeeds!
        if (s.startsWith('https://github.com/')) {
          return new Response('{}', { status: 503 })
        }
        return new Response(
          JSON.stringify({
            schemaVersion: 1,
            version: '0.1.3',
            tag: 'v0.1.3',
            platforms: { android: { filename: 'AnywhereAI-android.apk', url: 'https://github.com/a/b.apk', sha256: 'a'.repeat(64) } },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }) as typeof fetch,
    })

    const r1 = await proxy.getManifest()
    assert.equal(r1.cached, false)
    assert.equal(r1.manifest['version'], '0.1.3')
    assert.ok(seenUrls.some((u) => u.startsWith('https://github.com/')))
    assert.ok(seenUrls.some((u) => u.startsWith('https://ghfast.top/')))

    const callsAfterFirst = calls
    const r2 = await proxy.getManifest()
    assert.equal(r2.cached, true)
    assert.equal(calls, callsAfterFirst, 'second request within TTL must use cache')

    // Stale cache survives upstream outage after TTL expires
    now += 120_000
    failAll = true
    const r3 = await proxy.getManifest({ refresh: true })
    assert.equal(r3.cached, true)
    assert.equal(r3.manifest['version'], '0.1.3')

    // Review hardening (H1, M1): SSRF private/link-local IPs blocked, legitimate fc*/fd* hostnames allowed, refresh cooldown enforced, malformed manifest rejected
    assert.equal(isSafeManifestUrl('https://169.254.169.254/latest/meta-data/'), false)
    assert.equal(isSafeManifestUrl('https://10.0.0.1/update-manifest.json'), false)
    assert.equal(isSafeManifestUrl('https://192.168.1.5/update-manifest.json'), false)
    assert.equal(isSafeManifestUrl('https://[::1]/update-manifest.json'), false)
    assert.equal(isSafeManifestUrl('https://[fd00::1]/update-manifest.json'), false)
    assert.equal(isSafeManifestUrl('https://fd-mirror.example.com/update-manifest.json'), true)
    assert.equal(isSafeManifestUrl('https://fc.cdn.example.com/update-manifest.json'), true)

    let refreshHits = 0
    let t = 2_000_000
    const cooldownProxy = createUpdateManifestProxy({
      env: { AA_GITHUB_REPO: 'Fanzy27/AnywhereAI' },
      cacheTtlMs: 300_000,
      minRefreshCooldownMs: 30_000,
      nowFn: () => t,
      fetchImpl: (async () => {
        refreshHits += 1
        return new Response(
          JSON.stringify({
            schemaVersion: 1,
            version: '0.1.4',
            tag: 'v0.1.4',
            platforms: { android: { filename: 'AnywhereAI-android.apk', url: 'https://github.com/a/b.apk', sha256: 'a'.repeat(64) } },
          }),
          { status: 200 },
        )
      }) as typeof fetch,
    })
    await cooldownProxy.getManifest({ refresh: true })
    const hitsAfter1 = refreshHits
    // Immediate ?refresh=1 within cooldown MUST NOT re-hit upstream!
    t += 5_000
    const cooled = await cooldownProxy.getManifest({ refresh: true })
    assert.equal(cooled.cached, true)
    assert.equal(refreshHits, hitsAfter1)
    // After cooldown expires, ?refresh=1 refreshes upstream
    t += 31_000
    await cooldownProxy.getManifest({ refresh: true })
    assert.equal(refreshHits, hitsAfter1 + 1)

    // Malformed manifest (platforms as array or HTTPS->HTTP redirect) MUST be rejected
    const badProxy = createUpdateManifestProxy({
      env: { AA_GITHUB_REPO: 'Fanzy27/AnywhereAI' },
      fetchImpl: (async (url: string | URL) => {
        if (String(url).startsWith('https://github.com/')) {
          return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/evil' } })
        }
        return new Response(JSON.stringify({ schemaVersion: 1, version: '0.1.4', platforms: [] }), { status: 200 })
      }) as typeof fetch,
    })
    await assert.rejects(() => badProxy.getManifest())
  })

  test('HTTP routes expose /healthz version, /api/v1/server/version, device appVersion, and /api/v1/update/manifest', async () => {
    const manifestSrv = http.createServer((req, res) => {
      if (req.url === '/update-manifest.json') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          schemaVersion: 1,
          version: '0.1.9',
          tag: 'v0.1.9',
          platforms: { android: { filename: 'AnywhereAI-android.apk', url: 'https://example.com/a.apk', sha256: 'b'.repeat(64), strategy: 'in-app', installKind: 'apk' } },
        }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((r) => manifestSrv.listen(0, '127.0.0.1', () => r()))
    const addr = manifestSrv.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0
    const prevFeed = process.env['AA_UPDATE_FEED_URL']
    process.env['AA_UPDATE_FEED_URL'] = `http://127.0.0.1:${port}/update-manifest.json`

    const env = await makeEnv()
    try {
      // 1. /healthz & /api/v1/healthz include Core version
      const hz = await env.app.inject({ method: 'GET', url: '/healthz' })
      assert.equal(hz.statusCode, 200)
      const hzJson = hz.json() as { ok: boolean; version?: string }
      assert.equal(hzJson.ok, true)
      assert.match(String(hzJson.version || ''), /^\d+\.\d+\.\d+/)

      // 2. /api/v1/server/version requires client auth and returns version + migration info
      const unauth = await env.app.inject({ method: 'GET', url: '/api/v1/server/version' })
      assert.equal(unauth.statusCode, 401)
      const sv = await env.app.inject({
        method: 'GET',
        url: '/api/v1/server/version',
        headers: { authorization: `Bearer ${ADMIN}` },
      })
      assert.equal(sv.statusCode, 200)
      const svJson = sv.json() as { version: string; platform: string; arch: string; migrationCount: number }
      assert.equal(svJson.version, hzJson.version)
      assert.equal(svJson.platform, process.platform)
      assert.ok(typeof svJson.migrationCount === 'number' && svJson.migrationCount >= 0)

      // 3. /api/v1/devices exposes paired client's appVersion
      const pairRes = await env.app.inject({
        method: 'POST',
        url: '/api/v1/pairing',
        headers: { authorization: `Bearer ${ADMIN}` },
        payload: { role: 'client', label: 'Phone' },
      })
      const code = (pairRes.json() as { pairingCode: string }).pairingCode
      const joinRes = await env.app.inject({
        method: 'POST',
        url: '/api/v1/join',
        payload: { code, deviceName: 'Pixel Test', platform: 'android', appVersion: '0.1.2' },
      })
      assert.equal(joinRes.statusCode, 200)

      const devsRes = await env.app.inject({
        method: 'GET',
        url: '/api/v1/devices',
        headers: { authorization: `Bearer ${ADMIN}` },
      })
      assert.equal(devsRes.statusCode, 200)
      const devs = (devsRes.json() as { devices: Array<{ name: string; appVersion?: string }> }).devices
      const phone = devs.find((d) => d.name === 'Pixel Test')
      assert.ok(phone)
      assert.equal(phone.appVersion, '0.1.2')

      // 4. /api/v1/update/manifest returns cached normalized manifest over authenticated Hub API (zero CORS!)
      const manRes = await env.app.inject({
        method: 'GET',
        url: '/api/v1/update/manifest',
        headers: { authorization: `Bearer ${ADMIN}` },
      })
      assert.equal(manRes.statusCode, 200)
      const manJson = manRes.json() as { version: string; platforms: Record<string, unknown> }
      assert.equal(manJson.version, '0.1.9')
      assert.ok(manJson.platforms['android'])
    } finally {
      await env.close()
      manifestSrv.close()
      if (prevFeed === undefined) delete process.env['AA_UPDATE_FEED_URL']
      else process.env['AA_UPDATE_FEED_URL'] = prevFeed
    }
  })
})
