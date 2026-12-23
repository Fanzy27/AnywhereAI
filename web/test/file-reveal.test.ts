import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import zhWorkbench from '../src/i18n/zh/workbench.ts'
import enWorkbench from '../src/i18n/en/workbench.ts'
import {
  evaluateRevealCapability,
  isLoopbackLocation,
  isUnsafeRevealPath,
  resolveRevealOsPlatform,
  resolveRevealTargetPath,
  revealLabelKeyForOs,
} from '../src/lib/fileRevealModel.ts'

const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

test('fileReveal: OS detection and cross-platform zh/en label mapping', () => {
  assert.equal(resolveRevealOsPlatform({ targetDevicePlatform: 'macos' }), 'darwin')
  assert.equal(resolveRevealOsPlatform({ targetDevicePlatform: 'windows' }), 'win32')
  assert.equal(resolveRevealOsPlatform({ targetDevicePlatform: 'linux' }), 'linux')
  assert.equal(resolveRevealOsPlatform({ electronPlatform: 'win32' }), 'win32')
  assert.equal(resolveRevealOsPlatform({ navigatorPlatform: 'MacIntel' }), 'darwin')
  assert.equal(resolveRevealOsPlatform({ navigatorPlatform: 'Win32' }), 'win32')
  assert.equal(resolveRevealOsPlatform({ navigatorPlatform: 'Linux x86_64' }), 'linux')

  const macKey = revealLabelKeyForOs('darwin')
  const winKey = revealLabelKeyForOs('win32')
  const linKey = revealLabelKeyForOs('linux')

  assert.equal(zhWorkbench[macKey], '在访达中查看')
  assert.equal(enWorkbench[macKey], 'Reveal in Finder')
  assert.equal(zhWorkbench[winKey], '在资源管理器中查看')
  assert.equal(enWorkbench[winKey], 'Show in File Explorer')
  assert.equal(zhWorkbench[linKey], '在文件管理器中查看')
  assert.equal(enWorkbench[linKey], 'Show in File Manager')
})

