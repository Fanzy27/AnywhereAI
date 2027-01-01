import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  pruneServerNodeModules,
  REQUIRED_SERVER_PACKAGES,
  verifyServerBundleIntegrity,
  // @ts-expect-error ops verifier script is plain ESM
} from '../../ops/verify-server-bundle.mjs'

function makePkg(nmDir: string, pkgName: string, manifest: Record<string, unknown> = {}, files: Record<string, string> = {}) {
  const dir = join(nmDir, pkgName)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: pkgName, version: '1.0.0', ...manifest }, null, 2))
  for (const [rel, body] of Object.entries(files)) {
    const full = join(dir, rel)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, body)
  }
  return dir
}

function makeMinimalValidStage(arch: 'x64' | 'arm64') {
  const stage = mkdtempSync(join(tmpdir(), 'aa-srv-bundle-test-'))
  const nm = join(stage, 'node_modules')
  mkdirSync(nm, { recursive: true })
  for (const pkg of REQUIRED_SERVER_PACKAGES) {
    makePkg(nm, pkg)
  }
  // Wire real static import edges that previously broke Chief on Linux
  makePkg(nm, '@deepseek-ai/dsh-subprocess-local', {
    dependencies: { '@deepseek-ai/dsh-win32-process': '0.2.2-rc.1' },
  }, {
    'lib/index.js': 'import { runWin32 } from "@deepseek-ai/dsh-win32-process";\nexport { runWin32 };\n',
  })
  makePkg(nm, '@deepseek-ai/dsh-sandbox-local', {
    dependencies: { '@deepseek-ai/dsh-sandbox-windows-acl': '0.2.2-rc.1' },
  }, {
    'lib/index.js': 'import { AclWriteGrant } from "@deepseek-ai/dsh-sandbox-windows-acl";\nexport { AclWriteGrant };\n',
  })
  makePkg(nm, '@deepseek-ai/dsh-api-session-controller', {}, {
    'lib/index.js': 'import { Store } from "@deepseek-ai/dsh-client-store";\nexport { Store };\n',
  })
  makePkg(nm, '@deepseek-ai/dsh-office-to-pdf', {
    dependencies: { '@deepseek-ai/libreoffice-kit': '0.1.5' },
  }, {
    'lib/index.js': 'import { createConverter } from "@deepseek-ai/libreoffice-kit";\nexport { createConverter };\n',
  })
  makePkg(nm, 'ds-bot', {}, {
    'src/office/xml.js': 'import { DOMParser } from "@xmldom/xmldom";\nexport { DOMParser };\n',
  })

  // Required Linux native binaries & addons
  const binPaths = [
    join(nm, '@embedded-postgres', `linux-${arch}`, 'native', 'bin', 'postgres'),
    join(nm, `node-addon-require-builtin-linux-${arch}-gnu`, 'prebuilt', `linux-${arch}-gnu.node`),
    join(nm, '@deepseek-ai', `node-addon-system-linux-${arch}`, 'bin', 'glibc', 'system.node'),
    join(nm, '@deepseek-ai', `node-addon-system-linux-${arch}`, 'bin', 'landlock-run'),
    join(nm, '@img', `sharp-linux-${arch}`, 'lib', 'sharp.node'),
    join(nm, '@img', `sharp-libvips-linux-${arch}`, 'package.json'),
    join(nm, '@vscode', `ripgrep-linux-${arch}`, 'bin', 'rg'),
    join(nm, 'node-pty', 'prebuilds', `linux-${arch}`, 'pty.node'),
  ]
  for (const p of binPaths) {
    mkdirSync(join(p, '..'), { recursive: true })
    writeFileSync(p, 'stub')
  }
  makePkg(nm, 'node-addon-require-builtin')
  makePkg(nm, '@deepseek-ai/node-addon-system')
  makePkg(nm, 'sharp')
  makePkg(nm, '@vscode/ripgrep')

  for (const [pluginDir, pluginId] of [
    ['community-git-worktree', 'community.git-worktree'],
    ['community-literature', 'community.literature'],
  ] as const) {
    const pRoot = join(stage, 'plugins', pluginDir)
    mkdirSync(join(pRoot, 'web-dist'), { recursive: true })
    writeFileSync(join(pRoot, 'manifest.json'), JSON.stringify({ id: pluginId, version: '1.0.0' }))
    writeFileSync(join(pRoot, 'sidecar.mjs'), 'export default {}\n')
    writeFileSync(join(pRoot, 'web-dist', 'index.html'), '<!doctype html><title>plugin</title>\n')
  }
  return stage
}

