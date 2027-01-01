import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const hereDir = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(hereDir, '..')

async function loadDirectRoutingHelpers() {
  const bundled = await build({
    stdin: {
      contents: `
        export { resolveSessionDeviceId } from './src/lib/api/mappers.ts';
        export { isPathWithinBaseDir, resolveInspectorFileTarget } from './src/features/inspector/useInspector.ts';
        export { fileApiBase } from './src/features/inspector/viewers/fileLoader.ts';
      `,
      resolveDir: webRoot,
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'browser',
    plugins: [{
      name: 'stub-react',
      setup(b) {
        b.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'stub' }))
        b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          contents: 'export const useCallback=f=>f;export const useDeferredValue=v=>v;export const useEffect=()=>{};export const useMemo=f=>f();export const useRef=v=>({current:v});export const useState=v=>[v,()=>{}];export const useSyncExternalStore=(_s,g)=>g();export default {};',
        }))
      },
    }],
  })
  const code = bundled.outputFiles[0]!.text
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`) as Promise<{
    resolveSessionDeviceId: (agentDeviceId: string | null | undefined, sessionAgentId: string | undefined, devices?: readonly { id: string }[]) => string | undefined
    isPathWithinBaseDir: (candidate: string | undefined, baseDir: string | undefined) => boolean
    resolveInspectorFileTarget: (input: Record<string, unknown>) => { target: unknown; online: boolean }
    fileApiBase: (target: unknown) => string
  }>
}

test('resolveSessionDeviceId recovers deviceId from agent, device list, or dev_ prefix without misparsing non-device IDs', async () => {
  const { resolveSessionDeviceId } = await loadDirectRoutingHelpers()
  assert.equal(resolveSessionDeviceId('dev_mac_1', 'dev_other:claude'), 'dev_mac_1')
  assert.equal(resolveSessionDeviceId(null, 'dev_ssh_gpu:codex', [{ id: 'dev_ssh_gpu' }]), 'dev_ssh_gpu')
  assert.equal(resolveSessionDeviceId(undefined, 'dev_mac_99:claude', []), 'dev_mac_99')
  assert.equal(resolveSessionDeviceId(null, 'custom:bot-without-device', [{ id: 'dev_mac_1' }]), undefined)
  assert.equal(resolveSessionDeviceId(null, 'chief', [{ id: 'dev_mac_1' }]), undefined)
})

test('resolveInspectorFileTarget routes known device sessions to /api/v1/devices/:id/files and preserves Project Bot host separation', async () => {
  const { isPathWithinBaseDir, resolveInspectorFileTarget, fileApiBase } = await loadDirectRoutingHelpers()

  // 1. Standard local or SSH-relay Chat session routes directly to device endpoint (enabling Desktop loopback direct fast-path)
  const localRes = resolveInspectorFileTarget({
    fileDeviceId: 'dev_mac_local',
    effectiveFileSessionId: 'ses_123',
    effectiveFileOnline: true,
    deviceOnline: true,
    reqPath: '/Users/alice/repo/README.md',
  })
  assert.deepEqual(localRes.target, { kind: 'device', deviceId: 'dev_mac_local' })
  assert.equal(fileApiBase(localRes.target!), '/api/v1/devices/dev_mac_local/files')
  assert.equal(localRes.online, true)

  // 2. Project Bot whose runtime lives on Cloud Hub (`dev_cloud_hub`) while project files live on user's Mac (`dev_mac_local`)
  const projFileRes = resolveInspectorFileTarget({
    fileDeviceId: 'dev_mac_local',
    botHostDeviceId: 'dev_cloud_hub',
    botHostCwd: '/var/lib/anywhereai/bots/proj1',
    projectRootPath: '/Users/alice/alpha',
    effectiveFileSessionId: 'ses_bot',
    effectiveFileOnline: true,
    deviceOnline: true,
    reqPath: '/Users/alice/alpha/src/index.ts',
  })
  assert.deepEqual(projFileRes.target, { kind: 'device', deviceId: 'dev_mac_local' })

  // Files inside the bot's own runtime workspace route to botHostDeviceId
  const botHostFileRes = resolveInspectorFileTarget({
    fileDeviceId: 'dev_mac_local',
    botHostDeviceId: 'dev_cloud_hub',
    botHostCwd: '/var/lib/anywhereai/bots/proj1',
    projectRootPath: '/Users/alice/alpha',
    effectiveFileSessionId: 'ses_bot',
    effectiveFileOnline: true,
    deviceOnline: true,
    reqPath: '/var/lib/anywhereai/bots/proj1/notes.md',
  })
  assert.deepEqual(botHostFileRes.target, { kind: 'device', deviceId: 'dev_cloud_hub' })

  // `.` resolves to projectRootPath -> project device
  const dotRes = resolveInspectorFileTarget({
    fileDeviceId: 'dev_mac_local',
    botHostDeviceId: 'dev_cloud_hub',
    botHostCwd: '/var/lib/anywhereai/bots/proj1',
    projectRootPath: '/Users/alice/alpha',
    effectiveFileSessionId: 'ses_bot',
    effectiveFileOnline: true,
    deviceOnline: true,
    reqPath: '.',
  })
  assert.deepEqual(dotRes.target, { kind: 'device', deviceId: 'dev_mac_local' })

  // 3. Explicit reqDeviceId (Acceptance deliverable) overrides default
  const explicitRes = resolveInspectorFileTarget({
    reqDeviceId: 'dev_ssh_gpu',
    fileDeviceId: 'dev_mac_local',
    effectiveFileOnline: true,
    deviceOnline: true,
    deviceOnlineById: { dev_ssh_gpu: false, dev_mac_local: true },
  })
  assert.deepEqual(explicitRes.target, { kind: 'device', deviceId: 'dev_ssh_gpu' })
  assert.equal(explicitRes.online, false)

  // 4. Legacy caller without fileDeviceId preserves session-scoped fallback
  const legacyRes = resolveInspectorFileTarget({
    effectiveFileSessionId: 'ses_legacy',
    effectiveFileOnline: true,
    deviceOnline: true,
  })
  assert.deepEqual(legacyRes.target, { kind: 'session', sessionId: 'ses_legacy' })
  assert.equal(isPathWithinBaseDir('/a/b/c', '/a/b/'), true)
  assert.equal(isPathWithinBaseDir('/a/bc', '/a/b'), false)
  // POSIX root and Windows backslashes / case-insensitive drive paths
  assert.equal(isPathWithinBaseDir('/etc/hosts', '/'), true)
  assert.equal(isPathWithinBaseDir('C:\\Users\\Alice\\repo\\README.md', 'c:/users/alice/repo'), true)
  assert.equal(isPathWithinBaseDir('C:\\Users\\Alice\\repo2\\README.md', 'C:\\Users\\Alice\\repo'), false)
})

test('chat/index.tsx, TerminalTab.tsx, and AgentLoginModal.tsx keep direct local/SSH routing and single-shot remote fallback invariants', () => {
  const chatSrc = readFileSync(new URL('../src/pages/chat/index.tsx', import.meta.url), 'utf8')
  const termSrc = readFileSync(new URL('../src/features/inspector/TerminalTab.tsx', import.meta.url), 'utf8')
  const loginSrc = readFileSync(new URL('../src/features/chat/AgentLoginModal.tsx', import.meta.url), 'utf8')

  assert.match(chatSrc, /resolveSessionDeviceId\(agent\.deviceId,\s*session\.agentId,\s*devices\)/)
  assert.match(chatSrc, /fileDeviceId:\s*effectiveInspectorDeviceId/)
  assert.match(chatSrc, /deviceId=\{effectiveInspectorDeviceId\}/)
  // WorkspaceControl, OrcaFilePreviewPane, and SubagentsTab must also use resolved session/inspector deviceId
  assert.match(chatSrc, /<WorkspaceControl[\s\S]{0,250}deviceId=\{sessionResolvedDeviceId\}/)
  assert.match(chatSrc, /<OrcaFilePreviewPane[\s\S]{0,400}sessionDeviceId=\{effectiveInspectorDeviceId\}/)
  assert.match(chatSrc, /<SubagentsTab[\s\S]{0,400}deviceId=\{effectiveInspectorDeviceId\}/)
  // Single-shot direct->remote fallback keyed by deviceId:attempt and reset on re-detect
  assert.match(termSrc, /window\.aaTerminal\.canDirect\(\{\s*deviceId\s*\}\)/)
  assert.match(termSrc, /directFallbackRef\.current = null/)
  assert.match(termSrc, /directFallbackRef\.current !== fallbackKey/)
  assert.match(loginSrc, /window\.aaTerminal\.canDirect\(\{\s*deviceId\s*\}\)/)
  assert.match(loginSrc, /directFallbackRef\.current = null/)
  assert.match(loginSrc, /directFallbackRef\.current !== fallbackKey/)
})
