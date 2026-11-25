// Headless dsh + ds-bot host for the demo: boots profile "anywhere-demo" (base, web-app, ds-bot, anywhere-bridge)
// on a loopback port, reports the launch URL over IPC. Modelled on the spike host (data/spike/dsh-host/src/host.mjs).
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { writeFileSync } from 'node:fs'
import { stringify } from 'yaml'
import { initProfile, loadLayeredEnv, loadProfileDirectory, resolveProfileDir } from '@deepseek-ai/dsh-app-boot'
import { runProfile } from '@deepseek-ai/dsh/profile-boot'

const PROFILE = 'anywhere-demo'
const BUNDLES = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'ds-bot', '@anywhereai/agents']
const INSTALL_ANCHOR = fileURLToPath(new URL('./package.json', import.meta.url))
const send = (message) => new Promise((resolve, reject) => {
  if (!process.connected || process.send === undefined) { resolve(); return }
  process.send(message, (error) => (error === null ? resolve() : reject(error)))
})

try {
  const dir = resolveProfileDir(PROFILE)
  initProfile(dir, BUNDLES)
  const profile = loadProfileDirectory('dsh', dir, INSTALL_ANCHOR)
  const lost = profile.skippedBundles.filter(({ packageName }) => BUNDLES.includes(packageName))
  if (lost.length > 0) throw new Error(`bundles not loaded: ${lost.map((l) => `${l.packageName}: ${l.reason}`).join('; ')}`)
  const patch = join(dirname(profile.dir), 'demo-onboarding.patch.yml')
  writeFileSync(patch, stringify([
    { id: 'ui-settings-models', name: '@deepseek-ai/dsh-client-ui-settings-models', config: { credentialOnboarding: false } },
    { id: 'anywhere-bridge', name: '@anywhereai/agents', config: { ownSessionIds: ['demo-platform-chief'] } },
  ]), 'utf8')
  const application = runProfile({
    environment: loadLayeredEnv('dsh'),
    profile: PROFILE,
    resolvedProfile: { profile, installAnchor: INSTALL_ANCHOR },
    patchFiles: [patch],
    args: ['--no-open', '--port', '0'],
  })
  let stopping
  const stop = () => stopping ??= (async () => {
    const running = await application.catch(() => undefined)
    await running?.shutdown.shutdown(0)
    await send({ type: 'shutdown-complete' })
    if (process.connected) process.disconnect()
  })()
  process.on('message', (message) => { if (message?.type === 'shutdown') void stop() })
  process.once('disconnect', () => { void stop() })
  const { ctx } = await application
  const [webServer, connection] = [ctx.get('webServer'), ctx.get('connection')]
  await send({ type: 'ready', url: connection.authenticatedUrl(`http://127.0.0.1:${String(webServer.port)}`) })
} catch (error) {
  console.error(error)
  await send({ type: 'fatal', message: error instanceof Error ? error.message : String(error) }).catch(() => undefined)
  process.exitCode = 1
}
