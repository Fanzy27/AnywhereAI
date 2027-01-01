import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ProtocolError } from '@anywhereai/protocol'
import {
  buildRevealCommand,
  isGraphicalDesktopAvailable,
  revealLocalFile,
} from '../src/file-access.ts'
import { assertLexicalPath } from '../src/path-guard.ts'

test('buildRevealCommand: builds shell-free argv specs for macOS, Windows, and Linux', () => {
  const mac = buildRevealCommand('/Users/alice/My Project/index.html', false, 'darwin')
  assert.equal(mac.bin, 'open')
  assert.deepEqual(mac.args, ['-R', '/Users/alice/My Project/index.html'])

  // Shell metacharacters stay literal inside argv (never interpreted by a shell).
  const macMeta = buildRevealCommand('/tmp/$(whoami); rm -rf /index.html', false, 'darwin')
  assert.equal(macMeta.bin, 'open')
  assert.deepEqual(macMeta.args, ['-R', '/tmp/$(whoami); rm -rf /index.html'])

  // P1-4: Windows explorer.exe must use windowsVerbatimArguments + single /select,"<path>" so spaces AND commas work
  const win = buildRevealCommand('C:/Users/Alice Smith/My, Repo/index,v2.html', false, 'win32')
  assert.equal(win.bin, 'explorer.exe')
  assert.deepEqual(win.args, ['/select,"C:\\Users\\Alice Smith\\My, Repo\\index,v2.html"'])
  assert.equal(win.windowsVerbatimArguments, true)
  assert.equal(win.ignoreExitCode1, true)

  // P0-2: Windows UNC shares, device namespaces, drive-relative, root-relative, and quotes rejected
  for (const badWin of [
    'C:\\Users\\Alice\\"bad\\file.txt',
    '\\\\evil-server\\share\\secret.txt',
    '//evil-server/share/secret.txt',
    '\\\\127.0.0.1\\c$\\Windows\\System32\\cmd.exe',
    '\\\\.\\pipe\\foo',
    '\\\\?\\C:\\Users\\Alice\\file.txt',
    'C:relative\\file.txt',
    '\\root-relative\\file.txt',
  ]) {
    assert.throws(
      () => buildRevealCommand(badWin, false, 'win32'),
      (e: unknown) => e instanceof ProtocolError && e.code === 'E_VALIDATION',
      `expected E_VALIDATION for Windows path: ${badWin}`,
    )
    assert.throws(
      () => assertLexicalPath(badWin, 'path', { platform: 'win32' }),
      (e: unknown) => e instanceof ProtocolError && e.code === 'E_VALIDATION',
      `expected assertLexicalPath E_VALIDATION for Windows path: ${badWin}`,
    )
  }
  assert.throws(
    () => buildRevealCommand('//evil-server/share/file.txt', false, 'darwin'),
    (e: unknown) => e instanceof ProtocolError && e.code === 'E_VALIDATION',
  )
  assert.throws(
    () => assertLexicalPath('//evil-server/share/file.txt', 'path'),
    (e: unknown) => e instanceof ProtocolError && e.code === 'E_VALIDATION',
  )

  const linFile = buildRevealCommand('/home/alice/demo/index.html', false, 'linux')
  assert.equal(linFile.bin, 'xdg-open')
  assert.deepEqual(linFile.args, ['/home/alice/demo'])
  assert.equal(linFile.primary?.bin, 'dbus-send')
  assert.ok(linFile.primary?.args.some((a) => a.startsWith('array:string:file://')))

  const linDir = buildRevealCommand('/home/alice/demo', true, 'linux')
  assert.equal(linDir.bin, 'xdg-open')
  assert.deepEqual(linDir.args, ['/home/alice/demo'])

  assert.throws(
    () => buildRevealCommand('/tmp/a\x00b', false, 'darwin'),
    (e: unknown) => e instanceof ProtocolError && e.code === 'E_VALIDATION',
  )
  assert.throws(
    () => buildRevealCommand('/tmp/a\nb', false, 'darwin'),
    (e: unknown) => e instanceof ProtocolError && e.code === 'E_VALIDATION',
  )
})

test('isGraphicalDesktopAvailable: macOS/Windows true; Linux requires DISPLAY or WAYLAND_DISPLAY', () => {
  assert.equal(isGraphicalDesktopAvailable('darwin', {}), true)
  assert.equal(isGraphicalDesktopAvailable('win32', {}), true)
  assert.equal(isGraphicalDesktopAvailable('linux', {}), false)
  assert.equal(isGraphicalDesktopAvailable('linux', { DISPLAY: ':0' }), true)
  assert.equal(isGraphicalDesktopAvailable('linux', { WAYLAND_DISPLAY: 'wayland-0' }), true)
  assert.equal(isGraphicalDesktopAvailable('freebsd', {}), false)
})

