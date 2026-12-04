#!/usr/bin/env node
/**
 * Zero-API-key, zero-side-effect Chief DSH runtime preflight check.
 *
 * Executed by `ops/install-server.sh` (as the `anywhereai-chief` service user) before marking
 * server installation succeeded, so missing DSH plugins/native addons or Cordis `bot/refused`
 * errors (e.g. missing `shell`, `subprocess`, `sandbox`, `ptcRuntime`, `workflow`, or
 * `dsh-client-store`) fail loudly at install time instead of waiting until a user configures a
 * Model API.
 *
 * Run with: `node --expose-internals packages/agents/runtime/preflight.mjs`
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stringify } from 'yaml'
import { initProfile, loadLayeredEnv, loadProfileDirectory, resolveProfileDir } from '@deepseek-ai/dsh-app-boot'
import { runProfile } from '@deepseek-ai/dsh/profile-boot'
import * as bridge from '@anywhereai/agents'
import '@anywhereai/node'
import '@anywhereai/protocol'
import '@deepseek-ai/dsh-mcp-client'
import '@deepseek-ai/dsh-sandbox-policy'
import '@deepseek-ai/dsh-office-to-pdf'
import '@xmldom/xmldom'
import { providerConfig } from './provider.mjs'
import { resolveBrowserPluginConfig } from './policy-core.mjs'
import { ensureRipgrepSupport } from './ripgrep-shim.mjs'

const startedAt = Date.now()
const PROFILE = 'anywhere-chief-preflight'
const BUNDLES = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'ds-bot']
const ANCHOR = process.env.AA_DSH_INSTALL_ANCHOR || fileURLToPath(new URL('../package.json', import.meta.url))
const DEFAULT_TIMEOUT_MS = 35_000
const rawTimeout = process.env.AA_PREFLIGHT_TIMEOUT_MS?.trim()
const parsedTimeout = rawTimeout ? Number(rawTimeout) : NaN
const TIMEOUT_MS = Math.max(10_000, Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : DEFAULT_TIMEOUT_MS)

const scratch = mkdtempSync(join(tmpdir(), 'aa-chief-preflight-'))
let runningApp = null
let cleanupPromise = null
let terminating = false

const cleanup = () => {
  if (cleanupPromise) return cleanupPromise
  cleanupPromise = (async () => {
    try {
      const stopFn = runningApp && typeof runningApp.stop === 'function'
        ? () => runningApp.stop()
        : runningApp?.ctx && typeof runningApp.ctx.stop === 'function'
          ? () => runningApp.ctx.stop()
          : null
      if (stopFn) {
        let stopTimer
        try {
          await Promise.race([
            stopFn(),
            new Promise((r) => {
              stopTimer = setTimeout(r, 3000)
              stopTimer.unref?.()
            }),
          ])
        } finally {
          clearTimeout(stopTimer)
        }
      }
    } catch { /* best effort */ }
    try {
      process.chdir(tmpdir())
    } catch { /* best effort */ }
    try {
      rmSync(scratch, { recursive: true, force: true })
    } catch { /* best effort */ }
  })()
  return cleanupPromise
}

const hardTimer = setTimeout(async () => {
  if (terminating) return
  terminating = true
  console.error(JSON.stringify({ ok: false, code: 'E_CHIEF_PREFLIGHT_TIMEOUT', error: `Chief DSH preflight timed out after ${TIMEOUT_MS}ms` }))
  await cleanup()
  process.exit(1)
}, TIMEOUT_MS)
hardTimer.unref?.()

const onSignal = (signal) => {
  if (terminating) return
  terminating = true
  clearTimeout(hardTimer)
  const exitCode = signal === 'SIGINT' ? 130 : 143
  void cleanup().finally(() => {
    process.exit(exitCode)
  })
}
process.once('SIGINT', onSignal)
process.once('SIGTERM', onSignal)

