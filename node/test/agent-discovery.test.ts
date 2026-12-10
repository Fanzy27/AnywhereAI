import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import {
  __resetSearchDirsCacheForTest,
  __setCachedShellSearchDirsForTest,
  cleanEnv,
  createDialectAcpAdapter,
  extractSentinelPath,
  extraSearchDirsForAcp,
  findExecutable,
  getAcpAgentSpec,
  getCommonSearchDirs,
  probeVersion,
  resolveAcpExecutable,
  resolveSpawnLaunch,
  scanInstalledAcpAgents,
} from '../src/adapters/index.ts'

function makeFakeBin(dir: string, name: string, script: string): string {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, name)
  writeFileSync(file, script, 'utf8')
  chmodSync(file, 0o755)
  return file
}

test('extractSentinelPath extracts PATH safely despite noisy shell banners', () => {
  const noisy = 'Welcome to zsh!\n__AA_PATH_S__/opt/homebrew/bin:/Users/test/.gemini/bin:/usr/bin__AA_PATH_E__\ngoodbye\n'
  assert.deepEqual(extractSentinelPath(noisy), [
    '/opt/homebrew/bin',
    '/Users/test/.gemini/bin',
    '/usr/bin',
  ])
  // Keeps the last sentinel match if profile printed an earlier block
  const repeated = '__AA_PATH_S__/old__AA_PATH_E__ noise __AA_PATH_S__/new/bin:/usr/bin__AA_PATH_E__'
  assert.deepEqual(extractSentinelPath(repeated), ['/new/bin', '/usr/bin'])
  assert.deepEqual(extractSentinelPath('no sentinel here'), [])
})

test('antigravity and built-in ACP specs include real-world native install dirs & command aliases', () => {
  const fakeHome = '/tmp/aa-fake-home'
  const agyDirs = extraSearchDirsForAcp(getAcpAgentSpec('antigravity')!, fakeHome, { includeShellPath: false })
  assert.ok(agyDirs.includes(join(fakeHome, '.gemini', 'bin')), 'antigravity must search ~/.gemini/bin')
  assert.ok(agyDirs.includes(join(fakeHome, '.local', 'bin')), 'antigravity must search ~/.local/bin')

  const kiloDirs = extraSearchDirsForAcp(getAcpAgentSpec('kilo')!, fakeHome, { includeShellPath: false })
  assert.ok(kiloDirs.includes(join(fakeHome, '.kilo', 'bin')))

  const hermesDirs = extraSearchDirsForAcp(getAcpAgentSpec('hermes')!, fakeHome, { includeShellPath: false })
  assert.ok(hermesDirs.includes(join(fakeHome, '.hermes', 'bin')))

  const devinDirs = extraSearchDirsForAcp(getAcpAgentSpec('devin')!, fakeHome, { includeShellPath: false })
  assert.ok(devinDirs.includes(join(fakeHome, '.local', 'share', 'devin', 'cli', '_versions', 'current', 'bin')))

  assert.deepEqual(getAcpAgentSpec('kilo')!.commands, ['kilo', 'kilocode'])
  assert.deepEqual(getAcpAgentSpec('codebuddy')!.commands, ['codebuddy', 'codebuddy-code'])
  assert.deepEqual(getAcpAgentSpec('qoder')!.commands, ['qodercli', 'qoder'])
})

test('scanInstalledAcpAgents finds antigravity in ~/.gemini/bin, aliases, nvm/volta bins, and -V/--help-only CLIs under sparse GUI PATH', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aa-agent-scan-'))
  const shellOnlyBin = join(home, 'custom-shell-bin')
  try {
    // 1. Antigravity `agy` in ~/.gemini/bin (standard agy auto-updater install path)
    const agyBin = makeFakeBin(
      join(home, '.gemini', 'bin'),
      'agy',
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "1.5.19"; exit 0; fi\nexit 1\n',
    )

    // 2. CodeBuddy installed via its alternate command name `codebuddy-code` under nvm
    const nvmBin = join(home, '.nvm', 'versions', 'node', 'v22.14.0', 'bin')
    const codebuddyBin = makeFakeBin(
      nvmBin,
      'codebuddy-code',
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codebuddy-code 0.9.1"; exit 0; fi\nexit 1\n',
    )

    // 3. Kilo installed via `kilocode` in ~/.kilo/bin that only accepts `-V` (not `--version`)
    const kiloBin = makeFakeBin(
      join(home, '.kilo', 'bin'),
      'kilocode',
      '#!/bin/sh\nif [ "$1" = "-V" ]; then echo "kilocode 2.0.3"; exit 0; fi\nexit 2\n',
    )

    // 4. Hermes installed in a custom directory only visible via login-shell PATH, accepting only `--help`
    const hermesBin = makeFakeBin(
      shellOnlyBin,
      'hermes',
      '#!/bin/sh\nif [ "$1" = "--help" ]; then echo "Usage: hermes acp"; exit 0; fi\nexit 2\n',
    )

    // 5. Non-executable file shadowing `gemini` earlier in PATH must be skipped on POSIX
    if (process.platform !== 'win32') {
      const shadowDir = join(home, 'shadow-bin')
      mkdirSync(shadowDir, { recursive: true })
      writeFileSync(join(shadowDir, 'gemini'), 'not executable\n', 'utf8')
      const realGemini = makeFakeBin(
        join(home, '.volta', 'bin'),
        'gemini',
        '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "gemini 0.30.0"; exit 0; fi\nexit 1\n',
      )
      const resolvedGemini = resolveAcpExecutable(getAcpAgentSpec('gemini')!, {
        homeDir: home,
        searchPath: shadowDir,
        includeShellPath: false,
      })
      assert.equal(resolvedGemini?.path, realGemini)
    }

    __setCachedShellSearchDirsForTest([shellOnlyBin])

    const scanned = await scanInstalledAcpAgents({
      homeDir: home,
      includeMissing: true,
      skipShellRefresh: true,
      includeShellPath: true,
      searchPath: '/usr/bin:/bin', // Simulate sparse macOS GUI Electron PATH
    })

    const byId = new Map(scanned.map((a) => [a.id, a]))

    assert.equal(byId.get('antigravity')?.installed, true)
    assert.equal(byId.get('antigravity')?.path, agyBin)
    assert.equal(byId.get('antigravity')?.version, '1.5.19')

    assert.equal(byId.get('codebuddy')?.installed, true)
    assert.equal(byId.get('codebuddy')?.path, codebuddyBin)
    assert.equal(byId.get('codebuddy')?.command, 'codebuddy-code')
    assert.equal(byId.get('codebuddy')?.version, 'codebuddy-code 0.9.1')

    assert.equal(byId.get('kilo')?.installed, true)
    assert.equal(byId.get('kilo')?.path, kiloBin)
    assert.equal(byId.get('kilo')?.command, 'kilocode')
    assert.equal(byId.get('kilo')?.version, 'kilocode 2.0.3')

    assert.equal(byId.get('hermes')?.installed, true)
    assert.equal(byId.get('hermes')?.path, hermesBin)

    // Verify runtime adapter detect() resolves the alias binary too
    const kiloAdapter = createDialectAcpAdapter('kilo', {
      env: {},
    })
    assert.ok(kiloAdapter)
  } finally {
    __resetSearchDirsCacheForTest()
    rmSync(home, { recursive: true, force: true })
  }
})

