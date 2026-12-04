import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrowserService, type StoredBrowserCookie } from '../src/browser/service.ts'
import { createRootLogger } from '../src/util/logger.ts'
import { makeEnv, stopShared, type Env } from './helpers.ts'

describe('QA BrowserService security, validation, concurrency & isolation', () => {
  test('prevents path traversal via malicious chief bot id in state.json', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aa-qa-browser-trav-'))
    const prevDshHome = process.env['DSH_HOME']
    try {
      process.env['DSH_HOME'] = root
      const botHome = join(root, 'bot')
      await mkdir(botHome, { recursive: true })

      for (const evilId of ['../../escape', '../sibling', 'a/b/c', '..', '.', 'chief\0evil', 'foo\\bar']) {
        await writeFile(
          join(botHome, 'state.json'),
          JSON.stringify({ bots: [{ id: evilId, name: 'Anywhere', role: 'main' }] }),
        )
        const svc = new BrowserService({
          dataDir: join(root, 'data'),
          log: createRootLogger({ level: 'silent' }),
        })
        const st = await svc.loginStatus()
        assert.equal(
          st.profileDir,
          join(botHome, 'browser-profiles', 'chief'),
          `malicious bot id ${JSON.stringify(evilId)} must fall back to safe "chief" profileDir`,
        )
        await svc.importCookies([{ name: 'ok', value: 'v1', domain: 'example.com' }])
        const escapeCookie = join(root, 'escape', 'cookies.json')
        await assert.rejects(() => stat(escapeCookie), 'must NEVER write outside browser-profiles/')
        await svc.close()
      }
    } finally {
      if (prevDshHome === undefined) delete process.env['DSH_HOME']
      else process.env['DSH_HOME'] = prevDshHome
      await rm(root, { recursive: true, force: true })
    }
  })

  test('rejects URL schemes, SSRF/loopback/metadata domains, CRLF/control chars, invalid path/expires/sameSite/value', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aa-qa-browser-val-'))
    const prevDshHome = process.env['DSH_HOME']
    try {
      process.env['DSH_HOME'] = root
      const svc = new BrowserService({
        dataDir: join(root, 'data'),
        log: createRootLogger({ level: 'silent' }),
      })

      const invalidCookies: Array<{ label: string; cookie: unknown }> = [
        { label: 'javascript scheme', cookie: { name: 'a', value: '1', domain: 'javascript:alert(1)' } },
        { label: 'file scheme', cookie: { name: 'a', value: '1', domain: 'file:///etc/passwd' } },
        { label: 'data scheme', cookie: { name: 'a', value: '1', domain: 'data:text/html,<script>' } },
        { label: 'https URL as domain', cookie: { name: 'a', value: '1', domain: 'https://example.com/path' } },
        { label: 'http URL as domain', cookie: { name: 'a', value: '1', domain: 'http://example.com' } },
        { label: 'cloud metadata IPv4', cookie: { name: 'a', value: '1', domain: '169.254.169.254' } },
        { label: 'loopback IPv4', cookie: { name: 'a', value: '1', domain: '127.0.0.1' } },
        { label: 'unspecified IPv4', cookie: { name: 'a', value: '1', domain: '0.0.0.0' } },
        { label: 'localhost', cookie: { name: 'a', value: '1', domain: 'localhost' } },
        { label: 'sub.localhost', cookie: { name: 'a', value: '1', domain: 'sub.localhost' } },
        { label: 'IPv6 mapped loopback', cookie: { name: 'a', value: '1', domain: '::ffff:127.0.0.1' } },
        { label: 'AWS EC2 IPv6 metadata', cookie: { name: 'a', value: '1', domain: 'fd00:ec2::254' } },
        { label: 'IPv6 bracket loopback', cookie: { name: 'a', value: '1', domain: '[::1]' } },
        { label: 'domain with CRLF', cookie: { name: 'a', value: '1', domain: 'example.com\r\nEvil: 1' } },
        { label: 'domain with slash', cookie: { name: 'a', value: '1', domain: 'example.com/admin' } },
        { label: 'bare dot domain', cookie: { name: 'a', value: '1', domain: '.' } },
        { label: 'double dot domain', cookie: { name: 'a', value: '1', domain: 'a..example.com' } },
        { label: 'name with semicolon', cookie: { name: 'a;b', value: '1', domain: 'example.com' } },
        { label: 'name with CRLF', cookie: { name: 'a\r\nb', value: '1', domain: 'example.com' } },
        { label: 'non-string value', cookie: { name: 'a', value: 123, domain: 'example.com' } },
        { label: 'value with CRLF', cookie: { name: 'a', value: 'x\r\ny', domain: 'example.com' } },
        { label: 'relative path', cookie: { name: 'a', value: '1', domain: 'example.com', path: 'admin' } },
        { label: 'path with CRLF', cookie: { name: 'a', value: '1', domain: 'example.com', path: '/a\nb' } },
        { label: 'NaN expires', cookie: { name: 'a', value: '1', domain: 'example.com', expires: Number.NaN } },
        { label: 'Infinity expires', cookie: { name: 'a', value: '1', domain: 'example.com', expires: Number.POSITIVE_INFINITY } },
        { label: 'invalid sameSite', cookie: { name: 'a', value: '1', domain: 'example.com', sameSite: 'Evil' } },
      ]

      for (const { label, cookie } of invalidCookies) {
        await assert.rejects(
          () => svc.importCookies([cookie as StoredBrowserCookie]),
          (err: unknown) => err instanceof Error && (err as { code?: string }).code === 'E_VALIDATION',
          `expected E_VALIDATION for ${label}`,
        )
      }

      const st = await svc.loginStatus()
      assert.deepEqual(st.cookies, [], 'no invalid cookie may be persisted')
      await svc.close()
    } finally {
      if (prevDshHome === undefined) delete process.env['DSH_HOME']
      else process.env['DSH_HOME'] = prevDshHome
      await rm(root, { recursive: true, force: true })
    }
  })

  test('serializes concurrent importCookies calls cleanly, enforces 0o600 permissions, normalizes domain case, and never leaks values', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aa-qa-browser-conc-'))
    const prevDshHome = process.env['DSH_HOME']
    const logs: string[] = []
    try {
      process.env['DSH_HOME'] = root
      const log = createRootLogger({
        level: 'debug',
        destination: { write: (s: string) => { logs.push(s); return true } } as unknown as NodeJS.WritableStream,
      })
      const svc = new BrowserService({ dataDir: join(root, 'data'), log })

      // Pre-create cookies.json with overly loose 0o644 permissions to verify tightening to 0o600
      const profileDir = join(root, 'bot', 'browser-profiles', 'chief')
      await mkdir(profileDir, { recursive: true, mode: 0o755 })
      const cookieFile = join(profileDir, 'cookies.json')
      await writeFile(cookieFile, 'corrupted-not-json', { mode: 0o644 })
      await chmod(cookieFile, 0o644)

      // Corrupted cookies.json must not crash loginStatus
      const stCorrupt = await svc.loginStatus()
      assert.deepEqual(stCorrupt.cookies, [])

      // Fire 20 concurrent importCookies calls with overlapping & distinct cookies
      const secretPrefix = 'secret_cookie_val_never_log_'
      await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          svc.importCookies([
            { name: `c_${i}`, value: `${secretPrefix}${i}`, domain: i % 2 === 0 ? 'Example.COM' : 'example.com', path: '/' },
            { name: 'shared', value: `${secretPrefix}shared_${i}`, domain: '.Sub.Example.COM', path: '/app' },
          ]),
        ),
      )

      const raw = JSON.parse(await readFile(cookieFile, 'utf8')) as StoredBrowserCookie[]
      assert.equal(raw.length, 21, 'all 20 unique cookies plus 1 deduplicated shared cookie must be persisted without lost updates')

      // Strict 0o600 permissions on cookies.json and zero leftover .tmp files
      if (process.platform !== 'win32') {
        const stFile = await stat(cookieFile)
        assert.equal(stFile.mode & 0o777, 0o600, 'cookies.json must have strict 0o600 mode')
      }
      const files = await readdir(profileDir)
      assert.deepEqual(files, ['cookies.json'], 'no leftover temp files may remain')

      // loginStatus groups normalized lowercase domains and NEVER returns cookie values
      const st1 = await svc.loginStatus()
      assert.deepEqual(st1.cookies, [
        { domain: 'example.com', count: 20 },
        { domain: '.sub.example.com', count: 1 },
      ])
      assert.ok(!JSON.stringify(st1).includes(secretPrefix), 'loginStatus must never leak cookie values')
      assert.ok(!logs.join('\n').includes(secretPrefix), 'logs must never contain cookie values')

      await svc.close()
      // close() must be safe and idempotent
      await svc.close()

      // Verify AA_BROWSER_PLUGIN normalization modes
      const prevPlugin = process.env['AA_BROWSER_PLUGIN']
      try {
        for (const [val, expected] of [
          ['task', 'task'],
          ['script', 'script'],
          ['off', 'off'],
          ['none', 'off'],
          ['0', 'off'],
          ['false', 'off'],
          ['', 'task'],
        ] as const) {
          process.env['AA_BROWSER_PLUGIN'] = val
          const stMode = await svc.loginStatus()
          assert.equal(stMode.plugin, expected, `AA_BROWSER_PLUGIN=${val} -> ${expected}`)
        }
      } finally {
        if (prevPlugin === undefined) delete process.env['AA_BROWSER_PLUGIN']
        else process.env['AA_BROWSER_PLUGIN'] = prevPlugin
      }
    } finally {
      if (prevDshHome === undefined) delete process.env['DSH_HOME']
      else process.env['DSH_HOME'] = prevDshHome
      await rm(root, { recursive: true, force: true })
    }
  })

  describe('HTTP /api/v1/browser/status and /api/v1/browser/cookies auth & validation', () => {
    let env: Env
    let readToken: string
    let writeToken: string
    let fullToken: string
    let tmpDir: string
    let prevDshHome: string | undefined

    before(async () => {
      prevDshHome = process.env['DSH_HOME']
      tmpDir = await mkdtemp(join(tmpdir(), 'aa-qa-browser-http-'))
      process.env['DSH_HOME'] = tmpDir
      env = await makeEnv({ AA_DATA_DIR: join(tmpDir, 'core-data') })
      readToken = (await env.pairDevice('b-read', 'client', 'read')).token
      writeToken = (await env.pairDevice('b-write', 'client', 'write')).token
      fullToken = (await env.pairDevice('b-full', 'client', 'full')).token
    })

    after(async () => {
      await env.close()
      await stopShared()
      if (prevDshHome === undefined) delete process.env['DSH_HOME']
      else process.env['DSH_HOME'] = prevDshHome
      await rm(tmpDir, { recursive: true, force: true })
    })

    test('enforces full scope auth and rejects malicious cookie domains over HTTP', async () => {
      assert.equal((await env.http('GET', '/api/v1/browser/status', { token: null })).status, 401)
      assert.equal((await env.http('GET', '/api/v1/browser/status', { token: readToken })).status, 403)
      assert.equal((await env.http('GET', '/api/v1/browser/status', { token: writeToken })).status, 403)
      assert.equal((await env.http('GET', '/api/v1/browser/status', { token: fullToken })).status, 200)

      assert.equal(
        (await env.http('POST', '/api/v1/browser/cookies', {
          token: writeToken,
          body: { cookies: [{ name: 'sid', value: 'v1', domain: 'example.com' }] },
        })).status,
        403,
      )

      // Malicious scheme / metadata IP over HTTP returns 400 E_VALIDATION
      for (const badDomain of ['javascript:alert(1)', 'file:///etc/passwd', '169.254.169.254', '127.0.0.1']) {
        const r = await env.http('POST', '/api/v1/browser/cookies', {
          token: fullToken,
          body: { cookies: [{ name: 'sid', value: 'v1', domain: badDomain }] },
        })
        assert.equal(r.status, 400, `expected 400 for domain ${badDomain}, got ${r.status}`)
      }

      const secretVal = 'http_cookie_secret_value_8899'
      const ok = await env.http('POST', '/api/v1/browser/cookies', {
        token: fullToken,
        body: { cookies: [{ name: 'sid', value: secretVal, domain: 'Docs.Example.ORG', path: '/', secure: true }] },
      })
      assert.equal(ok.status, 200)
      assert.equal(ok.body.imported, 1)

      const st = await env.http('GET', '/api/v1/browser/status', { token: fullToken })
      assert.equal(st.status, 200)
      assert.deepEqual(st.body.cookies, [{ domain: 'docs.example.org', count: 1 }])
      assert.ok(!JSON.stringify(st.body).includes(secretVal))
    })
  })
})