test('fileReveal: cross-device safety boundary never feeds remote paths to local desktop shell', () => {
  // 1) Local Electron shell viewing THIS computer in live mode -> direct electron-local
  const localElectron = evaluateRevealCapability({
    runtime: 'electron',
    hasElectronBridge: true,
    electronPlatform: 'darwin',
    liveConnected: true,
    localDeviceId: 'dev_local',
    targetDeviceId: 'dev_local',
    targetDevice: { id: 'dev_local', platform: 'macos', state: 'online', capabilities: ['file.reveal.v1'] },
  })
  assert.equal(localElectron.mode, 'electron-local')
  assert.equal(localElectron.canRevealNative, true)
  assert.equal(localElectron.labelKey, 'wb.reveal.macos')

  // 1b) P0-1 Fail-closed: Electron shell in live mode with MISSING targetDeviceId or localDeviceId MUST NOT call local Finder!
  const missingTargetInLive = evaluateRevealCapability({
    runtime: 'electron',
    hasElectronBridge: true,
    electronPlatform: 'darwin',
    liveConnected: true,
    localDeviceId: 'dev_local',
  })
  assert.equal(missingTargetInLive.mode, 'copy-only')
  assert.equal(missingTargetInLive.canRevealNative, false)
  assert.equal(missingTargetInLive.reason, 'remote_device')

  const missingLocalInLive = evaluateRevealCapability({
    runtime: 'electron',
    hasElectronBridge: true,
    electronPlatform: 'darwin',
    liveConnected: true,
    localDeviceId: null,
    targetDeviceId: 'dev_any',
  })
  assert.equal(missingLocalInLive.mode, 'copy-only')
  assert.equal(missingLocalInLive.canRevealNative, false)
  assert.equal(missingLocalInLive.reason, 'remote_device')

  // 1c) Offline local demo mode without targetDeviceId still permits electron-local
  const offlineDemo = evaluateRevealCapability({
    runtime: 'electron',
    hasElectronBridge: true,
    electronPlatform: 'darwin',
    liveConnected: false,
  })
  assert.equal(offlineDemo.mode, 'electron-local')
  assert.equal(offlineDemo.canRevealNative, true)

  // 2) Local Electron shell viewing ANOTHER paired Windows computer -> MUST NOT use local Finder!
  const remoteFromElectron = evaluateRevealCapability({
    runtime: 'electron',
    hasElectronBridge: true,
    electronPlatform: 'darwin',
    liveConnected: true,
    localDeviceId: 'dev_local',
    targetDeviceId: 'dev_win_office',
    targetDevice: { id: 'dev_win_office', platform: 'windows', state: 'online', capabilities: ['file.reveal.v1'] },
  })
  assert.equal(remoteFromElectron.mode, 'copy-only')
  assert.equal(remoteFromElectron.canRevealNative, false)
  assert.equal(remoteFromElectron.reason, 'remote_device')
  assert.equal(remoteFromElectron.labelKey, 'wb.reveal.windows')

  // 3) SSH relay virtual device -> copy-only (never local Finder)
  const sshRelay = evaluateRevealCapability({
    runtime: 'electron',
    hasElectronBridge: true,
    electronPlatform: 'darwin',
    liveConnected: true,
    localDeviceId: 'dev_local',
    targetDeviceId: 'dev_ssh',
    targetDevice: { id: 'dev_ssh', platform: 'linux', state: 'online', isRemoteRelay: true },
  })
  assert.equal(sshRelay.mode, 'copy-only')
  assert.equal(sshRelay.reason, 'ssh_relay')

  // 4) Loopback browser (e.g. local dev server at 127.0.0.1:18820) talking to loopback Hub with single online desktop node -> node-rpc
  const loopbackWeb = evaluateRevealCapability({
    runtime: 'web',
    loopbackBrowser: true,
    liveConnected: true,
    hubUrl: 'http://127.0.0.1:18820',
    onlineDesktopDeviceCount: 1,
    sessionId: 'ses_1',
    targetDeviceId: 'dev_mac',
    targetDevice: { id: 'dev_mac', platform: 'macos', state: 'online', capabilities: ['terminal', 'file.reveal.v1'] },
  })
  assert.equal(loopbackWeb.mode, 'node-rpc')
  assert.equal(loopbackWeb.canRevealNative, true)

  // 4b) P1-4: Loopback browser connected to a REMOTE Hub URL -> MUST degrade to copy-only
  const loopbackToRemoteHub = evaluateRevealCapability({
    runtime: 'web',
    loopbackBrowser: true,
    liveConnected: true,
    hubUrl: 'https://hub.example.com',
    onlineDesktopDeviceCount: 1,
    sessionId: 'ses_1',
    targetDeviceId: 'dev_mac',
    targetDevice: { id: 'dev_mac', platform: 'macos', state: 'online', capabilities: ['file.reveal.v1'] },
  })
  assert.equal(loopbackToRemoteHub.mode, 'copy-only')
  assert.equal(loopbackToRemoteHub.canRevealNative, false)
  assert.equal(loopbackToRemoteHub.reason, 'remote_device')

  // 4c) P1-4: Loopback browser on a Hub with MULTIPLE online desktop nodes -> ambiguous local machine -> degrade to copy-only
  const loopbackMultiDesktop = evaluateRevealCapability({
    runtime: 'web',
    loopbackBrowser: true,
    liveConnected: true,
    hubUrl: 'http://127.0.0.1:18820',
    onlineDesktopDeviceCount: 2,
    sessionId: 'ses_1',
    targetDeviceId: 'dev_win_remote',
    targetDevice: { id: 'dev_win_remote', platform: 'windows', state: 'online', capabilities: ['file.reveal.v1'] },
  })
  assert.equal(loopbackMultiDesktop.mode, 'copy-only')
  assert.equal(loopbackMultiDesktop.canRevealNative, false)
  assert.equal(loopbackMultiDesktop.reason, 'remote_device')

  // 5) Remote LAN/WAN browser -> gracefully degrades to copy-only
  const remoteWeb = evaluateRevealCapability({
    runtime: 'web',
    loopbackBrowser: false,
    liveConnected: true,
    sessionId: 'ses_1',
    targetDeviceId: 'dev_mac',
    targetDevice: { id: 'dev_mac', platform: 'macos', state: 'online', capabilities: ['file.reveal.v1'] },
  })
  assert.equal(remoteWeb.mode, 'copy-only')
  assert.equal(remoteWeb.reason, 'remote_browser')

  // 6) Headless Linux node lacking file.reveal.v1 -> copy-only
  const headlessLinux = evaluateRevealCapability({
    runtime: 'web',
    loopbackBrowser: true,
    liveConnected: true,
    sessionId: 'ses_1',
    targetDeviceId: 'dev_srv',
    targetDevice: { id: 'dev_srv', platform: 'linux', state: 'online', capabilities: ['terminal'] },
  })
  assert.equal(headlessLinux.mode, 'copy-only')
  assert.equal(headlessLinux.reason, 'unsupported')

  // 7) Mobile Capacitor / Hub-hosted attachment / Offline -> copy-only
  assert.equal(evaluateRevealCapability({ runtime: 'capacitor' }).reason, 'mobile')
  assert.equal(evaluateRevealCapability({ runtime: 'electron', attachmentOnly: true }).reason, 'hub_hosted')
  assert.equal(
    evaluateRevealCapability({
      runtime: 'web',
      loopbackBrowser: true,
      liveConnected: true,
      sessionId: 'ses_1',
      targetDevice: { id: 'dev_off', platform: 'windows', state: 'offline' },
    }).reason,
    'offline',
  )
})

