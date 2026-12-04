/**
 * Deterministic offline regression tests for real-Linux SSH hardening findings:
 * 1. `buildSshBaseArgs` explicitly disables ControlMaster (`ControlMaster=no`, `ControlPath=none`,
 *    `ControlPersist=no`) when `disableControlMaster: true` so `~/.ssh/config` `Host * ControlMaster auto`
 *    cannot leak unmanaged mux sockets; `closeControlMaster()` forwards `-F`/`-p`/`BatchMode=yes` and waits
 *    for socket unlink.
 * 2. Sentinel-string collision immunity (both `python3` and pure POSIX `/bin/sh` fallback): listing a dir
 *    containing files/subdirs literally named `__AA_FORBIDDEN__` / `__AA_ERR_NODIR__` and reading files whose
 *    contents include `__AA_FORBIDDEN__` / `__AA_NOFILE__` / `SIZE\t` succeed cleanly on exit code 0.
 * 3. `~/.ssh` existence-oracle & symlink-home (`rssh2`) defense in `fs.read` / `fs.list` (dangling symlink
 *    to `~/.ssh/nonexistent` throws `E_FORBIDDEN`, never `E_NOT_FOUND`).
 * 4. `createRemoteFsBridge` (`browse`, `create`, `validateCwd`) enforces `~/.ssh` direct & symlink escape
 *    guards in both `python3` and pure POSIX `/bin/sh` fallback without creating directories inside `~/.ssh`.
 * 5. Symlink-loop (`ELOOP`) clean `E_VALIDATION` handling in Python3 (no raw Python traceback leaked) and
 *    O(1) `stat` size reporting on `chmod 000` files in pure POSIX `/bin/sh` fallback.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  SshTransport,
  buildSshBaseArgs,
  buildRemoteDeviceTools,
  createRemoteFsBridge,
} from '../src/remote/index.ts'
import { resolveSshControlPath } from '../src/remote/ssh-transport.ts'

const mkTmp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)))

function makeRemoteFsHarness(opts: { disablePython?: boolean; symlinkHome?: boolean } = {}) {
  const base = mkTmp('aa-qa-live-ssh-')
  const realHome = join(base, 'real-home')
  const remoteHome = opts.symlinkHome ? join(base, 'home-link') : realHome
  mkdirSync(realHome, { recursive: true })
  if (opts.symlinkHome) symlinkSync(realHome, remoteHome)

  const repo = join(realHome, 'repo')
  const sshDir = join(realHome, '.ssh')
  const sentinelDir = join(repo, 'sentinel-dir')
  mkdirSync(join(sentinelDir, '__AA_ERR_NODIR__'), { recursive: true })
  mkdirSync(join(sentinelDir, '__AA_FORBIDDEN__'), { recursive: true })
  mkdirSync(sshDir, { recursive: true })

  writeFileSync(join(sshDir, 'authorized_keys'), 'ssh-ed25519 ORIGINAL\n', 'utf8')
  writeFileSync(join(repo, 'readme.txt'), 'safe remote text\n', 'utf8')
  writeFileSync(
    join(repo, 'sentinel.txt'),
    'before\n__AA_FORBIDDEN__\n__AA_NOFILE__\n__AA_EACCES__\n__AA_NOTFILE__\n__AA_NODIR__\nSIZE\t999\nafter\n',
    'utf8',
  )
  writeFileSync(join(sentinelDir, '__AA_FORBIDDEN__-file'), 'ok\n', 'utf8')
  writeFileSync(join(sentinelDir, 'normal.txt'), 'ok\n', 'utf8')
  writeFileSync(join(repo, 'no-read.bin'), '0123456789abcdef', 'utf8')
  chmodSync(join(repo, 'no-read.bin'), 0o000)

  // Adversarial symlinks
  const escapeAuth = join(repo, 'escape-auth')
  const escapeDir = join(repo, 'escape-dir')
  const escape2Hop = join(repo, 'escape-2hop')
  const escapeDangling = join(repo, 'escape-dangling-ssh')
  symlinkSync(join(sshDir, 'authorized_keys'), escapeAuth)
  symlinkSync(sshDir, escapeDir)
  symlinkSync(escapeDir, escape2Hop)
  symlinkSync(join(sshDir, 'nonexistent_key'), escapeDangling)

  // Symlink loop
  const loop1 = join(repo, 'loop1')
  const loop2 = join(repo, 'loop2')
  symlinkSync(loop2, loop1)
  symlinkSync(loop1, loop2)

  let envPath = process.env.PATH || '/usr/bin:/bin'
  if (opts.disablePython) {
    const noPyBin = join(base, 'nopy-bin')
    mkdirSync(noPyBin, { recursive: true })
    for (const bin of [
      'sh', 'cat', 'wc', 'tr', 'head', 'tail', 'base64', 'stat', 'mkdir',
      'mv', 'rm', 'basename', 'dirname', 'pwd', 'find', 'sort', 'printf',
      'env', 'chmod', 'ls', 'sleep', 'readlink', 'echo',
    ]) {
      for (const dir of ['/bin', '/usr/bin']) {
        const src = join(dir, bin)
        if (existsSync(src) && !existsSync(join(noPyBin, bin))) {
          symlinkSync(src, join(noPyBin, bin))
        }
      }
    }
    envPath = noPyBin
  }

  const fakeSsh = join(base, 'fake-ssh.mjs')
  writeFileSync(
    fakeSsh,
    `#!/usr/bin/env node
import { spawn } from 'node:child_process'
const args = process.argv.slice(2)
const cmd = args[args.length - 1]
const child = spawn('/bin/sh', ['-c', cmd], {
  stdio: 'inherit',
  env: { HOME: ${JSON.stringify(remoteHome)}, PATH: ${JSON.stringify(envPath)}, SHELL: '/bin/sh' },
})
child.on('exit', (code, sig) => process.exit(code ?? (sig ? 1 : 0)))
`,
    'utf8',
  )
  chmodSync(fakeSsh, 0o755)

  const transport = new SshTransport({
    id: 'qa-live-ssh',
    displayName: 'QA Remote',
    host: 'qa-remote.example',
    sshBinary: fakeSsh,
    disableControlMaster: true,
  })

  return {
    base,
    realHome,
    remoteHome,
    repo,
    sshDir,
    sentinelDir,
    escapeAuth,
    escapeDir,
    escape2Hop,
    escapeDangling,
    loop1,
    transport,
    cleanup() {
      try { chmodSync(join(repo, 'no-read.bin'), 0o600) } catch { /* ignore */ }
      rmSync(base, { recursive: true, force: true })
    },
  }
}

