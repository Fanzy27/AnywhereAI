import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  evaluateRevealCapability,
  isUnsafeRevealPath,
  normalizeDesktopRevealOs,
  resolveRevealOsPlatform,
  resolveRevealTargetPath,
  revealLabelKeyForOs,
} from '../src/lib/fileRevealModel.ts'
import zhWorkbench from '../src/i18n/zh/workbench.ts'
import enWorkbench from '../src/i18n/en/workbench.ts'

const webRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

test('fileReveal (0.1.x): OS detection and cross-platform zh/en label mapping', () => {
  assert.equal(normalizeDesktopRevealOs('macOS'), 'darwin')
  assert.equal(normalizeDesktopRevealOs('darwin'), 'darwin')
  assert.equal(normalizeDesktopRevealOs('Windows 11'), 'win32')
  assert.equal(normalizeDesktopRevealOs('linux'), 'linux')
  assert.equal(normalizeDesktopRevealOs('ios'), null)
  assert.equal(normalizeDesktopRevealOs('android'), null)

  assert.equal(revealLabelKeyForOs('darwin'), 'wb.reveal.macos')
  assert.equal(revealLabelKeyForOs('win32'), 'wb.reveal.windows')
  assert.equal(revealLabelKeyForOs('linux'), 'wb.reveal.linux')

  assert.equal(zhWorkbench['wb.reveal.macos'], '在访达中查看')
  assert.equal(zhWorkbench['wb.reveal.windows'], '在资源管理器中查看')
  assert.equal(zhWorkbench['wb.reveal.linux'], '在文件管理器中查看')
  assert.equal(zhWorkbench['wb.reveal.copyAbsolutePath'], '复制文件绝对路径')
  assert.equal(enWorkbench['wb.reveal.macos'], 'Reveal in Finder')
  assert.equal(enWorkbench['wb.reveal.windows'], 'Show in File Explorer')
  assert.equal(enWorkbench['wb.reveal.linux'], 'Show in File Manager')
  assert.equal(enWorkbench['wb.reveal.copyAbsolutePath'], 'Copy absolute path')

  assert.equal(resolveRevealOsPlatform({ targetDevicePlatform: 'windows', electronPlatform: 'darwin' }), 'win32')
  assert.equal(resolveRevealOsPlatform({ targetDevicePlatform: undefined, electronPlatform: 'darwin' }), 'darwin')
})

test('fileReveal (0.1.x): cross-device safety boundary never feeds remote paths to local desktop shell', () => {
  const localDev = { id: 'dev_mac', platform: 'macos' as const, state: 'online' as const, isRemoteRelay: false }
  const remoteWinDev = { id: 'dev_win', platform: 'windows' as const, state: 'online' as const, isRemoteRelay: false }
  const sshRelayDev = { id: 'dev_ssh', platform: 'linux' as const, state: 'online' as const, isRemoteRelay: true }

  // 1. Electron desktop viewing its OWN paired local device -> direct electron-local
  const sameMachine = evaluateRevealCapability({
    runtime: 'electron',
    hasElectronBridge: true,
    electronPlatform: 'darwin',
    localDeviceId: 'dev_mac',
    targetDeviceId: 'dev_mac',
    targetDevice: localDev,
    sessionId: 'ses_1',
    liveConnected: true,
  })
  assert.equal(sameMachine.mode, 'electron-local')
  assert.equal(sameMachine.canRevealNative, true)
  assert.equal(sameMachine.labelKey, 'wb.reveal.macos')

  // 2. Electron desktop viewing a DIFFERENT device -> fail-closed copy-only (never local Finder!)
  const otherMachine = evaluateRevealCapability({
    runtime: 'electron',
    hasElectronBridge: true,
    electronPlatform: 'darwin',
    localDeviceId: 'dev_mac',
    targetDeviceId: 'dev_win',
    targetDevice: remoteWinDev,
    sessionId: 'ses_2',
    liveConnected: true,
  })
  assert.equal(otherMachine.mode, 'copy-only')
  assert.equal(otherMachine.canRevealNative, false)
  assert.equal(otherMachine.labelKey, 'wb.reveal.windows')
  assert.equal(otherMachine.reason, 'remote_device')

  // 3. Electron desktop connected to live Hub but localDeviceId not yet known -> fail-closed!
  const unverifiedLocal = evaluateRevealCapability({
    runtime: 'electron',
    hasElectronBridge: true,
    electronPlatform: 'darwin',
    localDeviceId: null,
    targetDeviceId: 'dev_mac',
    targetDevice: localDev,
    sessionId: 'ses_3',
    liveConnected: true,
  })
  assert.equal(unverifiedLocal.mode, 'copy-only')
  assert.equal(unverifiedLocal.canRevealNative, false)
  assert.equal(unverifiedLocal.reason, 'remote_device')

  // 4. SSH relay device -> ALWAYS copy-only
  const sshCap = evaluateRevealCapability({
    runtime: 'electron',
    hasElectronBridge: true,
    electronPlatform: 'darwin',
    localDeviceId: 'dev_ssh',
    targetDeviceId: 'dev_ssh',
    targetDevice: sshRelayDev,
    sessionId: 'ses_4',
    liveConnected: true,
  })
  assert.equal(sshCap.mode, 'copy-only')
  assert.equal(sshCap.canRevealNative, false)
  assert.equal(sshCap.reason, 'ssh_relay')

  // 5. Hub-hosted attachment -> copy-only
  const attCap = evaluateRevealCapability({
    runtime: 'electron',
    hasElectronBridge: true,
    electronPlatform: 'darwin',
    localDeviceId: 'dev_mac',
    targetDeviceId: 'dev_mac',
    targetDevice: localDev,
    sessionId: 'ses_5',
    attachmentOnly: true,
    liveConnected: true,
  })
  assert.equal(attCap.mode, 'copy-only')
  assert.equal(attCap.reason, 'hub_hosted')

  // 6. Browser (non-Electron) -> copy-only on 0.1.x
  const webCap = evaluateRevealCapability({
    runtime: 'web',
    hasElectronBridge: false,
    localDeviceId: null,
    targetDeviceId: 'dev_mac',
    targetDevice: localDev,
    sessionId: 'ses_6',
    liveConnected: true,
  })
  assert.equal(webCap.mode, 'copy-only')
  assert.equal(webCap.canRevealNative, false)
  assert.equal(webCap.reason, 'remote_browser')

  // 7. Mobile Capacitor -> always copy-only
  const mobileCap = evaluateRevealCapability({
    runtime: 'capacitor',
    hasElectronBridge: false,
    localDeviceId: null,
    targetDeviceId: 'dev_mac',
    targetDevice: localDev,
    sessionId: 'ses_7',
    liveConnected: true,
  })
  assert.equal(mobileCap.mode, 'copy-only')
  assert.equal(mobileCap.reason, 'mobile')
})