test('pruneServerNodeModules preserves cross-platform DSH JS packages while stripping wrong-OS binaries and libreoffice-kit-wasm', () => {
  const stage = makeMinimalValidStage('x64')
  const nm = join(stage, 'node_modules')
  try {
    // Add heavy / wrong-OS artifacts that MUST be pruned
    makePkg(nm, '@deepseek-ai/libreoffice-kit-wasm', {}, { 'wasm/soffice.wasm': 'big' })
    makePkg(nm, '@deepseek-ai/node-addon-system-darwin-arm64', {}, { 'bin/system.node': 'mac' })
    makePkg(nm, '@img/sharp-linux-arm64', {}, { 'lib/sharp.node': 'arm' })
    makePkg(nm, 'node-addon-require-builtin-win32-x64-msvc', {}, { 'prebuilt/x.node': 'win' })
    mkdirSync(join(nm, 'node-pty', 'prebuilds', 'win32-x64'), { recursive: true })
    writeFileSync(join(nm, 'node-pty', 'prebuilds', 'win32-x64', 'conpty.pdb'), 'pdb')
    mkdirSync(join(nm, 'node-pty', 'prebuilds', 'darwin-arm64'), { recursive: true })
    writeFileSync(join(nm, 'node-pty', 'prebuilds', 'darwin-arm64', 'pty.node'), 'mac')
    mkdirSync(join(nm, '@earendil-works', 'pi-tui', 'native', 'win32'), { recursive: true })
    writeFileSync(join(nm, '@earendil-works', 'pi-tui', 'native', 'win32', 'win.node'), 'win')
    mkdirSync(join(nm, '@earendil-works', 'pi-tui', 'native', 'linux', 'prebuilds', 'linux-x64'), { recursive: true })
    writeFileSync(join(nm, '@earendil-works', 'pi-tui', 'native', 'linux', 'prebuilds', 'linux-x64', 'x.node'), 'ok')
    mkdirSync(join(nm, '@earendil-works', 'pi-tui', 'native', 'linux', 'prebuilds', 'linux-arm64'), { recursive: true })
    writeFileSync(join(nm, '@earendil-works', 'pi-tui', 'native', 'linux', 'prebuilds', 'linux-arm64', 'arm.node'), 'arm')

    pruneServerNodeModules(nm, 'x64')

    // Critical JS packages MUST survive pruning!
    assert.ok(existsSync(join(nm, '@deepseek-ai', 'dsh-win32-process', 'package.json')))
    assert.ok(existsSync(join(nm, '@deepseek-ai', 'dsh-sandbox-windows-acl', 'package.json')))
    assert.ok(existsSync(join(nm, '@deepseek-ai', 'dsh-client-store', 'package.json')))
    assert.ok(existsSync(join(nm, '@deepseek-ai', 'libreoffice-kit', 'package.json')))
    assert.ok(existsSync(join(nm, '@xmldom', 'xmldom', 'package.json')))

    // Heavy / wrong-OS / wrong-arch artifacts MUST be stripped!
    assert.equal(existsSync(join(nm, '@deepseek-ai', 'libreoffice-kit-wasm')), false)
    assert.equal(existsSync(join(nm, '@deepseek-ai', 'node-addon-system-darwin-arm64')), false)
    assert.equal(existsSync(join(nm, '@img', 'sharp-linux-arm64')), false)
    assert.equal(existsSync(join(nm, 'node-addon-require-builtin-win32-x64-msvc')), false)
    assert.equal(existsSync(join(nm, 'node-pty', 'prebuilds', 'win32-x64')), false)
    assert.equal(existsSync(join(nm, 'node-pty', 'prebuilds', 'darwin-arm64')), false)
    assert.equal(existsSync(join(nm, '@earendil-works', 'pi-tui', 'native', 'win32')), false)
    assert.equal(existsSync(join(nm, '@earendil-works', 'pi-tui', 'native', 'linux', 'prebuilds', 'linux-arm64')), false)
    assert.ok(existsSync(join(nm, '@earendil-works', 'pi-tui', 'native', 'linux', 'prebuilds', 'linux-x64', 'x.node')))

    // Integrity check MUST pass after pruning
    const res = verifyServerBundleIntegrity(stage, 'x64')
    assert.equal(res.ok, true)
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
})

test('verifyServerBundleIntegrity rejects missing DSH JS packages, unresolved static imports, missing native addons, and dangling symlinks', () => {
  const stage = makeMinimalValidStage('x64')
  const nm = join(stage, 'node_modules')
  try {
    rmSync(join(nm, '@deepseek-ai', 'dsh-win32-process'), { recursive: true, force: true })
    rmSync(join(nm, '@deepseek-ai', 'dsh-client-store'), { recursive: true, force: true })
    rmSync(join(nm, '@deepseek-ai', 'node-addon-system-linux-x64', 'bin', 'landlock-run'), { force: true })
    symlinkSync(join(nm, 'does-not-exist-target'), join(nm, 'broken-link'))

    assert.throws(
      () => verifyServerBundleIntegrity(stage, 'x64'),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err)
        assert.match(msg, /@deepseek-ai\/dsh-win32-process/)
        assert.match(msg, /@deepseek-ai\/dsh-client-store/)
        assert.match(msg, /landlock-run/)
        assert.match(msg, /dangling symlink/)
        return true
      },
    )
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
})