test('buildSshBaseArgs explicitly disables ControlMaster when disableControlMaster is true and closeControlMaster forwards -F/-p and waits for socket removal', async () => {
  const argsDisabled = buildSshBaseArgs({
    id: 'no-ctl',
    displayName: 'No Ctl',
    host: 'remote.example',
    disableControlMaster: true,
  })
  assert.ok(argsDisabled.includes('ControlMaster=no'), `expected ControlMaster=no in ${JSON.stringify(argsDisabled)}`)
  assert.ok(argsDisabled.includes('ControlPath=none'), `expected ControlPath=none in ${JSON.stringify(argsDisabled)}`)
  assert.ok(argsDisabled.includes('ControlPersist=no'), `expected ControlPersist=no in ${JSON.stringify(argsDisabled)}`)

  // Verify closeControlMaster passes -F, -p, BatchMode=yes and waits for async socket unlink
  const base = mkTmp('aa-qa-ctl-')
  try {
    const ctlDir = join(base, 'ctl')
    const cfgPath = join(base, 'custom_ssh_config')
    const argLog = join(base, 'close-args.json')
    writeFileSync(cfgPath, 'Host remote.example\n', 'utf8')

    const target = {
      id: 'with-ctl',
      displayName: 'With Ctl',
      host: 'remote.example',
      user: 'alice',
      port: 2222,
      sshConfigPath: cfgPath,
      controlDir: ctlDir,
    }
    const sockPath = resolveSshControlPath(ctlDir, target)
    assert.ok(sockPath, 'expected resolved ControlPath')
    writeFileSync(sockPath!, 'fake-mux-socket', 'utf8')

    const fakeSsh = join(base, 'fake-ssh-close.mjs')
    writeFileSync(
      fakeSsh,
      `#!/usr/bin/env node
import { writeFileSync, rmSync } from 'node:fs'
import { spawn } from 'node:child_process'
const args = process.argv.slice(2)
writeFileSync(${JSON.stringify(argLog)}, JSON.stringify(args))
// Simulate OpenSSH mux daemon unlinking the socket 40ms AFTER ssh -O exit returns
const child = spawn(process.execPath, ['-e', 'setTimeout(() => { try { require("node:fs").rmSync(${JSON.stringify(sockPath!)}, { force: true }) } catch {} }, 40)'], {
  detached: true,
  stdio: 'ignore',
})
child.unref()
process.exit(0)
`,
      'utf8',
    )
    chmodSync(fakeSsh, 0o755)

    const transport = new SshTransport({ ...target, sshBinary: fakeSsh })
    await transport.closeControlMaster()

    assert.equal(existsSync(sockPath!), false, 'closeControlMaster must wait until mux socket is unlinked')
    const recorded = JSON.parse(readFileSync(argLog, 'utf8')) as string[]
    assert.ok(recorded.includes('-O') && recorded.includes('exit'))
    assert.ok(recorded.includes('BatchMode=yes'))
    const fIdx = recorded.indexOf('-F')
    assert.ok(fIdx >= 0 && recorded[fIdx + 1] === cfgPath, `expected -F ${cfgPath} in ${JSON.stringify(recorded)}`)
    const pIdx = recorded.indexOf('-p')
    assert.ok(pIdx >= 0 && recorded[pIdx + 1] === '2222', `expected -p 2222 in ${JSON.stringify(recorded)}`)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('SSH Remote FS handles sentinel-named files/dirs and sentinel file contents without false errors (Python3 and pure POSIX sh)', async () => {
  for (const disablePython of [false, true]) {
    const label = disablePython ? 'posix-sh' : 'python3'
    const env = makeRemoteFsHarness({ disablePython })
    try {
      const bridge = createRemoteFsBridge(env.transport, env.remoteHome)
      const tools = new Map(buildRemoteDeviceTools(env.transport, env.remoteHome).map((t) => [t.decl.name, t]))

      // 1. fs.list on directory containing entries literally named __AA_FORBIDDEN__ and __AA_ERR_NODIR__
      const listed = await tools.get('fs.list')!.run({ path: env.sentinelDir }) as { entries: Array<{ name: string }> }
      const names = listed.entries.map((e) => e.name)
      assert.ok(names.includes('__AA_FORBIDDEN__'), `[${label}] missing __AA_FORBIDDEN__ dir entry`)
      assert.ok(names.includes('__AA_ERR_NODIR__'), `[${label}] missing __AA_ERR_NODIR__ dir entry`)
      assert.ok(names.includes('normal.txt'), `[${label}] missing normal.txt`)

      // 2. browse on directory containing subdir literally named __AA_ERR_NODIR__ and __AA_FORBIDDEN__
      const browsed = await bridge.browse(env.sentinelDir, true)
      const dirNames = browsed.entries.map((e) => e.name)
      assert.ok(dirNames.includes('__AA_ERR_NODIR__'), `[${label}] browse lost __AA_ERR_NODIR__`)
      assert.ok(dirNames.includes('__AA_FORBIDDEN__'), `[${label}] browse lost __AA_FORBIDDEN__`)

      // 3. fs.read on file containing sentinel strings verbatim
      const readRes = await tools.get('fs.read')!.run({ path: join(env.repo, 'sentinel.txt') }) as { text: string; truncated: boolean }
      assert.equal(
        readRes.text,
        'before\n__AA_FORBIDDEN__\n__AA_NOFILE__\n__AA_EACCES__\n__AA_NOTFILE__\n__AA_NODIR__\nSIZE\t999\nafter\n',
        `[${label}] sentinel.txt content mismatch`,
      )
      assert.equal(readRes.truncated, false)

      // 4. statFile on chmod 000 file reports actual byte size (16) even in posix-sh fallback (O(1) stat, not wc -c)
      const noReadStat = await bridge.statFile!(join(env.repo, 'no-read.bin'))
      assert.equal(noReadStat.kind, 'file')
      assert.equal(noReadStat.size, 16, `[${label}] chmod 000 file size should be 16`)
    } finally {
      env.cleanup()
    }
  }
})

test('SSH Remote FS dereferences symlinks to regular files for statFile, readFileChunk (offset > symlink path len), and fs.read (Python3 and pure POSIX sh)', async () => {
  for (const disablePython of [false, true]) {
    const label = disablePython ? 'posix-sh' : 'python3'
    const env = makeRemoteFsHarness({ disablePython })
    try {
      // Create a target file much larger than a short relative symlink target string ("t.txt", 5 bytes)
      const targetBody = '0123456789'.repeat(25) // 250 bytes >> 5 bytes
      const targetPath = join(env.repo, 't.txt')
      const linkPath = join(env.repo, 'link-to-t.txt')
      writeFileSync(targetPath, targetBody, 'utf8')
      symlinkSync('t.txt', linkPath)

      const bridge = createRemoteFsBridge(env.transport, env.remoteHome)
      const tools = new Map(buildRemoteDeviceTools(env.transport, env.remoteHome).map((t) => [t.decl.name, t]))

      // 1. statFile dereferences symlink and returns target byte size (250), not symlink string length (5)
      const st = await bridge.statFile!(linkPath)
      assert.equal(st.kind, 'file', `[${label}] symlink to file must stat as file`)
      assert.equal(st.size, targetBody.length, `[${label}] statFile(symlink) must return target size 250, not link len 5`)

      // 2. readFileChunk with offset > symlinkPathLen (offset=100 > 5) reads target bytes accurately
      const ch = await bridge.readFileChunk!(linkPath, 100, 50)
      assert.equal(ch.size, targetBody.length, `[${label}] readFileChunk(symlink) size mismatch`)
      assert.equal(ch.bytesRead, 50, `[${label}] readFileChunk(symlink) must read 50 bytes at offset 100`)
      assert.equal(ch.eof, false, `[${label}] readFileChunk(symlink) must not prematurely report eof`)
      assert.equal(Buffer.from(ch.contentBase64, 'base64').toString('utf8'), targetBody.slice(100, 150))

      // 3. fs.read truncated & full on symlink compute truncated against target size (250)
      const trunc = await tools.get('fs.read')!.run({ path: linkPath, maxBytes: 40 }) as { text: string; bytes: number; truncated: boolean }
      assert.equal(trunc.bytes, 40)
      assert.equal(trunc.text, targetBody.slice(0, 40))
      assert.equal(trunc.truncated, true, `[${label}] fs.read(symlink, maxBytes=40) must report truncated=true`)

      const full = await tools.get('fs.read')!.run({ path: linkPath }) as { text: string; bytes: number; truncated: boolean }
      assert.equal(full.bytes, targetBody.length)
      assert.equal(full.text, targetBody)
      assert.equal(full.truncated, false, `[${label}] fs.read(symlink) full read must report truncated=false`)
    } finally {
      env.cleanup()
    }
  }
})

test('SSH Remote FS blocks ~/.ssh dangling symlink existence oracle, symlink-home rssh2, and browse/create/validateCwd escapes (Python3 and pure POSIX sh)', async () => {
  for (const disablePython of [false, true]) {
    const label = disablePython ? 'posix-sh' : 'python3'
    const env = makeRemoteFsHarness({ disablePython, symlinkHome: true })
    try {
      const bridge = createRemoteFsBridge(env.transport, env.remoteHome)
      const tools = new Map(buildRemoteDeviceTools(env.transport, env.remoteHome).map((t) => [t.decl.name, t]))

      // 1. Dangling symlink to ~/.ssh/nonexistent_key MUST throw E_FORBIDDEN (never E_NOT_FOUND oracle!)
      await assert.rejects(
        tools.get('fs.read')!.run({ path: env.escapeDangling }),
        (e: { code?: string }) => e.code === 'E_FORBIDDEN',
        `[${label}] fs.read dangling symlink -> ~/.ssh must be E_FORBIDDEN`,
      )
      await assert.rejects(
        tools.get('fs.list')!.run({ path: env.escapeDangling }),
        (e: { code?: string }) => e.code === 'E_FORBIDDEN',
        `[${label}] fs.list dangling symlink -> ~/.ssh must be E_FORBIDDEN`,
      )
      await assert.rejects(
        bridge.statFile!(env.escapeDangling),
        (e: { code?: string }) => e.code === 'E_FORBIDDEN',
        `[${label}] statFile dangling symlink -> ~/.ssh must be E_FORBIDDEN`,
      )
      await assert.rejects(
        bridge.readFileChunk!(env.escapeDangling, 0, 256),
        (e: { code?: string }) => e.code === 'E_FORBIDDEN',
        `[${label}] readFileChunk dangling symlink -> ~/.ssh must be E_FORBIDDEN`,
      )

      // 2. browse(), validateCwd(), and create() MUST block direct ~/.ssh and 1-hop/2-hop symlinks to ~/.ssh
      for (const badDir of [join(env.remoteHome, '.ssh'), '~/.ssh', env.escapeDir, env.escape2Hop]) {
        await assert.rejects(
          bridge.browse(badDir, true),
          (e: { code?: string }) => e.code === 'E_FORBIDDEN',
          `[${label}] browse(${badDir}) must throw E_FORBIDDEN`,
        )
        await assert.rejects(
          bridge.validateCwd(badDir),
          (e: { code?: string }) => e.code === 'E_FORBIDDEN',
          `[${label}] validateCwd(${badDir}) must throw E_FORBIDDEN`,
        )
        await assert.rejects(
          bridge.create('should-not-exist', badDir),
          (e: { code?: string }) => e.code === 'E_FORBIDDEN',
          `[${label}] create(should-not-exist, ${badDir}) must throw E_FORBIDDEN`,
        )
      }
      assert.equal(existsSync(join(env.sshDir, 'should-not-exist')), false, `[${label}] create() must never mkdir inside ~/.ssh`)
      assert.equal(readFileSync(join(env.sshDir, 'authorized_keys'), 'utf8'), 'ssh-ed25519 ORIGINAL\n')
    } finally {
      env.cleanup()
    }
  }
})

test('SSH Remote FS Python3 path rejects symlink loops cleanly with E_VALIDATION (no raw Python traceback)', async () => {
  const env = makeRemoteFsHarness({ disablePython: false })
  try {
    const bridge = createRemoteFsBridge(env.transport, env.remoteHome)
    const tools = new Map(buildRemoteDeviceTools(env.transport, env.remoteHome).map((t) => [t.decl.name, t]))

    for (const [name, fn] of [
      ['statFile', () => bridge.statFile!(env.loop1)],
      ['readFileChunk', () => bridge.readFileChunk!(env.loop1, 0, 64)],
      ['fs.read', () => tools.get('fs.read')!.run({ path: env.loop1 })],
      ['fs.list', () => tools.get('fs.list')!.run({ path: env.loop1 })],
    ] as const) {
      await assert.rejects(
        fn,
        (e: { code?: string; message?: string }) =>
          e.code === 'E_VALIDATION' && !(e.message ?? '').includes('Traceback'),
        `${name}(loop1) must reject cleanly with E_VALIDATION without leaking Python traceback`,
      )
    }
  } finally {
    env.cleanup()
  }
})
