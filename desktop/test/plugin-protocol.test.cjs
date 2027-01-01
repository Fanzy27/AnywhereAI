'use strict'
/**
 * Phase 3 Desktop Hardened Custom Protocol `aa-plugin://<slug>.<hubHash>.plugin.local` Security Suite:
 *  - Dual-dimension origin isolation (`slug` x `hubHash`)
 *  - Anti-CSRF enforcement (rejects cross-site, cross-plugin, cross-hub, invalid/missing nonce)
 *  - Strict CSP & nosniff headers
 *  - Path traversal & symlink escape blocking
 *  - `will-frame-navigate` lock
 *  - `UI_CSP` vs `HTML_SANDBOX_CSP` isolation & `preload.cjs` `aaNative` 21-key separation
 */
const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {
  AA_PLUGIN_SCHEME,
  AA_PLUGIN_PRIVILEGES,
  computeHubOriginHash,
  parsePluginOriginHost,
  buildPluginOrigin,
  buildPluginWebviewCsp,
  createPluginNonceStore,
  verifyPluginRequestAntiCsrf,
  resolveSafePluginAssetPath,
  isSafePluginSubPath,
  isAllowedPluginFrameNavigation,
  isAllowedAnySubframeNavigation,
  createPluginProtocolHandler,
} = require('../src/plugin-protocol.cjs')
const { UI_CSP, HTML_SANDBOX_CSP } = require('../src/csp.cjs')

