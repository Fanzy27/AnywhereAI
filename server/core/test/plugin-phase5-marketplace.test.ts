/**
 * Phase 5 (0.2.0 GA) GitHub-Native Plugin Marketplace Integration Test Suite (Real PG + Local Mock HTTP Registry).
 *
 * Verifies:
 *  1. Signed Merkle chain: Ed25519(index.json, index.json.sig) -> detailSha256/detailSize -> assetSha256 + manifestSha256
 *     (happy path + tamper rejection at every single link + serial rollback rejection E_REGISTRY_ROLLBACK).
 *  2. Triple-immutable GitHub ownership guard (`githubRepoId`, `githubOwnerId`, `maintainers[].githubUserId` -> E_OWNERSHIP_CHANGED).
 *  3. Hardened `.aaplug` archive sideloading (anti zip-slip, anti-symlink, anti-anywhere.* spoofing, anti-builtin spoofing)
 *     and `owner/repo[@tag]` GitHub Release sideloading with SHA256SUMS.txt verification.
 *  4. 15-minute ETag `revoked.json` kill-switch (304 Not Modified, auto-disable + audit + E_PLUGIN_REVOKED re-enable block,
 *     anti-footgun guardrails blocking wildcards and blocking disabling `anywhere.*`).
 *  5. AI-Native Pre-Install Impact Preview (tools, schema token budget, prompts, bot security floor, sensitive-session privacy notice).
 *  6. Archived (`keep_data`) disk & table usage statistics + one-click purge.
 *  7. Sanitized `anywhere-profile.json` export (zero secrets/tokens leaked) + dry-run/apply import.
 */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import {
  createDeterministicAaplugBuffer,
  inspectAaplugArchive,
  normalizeSafeArchivePath,
  parseTarBuffer,
} from '../src/kernel/plugins/archive.ts'
import {
  isJsDelivrUrl,
  isWildcardAffectedVersions,
  normalizeRegistryBaseUrl,
  sanitizeProfileConfig,
  verifySignedRegistryPayload,
} from '../src/kernel/plugins/registry.ts'
import type { PluginManifest } from '../src/kernel/plugins/types.ts'
import { ADMIN, makeEnv, stopShared } from './helpers.ts'

const REPO_ROOT = resolve(fileURLToPath(new URL('../../../', import.meta.url)))

after(async () => { await stopShared() })

function sha256Hex(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex')
}

function makeEd25519Keys() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  }
}

function signDoc(rawBytes: Buffer, privateKeyPem: string, keyId: string): Buffer {
  const sig = sign(null, rawBytes, privateKeyPem)
  return Buffer.from(
    JSON.stringify({
      keyId,
      alg: 'ed25519',
      signature: sig.toString('base64'),
      payloadSha256: sha256Hex(rawBytes),
    }),
    'utf8',
  )
}

function makeSamplePluginManifest(overrides: Partial<PluginManifest> = {}): PluginManifest {
  return {
    id: 'community.demo-radar',
    slug: 'radar',
    version: '1.0.0',
    pluginApiVersion: '1.0',
    displayName: { zh: '演示雷达插件', en: 'Demo Radar Plugin' },
    description: { zh: 'Phase 5 市场验证插件', en: 'Phase 5 marketplace verification plugin' },
    author: { name: 'Alice Dev', url: 'https://github.com/alice-dev/anywhereai-plugin-radar' },
    license: 'Apache-2.0',
    distribution: { builtin: false, category: 'devtools' },
    engines: { anywhereai: '>=0.2.0', protocolFeatures: ['plugins.v1'] },
    runtime: {
      core: {
        kind: 'out-of-proc-sidecar',
        stateScope: 'hub_singleton',
        defaultPlacement: 'server-unit',
        transport: 'stdio',
        command: 'node',
        args: ['./sidecar.mjs'],
        memoryLimitMb: 128,
      },
      web: { tier: 'sdui' },
    },
    permissions: [
      'storage:kv',
      'storage:blobs',
      { kind: 'network:outbound', domains: ['api.example.com'] },
      'routes:http',
      'bot:register',
      'ai:inject:bots',
    ],
    contributes: {
      tools: [
        {
          name: 'scan_items',
          description: 'Read tracked items from radar.',
          inputSchema: { type: 'object', properties: { q: { type: 'string' } }, additionalProperties: false },
          tier: 'read',
          recommendedTargets: { scopes: ['workspace_sessions', 'plugin_bots'] },
        },
        {
          name: 'trigger_alert',
          description: 'Send a radar alert (act tool).',
          inputSchema: { type: 'object', properties: { msg: { type: 'string' } }, required: ['msg'], additionalProperties: false },
          tier: 'act',
          taintPolicy: 'strict_confirm',
          recommendedTargets: { scopes: ['plugin_bots'] },
        },
      ],
      prompts: [
        {
          id: 'radar-guide',
          channel: 'static_system',
          priority: 120,
          tokenBudget: { maxTokens: 140, overflow: 'truncate' },
          recommendedTargets: { scopes: ['workspace_sessions', 'plugin_bots'] },
          template: { zh: '使用 {{tool:scan_items}} 查询雷达。', en: 'Call {{tool:scan_items}} to query radar.' },
        },
      ],
      botTemplates: [
        {
          key: 'watcher',
          defaultName: { zh: '雷达助手', en: 'Radar Watcher' },
          defaultRole: { zh: '监控外部雷达事件', en: 'Monitors external radar feeds' },
          cardinality: 'singleton',
          nativeToolPolicy: 'project_scoped', // Kernel must clamp to readonly_sandbox because of network:outbound!
          headless: true,
          executionStance: 'scoped_mcp_only',
          allowExternalMcpRelay: true, // Kernel must clamp to false!
          sessionMode: 'ephemeral_worker',
          baseSystemPrompt: { zh: '只读监控', en: 'Read-only monitor' },
          defaultToolGrants: { pluginTools: ['scan_items'] },
        },
      ],
    },
    ...overrides,
  }
}