test('fileReveal (0.1.x): path resolution & UNC/device-namespace rejection', () => {
  assert.equal(resolveRevealTargetPath('/Users/alice/app/src/index.ts', '/Users/alice/app'), '/Users/alice/app/src/index.ts')
  assert.equal(resolveRevealTargetPath('src/index.ts', '/Users/alice/app'), '/Users/alice/app/src/index.ts')
  assert.equal(resolveRevealTargetPath('src\\index.ts', 'C:\\Users\\alice\\app'), 'C:\\Users\\alice\\app\\src\\index.ts')
  assert.equal(resolveRevealTargetPath('../etc/passwd', '/Users/alice/app'), '')
  assert.equal(resolveRevealTargetPath('/tmp/a\0b', '/tmp'), '')

  // Fail-closed: UNC and Windows device namespace paths must never be accepted.
  assert.equal(isUnsafeRevealPath('\\\\evil-server\\share\\payload.txt'), true)
  assert.equal(isUnsafeRevealPath('//evil-server/share/payload.txt'), true)
  assert.equal(isUnsafeRevealPath('\\\\?\\C:\\Windows\\System32\\cmd.exe'), true)
  assert.equal(isUnsafeRevealPath('\\\\.\\pipe\\docker_engine'), true)
  assert.equal(resolveRevealTargetPath('\\\\evil-server\\share\\payload.txt', 'C:\\Users\\alice'), '')
  assert.equal(resolveRevealTargetPath('//evil-server/share/payload.txt', '/Users/alice'), '')
  assert.equal(resolveRevealTargetPath('src/app.ts', '\\\\evil-server\\share'), '')
})

test('fileReveal (0.1.x): UI wiring invariants (deviceId passthrough, non-null IPC caching, no 0.2.0 plugin leakage)', () => {
  const filesTabSrc = readFileSync(join(webRoot, 'src/features/inspector/FilesTab.tsx'), 'utf8')
  const changesTabSrc = readFileSync(join(webRoot, 'src/features/inspector/ChangesTab.tsx'), 'utf8')
  const inspectorSrc = readFileSync(join(webRoot, 'src/features/inspector/Inspector.tsx'), 'utf8')
  const fileRevealSrc = readFileSync(join(webRoot, 'src/lib/fileReveal.ts'), 'utf8')

  assert.match(inspectorSrc, /<FilesTab[\s\S]*?deviceId=\{deviceId\}/, 'Inspector forwards deviceId to FilesTab')
  assert.doesNotMatch(inspectorSrc, /kernel\/|plugins\/|useUiContributions|git-worktree/, 'main Inspector stays strictly free of 0.2.0 plugin architecture')
  assert.match(filesTabSrc, /disabled:\s*![\w.]+\.canRevealNative/, 'FilesTab marks disabled reveal items truthfully')
  assert.match(changesTabSrc, /disabled:\s*![\w.]+\.canRevealNative/, 'ChangesTab marks disabled reveal items truthfully')
  assert.match(fileRevealSrc, /if \(rawId\)\s*\{\s*cachedLocalDevice = \{ deviceId: rawId/, 'readElectronLocalDevice only caches non-empty deviceId')
})