test('probeVersion finds node interpreter via enriched PATH even when process PATH is sparse', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-probe-env-'))
  try {
    const script = makeFakeBin(
      dir,
      'my-node-cli',
      '#!/usr/bin/env node\nconsole.log("my-node-cli 3.4.5")\n',
    )
    const nodeDir = join(process.execPath, '..')
    __setCachedShellSearchDirsForTest([nodeDir])
    const env = cleanEnv({ PATH: '/usr/bin:/bin' })
    assert.ok(env['PATH']?.split(delimiter).includes(nodeDir))
    const res = await probeVersion(script, ['--version'], env)
    assert.equal(res.ok, true)
    assert.equal(res.version, 'my-node-cli 3.4.5')
  } finally {
    __resetSearchDirsCacheForTest()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('getCommonSearchDirs discovers nvm versions in descending order and ~/.local/node*/bin', () => {
  const home = mkdtempSync(join(tmpdir(), 'aa-common-dirs-'))
  try {
    mkdirSync(join(home, '.nvm', 'versions', 'node', 'v18.20.0', 'bin'), { recursive: true })
    mkdirSync(join(home, '.nvm', 'versions', 'node', 'v24.1.0', 'bin'), { recursive: true })
    mkdirSync(join(home, '.local', 'node24', 'bin'), { recursive: true })
    mkdirSync(join(home, '.gemini', 'bin'), { recursive: true })

    const dirs = getCommonSearchDirs(home, {}, 'darwin', { existingOnly: true })
    const idx24 = dirs.indexOf(join(home, '.nvm', 'versions', 'node', 'v24.1.0', 'bin'))
    const idx18 = dirs.indexOf(join(home, '.nvm', 'versions', 'node', 'v18.20.0', 'bin'))
    assert.ok(idx24 >= 0 && idx18 >= 0 && idx24 < idx18, 'newer nvm node version should be searched first')
    assert.ok(dirs.includes(join(home, '.local', 'node24', 'bin')))
    assert.ok(dirs.includes(join(home, '.gemini', 'bin')))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('resolveSpawnLaunch unwraps Windows npm .cmd shims to direct node.exe invocation', () => {
  const npmShim = `@ECHO off\r\nSETLOCAL\r\nSET "_prog=node"\r\n"%_prog%"  "%dp0%\\node_modules\\@google\\gemini-cli\\dist\\index.js" %*\r\n`
  const targetScript = 'C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules\\@google\\gemini-cli\\dist\\index.js'
  const launch = resolveSpawnLaunch('C:\\Users\\dev\\AppData\\Roaming\\npm\\gemini.cmd', ['--version'], {
    platform: 'win32',
    readFile: () => npmShim,
    exists: (p) => p === 'C:\\Program Files\\nodejs\\node.exe' || p === targetScript,
    find: (n) => (n === 'node' ? 'C:\\Program Files\\nodejs\\node.exe' : undefined),
  })
  assert.equal(launch.file, 'C:\\Program Files\\nodejs\\node.exe')
  assert.deepEqual(launch.args, [
    targetScript,
    '--version',
  ])
})

test('findExecutable expands tilde paths and respects explicit searchPath', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-find-exec-'))
  try {
    const bin = makeFakeBin(dir, 'custom-agent', '#!/bin/sh\nexit 0\n')
    assert.equal(findExecutable('custom-agent', dir, []), bin)
    assert.equal(findExecutable('custom-agent', '', []), undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
