'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const cp = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {
  registerLocalTerminal,
  buildLocalTerminalEnv,
  buildSshRelayTerminalEnv,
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

test('registerLocalTerminal detects local & SSH-relay direct devices via aa:terminal:can-direct and opens SSH relay PTY over local IPC', async () => {
  if (process.platform === 'win32') return
  const handlers = new Map()
  const sent = []
  const ipcMain = { handle: (ch, fn) => handlers.set(ch, fn) }
  const app = { isPackaged: false, getPath: () => os.tmpdir(), on: () => {} }
  const fakeSender = {
    id: 42,
    isDestroyed: () => false,
    send: (ch, payload) => sent.push({ ch, payload }),
    once: () => {},
  }
  const event = { sender: fakeSender }

  const reg = registerLocalTerminal({
    ipcMain,
    trusted: () => {},
    app,
    getWindow: () => null,
    getLocalDeviceId: () => 'dev_this_mac',
    resolveRelayTerminal: async (deviceId, cwd) => {
      if (deviceId !== 'dev_ssh_gpu') return undefined
      return {
        profileId: 'ssh_1',
        deviceId,
        host: 'gpu-box',
        displayName: 'GPU Box',
        sshBinary: '/bin/sh',
        sshArgs: ['-c', `printf 'DIRECT_SSH_IPC_OK cwd=%s\\n' "${cwd || '/home/alice'}"`],
        cwd: cwd || '/home/alice',
        shell: 'ssh:gpu-box',
      }
    },
  })

  try {
    const canDirect = handlers.get('aa:terminal:can-direct')
    assert.ok(canDirect, 'aa:terminal:can-direct handler must be registered')
    const rLocal = await canDirect(event, { deviceId: 'dev_this_mac' })
    assert.equal(rLocal.ok, true)
    assert.deepEqual(rLocal.value, { direct: true, kind: 'local' })

    const rSsh = await canDirect(event, { deviceId: 'dev_ssh_gpu' })
    assert.equal(rSsh.ok, true)
    assert.deepEqual(rSsh.value, { direct: true, kind: 'ssh-relay', host: 'gpu-box' })

    const rRemote = await canDirect(event, { deviceId: 'dev_other_pc' })
    assert.equal(rRemote.ok, true)
    assert.deepEqual(rRemote.value, { direct: false, kind: 'none' })

    // Opening a terminal for an unknown remote deviceId must fail with E_NOT_FOUND (never accidentally spawn local shell)
    const open = handlers.get('aa:terminal:open')
    const rUnknown = await open(event, { id: 'term_unknown', cols: 80, rows: 24, deviceId: 'dev_other_pc' })
    assert.equal(rUnknown.ok, false)
    assert.equal(rUnknown.error.code, 'E_NOT_FOUND')

    // Opening a terminal for the locally hosted SSH relay streams data directly over IPC
    const rOpen = await open(event, { id: 'term_ssh_1', cols: 80, rows: 24, deviceId: 'dev_ssh_gpu', cwd: '/srv/app' })
    assert.equal(rOpen.ok, true, JSON.stringify(rOpen))
    assert.equal(rOpen.value.transport, 'ssh-relay')
    assert.equal(rOpen.value.shell, 'ssh:gpu-box')
    assert.equal(rOpen.value.cwd, '/srv/app')

    for (let i = 0; i < 60; i++) {
      const out = sent.filter((s) => s.ch === 'aa:terminal:data' && s.payload.id === 'term_ssh_1').map((s) => s.payload.data).join('')
      if (out.includes('DIRECT_SSH_IPC_OK cwd=/srv/app')) break
      await new Promise((r) => setTimeout(r, 25))
    }
    const output = sent.filter((s) => s.ch === 'aa:terminal:data' && s.payload.id === 'term_ssh_1').map((s) => s.payload.data).join('')
    assert.ok(output.includes('DIRECT_SSH_IPC_OK cwd=/srv/app'), `expected direct SSH IPC output, got: ${output}`)

    const sshEnv = buildSshRelayTerminalEnv({ PATH: '/usr/bin', SECRET_TOKEN: 'no-leak', SSH_AUTH_SOCK: '/tmp/agent.sock' }, 'darwin')
    assert.equal(sshEnv.TERM, 'xterm-256color')
    assert.equal(sshEnv.SSH_AUTH_SOCK, '/tmp/agent.sock')
    assert.equal(sshEnv.SECRET_TOKEN, undefined)

    const winSshEnv = buildSshRelayTerminalEnv({ Path: 'C:\\Windows\\System32', SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\Users\\alice', SECRET_TOKEN: 'no-leak' }, 'win32')
    assert.equal(winSshEnv.Path, 'C:\\Windows\\System32')
    assert.equal(winSshEnv.SystemRoot, 'C:\\Windows')
    assert.equal(winSshEnv.USERPROFILE, 'C:\\Users\\alice')
    assert.equal(winSshEnv.SECRET_TOKEN, undefined)
  } finally {
    reg.disposeAll()
  }
})
