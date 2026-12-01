'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const cp = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {
  buildLocalTerminalEnv,
  shellArgsFor,
  resolveTerminalCwd,
} = require('../src/local-terminal.cjs')

test('buildLocalTerminalEnv enriches sparse GUI PATH with agent CLI dirs and strips Electron flags', () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aa-local-term-')))
  const geminiBin = path.join(home, '.gemini', 'bin')
  const localBin = path.join(home, '.local', 'bin')
  const extraBin = path.join(home, 'custom-cli', 'bin')
  fs.mkdirSync(geminiBin, { recursive: true })
  fs.mkdirSync(localBin, { recursive: true })
  fs.mkdirSync(extraBin, { recursive: true })
  try {
    const env = buildLocalTerminalEnv({
      baseEnv: {
        HOME: home,
        PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
        ELECTRON_RUN_AS_NODE: '1',
        ELECTRON_NO_ATTACH_CONSOLE: '1',
      },
      home,
      platform: 'darwin',
      extraDirs: [extraBin],
    })
    assert.equal(env.ELECTRON_RUN_AS_NODE, undefined)
    assert.equal(env.ELECTRON_NO_ATTACH_CONSOLE, undefined)
    assert.equal(env.TERM, 'xterm-256color')
    const parts = env.PATH.split(':')
    assert.equal(parts[0], '/usr/bin', 'keeps existing PATH entries first')
    assert.ok(parts.includes(extraBin), 'includes extra discovered search dirs')
    assert.ok(parts.includes(geminiBin), 'includes ~/.gemini/bin for agy')
    assert.ok(parts.includes(localBin), 'includes ~/.local/bin for claude/codex')
    assert.equal(new Set(parts).size, parts.length, 'PATH entries are deduplicated')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('shellArgsFor uses login shell on macOS zsh/bash and resolveTerminalCwd expands tilde paths', () => {
  assert.deepEqual(shellArgsFor('/bin/zsh', 'darwin'), ['-l'])
  assert.deepEqual(shellArgsFor('/bin/bash', 'darwin'), ['-l'])
  assert.deepEqual(shellArgsFor('/bin/sh', 'darwin'), [])
  assert.deepEqual(shellArgsFor('/bin/zsh', 'linux'), [])
  assert.deepEqual(shellArgsFor('powershell.exe', 'win32'), [])

  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aa-local-cwd-')))
  const proj = path.join(home, 'repo')
  fs.mkdirSync(proj, { recursive: true })
  try {
    assert.equal(resolveTerminalCwd('~', home), home)
    assert.equal(resolveTerminalCwd('~/repo', home), proj)
    assert.equal(resolveTerminalCwd(proj, home), proj)
    assert.equal(resolveTerminalCwd('/definitely/missing/dir', home), home)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('spawned local zsh shell with buildLocalTerminalEnv resolves agy under sparse GUI PATH', () => {
  if (process.platform === 'win32' || !fs.existsSync('/bin/zsh')) return
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aa-local-zsh-')))
  const geminiBin = path.join(home, '.gemini', 'bin')
  const workDir = path.join(home, 'ws')
  fs.mkdirSync(geminiBin, { recursive: true })
  fs.mkdirSync(workDir, { recursive: true })
  const agyPath = path.join(geminiBin, 'agy')
  fs.writeFileSync(agyPath, '#!/bin/sh\nprintf "RESUMED_AGY %s %s\\n" "$PWD" "$*"\n')
  fs.chmodSync(agyPath, 0o755)
  try {
    const env = buildLocalTerminalEnv({
      baseEnv: { HOME: home, USER: process.env.USER || 'user', SHELL: '/bin/zsh', PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
      home,
      platform: process.platform,
    })
    const args = [...shellArgsFor('/bin/zsh', process.platform), '-i', '-c', `cd '${workDir}' && agy --conversation 'conv-local-42'`]
    const res = cp.spawnSync('/bin/zsh', args, { env, encoding: 'utf8', timeout: 5000 })
    assert.equal(res.status, 0, `expected exit 0, got ${res.status}; stderr=${res.stderr}`)
    assert.ok(res.stdout.includes(`RESUMED_AGY ${workDir} --conversation conv-local-42`), `stdout=${res.stdout}`)
    assert.ok(!res.stderr.includes('command not found'), `stderr=${res.stderr}`)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})