try {
  const homeDir = join(scratch, 'home')
  const dshHome = join(scratch, 'dsh')
  const workDir = join(scratch, 'workspace')
  const vaultDir = join(scratch, 'vault')
  for (const d of [homeDir, dshHome, workDir, vaultDir]) {
    mkdirSync(d, { recursive: true, mode: 0o700 })
  }

  // Isolated ephemeral env — zero writes to real user/service state and zero outbound LLM requests.
  process.env.HOME = homeDir
  process.env.DSH_HOME = dshHome
  process.env.AA_HOME = scratch
  process.env.AA_VAULT = vaultDir
  process.env.AA_MODEL_PROVIDER = 'deepseek'
  process.env.AA_MODEL_ID = 'deepseek-chat'
  process.env.AA_MODEL_BASE_URL = 'http://127.0.0.1:1'
  process.env.DEEPSEEK_BASE_URL = 'http://127.0.0.1:1'
  process.env.AA_MODEL_KEY_ENV = 'DEEPSEEK_API_KEY'
  process.env.DEEPSEEK_API_KEY = 'sk-preflight-dummy-not-used'
  process.chdir(workDir)

  const dir = resolveProfileDir(PROFILE)
  initProfile(dir, BUNDLES)
  const profile = loadProfileDirectory('dsh', dir, ANCHOR)
  const missingBundles = profile.skippedBundles.filter((b) => BUNDLES.includes(b.packageName))
  if (missingBundles.length > 0) {
    throw new Error(`required DSH bundle skipped: ${missingBundles.map((b) => `${b.packageName} (${b.reason || 'missing'})`).join(', ')}`)
  }

  const { provider, model, plugin: providerPlugin } = providerConfig(process.env)
  const browserCfg = resolveBrowserPluginConfig(process.env)
  const playwrightWrapperUrl = new URL('./playwright-wrapper.mjs', import.meta.url).href
  const patch = join(dirname(profile.dir), `${PROFILE}.patch.yml`)
  writeFileSync(patch, stringify([
    { id: 'ui-settings-models', name: '@deepseek-ai/dsh-client-ui-settings-models', config: { credentialOnboarding: false } },
    { id: 'sandbox-policy', name: '@deepseek-ai/dsh-sandbox-policy', config: { mode: 'workspace-write', workspaceRoot: workDir, additionalWritableRoots: [vaultDir] } },
    { id: 'agent-default-model', name: '@deepseek-ai/dsh-agent-default-model', config: { provider, model } },
    { id: 'tool-present', name: '@deepseek-ai/dsh-tool-present' },
    { id: 'ui-sidebar-browser', disabled: false },
    { id: 'bot', name: 'ds-bot', config: { commandShield: false, memory: false, learning: false, ...(browserCfg.plugin ? { browserPlugin: browserCfg.plugin, browserHeadless: browserCfg.headless, playwrightUrl: playwrightWrapperUrl } : {}) } },
    providerPlugin,
  ]), { mode: 0o600 })

  ensureRipgrepSupport({ anchorPath: ANCHOR })
  const app = await runProfile({
    environment: loadLayeredEnv('dsh'),
    profile: PROFILE,
    resolvedProfile: { profile, installAnchor: ANCHOR },
    patchFiles: [patch],
    args: ['--no-open', '--port', '0'],
  })
  runningApp = app
  const { ctx } = app

  const fiber = ctx.plugin(bridge, {
    ownSessionIds: [],
    mountMcp: false,
    hubUrl: '',
    token: '',
    onSessionEvent: () => {},
    onAssistantStream: () => {},
  })
  await fiber.await()

  const url = ctx.get('connection').authenticatedUrl(`http://127.0.0.1:${ctx.get('webServer').port}`)
  const authRes = await fetch(url, { redirect: 'manual' })
  const cookie = authRes.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
  const origin = new URL(url).origin

  let chief = null
  let lastError = null
  for (let i = 0; i < 40; i++) {
    const r = await fetch(`${origin}/api/bot`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ endpoint: 'state', payload: { locale: 'zh' } }),
    })
    const out = await r.json().catch(() => null)
    if (!r.ok || out?.error) {
      lastError = out?.error ?? out ?? { status: r.status }
      // `bot/refused` with waiting services is fatal once Cordis settles; wait a couple polls to avoid transient startup races.
      if (i >= 8 && lastError?.code === 'bot/refused') {
        throw new Error(`DSH Chief refused startup (missing Cordis service/dependency): ${lastError.message || JSON.stringify(lastError)}`)
      }
    } else {
      const bots = Object.values(out?.value?.bots ?? {})
      chief = bots.find((b) => b?.name === 'Chief')
      if (chief) {
        if (terminating) {
          await cleanup()
        } else {
          terminating = true
          console.log(JSON.stringify({
            ok: true,
            chiefId: chief.id,
            botCount: bots.length,
            elapsedMs: Date.now() - startedAt,
          }))
          clearTimeout(hardTimer)
          await cleanup()
          process.exit(0)
        }
        break
      }
    }
    if (terminating) break
    await new Promise((r) => setTimeout(r, 300))
  }

  if (!terminating) {
    throw new Error(`Chief bot did not initialize during preflight: ${lastError ? JSON.stringify(lastError) : 'no Chief bot in state'}`)
  }
  await cleanup()
} catch (err) {
  if (terminating) {
    await cleanup()
  } else {
    terminating = true
    clearTimeout(hardTimer)
    const msg = err instanceof Error ? err.message : String(err)
    console.error(JSON.stringify({ ok: false, code: 'E_CHIEF_PREFLIGHT_FAILED', error: msg }))
    await cleanup()
    process.exit(1)
  }
}