test('fileReveal: path resolution & loopback URL checks', () => {
  assert.equal(resolveRevealTargetPath('/abs/file.html', '/base'), '/abs/file.html')
  assert.equal(resolveRevealTargetPath('src/app.tsx', '/Users/alice/repo'), '/Users/alice/repo/src/app.tsx')
  assert.equal(resolveRevealTargetPath('./src/app.tsx', 'C:\\Users\\Alice\\repo'), 'C:\\Users\\Alice\\repo\\src\\app.tsx')
  assert.equal(resolveRevealTargetPath('bad\x00path.txt', '/base'), '')
  assert.equal(resolveRevealTargetPath('bad\npath.txt', '/base'), '')
  // UNC & Windows device namespace paths must always fail closed
  assert.equal(resolveRevealTargetPath('\\\\evil-server\\share\\file.txt', '/base'), '')
  assert.equal(resolveRevealTargetPath('//evil-server/share/file.txt', '/base'), '')
  assert.equal(resolveRevealTargetPath('\\\\?\\C:\\Windows\\System32', 'C:\\Users\\Alice'), '')
  assert.equal(isUnsafeRevealPath('\\\\evil-server\\share\\file.txt'), true)
  assert.equal(isUnsafeRevealPath('//evil-server/share/file.txt'), true)
  assert.equal(isUnsafeRevealPath('\\\\.\\pipe\\docker'), true)
  assert.equal(isUnsafeRevealPath('/Users/alice/../etc/passwd'), true)
  assert.equal(isUnsafeRevealPath('/Users/alice/repo/report.pdf'), false)
  assert.equal(isUnsafeRevealPath('C:\\Users\\Alice\\repo\\report.pdf'), false)

  assert.equal(isLoopbackLocation('http://127.0.0.1:18820/#/chat'), true)
  assert.equal(isLoopbackLocation('http://localhost:5180/#/chat'), true)
  assert.equal(isLoopbackLocation('http://[::1]:18820/#/chat'), true)
  assert.equal(isLoopbackLocation('http://10.64.47.37:18820/#/chat'), false)
  assert.equal(isLoopbackLocation('https://anywhere.example.com/#/chat'), false)
})

test('fileReveal: UI wiring invariants (deviceId passthrough, non-null IPC caching, and context-menu dedup)', () => {
  const hookSrc = readFileSync(resolve(WEB_ROOT, 'src/lib/fileReveal.ts'), 'utf8')
  assert.ok(hookSrc.includes('resetElectronLocalDeviceCache()'), 'useFileReveal must reset localDeviceId cache on hub change')
  assert.ok(hookSrc.includes('if (rawId) {'), 'readElectronLocalDevice must only cache non-empty deviceIds')

  const phoneDrawerSrc = readFileSync(resolve(WEB_ROOT, 'src/pages/chat/PhoneFilesDrawer.tsx'), 'utf8')
  assert.match(phoneDrawerSrc, /<FilesTab[\s\S]*deviceId=\{deviceId\}/, 'PhoneFilesDrawer must forward deviceId to FilesTab')
  assert.match(phoneDrawerSrc, /<ChangesTab[\s\S]*deviceId=\{deviceId\}[\s\S]*sessionId=\{sessionId\}[\s\S]*cwd=\{cwd\}/, 'PhoneFilesDrawer must forward deviceId/sessionId/cwd to ChangesTab')

  const chatPageSrc = readFileSync(resolve(WEB_ROOT, 'src/pages/chat/index.tsx'), 'utf8')
  assert.match(chatPageSrc, /<OrcaFilePreviewPane[\s\S]*sessionDeviceId=/, 'Chat page must pass sessionDeviceId into OrcaFilePreviewPane')

  for (const rel of [
    'src/features/inspector/FilesTab.tsx',
    'src/features/inspector/ChangesTab.tsx',
    'src/features/git-worktree/GitWorktreeInspectorTab.tsx',
  ]) {
    const src = readFileSync(resolve(WEB_ROOT, rel), 'utf8')
    assert.match(src, /disabled:\s*![\w.]+\.canRevealNative/, `${rel} must disable duplicate reveal context-menu item when !canRevealNative`)
  }
})
