import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO_ROOT = resolve(fileURLToPath(new URL('../../../', import.meta.url)))
const TEMPLATE_DIR = join(REPO_ROOT, 'registry-repo-template')

test('registry-repo-template passes static validation, deterministic index build & Ed25519 sign/verify', async () => {
  const validateMod = await import(pathToFileURL(join(TEMPLATE_DIR, 'scripts/validate-registry.mjs')).href)
  const buildMod = await import(pathToFileURL(join(TEMPLATE_DIR, 'scripts/build-index.mjs')).href)
  const signMod = await import(pathToFileURL(join(TEMPLATE_DIR, 'scripts/sign-registry.mjs')).href)

  // 1. Shipped registry-repo-template must validate cleanly with 0 errors
  const report = validateMod.validateRegistryDirectory(TEMPLATE_DIR)
  assert.equal(report.ok, true, `Validation errors: ${report.errors.join('; ')}`)
  assert.equal(report.pluginCount, 2)
  assert.equal(report.errors.length, 0)

  // 2. Deterministic index build matches committed detailSha256 & detailSize
  const built = buildMod.buildDeterministicIndex({
    dir: TEMPLATE_DIR,
    serial: 1,
    keyId: 'aa-reg-2026-v1',
    generatedAt: '2026-12-21T00:00:00Z',
  })
  const committed = JSON.parse(readFileSync(join(TEMPLATE_DIR, 'index.json'), 'utf8'))
  assert.deepEqual(built, committed)

  // 3. Ed25519 sign + verify + tamper rejection
  const { publicKeyPem, privateKeyPem } = signMod.generateEd25519Keypair()
  const rawIdx = readFileSync(join(TEMPLATE_DIR, 'index.json'))
  const env = signMod.signPayloadBytes(rawIdx, privateKeyPem, 'aa-reg-2026-v1')
  assert.equal(signMod.verifyPayloadBytes(rawIdx, env, publicKeyPem).valid, true)
  const tampered = Buffer.concat([rawIdx, Buffer.from(' ')])
  assert.equal(signMod.verifyPayloadBytes(tampered, env, publicKeyPem).valid, false)

  // 4. Negative security checks on a temp copy: Merkle mismatch, anywhere.* namespace, revoked.json guardrails
  const scratch = mkdtempSync(join(tmpdir(), 'aa-reg-tpl-neg-'))
  try {
    cpSync(TEMPLATE_DIR, scratch, { recursive: true })
    // Modify a plugin file without rebuilding index.json -> Merkle detailSha256 mismatch
    const orcaPath = join(scratch, 'plugins/community.orca-git.json')
    writeFileSync(orcaPath, readFileSync(orcaPath, 'utf8') + '\n', 'utf8')
    const merkleFail = validateMod.validateRegistryDirectory(scratch)
    assert.equal(merkleFail.ok, false)
    assert.ok(merkleFail.errors.some((e: string) => /detailSha256|detailSize/.test(e)))

    // Attempt to disable anywhere.docs in revoked.json -> guardrail MUST fail
    const revPath = join(scratch, 'revoked.json')
    writeFileSync(
      revPath,
      JSON.stringify({
        schemaVersion: '1.0',
        serial: 2,
        generatedAt: '2026-12-21T00:00:00Z',
        expiresAt: '2026-12-22T00:00:00Z',
        keyId: 'aa-reg-2026-v1',
        revocations: [
          {
            pluginId: 'anywhere.docs',
            affectedVersions: '>=0.1.0 <=1.0.0',
            severity: 'disable',
            reason: { zh: '禁', en: 'no' },
            issuedAt: '2026-12-21T00:00:00Z',
          },
        ],
      }),
    )
    const guardFail = validateMod.validateRegistryDirectory(scratch)
    assert.equal(guardFail.ok, false)
    assert.ok(guardFail.errors.some((e: string) => /anywhere\.docs/.test(e)))
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test('registry-repo-template CI workflows satisfy 3-stage isolation, 2-workflow fork PR comment & pinned 40-char Action SHAs', () => {
  const prCheck = readFileSync(join(TEMPLATE_DIR, '.github/workflows/registry-pr-check.yml'), 'utf8')
  const prComment = readFileSync(join(TEMPLATE_DIR, '.github/workflows/registry-pr-comment.yml'), 'utf8')
  const publish = readFileSync(join(TEMPLATE_DIR, '.github/workflows/registry-publish.yml'), 'utf8')

  // Never use pull_request_target
  for (const [name, yml] of [
    ['registry-pr-check.yml', prCheck],
    ['registry-pr-comment.yml', prComment],
    ['registry-publish.yml', publish],
  ] as const) {
    assert.ok(!/^\s*pull_request_target\s*:/m.test(yml), `${name} must never trigger on pull_request_target`)
    // Every `uses:` action reference must be pinned to a 40-hex commit SHA
    const usesMatches = [...yml.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)/gm)]
    assert.ok(usesMatches.length > 0, `${name} should declare actions`)
    for (const m of usesMatches) {
      assert.match(m[1]!, /@[0-9a-f]{40}$/, `${name} action "${m[1]}" must be pinned to a 40-char commit SHA`)
    }
  }

  // PR check runs read-only with permissions: {}
  assert.match(prCheck, /^permissions:\s*\{\}/m)
  // PR comment triggers on workflow_run, never runs actions/checkout, and resolves PR number from GitHub metadata (same-repo + fork fallback)
  assert.match(prComment, /^  workflow_run:/m)
  assert.ok(!prComment.includes('actions/checkout'), 'registry-pr-comment.yml must NEVER checkout PR head code')
  assert.ok(prComment.includes('run.pull_requests?.[0]?.number'))
  assert.ok(prComment.includes('github.rest.pulls.list'))
  // Publish isolates 3 jobs with protected registry-signing environment
  assert.ok(publish.includes('scan-untrusted:'))
  assert.ok(publish.includes('open-review-issues:'))
  assert.ok(publish.includes('sign-and-publish:'))
  assert.ok(publish.includes('name: registry-signing'))

  // Red-team supply-chain CI checks:
  // 1. ALL 3 workflows enforce root `permissions: {}`
  assert.match(prComment, /^permissions:\s*\{\}/m)
  assert.match(publish, /^permissions:\s*\{\}/m)
  // 2. registry-pr-comment.yml NEVER shells out to `unzip`, filters strictly to `github-actions[bot]`, and matches exact `name: registry-pr-check`
  const prCommentNoComments = prComment.replace(/^\s*#.*$/gm, '')
  assert.ok(!/\bunzip\b/.test(prCommentNoComments), 'registry-pr-comment.yml must parse artifact ZIP in memory without shelling out to unzip')
  assert.ok(prComment.includes("github-actions[bot]"), 'registry-pr-comment.yml must restrict comment updates to github-actions[bot]')
  assert.match(prCheck, /name:\s*registry-pr-check/)
  // 3. No known-invalid hallucinated Action SHAs
  for (const badSha of [
    '39370e3970a6d050c480ffad7ff0ed4d3fdee5af',
    '983d7736d9b0ae72be08176ebb4c6518d72041f1',
  ]) {
    assert.ok(!prCheck.includes(badSha), `registry-pr-check.yml contains invalid Action SHA ${badSha}`)
    assert.ok(!prComment.includes(badSha), `registry-pr-comment.yml contains invalid Action SHA ${badSha}`)
    assert.ok(!publish.includes(badSha), `registry-publish.yml contains invalid Action SHA ${badSha}`)
  }
})

test('red-team registry scripts: structural wildcard rejection, symlink/stray-file block, SemVer stable sorting & signing parity', async () => {
  const validateMod = await import(pathToFileURL(join(TEMPLATE_DIR, 'scripts/validate-registry.mjs')).href)
  const buildMod = await import(pathToFileURL(join(TEMPLATE_DIR, 'scripts/build-index.mjs')).href)
  const signMod = await import(pathToFileURL(join(TEMPLATE_DIR, 'scripts/sign-registry.mjs')).href)

  const scratch = mkdtempSync(join(tmpdir(), 'aa-reg-tpl-rt-'))
  try {
    cpSync(TEMPLATE_DIR, scratch, { recursive: true })

    // 1. Structural wildcard/unbounded range rejected even WITH valid 64-hex assetSha256
    for (const badRange of ['1.0.0 || *', '>=0.0.1', '*']) {
      writeFileSync(
        join(scratch, 'revoked.json'),
        JSON.stringify({
          schemaVersion: '1.0',
          serial: 2,
          generatedAt: '2026-12-21T00:00:00Z',
          expiresAt: '2026-12-22T00:00:00Z',
          keyId: 'aa-reg-2026-v1',
          revocations: [
            {
              pluginId: 'community.orca-git',
              affectedVersions: badRange,
              assetSha256: 'a'.repeat(64),
              severity: 'disable',
              reason: { zh: '通配', en: 'wildcard' },
              issuedAt: '2026-12-21T00:00:00Z',
            },
          ],
        }),
      )
      const r = validateMod.validateRegistryDirectory(scratch)
      assert.equal(r.ok, false, `Expected validate-registry to reject affectedVersions "${badRange}"`)
    }
    // Restore clean revoked.json
    cpSync(join(TEMPLATE_DIR, 'revoked.json'), join(scratch, 'revoked.json'))

    // 2. Stray non-JSON file & symlink inside plugins/ rejected
    writeFileSync(join(scratch, 'plugins/stray.txt'), 'nope')
    const strayFail = validateMod.validateRegistryDirectory(scratch)
    assert.equal(strayFail.ok, false)
    assert.ok(strayFail.errors.some((e: string) => /unexpected non-JSON/i.test(e)))
    rmSync(join(scratch, 'plugins/stray.txt'))

    symlinkSync('/etc/hosts', join(scratch, 'plugins/evil.json'))
    const symFail = validateMod.validateRegistryDirectory(scratch)
    assert.equal(symFail.ok, false)
    assert.ok(symFail.errors.some((e: string) => /symlink/i.test(e)))
    rmSync(join(scratch, 'plugins/evil.json'))

    // 3. high_risk_human_gate + releaseChannel.indexingPolicy=auto_index_low_risk_delayed_24h rejected
    const orcaPath = join(scratch, 'plugins/community.orca-git.json')
    const orcaOrig = JSON.parse(readFileSync(orcaPath, 'utf8'))
    writeFileSync(
      orcaPath,
      JSON.stringify(
        {
          ...orcaOrig,
          releaseChannel: {
            ...(orcaOrig.releaseChannel ?? {}),
            indexingPolicy: 'auto_index_low_risk_delayed_24h',
          },
        },
        null,
        2,
      ),
    )
    const polFail = validateMod.validateRegistryDirectory(scratch)
    assert.equal(polFail.ok, false)
    assert.ok(polFail.errors.some((e: string) => /high_risk_human_gate/i.test(e)))

    // 4. build-index selects highest SemVer (1.10.0 over 1.2.0) for channels.stable & refreshes revoked.json
    const multiVer = structuredClone(orcaOrig)
    multiVer.latestVersion = '1.10.0'
    multiVer.versions = [
      { ...orcaOrig.versions[0], version: '1.2.0', engines: { anywhereai: '>=0.2.0' } },
      { ...orcaOrig.versions[0], version: '1.10.0', engines: { anywhereai: '>=0.2.1' } },
      { ...orcaOrig.versions[0], version: '1.11.0-beta.1', engines: { anywhereai: '>=0.2.2' } },
    ]
    writeFileSync(orcaPath, JSON.stringify(multiVer, null, 2))
    const built = buildMod.buildDeterministicIndex({
      dir: scratch,
      serial: 2,
      keyId: 'aa-reg-2026-v1',
      generatedAt: '2026-12-21T00:00:00Z',
    })
    const orcaEntry = built.plugins.find((p: { id: string }) => p.id === 'community.orca-git')
    assert.equal(orcaEntry.channels.stable, '1.10.0')
    assert.equal(orcaEntry.channels.prerelease, '1.11.0-beta.1')
    assert.equal(orcaEntry.engines.anywhereai, '>=0.2.1')

    const refreshedRev = buildMod.refreshRevokedDocument({
      revokedPath: join(scratch, 'revoked.json'),
      serial: 9,
      keyId: 'aa-reg-2026-v1',
      generatedAt: '2026-12-21T00:00:00Z',
    })
    assert.equal(refreshedRev.serial, 9)
    assert.equal(refreshedRev.expiresAt, '2026-12-22T00:00:00Z')

    // 5. sign-registry rejects invalid keyId, non-Ed25519 RSA key & malformed payloadSha256
    const { privateKey: rsaPriv } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const rsaPem = rsaPriv.export({ type: 'pkcs8', format: 'pem' }).toString()
    assert.throws(() => signMod.signPayloadBytes(Buffer.from('{}'), rsaPem, 'k1'), /Ed25519/i)
    const { publicKeyPem, privateKeyPem } = signMod.generateEd25519Keypair()
    assert.throws(() => signMod.signPayloadBytes(Buffer.from('{}'), privateKeyPem, 'bad/key!'), /keyId/i)
    const raw = Buffer.from('{"keyId":"aa-reg-2026-v1"}')
    const env = signMod.signPayloadBytes(raw, privateKeyPem, 'aa-reg-2026-v1')
    assert.equal(signMod.verifyPayloadBytes(raw, { ...env, payloadSha256: 'not-hex' }, publicKeyPem).valid, false)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})