test('revealLocalFile: enforces strict path guards, existence, headless check, and zero-shell exec', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-reveal-test-')))
  try {
    const homeDir = join(root, 'home')
    const sshDir = join(homeDir, '.ssh')
    const wsDir = join(homeDir, 'workspace with spaces')
    mkdirSync(sshDir, { recursive: true })
    mkdirSync(wsDir, { recursive: true })
    const sshKey = join(sshDir, 'id_ed25519')
    writeFileSync(sshKey, 'PRIVATE')
    const demoFile = join(wsDir, 'report $(safe).html')
    writeFileSync(demoFile, '<html><body>ok</body></html>')
    const escapeLink = join(wsDir, 'escape-link')
    symlinkSync(sshKey, escapeLink)

    const calls: Array<{ bin: string; args: readonly string[]; shell: false }> = []
    const execFileImpl = async (bin: string, args: readonly string[], opts: { shell: false }) => {
      assert.equal(opts.shell, false)
      calls.push({ bin, args, shell: opts.shell })
    }

    // Valid file on macOS
    const okFile = await revealLocalFile(demoFile, homeDir, undefined, { platform: 'darwin', execFileImpl })
    assert.equal(okFile.revealed, true)
    assert.equal(okFile.platform, 'darwin')
    assert.deepEqual(calls[0], { bin: 'open', args: ['-R', demoFile], shell: false })

    // Valid directory via tilde expansion
    const okDir = await revealLocalFile('~/workspace with spaces', homeDir, undefined, { platform: 'darwin', execFileImpl })
    assert.equal(okDir.revealed, true)
    assert.deepEqual(calls[1], { bin: 'open', args: ['-R', wsDir], shell: false })

    // Linux with D-Bus failure falls back cleanly to xdg-open parent dir AND scrubs sensitive env vars (P1-4)
    const linuxCalls: Array<{ bin: string; args: readonly string[]; env: Record<string, string> }> = []
    const okLinux = await revealLocalFile(demoFile, homeDir, undefined, {
      platform: 'linux',
      env: {
        DISPLAY: ':0',
        PATH: '/usr/bin',
        AA_ADMIN_TOKEN: 'super-secret-admin',
        OPENAI_API_KEY: 'sk-secret-key',
        DATABASE_URL: 'postgres://secret',
      },
      execFileImpl: async (bin, args, execOpts) => {
        linuxCalls.push({ bin, args, env: execOpts.env })
        if (bin === 'dbus-send') throw new Error('dbus unavailable')
      },
    })
    assert.equal(okLinux.revealed, true)
    assert.equal(okLinux.platform, 'linux')
    assert.equal(linuxCalls.length, 2)
    assert.equal(linuxCalls[0]!.bin, 'dbus-send')
    assert.equal(linuxCalls[1]!.bin, 'xdg-open')
    assert.deepEqual(linuxCalls[1]!.args, [wsDir])
    for (const c of linuxCalls) {
      assert.equal(c.env['DISPLAY'], ':0')
      assert.equal(c.env['AA_ADMIN_TOKEN'], undefined, 'AA_ADMIN_TOKEN must be scrubbed from child env')
      assert.equal(c.env['OPENAI_API_KEY'], undefined, 'OPENAI_API_KEY must be scrubbed from child env')
      assert.equal(c.env['DATABASE_URL'], undefined, 'DATABASE_URL must be scrubbed from child env')
    }

    // Headless Linux rejected cleanly
    await assert.rejects(
      () => revealLocalFile(demoFile, homeDir, undefined, { platform: 'linux', env: {}, execFileImpl }),
      (e: unknown) => e instanceof ProtocolError && e.code === 'E_UNSUPPORTED_METHOD',
    )

    // Invalid/malicious inputs rejected (including UNC / device namespace)
    for (const bad of [
      '',
      '   ',
      'relative/file.txt',
      '/tmp/../etc/passwd',
      '\\\\evil-server\\share\\file.txt',
      '//evil-server/share/file.txt',
      `${demoFile}\x00`,
      `${demoFile}\x1b[31m`,
      `${demoFile}\r\n`,
    ]) {
      await assert.rejects(
        () => revealLocalFile(bad, homeDir, undefined, { platform: 'darwin', execFileImpl }),
        (e: unknown) => e instanceof ProtocolError && e.code === 'E_VALIDATION',
      )
    }

    // Sensitive paths & symlink escape rejected
    await assert.rejects(
      () => revealLocalFile(sshKey, homeDir, undefined, { platform: 'darwin', execFileImpl }),
      (e: unknown) => e instanceof ProtocolError && e.code === 'E_FORBIDDEN',
    )
    await assert.rejects(
      () => revealLocalFile(escapeLink, homeDir, undefined, { platform: 'darwin', execFileImpl }),
      (e: unknown) => e instanceof ProtocolError && e.code === 'E_FORBIDDEN',
    )

    // Missing file rejected with E_NOT_FOUND
    await assert.rejects(
      () => revealLocalFile(join(wsDir, 'does-not-exist.html'), homeDir, undefined, { platform: 'darwin', execFileImpl }),
      (e: unknown) => e instanceof ProtocolError && e.code === 'E_NOT_FOUND',
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