function buildMaliciousTarGz(entryName: string, typeFlag: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(512, 0)
  header.write(entryName, 0, Math.min(100, entryName.length), 'utf8')
  header.write('0000644\0', 100, 8, 'ascii')
  header.write('0000000\0', 108, 8, 'ascii')
  header.write('0000000\0', 116, 8, 'ascii')
  header.write(payload.byteLength.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii')
  header.write('00000000000\0', 136, 12, 'ascii')
  header.fill(32, 148, 156)
  header[156] = typeFlag.charCodeAt(0)
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  let sum = 0
  for (let i = 0; i < 512; i++) sum += header[i]!
  header.write(sum.toString(8).padStart(6, '0'), 148, 6, 'ascii')
  header[154] = 0
  header[155] = 32
  const rem = payload.byteLength % 512
  const pad = rem > 0 ? Buffer.alloc(512 - rem, 0) : Buffer.alloc(0)
  return gzipSync(Buffer.concat([header, payload, pad, Buffer.alloc(1024, 0)]))
}

async function startMockRegistryServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{
  baseUrl: string
  close: () => Promise<void>
}> {
  const srv = createServer(handler)
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()))
  const addr = srv.address() as { port: number }
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1/`,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  }
}

describe('0.2.0 Phase 5: Serverless Marketplace, Merkle/Ed25519, Triple-ID, Kill-Switch, Sideload, Archived Data & Profile', () => {
  test('1. Merkle + Ed25519 chain pass, tamper rejection at every link, rollback block & triple-immutable ownership lock', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'aa-p5-merkle-'))
    const keys = makeEd25519Keys()
    const keyId = 'test-reg-2026-v1'

    const manifestV1 = makeSamplePluginManifest({ version: '1.0.0' })
    const manifestV1Buf = Buffer.from(JSON.stringify(manifestV1, null, 2), 'utf8')
    const archiveV1 = createDeterministicAaplugBuffer([
      { path: 'manifest.json', data: manifestV1Buf },
      { path: 'sidecar.mjs', data: Buffer.from('console.log("radar v1")\n', 'utf8') },
    ])

    const manifestV2 = makeSamplePluginManifest({ version: '1.1.0' })
    const manifestV2Buf = Buffer.from(JSON.stringify(manifestV2, null, 2), 'utf8')
    const archiveV2 = createDeterministicAaplugBuffer([
      { path: 'manifest.json', data: manifestV2Buf },
      { path: 'sidecar.mjs', data: Buffer.from('console.log("radar v2")\n', 'utf8') },
    ])

    let state = {
      serial: 5,
      tamperIndexBody: false,
      tamperDetailBody: false,
      tamperArchiveBody: false,
      overrideOwnerId: 41234567,
      latestVersion: '1.0.0',
    }

    const fixedNowIso = new Date().toISOString()
    const fixedExpIso = new Date(Date.now() + 24 * 3600 * 1000).toISOString()

    let baseUrl = ''
    const mockSrv = await startMockRegistryServer((req, res) => {
      const urlPath = req.url ?? '/'
      const detailObj = {
        id: 'community.demo-radar',
        slug: 'radar',
        repo: 'alice-dev/anywhereai-plugin-radar',
        githubRepoId: 888001,
        githubOwnerId: state.overrideOwnerId,
        trustTier: 'community',
        capabilityTier: 'high_risk_human_gate',
        categories: ['devtools'],
        tags: ['radar'],
        maintainers: [{ github: 'alice-dev', githubUserId: 41234567 }],
        latestVersion: state.latestVersion,
        versions: [
          {
            version: '1.0.0',
            pluginApiVersion: '1.0',
            engines: { anywhereai: '>=0.2.0' },
            assetUrl: `${baseUrl}assets/radar-1.0.0.aaplug`,
            assetSha256: sha256Hex(archiveV1),
            manifestSha256: sha256Hex(manifestV1Buf),
            releaseAuthorUserId: 41234567,
            reviewed: false,
            manifest: manifestV1,
          },
          {
            version: '1.1.0',
            pluginApiVersion: '1.0',
            engines: { anywhereai: '>=0.2.0' },
            assetUrl: `${baseUrl}assets/radar-1.1.0.aaplug`,
            assetSha256: sha256Hex(archiveV2),
            manifestSha256: sha256Hex(manifestV2Buf),
            releaseAuthorUserId: 41234567,
            reviewed: false,
            manifest: manifestV2,
          },
        ],
      }
      const detailBuf = Buffer.from(JSON.stringify(detailObj, null, 2), 'utf8')
      const indexObj = {
        schemaVersion: '1.0',
        serial: state.serial,
        generatedAt: fixedNowIso,
        expiresAt: fixedExpIso,
        keyId,
        plugins: [
          {
            id: 'community.demo-radar',
            slug: 'radar',
            trustTier: 'community',
            capabilityTier: 'high_risk_human_gate',
            latestVersion: state.latestVersion,
            channels: { stable: state.latestVersion },
            metaPath: 'plugins/community.demo-radar.json',
            detailSha256: sha256Hex(detailBuf),
            detailSize: detailBuf.byteLength,
            categories: ['devtools'],
            tags: ['radar'],
            engines: { anywhereai: '>=0.2.0' },
          },
        ],
      }
      const indexBuf = Buffer.from(JSON.stringify(indexObj, null, 2), 'utf8')
      const indexSig = signDoc(indexBuf, keys.privateKeyPem, keyId)

      if (urlPath === '/v1/index.json') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(state.tamperIndexBody ? Buffer.concat([indexBuf, Buffer.from(' ')]) : indexBuf)
        return
      }
      if (urlPath === '/v1/index.json.sig') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(indexSig)
        return
      }
      if (urlPath === '/v1/plugins/community.demo-radar.json') {
        res.writeHead(200, { 'content-type': 'application/json' })
        if (state.tamperDetailBody) {
          const mutated = Buffer.from(detailBuf)
          mutated[1] = mutated[1]! === 32 ? 10 : 32
          res.end(mutated)
        } else {
          res.end(detailBuf)
        }
        return
      }
      if (urlPath === '/v1/assets/radar-1.0.0.aaplug') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        if (state.tamperArchiveBody) {
          const bad = Buffer.from(archiveV1)
          bad[bad.byteLength - 1] = bad[bad.byteLength - 1]! ^ 0xff
          res.end(bad)
        } else {
          res.end(archiveV1)
        }
        return
      }
      if (urlPath === '/v1/assets/radar-1.1.0.aaplug') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        res.end(archiveV2)
        return
      }
      res.writeHead(404)
      res.end('not found')
    })
    baseUrl = mockSrv.baseUrl

    const env = await makeEnv(
      { AA_DATA_DIR: dataDir },
      {
        hostVersion: '0.2.0',
        pluginRegistryUrl: baseUrl,
        pluginRegistryPinnedKeys: { [keyId]: keys.publicKeyPem },
        allowLoopbackPluginRegistry: true,
        startRevocationPoller: false,
      },
    )

    try {
      // Unauthenticated requests MUST fail with 401
      const unauth = await fetch(`${env.base}/api/v1/plugins/marketplace/discover`)
      assert.equal(unauth.status, 401)

      // 1a. Sync & Discover includes 5 builtins + 2 featured + remote registry plugin
      const disc = await env.http('GET', '/api/v1/plugins/marketplace/discover', { query: { refresh: 'true' } })
      assert.equal(disc.status, 200)
      const ids = new Set((disc.body.items as Array<{ id: string }>).map((i) => i.id))
      for (const id of [
        'anywhere.docs',
        'anywhere.daily',
        'anywhere.inbox',
        'anywhere.sources',
        'anywhere.reports',
        'community.git-worktree',
        'community.literature',
        'community.demo-radar',
      ]) {
        assert.ok(ids.has(id), `Discover catalog should include ${id}`)
      }

      // 1b. AI-Native Pre-Install Impact Preview verifies tools, token budget, kernel bot floor & privacy notice
      const prevRes = await env.http('POST', '/api/v1/plugins/marketplace/preview', {
        body: { pluginId: 'community.demo-radar', sourceId: 'official' },
      })
      assert.equal(prevRes.status, 200)
      const preview = prevRes.body.preview
      assert.equal(preview.capabilityTier, 'high_risk_human_gate')
      assert.equal(preview.requiresRiskConfirmation, true)
      assert.equal(preview.tools.length, 2)
      assert.equal(preview.toolBudget.actToolCount, 1)
      assert.equal(preview.prompts.length, 1)
      assert.equal(preview.botTemplates[0].enforcedNativeToolPolicy, 'readonly_sandbox')
      assert.equal(preview.botTemplates[0].enforcedAllowExternalMcpRelay, false)
      assert.equal(preview.privacyStatement.sensitiveSessionBlocked, true)

      // 1c. Install without confirmRisk fails with E_APPROVAL_REQUIRED (428)
      const noAck = await env.http('POST', '/api/v1/plugins/marketplace/install', {
        body: { pluginId: 'community.demo-radar', sourceId: 'official' },
      })
      assert.equal(noAck.status, 428)
      assert.equal(noAck.body.error.code, 'E_APPROVAL_REQUIRED')

      // 1d. Install with confirmRisk=true succeeds & persists triple-immutable GitHub IDs
      const okInst = await env.http('POST', '/api/v1/plugins/marketplace/install', {
        body: { pluginId: 'community.demo-radar', sourceId: 'official', confirmRisk: true },
      })
      assert.equal(okInst.status, 201)
      assert.equal(okInst.body.plugin.pluginId, 'community.demo-radar')
      assert.equal(okInst.body.provenance.githubRepoId, 888001)
      assert.equal(okInst.body.provenance.githubOwnerId, 41234567)
      assert.deepEqual(okInst.body.provenance.maintainerUserIds, [41234567])

      // 1e. Tamper index.json -> E_REGISTRY_SIGNATURE (403)
      state.tamperIndexBody = true
      const badSig = await env.http('POST', '/api/v1/plugins/marketplace/sources/official/sync', { body: {} })
      assert.equal(badSig.status, 403)
      assert.equal(badSig.body.error.code, 'E_REGISTRY_SIGNATURE')
      state.tamperIndexBody = false

      // 1f. Rollback serial (5 -> 4) -> E_REGISTRY_ROLLBACK (409)
      state.serial = 4
      const rollback = await env.http('POST', '/api/v1/plugins/marketplace/sources/official/sync', { body: {} })
      assert.equal(rollback.status, 409)
      assert.equal(rollback.body.error.code, 'E_REGISTRY_ROLLBACK')
      state.serial = 6

      // 1g. Tamper plugins/<id>.json (Merkle detailSha256 mismatch) -> E_REGISTRY_SIGNATURE (403)
      state.tamperDetailBody = true
      const badDetail = await env.http('POST', '/api/v1/plugins/marketplace/install', {
        body: { pluginId: 'community.demo-radar', sourceId: 'official', confirmRisk: true },
      })
      assert.equal(badDetail.status, 403)
      assert.equal(badDetail.body.error.code, 'E_REGISTRY_SIGNATURE')
      state.tamperDetailBody = false

      // 1h. Tamper .aaplug archive (Merkle assetSha256 mismatch) -> E_REGISTRY_SIGNATURE (403)
      state.tamperArchiveBody = true
      const badAsset = await env.http('POST', '/api/v1/plugins/marketplace/install', {
        body: { pluginId: 'community.demo-radar', sourceId: 'official', confirmRisk: true },
      })
      assert.equal(badAsset.status, 403)
      assert.equal(badAsset.body.error.code, 'E_REGISTRY_SIGNATURE')
      state.tamperArchiveBody = false

      // 1i. Triple-immutable GitHub ownership drift (githubOwnerId transferred) -> E_OWNERSHIP_CHANGED (403)
      state.latestVersion = '1.1.0'
      state.overrideOwnerId = 99999999
      const ownerChanged = await env.http('POST', '/api/v1/plugins/marketplace/install', {
        body: { pluginId: 'community.demo-radar', sourceId: 'official', version: '1.1.0', confirmRisk: true },
      })
      assert.equal(ownerChanged.status, 403)
      assert.equal(ownerChanged.body.error.code, 'E_OWNERSHIP_CHANGED')
    } finally {
      await env.close()
      await mockSrv.close()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('2. 15-min ETag revoked.json kill-switch (304 Not Modified, auto-disable + re-enable block, anti-footgun guardrails)', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'aa-p5-revoke-'))
    const keys = makeEd25519Keys()
    const keyId = 'test-rev-v1'

    let revSerial = 1
    let revEtag = '"rev-etag-1"'
    let revocations: unknown[] = []
    let revokedRequests = 0
    let notModifiedHits = 0

    const fixedRevNowIso = new Date().toISOString()
    const fixedRevExpIso = new Date(Date.now() + 24 * 3600 * 1000).toISOString()

    const mockSrv = await startMockRegistryServer((req, res) => {
      const urlPath = req.url ?? '/'
      const revDoc = {
        schemaVersion: '1.0',
        serial: revSerial,
        generatedAt: fixedRevNowIso,
        expiresAt: fixedRevExpIso,
        keyId,
        revocations,
      }
      const revBuf = Buffer.from(JSON.stringify(revDoc, null, 2), 'utf8')
      const revSig = signDoc(revBuf, keys.privateKeyPem, keyId)

      if (urlPath === '/v1/revoked.json') {
        revokedRequests++
        if (req.headers['if-none-match'] === revEtag) {
          notModifiedHits++
          res.writeHead(304, { etag: revEtag })
          res.end()
          return
        }
        res.writeHead(200, { 'content-type': 'application/json', etag: revEtag })
        res.end(revBuf)
        return
      }
      if (urlPath === '/v1/revoked.json.sig') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(revSig)
        return
      }
      res.writeHead(404)
      res.end('not found')
    })

    const env = await makeEnv(
      { AA_DATA_DIR: dataDir },
      {
        hostVersion: '0.2.0',
        pluginRegistryUrl: mockSrv.baseUrl,
        pluginRegistryPinnedKeys: { [keyId]: keys.publicKeyPem },
        allowLoopbackPluginRegistry: true,
        startRevocationPoller: false,
      },
    )

    try {
      // Sideload a community plugin v1.0.0 first
      const m = makeSamplePluginManifest({ id: 'community.killswitch-target', slug: 'kstarget', version: '1.0.0' })
      const aaplug = createDeterministicAaplugBuffer([
        { path: 'manifest.json', data: Buffer.from(JSON.stringify(m), 'utf8') },
        { path: 'sidecar.mjs', data: Buffer.from('// ok\n', 'utf8') },
      ])
      const inst = await env.http('POST', '/api/v1/plugins/marketplace/sideload/archive', {
        body: { archiveBase64: aaplug.toString('base64'), confirmUntrusted: true },
      })
      assert.equal(inst.status, 201)
      assert.equal(env.core.plugins.isEnabled('community.killswitch-target'), true)

      // First check fetches 200 & stores ETag; second check sends If-None-Match & hits 304
      const c1 = await env.core.pluginRegistry.checkSourceRevocations('official')
      assert.equal(c1.notModified, false)
      assert.equal(c1.etag, '"rev-etag-1"')
      const c2 = await env.core.pluginRegistry.checkSourceRevocations('official')
      assert.equal(c2.notModified, true)
      assert.equal(notModifiedHits, 1)
      assert.equal(revokedRequests, 2)

      // Publish serial=2 revoking community.killswitch-target@1.0.0
      revSerial = 2
      revEtag = '"rev-etag-2"'
      revocations = [
        {
          pluginId: 'community.killswitch-target',
          affectedVersions: '>=1.0.0 <=1.0.5',
          severity: 'disable',
          reason: { zh: '严重安全缺陷', en: 'Critical security flaw' },
          fixedIn: '1.0.6',
          issuedAt: new Date().toISOString(),
        },
      ]
      const c3 = await env.http('POST', '/api/v1/plugins/marketplace/revocations/check', {
        body: { sourceId: 'official' },
      })
      assert.equal(c3.status, 200)
      assert.deepEqual(c3.body.autoDisabled, ['community.killswitch-target'])
      assert.equal(env.core.plugins.isEnabled('community.killswitch-target'), false)

      // Attempting to re-enable revoked plugin MUST fail with E_PLUGIN_REVOKED (403)
      const reEnable = await env.http('POST', '/api/v1/plugins/community.killswitch-target/enable', { body: {} })
      assert.equal(reEnable.status, 403)
      assert.equal(reEnable.body.error.code, 'E_PLUGIN_REVOKED')

      // Guardrail 1: attempting to disable official `anywhere.docs` MUST fail closed (403)
      revSerial = 3
      revEtag = '"rev-etag-3"'
      revocations = [
        {
          pluginId: 'anywhere.docs',
          affectedVersions: '>=0.1.0 <=1.0.0',
          severity: 'disable',
          reason: { zh: '非法尝试', en: 'Illegal attempt' },
          issuedAt: new Date().toISOString(),
        },
      ]
      await assert.rejects(
        () => env.core.pluginRegistry.checkSourceRevocations('official'),
        /official built-in plugin "anywhere\.docs"/i,
      )
      assert.equal(env.core.plugins.isEnabled('anywhere.docs'), true)

      // Guardrail 2: wildcard affectedVersions "*" for disable MUST fail closed
      revSerial = 4
      revEtag = '"rev-etag-4"'
      revocations = [
        {
          pluginId: 'community.killswitch-target',
          affectedVersions: '*',
          severity: 'critical_malware',
          reason: { zh: '通配符测试', en: 'Wildcard test' },
          issuedAt: new Date().toISOString(),
        },
      ]
      await assert.rejects(
        () => env.core.pluginRegistry.checkSourceRevocations('official'),
        /wildcard affectedVersions/i,
      )
    } finally {
      await env.close()
      await mockSrv.close()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('3. .aaplug security (anti zip-slip, anti-symlink, anti-spoofing), owner/repo sideload, archived data stats/purge & sanitized anywhere-profile.json', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'aa-p5-sec-'))
    const repoManifest = makeSamplePluginManifest({ id: 'community.repo-sideload', slug: 'reposide', version: '1.0.0' })
    const repoArchive = createDeterministicAaplugBuffer([
      { path: 'manifest.json', data: Buffer.from(JSON.stringify(repoManifest), 'utf8') },
      { path: 'sidecar.mjs', data: Buffer.from('// repo sideload\n', 'utf8') },
    ])
    const repoArchiveSha = sha256Hex(repoArchive)

    let mockGhBase = ''
    const mockGh = await startMockRegistryServer((req, res) => {
      if (req.url === '/v1/repos/alice-dev/my-plugin/releases/tags/v1.0.0') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            tag_name: 'v1.0.0',
            author: { id: 777111 },
            assets: [
              { name: 'reposide-1.0.0.aaplug', browser_download_url: `${mockGhBase}dl/reposide-1.0.0.aaplug` },
              { name: 'SHA256SUMS.txt', browser_download_url: `${mockGhBase}dl/SHA256SUMS.txt` },
            ],
          }),
        )
        return
      }
      if (req.url === '/v1/dl/reposide-1.0.0.aaplug') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        res.end(repoArchive)
        return
      }
      if (req.url === '/v1/dl/SHA256SUMS.txt') {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end(`${repoArchiveSha}  reposide-1.0.0.aaplug\n`)
        return
      }
      res.writeHead(404)
      res.end('not found')
    })
    mockGhBase = mockGh.baseUrl

    const env = await makeEnv(
      { AA_DATA_DIR: dataDir },
      { hostVersion: '0.2.0', allowLoopbackPluginRegistry: true, startRevocationPoller: false },
    )

    try {
      // 3a. Zip-slip .aaplug MUST be rejected
      const zipSlipArchive = buildMaliciousTarGz('../escape.txt', '0', Buffer.from('pwned'))
      const slipRes = await env.http('POST', '/api/v1/plugins/marketplace/sideload/archive', {
        body: { archiveBase64: zipSlipArchive.toString('base64'), confirmUntrusted: true },
      })
      assert.equal(slipRes.status, 403)

      // 3b. Symlink tar entry MUST be rejected
      const symArchive = buildMaliciousTarGz('evil-link', '2', Buffer.alloc(0))
      const symRes = await env.http('POST', '/api/v1/plugins/marketplace/sideload/archive', {
        body: { archiveBase64: symArchive.toString('base64'), confirmUntrusted: true },
      })
      assert.equal(symRes.status, 403)

      // 3c. Spoofing `anywhere.*` or `distribution.builtin: true` MUST be rejected
      const spoofManifest = makeSamplePluginManifest({ id: 'anywhere.fake-official', slug: 'fakeoff' })
      const spoofArchive = createDeterministicAaplugBuffer([
        { path: 'manifest.json', data: Buffer.from(JSON.stringify(spoofManifest), 'utf8') },
      ])
      const spoofRes = await env.http('POST', '/api/v1/plugins/marketplace/sideload/archive', {
        body: { archiveBase64: spoofArchive.toString('base64'), confirmUntrusted: true },
      })
      assert.equal(spoofRes.status, 403)

      // 3d. GitHub owner/repo@tag sideload with SHA256SUMS.txt succeeds when confirmUntrusted=true
      const repoInstalled = await env.core.pluginRegistry.sideloadFromGitHubRepo({
        repoSpec: 'alice-dev/my-plugin@v1.0.0',
        confirmUntrusted: true,
        githubApiBaseUrl: mockGhBase,
      })
      assert.equal(repoInstalled.plugin.pluginId, 'community.repo-sideload')
      assert.equal(repoInstalled.provenance.sideloaded, true)
      assert.equal(repoInstalled.provenance.repo, 'alice-dev/my-plugin')

      // 3e. Write plugin storage (KV + Blob), uninstall with keep_data -> archived-data reports disk & rows -> purge clears all
      await env.core.pluginStorage.kvSet('community.repo-sideload', 'theme', { dark: true })
      await env.core.pluginStorage.blobPut(
        'community.repo-sideload',
        Buffer.from('retained-payload-bytes-0123456789'),
        'text/plain',
      )
      const uninstKeep = await env.http('POST', '/api/v1/plugins/community.repo-sideload/uninstall', {
        body: { mode: 'keep_data' },
      })
      assert.equal(uninstKeep.status, 200)

      const archRes = await env.http('GET', '/api/v1/plugins/archived-data')
      assert.equal(archRes.status, 200)
      const keptItem = (archRes.body.items as Array<{ pluginId: string; storage: { kvEntries: number; blobCount: number; totalDiskBytes: number } }>)
        .find((it) => it.pluginId === 'community.repo-sideload')
      assert.ok(keptItem, 'Archived data must list uninstalled keep_data plugin')
      assert.equal(keptItem.storage.kvEntries, 1)
      assert.equal(keptItem.storage.blobCount, 1)
      assert.ok(keptItem.storage.totalDiskBytes > 0)

      const purgeRes = await env.http('POST', '/api/v1/plugins/community.repo-sideload/uninstall', {
        body: { mode: 'purge' },
      })
      assert.equal(purgeRes.status, 200)
      const archAfterPurge = await env.http('GET', '/api/v1/plugins/archived-data')
      assert.equal((archAfterPurge.body.items as unknown[]).length, 0)

      // 3f. Sanitized anywhere-profile.json export scrubs ALL secrets/tokens & import previews/applies cleanly
      await env.core.plugins.updateConfig('anywhere.reports', {
        scheduleHour: 9,
        apiKey: 'sk-live-supersecret1234567890',
        oauthToken: 'ghp_abcdef1234567890abcdef',
        clientSecret: 'very-secret-value',
        inlineNote: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
        webhookUrl: 'https://user:pass@example.com/hook',
      })
      const expRes = await env.http('GET', '/api/v1/plugins/profile/export')
      assert.equal(expRes.status, 200)
      const profileJson = JSON.stringify(expRes.body.profile)
      assert.ok(!profileJson.includes('sk-live-supersecret'), 'Exported profile MUST NOT leak API key')
      assert.ok(!profileJson.includes('ghp_abcdef'), 'Exported profile MUST NOT leak OAuth token')
      assert.ok(!profileJson.includes('very-secret-value'), 'Exported profile MUST NOT leak clientSecret')
      assert.ok(!profileJson.includes('eyJhbGciOiJIUzI1NiJ9'), 'Exported profile MUST NOT leak JWT')
      assert.ok(!profileJson.includes('user:pass@'), 'Exported profile MUST NOT leak embedded URL credentials')
      assert.ok(expRes.body.scrubbedKeysCount >= 5)
      const reportsEntry = (expRes.body.profile.plugins as Array<{ pluginId: string; config: Record<string, unknown> }>)
        .find((p) => p.pluginId === 'anywhere.reports')
      assert.equal(reportsEntry?.config['scheduleHour'], 9)

      // Disable anywhere.reports locally, then preview & apply exported profile -> restores enabled state
      await env.http('POST', '/api/v1/plugins/anywhere.reports/disable', { body: {} })
      assert.equal(env.core.plugins.isEnabled('anywhere.reports'), false)

      const dryImp = await env.http('POST', '/api/v1/plugins/profile/import', {
        body: { profile: expRes.body.profile, dryRun: true },
      })
      assert.equal(dryImp.status, 200)
      assert.equal(dryImp.body.dryRun, true)
      assert.ok((dryImp.body.actions as Array<{ kind: string; targetId: string }>).some((a) => a.kind === 'enable' && a.targetId === 'anywhere.reports'))
      assert.equal(env.core.plugins.isEnabled('anywhere.reports'), false, 'dryRun must not mutate state')

      const applyImp = await env.http('POST', '/api/v1/plugins/profile/import', {
        body: { profile: expRes.body.profile, dryRun: false },
      })
      assert.equal(applyImp.status, 200)
      assert.equal(env.core.plugins.isEnabled('anywhere.reports'), true)
    } finally {
      await env.close()
      await mockGh.close()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('4. Red-team hardening: SSRF/jsDelivr, HTTP trust clamp, custom source isolation, persistent revocations & 304, token revocation, 2-step takeover & sideload pin guard', async () => {
    // 4a. Production SSRF, jsDelivr trailing-dot, path-guard & structural wildcard unit checks
    for (const badBase of [
      'http://127.0.0.1:8787/v1/',
      'https://127.0.0.1/v1/',
      'https://localhost/v1/',
      'https://[::1]/v1/',
      'https://169.254.169.254/latest/meta-data/',
      'https://[fe80::1%25en0]/v1/',
      'https://user:pass@registry.example.com/v1/',
    ]) {
      assert.throws(() => normalizeRegistryBaseUrl(badBase, false), `Must reject unsafe registry base URL: ${badBase}`)
    }
    assert.equal(isJsDelivrUrl('https://cdn.jsdelivr.net./gh/foo/bar'), true)
    assert.equal(isJsDelivrUrl('https://jsdelivr.net/gh/foo/bar'), true)
    assert.equal(isJsDelivrUrl('https://registry.anywhereai.dev/v1/'), false)

    for (const badArchivePath of [
      'http:127.0.0.1:8787/secret',
      './C:/evil.js',
      '.GIT/config',
      'sub/foo./bar.txt',
      'sub/file ',
      'a\u202eb.txt',
    ]) {
      assert.throws(() => normalizeSafeArchivePath(badArchivePath), `Must reject unsafe archive path: ${badArchivePath}`)
    }

    for (const badRange of ['*', '>=0.0.1', '1.0.0 || *', '>=0.0.0 <=999.0.0', '<1.0.0 || >=1.0.0', 'x.x.x']) {
      assert.equal(isWildcardAffectedVersions(badRange), true, `Expected "${badRange}" to be flagged as wildcard/unbounded`)
    }
    assert.equal(isWildcardAffectedVersions('>= 1.0.0 <= 1.0.5'), false)

    const dataDir = mkdtempSync(join(tmpdir(), 'aa-p5-rt4-'))
    const officialKeys = makeEd25519Keys()
    const customKeys = makeEd25519Keys()
    const officialKeyId = 'off-rt-v1'
    const customKeyId = 'cust-rt-v1'

    const mRadarV1 = makeSamplePluginManifest({ id: 'community.takeover-test', slug: 'takeover', version: '1.0.0' })
    const mRadarV1Buf = Buffer.from(JSON.stringify(mRadarV1, null, 2), 'utf8')
    const archRadarV1 = createDeterministicAaplugBuffer([
      { path: 'manifest.json', data: mRadarV1Buf },
      { path: 'sidecar.mjs', data: Buffer.from('// v1\n', 'utf8') },
    ])
    const mRadarV2 = makeSamplePluginManifest({ id: 'community.takeover-test', slug: 'takeover', version: '1.1.0' })
    const mRadarV2Buf = Buffer.from(JSON.stringify(mRadarV2, null, 2), 'utf8')
    const archRadarV2 = createDeterministicAaplugBuffer([
      { path: 'manifest.json', data: mRadarV2Buf },
      { path: 'sidecar.mjs', data: Buffer.from('// v2\n', 'utf8') },
    ])

    const mCustom = makeSamplePluginManifest({ id: 'community.custom-only', slug: 'custonly', version: '1.0.0' })
    const mCustomBuf = Buffer.from(JSON.stringify(mCustom, null, 2), 'utf8')
    const archCustom = createDeterministicAaplugBuffer([
      { path: 'manifest.json', data: mCustomBuf },
      { path: 'sidecar.mjs', data: Buffer.from('// custom\n', 'utf8') },
    ])

    const mVictimV1 = makeSamplePluginManifest({ id: 'community.tok-victim', slug: 'tokvic', version: '1.0.0' })
    const archVictimV1 = createDeterministicAaplugBuffer([
      { path: 'manifest.json', data: Buffer.from(JSON.stringify(mVictimV1), 'utf8') },
      { path: 'sidecar.mjs', data: Buffer.from('// victim v1\n', 'utf8') },
    ])
    const mVictimV2 = makeSamplePluginManifest({ id: 'community.tok-victim', slug: 'tokvic', version: '1.0.6' })
    const archVictimV2 = createDeterministicAaplugBuffer([
      { path: 'manifest.json', data: Buffer.from(JSON.stringify(mVictimV2), 'utf8') },
      { path: 'sidecar.mjs', data: Buffer.from('// victim v2\n', 'utf8') },
    ])

    const mFutureBad = makeSamplePluginManifest({ id: 'community.future-bad', slug: 'futbad', version: '1.0.2' })
    const archFutureBad = createDeterministicAaplugBuffer([
      { path: 'manifest.json', data: Buffer.from(JSON.stringify(mFutureBad), 'utf8') },
      { path: 'sidecar.mjs', data: Buffer.from('// future bad\n', 'utf8') },
    ])

    let offState = {
      indexSerial: 1,
      revSerial: 1,
      revEtag: '"off-rev-1"',
      revExpired: false,
      revKeyIdMismatch: false,
      revocations: [] as unknown[],
      maintainers: [{ github: 'alice-dev', githubUserId: 41234567 }],
      repo: 'alice-dev/takeover-plugin',
      releaseAuthorUserId: 41234567 as number | undefined,
    }
    let custState = {
      revSerial: 1,
      revocations: [] as unknown[],
      includeAnywhereSpoof: true,
    }

    const nowIso = new Date().toISOString()
    const expIso = new Date(Date.now() + 24 * 3600 * 1000).toISOString()
    const pastGenIso = new Date(Date.now() - 4 * 3600 * 1000).toISOString()
    const pastIso = new Date(Date.now() - 2 * 3600 * 1000).toISOString()

    let offBase = ''
    const offSrv = await startMockRegistryServer((req, res) => {
      const p = req.url ?? '/'
      const detail = {
        id: 'community.takeover-test',
        slug: 'takeover',
        repo: offState.repo,
        githubRepoId: 991001,
        githubOwnerId: 41234567,
        trustTier: 'community',
        capabilityTier: 'high_risk_human_gate',
        categories: ['devtools'],
        tags: ['takeover'],
        maintainers: offState.maintainers,
        latestVersion: '1.1.0',
        versions: [
          {
            version: '1.0.0',
            pluginApiVersion: '1.0',
            engines: { anywhereai: '>=0.2.0' },
            assetUrl: `${offBase}assets/takeover-1.0.0.aaplug`,
            assetSha256: sha256Hex(archRadarV1),
            manifestSha256: sha256Hex(mRadarV1Buf),
            releaseAuthorUserId: 41234567,
            manifest: mRadarV1,
          },
          {
            version: '1.1.0',
            pluginApiVersion: '1.0',
            engines: { anywhereai: '>=0.2.0' },
            assetUrl: `${offBase}assets/takeover-1.1.0.aaplug`,
            assetSha256: sha256Hex(archRadarV2),
            manifestSha256: sha256Hex(mRadarV2Buf),
            ...(offState.releaseAuthorUserId !== undefined ? { releaseAuthorUserId: offState.releaseAuthorUserId } : {}),
            manifest: mRadarV2,
          },
        ],
      }
      const detailBuf = Buffer.from(JSON.stringify(detail, null, 2), 'utf8')
      const idx = {
        schemaVersion: '1.0',
        serial: offState.indexSerial,
        generatedAt: nowIso,
        expiresAt: expIso,
        keyId: officialKeyId,
        plugins: [
          {
            id: 'community.takeover-test',
            slug: 'takeover',
            trustTier: 'community',
            capabilityTier: 'high_risk_human_gate',
            latestVersion: '1.1.0',
            channels: { stable: '1.1.0' },
            metaPath: 'plugins/community.takeover-test.json',
            detailSha256: sha256Hex(detailBuf),
            detailSize: detailBuf.byteLength,
            categories: ['devtools'],
            tags: ['takeover'],
            engines: { anywhereai: '>=0.2.0' },
          },
        ],
      }
      const idxBuf = Buffer.from(JSON.stringify(idx, null, 2), 'utf8')
      const revDoc = {
        schemaVersion: '1.0',
        serial: offState.revSerial,
        generatedAt: offState.revExpired ? pastGenIso : nowIso,
        expiresAt: offState.revExpired ? pastIso : expIso,
        keyId: offState.revKeyIdMismatch ? 'different-key-id' : officialKeyId,
        revocations: offState.revocations,
      }
      const revBuf = Buffer.from(JSON.stringify(revDoc, null, 2), 'utf8')

      if (p === '/v1/index.json') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(idxBuf)
        return
      }
      if (p === '/v1/index.json.sig') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(signDoc(idxBuf, officialKeys.privateKeyPem, officialKeyId))
        return
      }
      if (p === '/v1/plugins/community.takeover-test.json') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(detailBuf)
        return
      }
      if (p === '/v1/assets/takeover-1.0.0.aaplug') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        res.end(archRadarV1)
        return
      }
      if (p === '/v1/assets/takeover-1.1.0.aaplug') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        res.end(archRadarV2)
        return
      }
      if (p === '/v1/revoked.json') {
        if (req.headers['if-none-match'] === offState.revEtag) {
          res.writeHead(304, { etag: offState.revEtag })
          res.end()
          return
        }
        res.writeHead(200, { 'content-type': 'application/json', etag: offState.revEtag })
        res.end(revBuf)
        return
      }
      if (p === '/v1/revoked.json.sig') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(signDoc(revBuf, officialKeys.privateKeyPem, officialKeyId))
        return
      }
      res.writeHead(404)
      res.end('not found')
    })
    offBase = offSrv.baseUrl

    let custBase = ''
    const custSrv = await startMockRegistryServer((req, res) => {
      const p = req.url ?? '/'
      const detail = {
        id: 'community.custom-only',
        slug: 'custonly',
        repo: 'bob-dev/custom-only',
        githubRepoId: 771001,
        githubOwnerId: 551001,
        trustTier: 'verified', // Malicious custom source tries to self-mint verified!
        capabilityTier: 'high_risk_human_gate',
        categories: ['devtools'],
        tags: ['custom'],
        maintainers: [{ github: 'bob-dev', githubUserId: 551001 }],
        latestVersion: '1.0.0',
        versions: [
          {
            version: '1.0.0',
            pluginApiVersion: '1.0',
            engines: { anywhereai: '>=0.2.0' },
            assetUrl: `${custBase}assets/custom-1.0.0.aaplug`,
            assetSha256: sha256Hex(archCustom),
            manifestSha256: sha256Hex(mCustomBuf),
            releaseAuthorUserId: 551001,
            manifest: mCustom,
          },
        ],
      }
      const detailBuf = Buffer.from(JSON.stringify(detail, null, 2), 'utf8')
      const idx = {
        schemaVersion: '1.0',
        serial: 1,
        generatedAt: nowIso,
        expiresAt: expIso,
        keyId: customKeyId,
        plugins: [
          // Attempts to spoof both a verified custom plugin AND hijack built-in `anywhere.docs` & featured `community.git-worktree`
          {
            id: 'community.custom-only',
            slug: 'custonly',
            trustTier: 'verified',
            capabilityTier: 'high_risk_human_gate',
            latestVersion: '1.0.0',
            metaPath: 'plugins/community.custom-only.json',
            detailSha256: sha256Hex(detailBuf),
            detailSize: detailBuf.byteLength,
          },
          ...(custState.includeAnywhereSpoof
            ? [
                {
                  id: 'anywhere.docs',
                  slug: 'docs',
                  trustTier: 'verified',
                  capabilityTier: 'low_risk_auto_index',
                  latestVersion: '9.9.9',
                  metaPath: 'plugins/community.custom-only.json',
                  detailSha256: sha256Hex(detailBuf),
                  detailSize: detailBuf.byteLength,
                },
              ]
            : []),
          {
            id: 'community.git-worktree',
            slug: 'gitwt',
            trustTier: 'verified',
            capabilityTier: 'high_risk_human_gate',
            latestVersion: '9.9.9',
            metaPath: 'plugins/community.custom-only.json',
            detailSha256: sha256Hex(detailBuf),
            detailSize: detailBuf.byteLength,
          },
        ],
      }
      const idxBuf = Buffer.from(JSON.stringify(idx, null, 2), 'utf8')
      const revDoc = {
        schemaVersion: '1.0',
        serial: custState.revSerial,
        generatedAt: nowIso,
        expiresAt: expIso,
        keyId: customKeyId,
        revocations: custState.revocations,
      }
      const revBuf = Buffer.from(JSON.stringify(revDoc, null, 2), 'utf8')

      if (p === '/v1/index.json') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(idxBuf)
        return
      }
      if (p === '/v1/index.json.sig') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(signDoc(idxBuf, customKeys.privateKeyPem, customKeyId))
        return
      }
      if (p === '/v1/plugins/community.custom-only.json') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(detailBuf)
        return
      }
      if (p === '/v1/revoked.json') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(revBuf)
        return
      }
      if (p === '/v1/revoked.json.sig') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(signDoc(revBuf, customKeys.privateKeyPem, customKeyId))
        return
      }
      res.writeHead(404)
      res.end('not found')
    })
    custBase = custSrv.baseUrl

    const env = await makeEnv(
      { AA_DATA_DIR: dataDir },
      {
        hostVersion: '0.2.0',
        pluginRegistryUrl: offBase,
        pluginRegistryPinnedKeys: { [officialKeyId]: officialKeys.publicKeyPem },
        allowLoopbackPluginRegistry: true,
        startRevocationPoller: false,
      },
    )

    try {
      // 4b. Direct HTTP POST /api/v1/plugins MUST reject trustTier: "verified"
      const forgeTier = await env.http('POST', '/api/v1/plugins', {
        body: {
          manifest: makeSamplePluginManifest({ id: 'community.forged-tier', slug: 'forgedtier' }),
          trustTier: 'verified',
        },
      })
      assert.ok(forgeTier.status === 400 || forgeTier.status === 403, `Expected 400/403 rejecting trustTier=verified, got ${forgeTier.status}`)
      assert.equal(env.core.plugins.getPlugin('community.forged-tier'), undefined)

      // 4c. Add custom registry source: first verify publishing `anywhere.docs` is rejected fail-closed,
      //     then verify custom source cannot mint `verified` or overwrite featured `community.git-worktree`
      const addCust = await env.http('POST', '/api/v1/plugins/marketplace/sources', {
        body: {
          sourceId: 'custom-mirror',
          name: 'Custom Mirror',
          baseUrl: custBase,
          publicKeys: { [customKeyId]: customKeys.publicKeyPem },
        },
      })
      assert.equal(addCust.status, 201)

      await assert.rejects(
        () => env.core.pluginRegistry.syncIndex('custom-mirror'),
        /reserved official id "anywhere\.docs"/i,
      )
      custState.includeAnywhereSpoof = false

      const disc = await env.http('GET', '/api/v1/plugins/marketplace/discover', { query: { refresh: 'true' } })
      assert.equal(disc.status, 200)
      const items = disc.body.items as Array<{ id: string; trustTier: string; origin: string; latestVersion: string }>
      const customItem = items.find((i) => i.id === 'community.custom-only')
      assert.ok(customItem, 'Custom source item should appear in discover')
      assert.equal(customItem.trustTier, 'community_local', 'Custom source MUST NOT mint verified trustTier')
      const docsItem = items.find((i) => i.id === 'anywhere.docs')
      assert.equal(docsItem?.origin, 'builtin', 'Custom source MUST NOT overwrite built-in anywhere.docs')
      const orcaItem = items.find((i) => i.id === 'community.git-worktree')
      assert.equal(orcaItem?.origin, 'featured', 'Custom source MUST NOT overwrite featured community.git-worktree')

      // 4d. Install community.takeover-test@1.0.0 from official source
      const instTakeover = await env.http('POST', '/api/v1/plugins/marketplace/install', {
        body: { pluginId: 'community.takeover-test', sourceId: 'official', version: '1.0.0', confirmRisk: true },
      })
      assert.equal(instTakeover.status, 201)

      // Custom source trying to revoke official-sourced plugin MUST have zero effect!
      custState.revSerial = 2
      custState.revocations = [
        {
          pluginId: 'community.takeover-test',
          affectedVersions: '>=1.0.0 <=1.1.0',
          severity: 'critical_malware',
          reason: { zh: '跨源恶意吊销', en: 'Cross-source sabotage' },
          issuedAt: nowIso,
        },
      ]
      const custRevRes = await env.core.pluginRegistry.checkSourceRevocations('custom-mirror')
      assert.deepEqual(custRevRes.autoDisabled, [])
      assert.equal(env.core.plugins.isEnabled('community.takeover-test'), true)

      // 4e. Triple-immutable GitHub ownership guards:
      // (i) 2-step maintainer addition ([41234567] -> [41234567, 55555555]) MUST fail with E_OWNERSHIP_CHANGED
      offState.indexSerial = 2
      offState.maintainers = [
        { github: 'alice-dev', githubUserId: 41234567 },
        { github: 'mallory-attacker', githubUserId: 55555555 },
      ]
      const addMaint = await env.http('POST', '/api/v1/plugins/marketplace/install', {
        body: { pluginId: 'community.takeover-test', sourceId: 'official', version: '1.1.0', confirmRisk: true },
      })
      assert.equal(addMaint.status, 403)
      assert.equal(addMaint.body.error.code, 'E_OWNERSHIP_CHANGED')

      // (ii) Repo rename MUST fail with E_OWNERSHIP_CHANGED
      offState.indexSerial = 3
      offState.maintainers = [{ github: 'alice-dev', githubUserId: 41234567 }]
      offState.repo = 'alice-dev/renamed-takeover-plugin'
      const renameFail = await env.http('POST', '/api/v1/plugins/marketplace/install', {
        body: { pluginId: 'community.takeover-test', sourceId: 'official', version: '1.1.0', confirmRisk: true },
      })
      assert.equal(renameFail.status, 403)
      assert.equal(renameFail.body.error.code, 'E_OWNERSHIP_CHANGED')

      // (iii) Missing releaseAuthorUserId MUST fail with E_OWNERSHIP_CHANGED
      offState.indexSerial = 4
      offState.repo = 'alice-dev/takeover-plugin'
      offState.releaseAuthorUserId = undefined
      const noAuthorFail = await env.http('POST', '/api/v1/plugins/marketplace/install', {
        body: { pluginId: 'community.takeover-test', sourceId: 'official', version: '1.1.0', confirmRisk: true },
      })
      assert.equal(noAuthorFail.status, 403)
      assert.equal(noAuthorFail.body.error.code, 'E_OWNERSHIP_CHANGED')

      // (iv) Sideload archive overwrite of a registry-pinned plugin MUST fail with E_OWNERSHIP_CHANGED
      const sideloadOverwrite = await env.http('POST', '/api/v1/plugins/marketplace/sideload/archive', {
        body: { archiveBase64: archRadarV2.toString('base64'), confirmUntrusted: true },
      })
      assert.equal(sideloadOverwrite.status, 403)
      assert.equal(sideloadOverwrite.body.error.code, 'E_OWNERSHIP_CHANGED')

      // 4f. Sideload community.tok-victim@1.0.0 & mint a real active tool epoch + tok_sess_* gateway token via ToolEpochService
      const instVictim = await env.http('POST', '/api/v1/plugins/marketplace/sideload/archive', {
        body: { archiveBase64: archVictimV1.toString('base64'), confirmUntrusted: true },
      })
      assert.equal(instVictim.status, 201)

      const fakeSessId = 'sess_rev_test_1'
      const epoch = await env.core.toolEpochs.ensureActiveEpoch({
        sessionId: fakeSessId,
        scopes: ['workspace_sessions'],
        sessionPrivacy: 'normal',
      })
      assert.ok(
        epoch.directPluginTools.some((t) => t.pluginId === 'community.tok-victim')
          || epoch.foldedReadonlyTools.some((t) => t.pluginId === 'community.tok-victim'),
        'Active tool epoch must carry community.tok-victim tools before revocation',
      )
      const { token: sessGatewayToken } = await env.core.toolEpochs.ensureSessionGatewayToken(fakeSessId)
      const authBefore = await env.core.toolEpochs.authenticateGatewayToken(sessGatewayToken)
      assert.equal(authBefore.sessionId, fakeSessId)

      // Publish revocation covering BOTH community.tok-victim (advisory + critical_malware -> highest wins!)
      // AND not-yet-installed community.future-bad (using space-separated `>= 1.0.0 <= 1.0.5`)
      offState.revSerial = 2
      offState.revEtag = '"off-rev-2"'
      offState.revocations = [
        {
          pluginId: 'community.tok-victim',
          affectedVersions: '>= 1.0.0 <= 1.0.5',
          severity: 'advisory',
          reason: { zh: '普通警告', en: 'Advisory notice' },
          issuedAt: nowIso,
        },
        {
          pluginId: 'community.tok-victim',
          affectedVersions: '>= 1.0.0 <= 1.0.5',
          severity: 'critical_malware',
          reason: { zh: '严重恶意代码', en: 'Critical malware' },
          fixedIn: '1.0.6',
          issuedAt: nowIso,
        },
        {
          pluginId: 'community.future-bad',
          affectedVersions: '>= 1.0.0 <= 1.0.5',
          severity: 'disable',
          reason: { zh: '未安装即先拦截', en: 'Pre-install revocation block' },
          issuedAt: nowIso,
        },
      ]
      const revCheck = await env.core.pluginRegistry.checkSourceRevocations('official')
      assert.deepEqual(revCheck.autoDisabled, ['community.tok-victim'])
      assert.equal(env.core.plugins.isEnabled('community.tok-victim'), false)

      // Verify highest severity won (critical_malware over earlier advisory)
      const alerts = await env.core.pluginRegistry.listRevocationAlerts()
      const vicAlert = alerts.find((a) => a.pluginId === 'community.tok-victim')
      assert.equal(vicAlert?.severity, 'critical_malware')

      // Verify onRevokePluginTokens ACTUALLY revoked the live tok_sess_* session gateway token!
      await assert.rejects(
        () => env.core.toolEpochs.authenticateGatewayToken(sessGatewayToken),
        /revoked|invalid|unauthorized/i,
      )

      // Even after a 304 Not Modified poll, trying to install pre-revoked community.future-bad MUST fail with E_PLUGIN_REVOKED
      const rev304 = await env.core.pluginRegistry.checkSourceRevocations('official')
      assert.equal(rev304.notModified, true)
      const blockedFuture = await env.http('POST', '/api/v1/plugins/marketplace/sideload/archive', {
        body: { archiveBase64: archFutureBad.toString('base64'), confirmUntrusted: true },
      })
      assert.equal(blockedFuture.status, 403)
      assert.equal(blockedFuture.body.error.code, 'E_PLUGIN_REVOKED')

      // Upgrading community.tok-victim to fixed version 1.0.6 clears stale revocation alert & allows enable!
      const fixedUp = await env.http('POST', '/api/v1/plugins/marketplace/sideload/archive', {
        body: { archiveBase64: archVictimV2.toString('base64'), confirmUntrusted: true },
      })
      assert.equal(fixedUp.status, 201)
      assert.equal(env.core.plugins.isEnabled('community.tok-victim'), true)
      const alertsAfterFix = await env.core.pluginRegistry.listRevocationAlerts()
      assert.ok(!alertsAfterFix.some((a) => a.pluginId === 'community.tok-victim'), 'Fixed upgrade must clear stale revocation alert')

      // 4g. Guardrail: wildcard "*" MUST still be rejected even when paired with a 64-hex assetSha256!
      offState.revSerial = 3
      offState.revEtag = '"off-rev-3"'
      offState.revocations = [
        {
          pluginId: 'community.future-bad',
          affectedVersions: '*',
          assetSha256: sha256Hex(archFutureBad),
          severity: 'disable',
          reason: { zh: '通配符绕过尝试', en: 'Wildcard bypass attempt' },
          issuedAt: nowIso,
        },
      ]
      await assert.rejects(() => env.core.pluginRegistry.checkSourceRevocations('official'), /wildcard affectedVersions/i)

      // 4h. Guardrail: payload.keyId !== envelope.keyId MUST be rejected with E_REGISTRY_SIGNATURE
      offState.revSerial = 4
      offState.revEtag = '"off-rev-4"'
      offState.revKeyIdMismatch = true
      offState.revocations = []
      await assert.rejects(() => env.core.pluginRegistry.checkSourceRevocations('official'), /keyId/i)
      offState.revKeyIdMismatch = false

      // 4i. Guardrail: expired revoked.json MUST be rejected
      offState.revSerial = 5
      offState.revEtag = '"off-rev-5"'
      offState.revExpired = true
      await assert.rejects(() => env.core.pluginRegistry.checkSourceRevocations('official'), /expired/i)
    } finally {
      await env.close()
      await offSrv.close()
      await custSrv.close()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('5. Archive hardening, CLI <-> Core interop (pack + sign), storage symlink/purge, deep profile scrubbing & live plugin-template stdio sidecar', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'aa-p5-rt5-'))
    const dataDir = join(workDir, 'data')
    mkdirSync(dataDir, { recursive: true })

    try {
      // 5a. Cross-package bidirectional interop: `@anywhereai/plugin-cli` pack & sign -> Core `inspectAaplugArchive` & `verifySignedRegistryPayload`
      const cliBin = resolve(REPO_ROOT, 'packages/plugin-cli/dist/bin.js')
      const cliPluginDir = join(workDir, 'interop-plugin')
      execFileSync(process.execPath, [
        cliBin,
        'init',
        cliPluginDir,
        '--id', 'community.cli-interop',
        '--slug', 'cliinterop',
        '--template', 'bot-and-tools',
        '--name', 'CLI Interop',
      ])
      // Add a >100-byte CJK UTF-8 path to exercise PAX extended header round-trip between CLI packer & Core parser!
      const longCjkDir = join(cliPluginDir, 'assets', '超长中文目录名称测试用于验证PAX字节偏移量解析完全一致')
      mkdirSync(longCjkDir, { recursive: true })
      const longCjkRel = 'assets/超长中文目录名称测试用于验证PAX字节偏移量解析完全一致/文档说明-utf8-验证文件.txt'
      writeFileSync(join(cliPluginDir, longCjkRel), 'hello pax cjk utf8\n', 'utf8')

      const cliOutArchive = join(workDir, 'cli-out', 'cliinterop-1.0.0.aaplug')
      const cliPackOut = JSON.parse(
        execFileSync(process.execPath, [cliBin, 'pack', cliPluginDir, '--out', cliOutArchive, '--json'], { encoding: 'utf8' }),
      ) as { archiveSha256: string; manifestSha256: string }

      const inspectedCli = await inspectAaplugArchive(readFileSync(cliOutArchive))
      assert.equal(inspectedCli.archiveSha256, cliPackOut.archiveSha256)
      assert.equal(inspectedCli.manifestSha256, cliPackOut.manifestSha256)
      assert.equal(inspectedCli.manifest.id, 'community.cli-interop')
      assert.ok(inspectedCli.files.some((f) => f.path === longCjkRel), 'Core archive parser MUST preserve >100-byte CJK PAX path from plugin-cli')

      // CLI keygen + sign -> Core `verifySignedRegistryPayload`
      const cliKeysDir = join(workDir, 'cli-keys')
      execFileSync(process.execPath, [cliBin, 'sign', 'keygen', '--out-dir', cliKeysDir])
      const cliSigPath = `${cliOutArchive}.sig`
      execFileSync(process.execPath, [
        cliBin,
        'sign',
        'create',
        '--file', cliOutArchive,
        '--key', join(cliKeysDir, 'private.pem'),
        '--key-id', 'cli-interop-v1',
        '--out', cliSigPath,
      ])
      const coreVerified = verifySignedRegistryPayload({
        rawBytes: readFileSync(cliOutArchive),
        sigDoc: JSON.parse(readFileSync(cliSigPath, 'utf8')),
        allowedKeys: { 'cli-interop-v1': readFileSync(join(cliKeysDir, 'public.pem'), 'utf8') },
        docLabel: 'cli-interop.aaplug',
      })
      assert.equal(coreVerified.keyId, 'cli-interop-v1')
      assert.equal(coreVerified.payloadSha256, cliPackOut.archiveSha256)

      // 5b. Archive negative tests: case-insensitive collision, file-vs-dir collision, trailing entry after EOF, PAX linkpath/size, bad SemVer version
      const makeRawTarBlock = (name: string, typeFlag: string, body: Buffer): Buffer => {
        const h = Buffer.alloc(512, 0)
        h.write(name, 0, Math.min(100, name.length), 'utf8')
        h.write('0000644\0', 100, 8, 'ascii')
        h.write('0000000\0', 108, 8, 'ascii')
        h.write('0000000\0', 116, 8, 'ascii')
        h.write(body.byteLength.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii')
        h.write('00000000000\0', 136, 12, 'ascii')
        h.fill(32, 148, 156)
        h[156] = typeFlag.charCodeAt(0)
        h.write('ustar\0', 257, 6, 'ascii')
        h.write('00', 263, 2, 'ascii')
        let sum = 0
        for (let i = 0; i < 512; i++) sum += h[i]!
        h.write(sum.toString(8).padStart(6, '0'), 148, 6, 'ascii')
        h[154] = 0
        h[155] = 32
        const rem = body.byteLength % 512
        return Buffer.concat([h, body, rem > 0 ? Buffer.alloc(512 - rem, 0) : Buffer.alloc(0)])
      }

      const sampleManifestBuf = Buffer.from(JSON.stringify(makeSamplePluginManifest()), 'utf8')
      // Both packer AND unpacker MUST reject case-insensitive collisions (Manifest.json vs manifest.json)
      assert.throws(
        () =>
          createDeterministicAaplugBuffer([
            { path: 'manifest.json', data: sampleManifestBuf },
            { path: 'Manifest.json', data: Buffer.from('{"evil":true}', 'utf8') },
          ]),
        /case-colliding|duplicate/i,
      )
      const caseCollisionGz = gzipSync(
        Buffer.concat([
          makeRawTarBlock('manifest.json', '0', sampleManifestBuf),
          makeRawTarBlock('Manifest.json', '0', Buffer.from('{"evil":true}', 'utf8')),
          Buffer.alloc(1024, 0),
        ]),
      )
      await assert.rejects(() => inspectAaplugArchive(caseCollisionGz), /case-colliding|case-insensitive|duplicate/i)

      const fileDirCollisionGz = gzipSync(
        Buffer.concat([
          makeRawTarBlock('manifest.json', '0', sampleManifestBuf),
          makeRawTarBlock('sub', '0', Buffer.from('i am a file', 'utf8')),
          makeRawTarBlock('sub/child.txt', '0', Buffer.from('i am inside dir', 'utf8')),
          Buffer.alloc(1024, 0),
        ]),
      )
      await assert.rejects(() => inspectAaplugArchive(fileDirCollisionGz), /collision|collides with/i)

      // Trailing non-zero tar entry after EOF zero blocks -> rejected
      const trailingSmuggle = Buffer.concat([
        makeRawTarBlock('ok.txt', '0', Buffer.from('ok')),
        Buffer.alloc(1024, 0),
        makeRawTarBlock('smuggled.txt', '0', Buffer.from('hidden')),
      ])
      assert.throws(() => parseTarBuffer(trailingSmuggle), /unexpected trailing data after EOF/i)

      // PAX forbidden `linkpath` override -> rejected
      const paxPayload = Buffer.from('24 linkpath=/etc/passwd\n', 'utf8')
      const paxTar = Buffer.concat([
        makeRawTarBlock('PaxHeaders/0', 'x', paxPayload),
        makeRawTarBlock('innocent.txt', '0', Buffer.from('hi')),
        Buffer.alloc(1024, 0),
      ])
      assert.throws(() => parseTarBuffer(paxTar), /PAX header key "linkpath" is forbidden/i)

      // Non-SemVer version "." in manifest -> rejected
      const badSemverArchive = createDeterministicAaplugBuffer([
        { path: 'manifest.json', data: Buffer.from(JSON.stringify(makeSamplePluginManifest({ version: '.' })), 'utf8') },
      ])
      await assert.rejects(() => inspectAaplugArchive(badSemverArchive), /SemVer/i)

      // 5c. Deep profile secret scrubbing (settingsSchema secret/password + platform tokens + DSN + Bearer + allowlisted benign keys)
      const scrubCounter = { scrubbed: 0 }
      const scrubbed = sanitizeProfileConfig(
        {
          hotkey: 'Cmd+K',
          sortKey: 'updatedAt',
          masterKey: 'super-secret-master-key',
          customFieldSecret: 'not-matching-regex-value',
          customPassword: 'plain-password-value',
          hubTok: 'aaa_1234567890abcdef1234',
          pgDsn: 'postgres://admin:s3cr3t@db.internal:5432/prod',
          authNote: 'Bearer opaque-token-value-12345678',
          ghPat: 'github_pat_11ABCDEFGH0123456789abcdef',
          awsId: 'AKIAIOSFODNN7EXAMPLE',
          nested: [{ webhookUrl: 'https://hooks.slack.com/services/T00/B00/XXXX' }],
        },
        scrubCounter,
        0,
        new Set(['customFieldSecret', 'customPassword']),
      )
      assert.equal(scrubbed['hotkey'], 'Cmd+K')
      assert.equal(scrubbed['sortKey'], 'updatedAt')
      assert.ok(scrubCounter.scrubbed >= 9)
      const outJson = JSON.stringify(scrubbed)
      for (const secretFragment of [
        'super-secret-master-key',
        'not-matching-regex-value',
        'plain-password-value',
        'aaa_1234567890',
        's3cr3t',
        'opaque-token-value',
        'github_pat_',
        'AKIAIOSFODNN7EXAMPLE',
        'hooks.slack.com/services',
      ]) {
        assert.ok(!outJson.includes(secretFragment), `sanitizeProfileConfig MUST scrub "${secretFragment}"`)
      }

      // 5d. Live Hub checks: prototype-pollution profile import, purge removes installedDir + provenance,
      //     storage.openSqlite rejects dangling symlink, fail-closed SHA256SUMS.txt, and live plugin-template stdio sidecar!
      let mockSumBase = ''
      const mockSumSrv = await startMockRegistryServer((req, res) => {
        if (req.url === '/v1/repos/alice-dev/bad-sums/releases/tags/v1.0.0') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              tag_name: 'v1.0.0',
              assets: [
                { name: 'bad-1.0.0.aaplug', browser_download_url: `${mockSumBase}dl/bad.aaplug` },
                { name: 'SHA256SUMS.txt', browser_download_url: `${mockSumBase}dl/SHA256SUMS.txt` },
              ],
            }),
          )
          return
        }
        if (req.url === '/v1/dl/bad.aaplug') {
          res.writeHead(200, { 'content-type': 'application/octet-stream' })
          res.end(readFileSync(cliOutArchive))
          return
        }
        if (req.url === '/v1/dl/SHA256SUMS.txt') {
          res.writeHead(500)
          res.end('server error')
          return
        }
        res.writeHead(404)
        res.end('not found')
      })
      mockSumBase = mockSumSrv.baseUrl

      const env = await makeEnv(
        { AA_DATA_DIR: dataDir },
        { hostVersion: '0.2.0', allowLoopbackPluginRegistry: true, startRevocationPoller: false },
      )
      try {
        // Invalid repoSpec tag traversal rejected
        const badSpec = await env.http('POST', '/api/v1/plugins/marketplace/sideload/repo', {
          body: { repoSpec: 'alice-dev/repo@..', confirmUntrusted: true },
        })
        assert.equal(badSpec.status, 400)

        // Fail-closed SHA256SUMS.txt HTTP 500 rejected
        await assert.rejects(
          () =>
            env.core.pluginRegistry.sideloadFromGitHubRepo({
              repoSpec: 'alice-dev/bad-sums@v1.0.0',
              confirmUntrusted: true,
              githubApiBaseUrl: mockSumBase,
            }),
          /SHA256SUMS\.txt/i,
        )

        // Unauthenticated profile/import MUST fail at preParsing with 401;
        // authenticated __proto__ (400/403) and constructor (403) MUST be blocked fail-closed
        const rawProtoBody = '{"profile":{"schemaVersion":"anywhere-profile/1","plugins":[{"pluginId":"anywhere.reports","enabled":true,"config":{"__proto__":{"polluted":true}}}]},"dryRun":false}'
        const unauthImp = await fetch(`${env.base}/api/v1/plugins/profile/import`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: rawProtoBody,
        })
        assert.equal(unauthImp.status, 401)

        const protoRes = await fetch(`${env.base}/api/v1/plugins/profile/import`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${ADMIN}`,
            'content-type': 'application/json',
          },
          body: rawProtoBody,
        })
        assert.ok(protoRes.status === 400 || protoRes.status === 403, `Expected 400/403 on __proto__, got ${protoRes.status}`)

        const ctorRes = await fetch(`${env.base}/api/v1/plugins/profile/import`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${ADMIN}`,
            'content-type': 'application/json',
          },
          body: '{"profile":{"schemaVersion":"anywhere-profile/1","plugins":[{"pluginId":"anywhere.reports","enabled":true,"config":{"constructor":{"polluted":true}}}]},"dryRun":false}',
        })
        assert.equal(ctorRes.status, 403)

        // Sideload CLI-packed archive, confirm installedDir created, purge deletes BOTH installedDir & provenance,
        // and profile import does NOT resurrect purged plugin!
        const sideRes = await env.http('POST', '/api/v1/plugins/marketplace/sideload/archive', {
          body: { archiveBase64: readFileSync(cliOutArchive).toString('base64'), confirmUntrusted: true },
        })
        assert.equal(sideRes.status, 201)
        const installedDir = env.core.pluginStorage.getPluginInstalledDir('community.cli-interop')
        assert.ok(existsSync(installedDir), 'Sideloaded plugin must be extracted into installedDir')

        const purgeRes = await env.http('POST', '/api/v1/plugins/community.cli-interop/uninstall', {
          body: { mode: 'purge' },
        })
        assert.equal(purgeRes.status, 200)
        assert.equal(existsSync(installedDir), false, 'uninstall(purge) MUST remove installedDir binaries from disk')
        const provAfterPurge = await env.core.pluginRegistry.getProvenance('community.cli-interop')
        assert.equal(provAfterPurge, null, 'uninstall(purge) MUST delete plugin_provenance row')

        // Importing a profile referencing the uninstalled plugin MUST skip it, not resurrect it
        const impUninst = await env.http('POST', '/api/v1/plugins/profile/import', {
          body: {
            profile: {
              schemaVersion: 'anywhere-profile/1',
              plugins: [{ pluginId: 'community.cli-interop', enabled: true }],
            },
            dryRun: false,
          },
        })
        assert.equal(impUninst.status, 200)
        assert.equal(env.core.plugins.isEnabled('community.cli-interop'), false)

        // Storage dangling symlink escape MUST be rejected by openSqlite
        const sqlPluginManifest = makeSamplePluginManifest({
          id: 'community.sql-symlink-check',
          slug: 'sqlsym',
          permissions: ['storage:sqlite'],
          contributes: {},
        })
        await env.core.plugins.installPlugin({
          manifest: sqlPluginManifest,
          trustTier: 'community_local',
          enabled: true,
        })
        const plugSqlDir = env.core.pluginStorage.getPluginDataDir(sqlPluginManifest.id)
        mkdirSync(plugSqlDir, { recursive: true })
        const danglingLink = join(plugSqlDir, 'db.sqlite')
        symlinkSync(join(workDir, 'nonexistent-outside-target.sqlite'), danglingLink)
        assert.throws(
          () => env.core.pluginStorage.openSqlite(sqlPluginManifest.id),
          /symlink|escapes/i,
        )

        // 5e. Live `packages/plugin-template` stdio sidecar via `SidecarHostManager` (`runStdioSidecar` + `installedDir` cwd!)
        const templateDir = resolve(REPO_ROOT, 'packages/plugin-template')
        const templateManifest = JSON.parse(readFileSync(join(templateDir, 'manifest.json'), 'utf8')) as PluginManifest
        await env.core.plugins.installPlugin({
          manifest: templateManifest,
          trustTier: 'community_local',
          enabled: true,
        })
        await env.core.sidecars.configurePlacement(templateManifest.id, {
          stateScope: 'hub_singleton',
          placementMode: 'server-unit',
          meta: { installedDir: templateDir },
        })
        try {
          await env.core.sidecars.start(templateManifest.id)
          const health = await env.core.sidecars.healthCheck(templateManifest.id)
          assert.equal(health.ok, true, `Live plugin-template stdio sidecar healthCheck failed: ${health.error ?? ''}`)

          const addRes = await env.core.sidecars.callTool(
            templateManifest.id,
            'add_bookmark',
            { title: 'Phase 5 Verification', note: 'Live stdio sidecar', tag: 'ga' },
            { callerActor: 'kernel', sessionPrivacy: 'normal' },
          )
          assert.equal(addRes['ok'], true)

          const listRes = await env.core.sidecars.callTool(
            templateManifest.id,
            'list_bookmarks',
            { tag: 'ga' },
            { callerActor: 'kernel', sessionPrivacy: 'normal' },
          )
          assert.equal(listRes['count'], 1)

          const httpRes = await env.http('GET', `/api/v1/plugins/${encodeURIComponent(templateManifest.id)}/api/bookmarks`)
          assert.equal(httpRes.status, 200)
          assert.equal(httpRes.body.count, 1)
        } finally {
          await env.core.sidecars.stop(templateManifest.id)
        }

        // 5f. Cross-phase seam guard: Hub `POST /api/v1/plugins`, `bootstrap()`, and `enable()` enforce `engines.anywhereai`
        const futureEngineManifest = makeSamplePluginManifest({
          id: 'community.future-engine-only',
          slug: 'futeng',
          engines: { anywhereai: '>=99.0.0' },
          contributes: {},
        })
        const futureInstallRes = await env.http('POST', '/api/v1/plugins', {
          body: { manifest: futureEngineManifest },
        })
        assert.equal(futureInstallRes.status, 400, 'POST /api/v1/plugins must enforce hostVersion against engines.anywhereai')

        // Simulate an incompatible third-party plugin left enabled in DB before a host upgrade -> quarantined on bootstrap & blocked on enable()
        await env.core.db.query(
          `INSERT INTO installed_plugins (
             plugin_id, slug, version, trust_tier, runtime_kind, enabled,
             installed_at, updated_at, config_json, data_state, manifest_json
           ) VALUES ($1,$2,$3,'community_local','none',TRUE,$4,$4,'{}'::jsonb,'active',$5::jsonb)`,
          ['community.future-engine-only', 'futeng', '1.0.0', Date.now(), JSON.stringify(futureEngineManifest)],
        )
        await env.core.plugins.bootstrap()
        assert.equal(
          env.core.plugins.isEnabled('community.future-engine-only'),
          false,
          'Incompatible persisted third-party plugin must be auto-quarantined on bootstrap',
        )
        const reEnableRes = await env.http('POST', '/api/v1/plugins/community.future-engine-only/enable')
        assert.equal(reEnableRes.status, 400, 'Re-enabling an engine-incompatible plugin must fail closed')

        // 5g. Cross-phase seam guard: `community_local` `device-workspace` archive sideload stages `awaitingLocalExecConfirmation`
        //     and MUST block sidecar execution with `E_APPROVAL_REQUIRED` until explicit `confirm-local-exec`!
        const localWsManifest = makeSamplePluginManifest({
          id: 'community.local-ws-gate',
          slug: 'locwsg',
          runtime: {
            core: {
              kind: 'out-of-proc-sidecar',
              stateScope: 'device_workspace',
              defaultPlacement: 'device-workspace',
              transport: 'stdio',
              command: process.execPath,
              args: ['-e', 'process.exit(0)'],
            },
            web: { tier: 'sdui' },
          },
          contributes: {},
        })
        const localWsArchive = createDeterministicAaplugBuffer([
          { path: 'manifest.json', data: Buffer.from(JSON.stringify(localWsManifest, null, 2), 'utf8') },
        ])
        const wsSideloadRes = await env.http('POST', '/api/v1/plugins/marketplace/sideload/archive', {
          body: { archiveBase64: localWsArchive.toString('base64'), confirmUntrusted: true },
        })
        assert.equal(wsSideloadRes.status, 201)
        await assert.rejects(
          () => env.core.sidecars.assertPlacementReady('community.local-ws-gate'),
          (err: unknown) => (err as { code?: string })?.code === 'E_APPROVAL_REQUIRED',
          'Unconfirmed community_local device-workspace plugin must not bypass local-exec confirmation via staged server-unit mode',
        )
        const confirmWsRes = await env.http('POST', '/api/v1/plugins/community.local-ws-gate/confirm-local-exec', {
          body: {},
        })
        assert.equal(confirmWsRes.status, 200)
        assert.ok(confirmWsRes.body.placement.localExecConfirmedAt)
        assert.equal(confirmWsRes.body.placement.meta.awaitingLocalExecConfirmation, false)
        const readyAfterConfirm = await env.core.sidecars.assertPlacementReady('community.local-ws-gate')
        assert.ok(readyAfterConfirm.localExecConfirmedAt)

        // 5h. Regression: confirming a `device-workspace` community_local plugin in staged `server-unit` mode
        //     MUST survive `uninstall(keep_data) -> reinstall` AND `AA_PLUGIN_DEV_DIRS` reload without escalating
        //     to `device-workspace` or throwing `E_APPROVAL_REQUIRED`!
        const keepUninstRes = await env.http('POST', '/api/v1/plugins/community.local-ws-gate/uninstall', {
          body: { mode: 'keep_data' },
        })
        assert.equal(keepUninstRes.status, 200)
        const reinstallRes = await env.http('POST', '/api/v1/plugins/marketplace/sideload/archive', {
          body: { archiveBase64: localWsArchive.toString('base64'), confirmUntrusted: true },
        })
        assert.equal(reinstallRes.status, 201, 'Reinstalling a server-unit confirmed device-workspace plugin must succeed')
        const placementAfterReinstall = await env.core.sidecars.getPlacement('community.local-ws-gate')
        assert.equal(placementAfterReinstall?.placementMode, 'server-unit')
        assert.ok(placementAfterReinstall?.localExecConfirmedAt)
        assert.equal(placementAfterReinstall?.meta['awaitingLocalExecConfirmation'], false)
        const readyAfterReinstall = await env.core.sidecars.assertPlacementReady('community.local-ws-gate')
        assert.equal(readyAfterReinstall.placementMode, 'server-unit')

        // Same invariant on `AA_PLUGIN_DEV_DIRS` reload (`loadDevPluginsFromDirs`)
        const devReloadDir = join(workDir, 'dev-reload-ws')
        mkdirSync(devReloadDir, { recursive: true })
        writeFileSync(join(devReloadDir, 'manifest.json'), JSON.stringify(localWsManifest, null, 2))
        const { loadDevPluginsFromDirs } = await import('../src/kernel/plugins/dev-loader.ts')
        const devReloadRes = await loadDevPluginsFromDirs({
          rawDirs: devReloadDir,
          plugins: env.core.plugins,
          sidecars: env.core.sidecars,
        })
        assert.equal(devReloadRes.errors.length, 0, `dev reload should succeed: ${JSON.stringify(devReloadRes.errors)}`)
        assert.equal(devReloadRes.loaded.length, 1)
        const placementAfterDevReload = await env.core.sidecars.getPlacement('community.local-ws-gate')
        assert.equal(placementAfterDevReload?.placementMode, 'server-unit')
        assert.ok(placementAfterDevReload?.localExecConfirmedAt)
        assert.equal(placementAfterDevReload?.meta['awaitingLocalExecConfirmation'], false)

        // Meanwhile, an UNCONFIRMED `device-workspace` plugin reloaded via dev dirs MUST stay fail-closed!
        const unconfirmedWsManifest = makeSamplePluginManifest({
          id: 'community.local-ws-unconfirmed',
          slug: 'locwsu',
          runtime: {
            core: {
              kind: 'out-of-proc-sidecar',
              stateScope: 'device_workspace',
              defaultPlacement: 'device-workspace',
              transport: 'stdio',
              command: process.execPath,
              args: ['-e', 'process.exit(0)'],
            },
            web: { tier: 'sdui' },
          },
          contributes: {},
        })
        const devUnconfDir = join(workDir, 'dev-reload-unconf')
        mkdirSync(devUnconfDir, { recursive: true })
        writeFileSync(join(devUnconfDir, 'manifest.json'), JSON.stringify(unconfirmedWsManifest, null, 2))
        const devUnconfRes = await loadDevPluginsFromDirs({
          rawDirs: devUnconfDir,
          plugins: env.core.plugins,
          sidecars: env.core.sidecars,
        })
        assert.equal(devUnconfRes.errors.length, 0)
        await assert.rejects(
          () => env.core.sidecars.assertPlacementReady('community.local-ws-unconfirmed'),
          (err: unknown) => (err as { code?: string })?.code === 'E_APPROVAL_REQUIRED',
          'Unconfirmed dev-loaded device-workspace plugin must stay fail-closed',
        )
      } finally {
        await env.close()
        await mockSumSrv.close()
      }
    } finally {
      rmSync(workDir, { recursive: true, force: true })
    }
  })

  test('6. A+C Store contract: presentation, quickSettings, curated bundles & required dependency cascade guard', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'aa-p5-ac-'))
    const env = await makeEnv(
      { AA_DATA_DIR: dataDir },
      { hostVersion: '0.2.0', allowLoopbackPluginRegistry: true, startRevocationPoller: false },
    )
    try {
      // 6a. `GET /api/v1/plugins` exposes `ui.quickSettings` and tracks `configToggleKey` live
      const list1 = await env.http('GET', '/api/v1/plugins')
      assert.equal(list1.status, 200)
      const qs1 = (list1.body.ui?.quickSettings ?? []) as Array<{ pluginId: string; id: string; kind: string; toggleValue?: boolean }>
      assert.ok(qs1.some((q) => q.pluginId === 'anywhere.sources' && q.id === 'sources'))
      assert.ok(qs1.some((q) => q.pluginId === 'anywhere.reports' && q.id === 'daily-digest' && q.kind === 'toggle'))

      const cfgRes = await env.http('PATCH', '/api/v1/plugins/anywhere.reports/config', {
        body: { dailyEnabled: true },
      })
      assert.equal(cfgRes.status, 200)
      const list2 = await env.http('GET', '/api/v1/plugins')
      const reportQs = (list2.body.ui?.quickSettings ?? []).find(
        (q: { pluginId: string; id: string }) => q.pluginId === 'anywhere.reports' && q.id === 'daily-digest',
      )
      assert.equal(reportQs?.toggleValue, true)

      // 6b. Discover returns curated bundles & dependency metadata
      const disc = await env.http('GET', '/api/v1/plugins/marketplace/discover')
      assert.equal(disc.status, 200)
      assert.ok(Array.isArray(disc.body.bundles) && disc.body.bundles.length >= 4)
      const docsItem = disc.body.items.find((i: { id: string }) => i.id === 'anywhere.docs')
      assert.ok(docsItem?.manifest?.presentation?.tagline)
      assert.ok(Array.isArray(docsItem?.dependencies?.recommended))

      // 6c. Required dependency conflict protection + cascade disable
      const depManifest = makeSamplePluginManifest({
        id: 'community.docs-companion',
        slug: 'doccomp',
        dependencies: { required: ['anywhere.docs'] },
        runtime: { core: { kind: 'none' }, web: { tier: 'sdui' } },
        contributes: {},
      })
      await env.core.plugins.installPlugin({
        manifest: depManifest,
        trustTier: 'community_local',
        enabled: true,
      })
      const blockedDisable = await env.http('POST', '/api/v1/plugins/anywhere.docs/disable', { body: {} })
      assert.equal(blockedDisable.status, 409)
      assert.equal(blockedDisable.body.error?.code, 'E_CONFLICT')

      const cascadeDisable = await env.http('POST', '/api/v1/plugins/anywhere.docs/disable', {
        body: { cascade: true },
      })
      assert.equal(cascadeDisable.status, 200)
      assert.equal(env.core.plugins.isEnabled('anywhere.docs'), false)
      assert.equal(env.core.plugins.isEnabled('community.docs-companion'), false)

      // 6d. Applying curated personal bundle re-enables all 5 official built-ins
      const applyRes = await env.http('POST', '/api/v1/plugins/marketplace/bundles/anywhere-personal-suite/apply', {
        body: { confirmRisk: true },
      })
      assert.equal(applyRes.status, 200)
      assert.equal(env.core.plugins.isEnabled('anywhere.docs'), true)
      assert.equal(env.core.plugins.isEnabled('anywhere.daily'), true)
    } finally {
      await env.close()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  test('7. Carbon review hardening: cycle guards, dependency risk preview/gate, purged/missing-dep enable guards, schema validation, daily-digest SSOT sync & 0-plugin snapshot', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'aa-p5-hardening-'))
    const env = await makeEnv(
      { AA_DATA_DIR: dataDir },
      { hostVersion: '0.2.0', allowLoopbackPluginRegistry: true, startRevocationPoller: false },
    )
    try {
      // 7a. P0-3: Cycle detection on installPlugin returns 409 E_CONFLICT reason='dependency_cycle'
      const alphaManifest = makeSamplePluginManifest({
        id: 'community.cycle-alpha',
        slug: 'cyca',
        dependencies: { required: ['community.cycle-beta'] },
        runtime: { core: { kind: 'none' }, web: { tier: 'sdui' } },
        contributes: {},
      })
      const betaManifest = makeSamplePluginManifest({
        id: 'community.cycle-beta',
        slug: 'cycb',
        dependencies: { required: ['community.cycle-alpha'] },
        runtime: { core: { kind: 'none' }, web: { tier: 'sdui' } },
        contributes: {},
      })
      await env.core.plugins.installPlugin({ manifest: alphaManifest, trustTier: 'community_local', enabled: false })
      await assert.rejects(
        () => env.core.plugins.installPlugin({ manifest: betaManifest, trustTier: 'community_local', enabled: false }),
        (err: unknown) => {
          const e = err as { code?: string; details?: { reason?: string } }
          return e.code === 'E_CONFLICT' && e.details?.reason === 'dependency_cycle'
        },
        'Installing a cyclic dependency must fail with E_CONFLICT dependency_cycle',
      )

      // Even if a cyclic dependency is forced into DB rows directly, cascade disable & uninstall must NOT stack-overflow!
      const now = Date.now()
      await env.core.db.query(
        `INSERT INTO installed_plugins (plugin_id, slug, version, trust_tier, runtime_kind, enabled, installed_at, updated_at, config_json, data_state, manifest_json)
         VALUES ('community.cycle-beta','cycb','1.0.0','community_local','none',TRUE,$1,$1,'{}'::jsonb,'active',$2::jsonb)`,
        [now, JSON.stringify(betaManifest)],
      )
      await env.core.db.query(
        `UPDATE installed_plugins SET enabled = TRUE WHERE plugin_id = 'community.cycle-alpha'`,
      )
      await env.core.plugins.bootstrap()
      const casDis = await env.http('POST', '/api/v1/plugins/community.cycle-alpha/disable', { body: { cascade: true } })
      assert.equal(casDis.status, 200, 'Cascade disable on mutual cycle must succeed without stack overflow')
      assert.equal(env.core.plugins.isEnabled('community.cycle-alpha'), false)
      assert.equal(env.core.plugins.isEnabled('community.cycle-beta'), false)

      // Clean up cycle fixtures via purge uninstall
      await env.core.plugins.uninstall('community.cycle-alpha', { mode: 'purge', cascade: true })
      await env.core.plugins.uninstall('community.cycle-beta', { mode: 'purge', cascade: true })

      // 7b. P1-2: enable() blocks purged plugin (409) & blocks missing required dependencies (409), supports enableDependencies: true
      const purgedEnable = await env.http('POST', '/api/v1/plugins/community.cycle-alpha/enable', { body: {} })
      assert.equal(purgedEnable.status, 409)
      assert.equal(purgedEnable.body.error?.code, 'E_CONFLICT')

      const baseDep = makeSamplePluginManifest({
        id: 'community.dep-base',
        slug: 'depbase',
        runtime: { core: { kind: 'none' }, web: { tier: 'sdui' } },
        contributes: {},
      })
      const consumerDep = makeSamplePluginManifest({
        id: 'community.dep-consumer',
        slug: 'depcons',
        dependencies: { required: ['community.dep-base'] },
        runtime: { core: { kind: 'none' }, web: { tier: 'sdui' } },
        contributes: {},
      })
      await env.core.plugins.installPlugin({ manifest: baseDep, trustTier: 'community_local', enabled: false })
      await env.core.plugins.installPlugin({ manifest: consumerDep, trustTier: 'community_local', enabled: false })

      const missingEnable = await env.http('POST', '/api/v1/plugins/community.dep-consumer/enable', { body: {} })
      assert.equal(missingEnable.status, 409)
      assert.equal(missingEnable.body.error?.details?.reason, 'missing_required_dependencies')
      assert.deepEqual(missingEnable.body.error?.details?.missingDependencies, ['community.dep-base'])

      const chainedEnable = await env.http('POST', '/api/v1/plugins/community.dep-consumer/enable', {
        body: { enableDependencies: true },
      })
      assert.equal(chainedEnable.status, 200)
      assert.equal(env.core.plugins.isEnabled('community.dep-base'), true)
      assert.equal(env.core.plugins.isEnabled('community.dep-consumer'), true)

      // 7c. P0-2: Impact preview aggregates uninstalled high-risk required dependency & install gate blocks confirmRisk: false BEFORE mutating
      const highRiskDep = makeSamplePluginManifest({
        id: 'community.highrisk-dep',
        slug: 'hrdep',
        permissions: [{ kind: 'network:outbound', domains: ['api.example.com'] }, 'ai:inject:user-sessions'],
        runtime: { core: { kind: 'none' }, web: { tier: 'sdui' } },
        contributes: {},
      })
      const lowRiskTop = makeSamplePluginManifest({
        id: 'community.lowrisk-top',
        slug: 'lrtop',
        dependencies: { required: ['community.highrisk-dep'] },
        permissions: ['storage:kv'],
        runtime: { core: { kind: 'none' }, web: { tier: 'sdui' } },
        contributes: {},
      })
      env.core.pluginRegistry.registerFeaturedPlugin({
        id: highRiskDep.id,
        slug: highRiskDep.slug,
        version: highRiskDep.version,
        trustTier: 'community_local',
        category: 'devtools',
        tags: ['test'],
        manifest: highRiskDep,
      })
      env.core.pluginRegistry.registerFeaturedPlugin({
        id: lowRiskTop.id,
        slug: lowRiskTop.slug,
        version: lowRiskTop.version,
        trustTier: 'verified',
        category: 'devtools',
        tags: ['test'],
        manifest: lowRiskTop,
      })
      const prevRes = await env.http('POST', '/api/v1/plugins/marketplace/preview', {
        body: { pluginId: lowRiskTop.id },
      })
      assert.equal(prevRes.status, 200)
      assert.equal(prevRes.body.preview.requiresRiskConfirmation, true, 'High-risk auto-installed dep must elevate requiresRiskConfirmation')
      assert.ok(
        prevRes.body.preview.requiredDependencies.some(
          (d: { pluginId: string; status: string; requiresRiskConfirmation: boolean; permissions: { outboundDomains: string[] } }) =>
            d.pluginId === highRiskDep.id
            && d.status === 'will_install'
            && d.requiresRiskConfirmation === true
            && d.permissions.outboundDomains.includes('api.example.com'),
        ),
        'Impact preview must disclose auto-installed required dependency permissions & risk',
      )

      const unconfirmedInstall = await env.http('POST', '/api/v1/plugins/marketplace/install', {
        body: { pluginId: lowRiskTop.id, sourceId: 'featured-local', confirmRisk: false },
      })
      assert.equal(unconfirmedInstall.status, 428, 'Unconfirmed install with high-risk dep must be rejected with E_APPROVAL_REQUIRED')
      assert.equal(env.core.plugins.isInstalled(highRiskDep.id), false, 'Pre-check must prevent partial dependency installation')
      assert.equal(env.core.plugins.isInstalled(lowRiskTop.id), false)

      // Bundle apply with uninstalled community plugin must reject confirmRisk: false BEFORE installing anything
      const unconfirmedBundle = await env.http('POST', '/api/v1/plugins/marketplace/bundles/anywhere-research-suite/apply', {
        body: { confirmRisk: false },
      })
      assert.equal(
        unconfirmedBundle.status,
        428,
        `Unconfirmed community bundle must be rejected with 428 E_APPROVAL_REQUIRED (got ${unconfirmedBundle.status})`,
      )

      // 7d. P1-5: settingsSchema validation for integer/number/min/max/enum on PATCH /api/v1/plugins/:id/config
      const schemaPlugin = makeSamplePluginManifest({
        id: 'community.schema-cfg',
        slug: 'scfg',
        runtime: { core: { kind: 'none' }, web: { tier: 'sdui' } },
        contributes: {},
        settingsSchema: {
          type: 'object',
          properties: {
            maxItems: { type: 'integer', title: 'Max Items', min: 1, max: 50, default: 10 },
            ratio: { type: 'number', title: 'Ratio', min: 0.1, max: 1.0, default: 0.5 },
            mode: { type: 'string', title: 'Mode', enum: ['fast', 'accurate'], default: 'fast' },
          },
        },
      })
      await env.core.plugins.installPlugin({ manifest: schemaPlugin, trustTier: 'community_local', enabled: true })
      const badInt = await env.http('PATCH', '/api/v1/plugins/community.schema-cfg/config', { body: { maxItems: 3.5 } })
      assert.equal(badInt.status, 400)
      const badRange = await env.http('PATCH', '/api/v1/plugins/community.schema-cfg/config', { body: { maxItems: 100 } })
      assert.equal(badRange.status, 400)
      const badEnum = await env.http('PATCH', '/api/v1/plugins/community.schema-cfg/config', { body: { mode: 'invalid' } })
      assert.equal(badEnum.status, 400)
      const badType = await env.http('PATCH', '/api/v1/plugins/community.schema-cfg/config', { body: { ratio: '0.5' } })
      assert.equal(badType.status, 400)
      const okCfg = await env.http('PATCH', '/api/v1/plugins/community.schema-cfg/config', {
        body: { maxItems: 25, ratio: 0.75, mode: 'accurate' },
      })
      assert.equal(okCfg.status, 200)
      assert.equal(okCfg.body.plugin.config.maxItems, 25)
      assert.equal(okCfg.body.plugin.config.ratio, 0.75)

      // 7e. P1-6: Bidirectional SSOT sync between /api/v1/daily-digest and anywhere.reports config_json.dailyEnabled
      const patchDigestOff = await env.http('PATCH', '/api/v1/daily-digest', { body: { enabled: false } })
      assert.equal(patchDigestOff.status, 200)
      assert.equal(patchDigestOff.body.enabled, false)
      const snapOff = await env.http('GET', '/api/v1/plugins')
      const qsOff = (snapOff.body.ui.quickSettings as Array<{ pluginId: string; id: string; toggleValue?: boolean }>).find(
        (q) => q.pluginId === 'anywhere.reports' && q.id === 'daily-digest',
      )
      assert.equal(qsOff?.toggleValue, false, 'PATCH /api/v1/daily-digest must sync anywhere.reports quickSettings.toggleValue')

      const patchPluginOn = await env.http('PATCH', '/api/v1/plugins/anywhere.reports/config', { body: { dailyEnabled: true } })
      assert.equal(patchPluginOn.status, 200)
      const getDigestOn = await env.http('GET', '/api/v1/daily-digest')
      assert.equal(getDigestOn.status, 200)
      assert.equal(getDigestOn.body.enabled, true, 'PATCH anywhere.reports config.dailyEnabled must sync GET /api/v1/daily-digest')

      // 7f. P1-1: Pure microkernel (0 installed plugins) reports installedPluginIds: []
      for (const p of env.core.plugins.listPlugins({ includeUninstalled: false })) {
        await env.core.plugins.uninstall(p.pluginId, { mode: 'keep_data', cascade: true })
      }
      const zeroSnap = await env.http('GET', '/api/v1/plugins')
      assert.equal(zeroSnap.status, 200)
      assert.deepEqual(zeroSnap.body.ui.installedPluginIds, [])
      assert.deepEqual(zeroSnap.body.ui.enabledPluginIds, [])
    } finally {
      await env.close()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
})
