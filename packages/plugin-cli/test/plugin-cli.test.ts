import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  devPluginDir,
  generateEd25519KeypairToDir,
  initPlugin,
  packPluginDir,
  signArtifactFile,
  validatePluginDir,
  verifyArtifactSignature,
} from '../src/index.ts'

const CLI_BIN_SRC = resolve(fileURLToPath(new URL('../src/bin.ts', import.meta.url)))

test('end-to-end plugin-cli workflow: init -> validate -> deterministic pack -> sign -> verify -> dev', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-plugin-cli-e2e-'))
  try {
    const plugDir = join(root, 'my-cool-plugin')
    const created = initPlugin({
      targetDir: plugDir,
      id: 'community.cool-notes',
      slug: 'coolnotes',
      template: 'bot-and-tools',
      displayName: 'Cool Notes',
      author: 'CLI Test',
    })
    assert.equal(created.pluginId, 'community.cool-notes')

    // 1. Validate
    const validated = validatePluginDir(plugDir)
    assert.equal(validated.ok, true)
    assert.equal(validated.pluginId, 'community.cool-notes')
    assert.equal(validated.pluginApiVersion, '1.0')
    assert.ok(validated.wireToolNames.includes('mcp__aa__coolnotes_list_items'))

    // 2. Pack twice -> bit-for-bit identical SHA-256!
    const out1 = join(root, 'out', 'coolnotes-1.0.0-a.aaplug')
    const out2 = join(root, 'out', 'coolnotes-1.0.0-b.aaplug')
    const sumsPath = join(root, 'out', 'SHA256SUMS.txt')
    const p1 = packPluginDir(plugDir, { outPath: out1, sumsPath })
    const p2 = packPluginDir(plugDir, { outPath: out2 })
    assert.equal(p1.archiveSha256, p2.archiveSha256)
    assert.equal(p1.manifestSha256, p2.manifestSha256)
    assert.ok(existsSync(sumsPath))
    assert.ok(readFileSync(sumsPath, 'utf8').includes(p1.archiveSha256))

    // 3. Sign keygen -> sign create -> sign verify (pass + tamper fail)
    const keysDir = join(root, 'keys')
    const kp = generateEd25519KeypairToDir(keysDir)
    const signed = signArtifactFile({
      filePath: out1,
      privateKeyPem: kp.privateKeyPem,
      keyId: 'test-cli-v1',
    })
    assert.equal(signed.envelope.alg, 'ed25519')
    assert.equal(signed.envelope.payloadSha256, p1.archiveSha256)

    const okVerify = verifyArtifactSignature({
      filePath: out1,
      sigPath: signed.sigPath,
      publicKeyPem: kp.publicKeyPem,
    })
    assert.equal(okVerify.valid, true)
    assert.equal(okVerify.keyId, 'test-cli-v1')

    // Tamper 1 byte -> verification MUST fail
    const tampered = Buffer.from(readFileSync(out1))
    tampered[tampered.byteLength - 1] = tampered[tampered.byteLength - 1]! ^ 0xff
    const tamperedPath = join(root, 'out', 'tampered.aaplug')
    writeFileSync(tamperedPath, tampered)
    const badVerify = verifyArtifactSignature({
      filePath: tamperedPath,
      sigPath: signed.sigPath,
      publicKeyPem: kp.publicKeyPem,
    })
    assert.equal(badVerify.valid, false)

    // 4. Dev command (offline env line + mocked reload call)
    let calledUrl = ''
    const devRes = await devPluginDir(plugDir, {
      hubUrl: 'http://127.0.0.1:8787',
      token: 'tok_test_1234',
      reload: true,
      fetchFn: (async (url: string) => {
        calledUrl = url
        return new Response(JSON.stringify({ ok: true, loaded: [{ pluginId: 'community.cool-notes' }] }), { status: 200 })
      }) as typeof fetch,
    })
    assert.equal(devRes.ok, true)
    assert.ok(devRes.envLine.includes('AA_PLUGIN_DEV_DIRS='))
    assert.equal(calledUrl, 'http://127.0.0.1:8787/api/v1/plugins/dev/reload')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('validatePluginDir and packPluginDir block symlinks and path traversal', () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-plugin-cli-sec-'))
  try {
    const plugDir = join(root, 'sec-plugin')
    initPlugin({ targetDir: plugDir, id: 'community.sec-check', slug: 'seccheck' })

    // Place a symlink inside plugin dir -> pack MUST refuse
    symlinkSync('/etc/hosts', join(plugDir, 'leak-link'))
    assert.throws(() => packPluginDir(plugDir), /symlinks are forbidden/i)
    rmSync(join(plugDir, 'leak-link'))

    // Escape assetsDir via .. -> validate MUST refuse
    const mPath = join(plugDir, 'manifest.json')
    const m = JSON.parse(readFileSync(mPath, 'utf8'))
    m.runtime.web = { tier: 'sandboxed-webview', assetsDir: '../outside' }
    writeFileSync(mPath, JSON.stringify(m, null, 2))
    assert.throws(() => validatePluginDir(plugDir), /escapes plugin root/i)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('red-team hardening: CJK >100B PAX packing, idempotent dist/ packing, SemVer/args validation, dev URL/envLine safety, keygen no-overwrite & CLI parseArgs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-plugin-cli-rt-'))
  try {
    const plugDir = join(root, 'cjk-plugin')
    initPlugin({ targetDir: plugDir, id: 'community.cjk-pack', slug: 'cjkpack' })

    // 1. >100-byte CJK UTF-8 path + repeated default pack into dist/ MUST be deterministic and never self-pack old .aaplug
    const longDir = join(plugDir, 'assets', '超长中文路径测试目录用来确保字节长度超过一百并生成标准PAX头')
    mkdirSync(longDir, { recursive: true })
    writeFileSync(join(longDir, '样例文档-utf8.txt'), 'hello utf8 pax\n', 'utf8')
    const pack1 = packPluginDir(plugDir)
    const pack2 = packPluginDir(plugDir)
    assert.equal(pack1.archiveSha256, pack2.archiveSha256)
    assert.equal(pack1.fileCount, pack2.fileCount)

    // 2. Non-SemVer / traversal version in manifest MUST be rejected by validate & pack
    const mPath = join(plugDir, 'manifest.json')
    const origManifest = JSON.parse(readFileSync(mPath, 'utf8'))
    writeFileSync(mPath, JSON.stringify({ ...origManifest, version: '../../tmp/pwned' }, null, 2))
    assert.throws(() => validatePluginDir(plugDir), /SemVer/i)
    assert.throws(() => packPluginDir(plugDir), /SemVer/i)

    // 3. Absolute path in runtime.core.args MUST be rejected by validate
    const badArgsManifest = structuredClone(origManifest)
    badArgsManifest.runtime.core.args = ['/etc/passwd']
    writeFileSync(mPath, JSON.stringify(badArgsManifest, null, 2))
    assert.throws(() => validatePluginDir(plugDir), /relative path/i)
    writeFileSync(mPath, JSON.stringify(origManifest, null, 2))

    // 4. dev --reload refuses remote cleartext http:// & embedded credentials, and single-quote escapes envLine
    await assert.rejects(
      () => devPluginDir(plugDir, { hubUrl: 'http://remote.example.com:8787', token: 'tok', reload: true }),
      /https:\/\//i,
    )
    await assert.rejects(
      () => devPluginDir(plugDir, { hubUrl: 'https://user:pass@hub.example.com', token: 'tok', reload: true }),
      /embedded credentials/i,
    )
    const weirdDir = join(root, "o'reilly-plugin")
    initPlugin({ targetDir: weirdDir, id: 'community.quote-test', slug: 'quotetest' })
    const devWeird = await devPluginDir(weirdDir)
    assert.match(devWeird.envLine, /^export AA_PLUGIN_DEV_DIRS='.*'\\''.*'$/)

    // 5. Keygen refuses overwrite without force=true & enforces 0o600 private key; verify rejects empty keyId / bad hex
    const keysDir = join(root, 'keys')
    const kp = generateEd25519KeypairToDir(keysDir)
    assert.equal(statSync(kp.privateKeyPath).mode & 0o777, 0o600)
    assert.throws(() => generateEd25519KeypairToDir(keysDir), /refusing to overwrite/i)
    const badSigPath = join(root, 'bad.sig')
    writeFileSync(badSigPath, JSON.stringify({ keyId: '', alg: 'ed25519', signature: 'AAAA', payloadSha256: 'not-hex' }))
    const badRes = verifyArtifactSignature({ filePath: pack1.outPath, sigPath: badSigPath, publicKeyPem: kp.publicKeyPem })
    assert.equal(badRes.valid, false)

    // 6. bin.ts parseArgs handles flags BEFORE positional <dir>
    const cliDir = join(root, 'flags-first-plugin')
    const cliOut = JSON.parse(
      execFileSync(process.execPath, [
        CLI_BIN_SRC,
        'init',
        '--id', 'community.flags-first',
        '--slug', 'flagsfirst',
        '--json',
        cliDir,
      ], { encoding: 'utf8' }),
    ) as { pluginId: string }
    assert.equal(cliOut.pluginId, 'community.flags-first')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