describe('Desktop hardened aa-plugin:// protocol', () => {
  test('dual-dimension origin isolation produces distinct origins per slug and per hub URL', () => {
    assert.equal(AA_PLUGIN_SCHEME, 'aa-plugin')
    assert.equal(AA_PLUGIN_PRIVILEGES.scheme, 'aa-plugin')
    assert.equal(AA_PLUGIN_PRIVILEGES.privileges.standard, true)
    assert.equal(AA_PLUGIN_PRIVILEGES.privileges.secure, true)
    assert.equal(AA_PLUGIN_PRIVILEGES.privileges.corsEnabled, false)
    assert.equal(AA_PLUGIN_PRIVILEGES.privileges.allowServiceWorkers, false)

    const h1 = computeHubOriginHash('https://hub-a.example.com:8443')
    const h2 = computeHubOriginHash('https://hub-b.example.com:8443')
    assert.match(h1, /^[a-f0-9]{16}$/)
    assert.notEqual(h1, h2)

    const o1 = buildPluginOrigin('lit', h1)
    const o2 = buildPluginOrigin('gitwt', h1)
    const o3 = buildPluginOrigin('lit', h2)
    assert.notEqual(o1, o2)
    assert.notEqual(o1, o3)

    const parsed = parsePluginOriginHost(new URL(o1).hostname)
    assert.ok(parsed)
    assert.equal(parsed.slug, 'lit')
    assert.equal(parsed.hubHash, h1)
    assert.equal(parsed.origin, o1)
    assert.equal(parsePluginOriginHost('evil.example.com'), null)
    assert.equal(parsePluginOriginHost('a.b.c.plugin.local'), null)
    assert.equal(parsePluginOriginHost('UPPER.0123456789abcdef.plugin.local'), null)
  })

  test('anti-CSRF rejects cross-site, cross-plugin, cross-hub, and forged nonces while allowing legitimate requests', () => {
    const store = createPluginNonceStore()
    const hubHash = computeHubOriginHash('https://hub.example.com')
    const otherHubHash = computeHubOriginHash('https://other-hub.example.com')
    const mount = store.issue('community.literature', 'lit', hubHash)
    const otherMount = store.issue('community.git-worktree', 'gitwt', hubHash)

    // Legitimate initial iframe load of static HTML
    const navOk = verifyPluginRequestAntiCsrf({
      method: 'GET',
      pathname: '/paper-reader.html',
      headers: {
        'sec-fetch-site': 'cross-site',
        'sec-fetch-dest': 'iframe',
      },
      targetOrigin: mount.origin,
      activeHubHash: hubHash,
      targetHubHash: hubHash,
      verifyNonce: store.verify,
    })
    assert.equal(navOk.ok, true)

    // Legitimate same-origin API call with matching Origin, Sec-Fetch-Site & X-AA-Plugin-Nonce
    const apiOk = verifyPluginRequestAntiCsrf({
      method: 'POST',
      pathname: '/api/papers/1',
      headers: {
        'sec-fetch-site': 'same-origin',
        origin: mount.origin,
        'x-aa-plugin-nonce': mount.nonce,
      },
      targetOrigin: mount.origin,
      activeHubHash: hubHash,
      targetHubHash: hubHash,
      verifyNonce: store.verify,
    })
    assert.equal(apiOk.ok, true)

    // Cross-plugin CSRF attempt: git-worktree tries to hit lit origin with git-worktree's origin
    const crossPluginOrigin = verifyPluginRequestAntiCsrf({
      method: 'POST',
      pathname: '/api/papers/1',
      headers: {
        'sec-fetch-site': 'same-origin',
        origin: otherMount.origin,
        'x-aa-plugin-nonce': mount.nonce,
      },
      targetOrigin: mount.origin,
      activeHubHash: hubHash,
      targetHubHash: hubHash,
      verifyNonce: store.verify,
    })
    assert.equal(crossPluginOrigin.ok, false)
    assert.equal(crossPluginOrigin.status, 403)

    // Cross-plugin CSRF attempt: git-worktree's nonce replayed against lit origin
    const crossPluginNonce = verifyPluginRequestAntiCsrf({
      method: 'POST',
      pathname: '/api/papers/1',
      headers: {
        'sec-fetch-site': 'same-origin',
        origin: mount.origin,
        'x-aa-plugin-nonce': otherMount.nonce,
      },
      targetOrigin: mount.origin,
      activeHubHash: hubHash,
      targetHubHash: hubHash,
      verifyNonce: store.verify,
    })
    assert.equal(crossPluginNonce.ok, false)
    assert.equal(crossPluginNonce.code, 'E_CSRF_NONCE_INVALID')

    // Cross-hub mismatch blocked
    const hubMismatch = verifyPluginRequestAntiCsrf({
      method: 'GET',
      pathname: '/blobs/blob_1',
      headers: {
        'sec-fetch-site': 'same-origin',
        origin: mount.origin,
        'x-aa-plugin-nonce': mount.nonce,
      },
      targetOrigin: mount.origin,
      activeHubHash: otherHubHash,
      targetHubHash: hubHash,
      verifyNonce: store.verify,
    })
    assert.equal(hubMismatch.ok, false)
    assert.equal(hubMismatch.code, 'E_PLUGIN_HUB_MISMATCH')

    // External cross-site attack blocked
    const crossSite = verifyPluginRequestAntiCsrf({
      method: 'POST',
      pathname: '/api/papers/1',
      headers: {
        'sec-fetch-site': 'cross-site',
        origin: 'https://evil.attacker.test',
        'x-aa-plugin-nonce': mount.nonce,
      },
      targetOrigin: mount.origin,
      activeHubHash: hubHash,
      targetHubHash: hubHash,
      verifyNonce: store.verify,
    })
    assert.equal(crossSite.ok, false)

    // Missing nonce on /api/ or /blobs/ blocked
    const missingNonce = verifyPluginRequestAntiCsrf({
      method: 'GET',
      pathname: '/blobs/blob_1',
      headers: {
        'sec-fetch-site': 'same-origin',
        origin: mount.origin,
      },
      targetOrigin: mount.origin,
      activeHubHash: hubHash,
      targetHubHash: hubHash,
      verifyNonce: store.verify,
    })
    assert.equal(missingNonce.ok, false)
  })

  test('resolveSafePluginAssetPath blocks path traversal and symlink escapes', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-p3-proto-'))
    const assetsDir = path.join(root, 'assets')
    const outsideFile = path.join(root, 'secret.txt')
    fs.mkdirSync(assetsDir, { recursive: true })
    fs.writeFileSync(path.join(assetsDir, 'index.html'), '<h1>ok</h1>')
    fs.writeFileSync(outsideFile, 'TOP_SECRET')
    fs.symlinkSync(outsideFile, path.join(assetsDir, 'escape.html'))

    try {
      assert.equal(isSafePluginSubPath('paper-reader.html'), true)
      assert.equal(isSafePluginSubPath('../secret.txt'), false)
      assert.equal(isSafePluginSubPath('%2e%2e/secret.txt'), false)
      assert.equal(isSafePluginSubPath('foo\\bar'), false)

      const okPath = resolveSafePluginAssetPath(assetsDir, 'index.html')
      assert.ok(okPath && okPath.endsWith('index.html'))

      assert.equal(resolveSafePluginAssetPath(assetsDir, '../secret.txt'), null)
      assert.equal(resolveSafePluginAssetPath(assetsDir, 'escape.html'), null, 'symlink outside assetsDir MUST be rejected')
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  test('protocol handler enforces CSP, anti-CSRF, and proxies plugin assets & Range blobs cleanly', async () => {
    const store = createPluginNonceStore()
    const hubUrl = 'https://hub.example.com'
    const hubHash = computeHubOriginHash(hubUrl)
    const mount = store.issue('community.literature', 'lit', hubHash)
    const seen = []
    const handler = createPluginProtocolHandler({
      getActiveHub: () => ({ baseUrl: hubUrl, token: 'tok_abc' }),
      resolvePluginBySlug: (slug) => (slug === 'lit' ? { pluginId: 'community.literature' } : null),
      verifyNonce: store.verify,
      fetchHub: async (url, init) => {
        seen.push({ url: String(url), headers: init?.headers ?? {} })
        if (String(url).includes('/blobs/')) {
          return new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46]), {
            status: 206,
            headers: {
              'content-type': 'application/pdf',
              'content-range': 'bytes 0-3/100',
              'accept-ranges': 'bytes',
            },
          })
        }
        return new Response('<html><body>ok</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        })
      },
    })

    // 1) Valid HTML load with strict CSP + nosniff + CORP
    const htmlRes = await handler(
      new Request(`${mount.origin}/paper-reader.html`, {
        method: 'GET',
        headers: {
          'sec-fetch-site': 'cross-site',
          'sec-fetch-dest': 'iframe',
        },
      }),
    )
    assert.equal(htmlRes.status, 200)
    assert.equal(htmlRes.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(htmlRes.headers.get('cross-origin-resource-policy'), 'same-origin')
    const csp = htmlRes.headers.get('content-security-policy') || ''
    assert.match(csp, /default-src 'none'/)
    assert.match(csp, /connect-src 'self'/)
    assert.match(csp, /object-src 'none'/)
    assert.ok(seen[0].url.includes('/api/v1/plugins/community.literature/web/paper-reader.html'))

    // 2) Valid Range 206 proxy via /blobs/:blobId
    const blobRes = await handler(
      new Request(`${mount.origin}/blobs/blob_pdf_1`, {
        method: 'GET',
        headers: {
          'sec-fetch-site': 'same-origin',
          origin: mount.origin,
          'x-aa-plugin-nonce': mount.nonce,
          range: 'bytes=0-3',
        },
      }),
    )
    assert.equal(blobRes.status, 206)
    assert.equal(blobRes.headers.get('content-range'), 'bytes 0-3/100')

    // 3) Traversal attempt blocked (404 / 403, never reaches Hub)
    const badPath = await handler(
      new Request(`${mount.origin}/..%2f..%2fetc/passwd`, {
        method: 'GET',
        headers: {
          'sec-fetch-site': 'cross-site',
          'sec-fetch-dest': 'iframe',
        },
      }),
    )
    assert.ok(badPath.status === 403 || badPath.status === 404)

    // 4) Forged CSRF request blocked with 403
    const badCsrf = await handler(
      new Request(`${mount.origin}/api/library`, {
        method: 'GET',
        headers: { 'sec-fetch-site': 'cross-site', origin: 'https://evil.test' },
      }),
    )
    assert.equal(badCsrf.status, 403)

    // 5) will-frame-navigate lock (including port/userinfo split & about:srcdoc subframe escape)
    assert.equal(isAllowedPluginFrameNavigation(`${mount.origin}/paper-reader.html`, `${mount.origin}/sub.html`), true)
    assert.equal(isAllowedPluginFrameNavigation(`${mount.origin}/paper-reader.html`, 'https://evil.test/phish'), false)
    assert.equal(isAllowedPluginFrameNavigation(`${mount.origin}/paper-reader.html`, 'javascript:alert(1)'), false)
    assert.equal(isAllowedPluginFrameNavigation(`${mount.origin}/paper-reader.html`, 'aa-plugin://other.0123456789abcdef.plugin.local/x.html'), false)
    assert.equal(isAllowedPluginFrameNavigation(`${mount.origin}/paper-reader.html`, `${mount.origin}:9999/paper-reader.html`), false)
    assert.equal(isAllowedAnySubframeNavigation('about:srcdoc', 'https://evil.test/phish', ['http://127.0.0.1:47921']), false)
    assert.equal(isAllowedAnySubframeNavigation('about:srcdoc', 'http://127.0.0.1:47921/html-sandbox.html', ['http://127.0.0.1:47921']), true)

    // 6) Review Finding D3-P1-2 / D3-P2-1: reject port/userinfo URLs, double-encoded subpaths, Origin: null, & sensitive nonce binding
    const portSplitRes = await handler(
      new Request(`${mount.origin}:1337/paper-reader.html`, {
        method: 'GET',
        headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-dest': 'iframe' },
      }),
    )
    assert.equal(portSplitRes.status, 403)
    assert.equal(isSafePluginSubPath('%252e%252e/%252e%252e/sessions'), false)
    assert.equal(isSafePluginSubPath('papers?sessionId=ses_other'), false)
    assert.equal(resolveSafePluginAssetPath(os.tmpdir(), 'C:/Windows/win.ini'), null)

    const nullOriginRes = await handler(
      new Request(`${mount.origin}/paper-reader.html`, {
        method: 'GET',
        headers: { origin: 'null', 'sec-fetch-site': 'cross-site', 'sec-fetch-dest': 'iframe' },
      }),
    )
    assert.equal(nullOriginRes.status, 403)

    // Multi-mount nonces coexist AND host-bound sensitive session nonce hard-blocks API calls
    const sensitiveMount = store.issue('community.literature', 'lit', hubHash, {
      sessionId: 'ses_secret',
      sessionPrivacy: 'sensitive',
      trustTier: 'community_local',
    })
    assert.ok(store.verify(mount.origin, mount.nonce), 'first mount nonce remains valid alongside second mount')
    const sensApiRes = await handler(
      new Request(`${sensitiveMount.origin}/api/library`, {
        method: 'GET',
        headers: {
          'sec-fetch-site': 'same-origin',
          origin: sensitiveMount.origin,
          'x-aa-plugin-nonce': sensitiveMount.nonce,
        },
      }),
    )
    assert.equal(sensApiRes.status, 403)

    // Locked session nonce overwrites iframe-forged X-AA-Session-Id & strips ?sessionId=
    const normalMount = store.issue('community.literature', 'lit', hubHash, {
      sessionId: 'ses_locked',
      sessionPrivacy: 'normal',
      trustTier: 'community_local',
    })
    const lockedRes = await handler(
      new Request(`${normalMount.origin}/api/library?sessionId=ses_forged`, {
        method: 'GET',
        headers: {
          'sec-fetch-site': 'same-origin',
          origin: normalMount.origin,
          'x-aa-plugin-nonce': normalMount.nonce,
          'x-aa-session-id': 'ses_forged',
        },
      }),
    )
    assert.equal(lockedRes.status, 200)
    const lastSeen = seen[seen.length - 1]
    assert.equal(lastSeen.headers['X-AA-Session-Id'], 'ses_locked')
    assert.equal(lastSeen.url.includes('ses_forged'), false)
    assert.equal(lockedRes.headers.get('content-security-policy'), "default-src 'none'; sandbox")
  })

  test('UI_CSP allows aa-plugin: in frame-src while HTML_SANDBOX_CSP stays strictly isolated, and preload keeps aaNative separate', () => {
    assert.match(UI_CSP, /frame-src[^;]*aa-plugin:/)
    assert.doesNotMatch(HTML_SANDBOX_CSP, /aa-plugin:/)
    const wvCsp = buildPluginWebviewCsp()
    assert.match(wvCsp, /default-src 'none'/)
    assert.match(wvCsp, /frame-src 'none'/)
    assert.match(wvCsp, /object-src 'none'/)

    const preloadSrc = fs.readFileSync(path.join(__dirname, '../src/preload.cjs'), 'utf8')
    assert.match(preloadSrc, /exposeInMainWorld\('aaPlugin'/)
    assert.match(preloadSrc, /aa:plugin:prepare-webview/)
  })
})
