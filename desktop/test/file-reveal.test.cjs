'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { validateLocalRevealPath, registerLocalFileRevealIpc } = require('../src/file-reveal.cjs')

test('validateLocalRevealPath: allows existing safe files/dirs and blocks traversal, control chars, sensitive paths, and symlink escapes', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aa-desk-reveal-')))
  try {
    const homeDir = path.join(root, 'home')
    const sshDir = path.join(homeDir, '.ssh')
    const workDir = path.join(homeDir, 'projects', 'demo with spaces')
    fs.mkdirSync(sshDir, { recursive: true })
    fs.mkdirSync(workDir, { recursive: true })
    const secretFile = path.join(sshDir, 'id_rsa')
    fs.writeFileSync(secretFile, 'SECRET')
    const okFile = path.join(workDir, 'index.html')
    fs.writeFileSync(okFile, '<!doctype html>')
    const symlinkEscape = path.join(workDir, 'escape')
    fs.symlinkSync(secretFile, symlinkEscape)

    const valid = validateLocalRevealPath(okFile, { homeDir })
    assert.equal(valid.canonical, okFile)

    const validTilde = validateLocalRevealPath('~/projects/demo with spaces/index.html', { homeDir })
    assert.equal(validTilde.canonical, okFile)

    for (const bad of ['', '   ', 'rel/path.txt', '/tmp/../etc/passwd', `${okFile}\x00`, `${okFile}\x07`, `${okFile}\n`]) {
      assert.throws(() => validateLocalRevealPath(bad, { homeDir }), (err) => err && err.code === 'E_VALIDATION')
    }

    assert.throws(() => validateLocalRevealPath(secretFile, { homeDir }), (err) => err && err.code === 'E_FORBIDDEN')
    assert.throws(() => validateLocalRevealPath(symlinkEscape, { homeDir }), (err) => err && err.code === 'E_FORBIDDEN')
    assert.throws(() => validateLocalRevealPath(path.join(workDir, 'missing.txt'), { homeDir }), (err) => err && err.code === 'E_NOT_FOUND')

    // Windows lexical/normalization checks (skipRealpath/skipStat on POSIX host)
    const winOk = validateLocalRevealPath('C:/Users/Alice Smith/repo,v2/index.html', {
      platform: 'win32',
      homeDir: 'C:\\Users\\Alice Smith',
      skipRealpath: true,
      skipStat: true,
    })
    assert.equal(winOk.canonical, 'C:\\Users\\Alice Smith\\repo,v2\\index.html')
    assert.throws(
      () => validateLocalRevealPath('C:\\Users\\Alice Smith\\.ssh\\id_rsa', {
        platform: 'win32',
        homeDir: 'C:\\Users\\Alice Smith',
        skipRealpath: true,
        skipStat: true,
      }),
      (err) => err && err.code === 'E_FORBIDDEN',
    )
    // P0-2: UNC network shares, device namespaces, drive-relative, and root-relative paths must be rejected
    for (const badWin of [
      '\\\\evil-server\\share\\file.txt',
      '//evil-server/share/file.txt',
      '\\\\127.0.0.1\\c$\\Windows\\System32\\cmd.exe',
      '\\\\.\\pipe\\docker_engine',
      '\\\\?\\C:\\Users\\Alice Smith\\repo\\index.html',
      'C:relative\\file.txt',
      '\\root-relative\\file.txt',
      'C:\\Users\\Alice Smith\\"bad\\file.txt',
    ]) {
      assert.throws(
        () => validateLocalRevealPath(badWin, {
          platform: 'win32',
          homeDir: 'C:\\Users\\Alice Smith',
          skipRealpath: true,
          skipStat: true,
        }),
        (err) => err && err.code === 'E_VALIDATION',
        `expected E_VALIDATION for Windows path: ${badWin}`,
      )
    }
    // POSIX also rejects //server/share UNC-like prefixes
    assert.throws(
      () => validateLocalRevealPath('//evil-server/share/file.txt', { homeDir, skipRealpath: true, skipStat: true }),
      (err) => err && err.code === 'E_VALIDATION',
    )

    // P1-3: userDataDir always blocked (even without locations), except <userDataDir>/worktrees/<wt>
    const userDataDir = path.join(root, 'userData')
    const userDataSecret = path.join(userDataDir, 'preferences.json')
    const userDataWtFile = path.join(userDataDir, 'worktrees', 'wt-1', 'README.md')
    fs.mkdirSync(path.dirname(userDataWtFile), { recursive: true })
    fs.writeFileSync(userDataSecret, '{}')
    fs.writeFileSync(userDataWtFile, '# ok')
    assert.throws(
      () => validateLocalRevealPath(userDataSecret, { homeDir, userDataDir }),
      (err) => err && err.code === 'E_FORBIDDEN',
    )
    const wtOk = validateLocalRevealPath(userDataWtFile, { homeDir, userDataDir })
    assert.equal(wtOk.canonical, userDataWtFile)

    // Sealed vault blocked when locations.vault is provided
    const vaultDir = path.join(root, 'vault')
    const sealedFile = path.join(vaultDir, 'sealed', 'secret.md')
    fs.mkdirSync(path.dirname(sealedFile), { recursive: true })
    fs.writeFileSync(sealedFile, 'sealed')
    assert.throws(
      () => validateLocalRevealPath(sealedFile, { homeDir, userDataDir, locations: { vault: { path: vaultDir } } }),
      (err) => err && err.code === 'E_FORBIDDEN',
    )
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('registerLocalFileRevealIpc: reveals local device files via shell.showItemInFolder and hard-blocks remote deviceIds', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aa-desk-reveal-ipc-')))
  try {
    const homeDir = path.join(root, 'home')
    const dir = path.join(homeDir, 'demo')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'index.html')
    fs.writeFileSync(file, '<h1>hi</h1>')

    const userDataDir = path.join(root, 'userData')
    fs.mkdirSync(userDataDir, { recursive: true })
    const userDataPref = path.join(userDataDir, 'preferences.json')
    fs.writeFileSync(userDataPref, '{}')

    const handlers = new Map()
    const revealed = []
    let trustOk = true
    registerLocalFileRevealIpc({
      app: { getPath: (k) => (k === 'userData' ? userDataDir : homeDir) },
      ipcMain: { handle: (ch, fn) => handlers.set(ch, fn) },
      shell: { showItemInFolder: (p) => revealed.push(p) },
      trusted: () => { if (!trustOk) throw new Error('forbidden') },
      getLocalDeviceId: () => 'dev_local_123',
      platform: 'darwin',
    })

    const getLocal = handlers.get('aa:fs:local-device-id')
    const reveal = handlers.get('aa:fs:reveal')
    assert.ok(getLocal && reveal)

    const idRes = await getLocal({})
    assert.deepEqual(idRes, { ok: true, value: { deviceId: 'dev_local_123', platform: 'darwin' } })

    // Local device matches -> calls shell.showItemInFolder
    const okRes = await reveal({}, { path: file, deviceId: 'dev_local_123' })
    assert.equal(okRes.ok, true)
    assert.equal(okRes.value.revealed, true)
    assert.deepEqual(revealed, [file])

    // P0-1: Missing/empty deviceId when localId exists -> MUST fail-closed with E_REMOTE_DEVICE!
    const missingIdRes = await reveal({}, { path: file })
    assert.equal(missingIdRes.ok, false)
    assert.equal(missingIdRes.error.code, 'E_REMOTE_DEVICE')
    assert.equal(revealed.length, 1)

    const emptyIdRes = await reveal({}, { path: file, deviceId: '   ' })
    assert.equal(emptyIdRes.ok, false)
    assert.equal(emptyIdRes.error.code, 'E_REMOTE_DEVICE')
    assert.equal(revealed.length, 1)

    // Remote deviceId -> MUST refuse with E_REMOTE_DEVICE and NEVER invoke shell.showItemInFolder
    const remoteRes = await reveal({}, { path: file, deviceId: 'dev_remote_999' })
    assert.equal(remoteRes.ok, false)
    assert.equal(remoteRes.error.code, 'E_REMOTE_DEVICE')
    assert.equal(revealed.length, 1)

    // P1-3: userDataDir file blocked even without locations
    const userDataRes = await reveal({}, { path: userDataPref, deviceId: 'dev_local_123' })
    assert.equal(userDataRes.ok, false)
    assert.equal(userDataRes.error.code, 'E_FORBIDDEN')
    assert.equal(revealed.length, 1)

    // Untrusted caller rejected
    trustOk = false
    await assert.rejects(() => reveal({}, { path: file, deviceId: 'dev_local_123' }), /forbidden/)

    // Unpaired desktop (`localDeviceId === null`) connected to a live Hub MUST also fail-closed with E_REMOTE_DEVICE
    const unpairedHandlers = new Map()
    const unpairedRevealed = []
    registerLocalFileRevealIpc({
      app: { getPath: (k) => (k === 'userData' ? userDataDir : homeDir) },
      ipcMain: { handle: (ch, fn) => unpairedHandlers.set(ch, fn) },
      shell: { showItemInFolder: (p) => unpairedRevealed.push(p) },
      trusted: () => {},
      getLocalDeviceId: () => null,
      platform: 'darwin',
    })
    const unpairedReveal = unpairedHandlers.get('aa:fs:reveal')
    const unpairedLiveRes = await unpairedReveal({}, { path: file, liveConnected: true })
    assert.equal(unpairedLiveRes.ok, false)
    assert.equal(unpairedLiveRes.error.code, 'E_REMOTE_DEVICE')
    assert.equal(unpairedRevealed.length, 0)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
