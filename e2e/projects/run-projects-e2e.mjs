#!/usr/bin/env node
/**
 * Opaque-Box E2E Test Runner for AnywhereAI Project Mechanism (v2.1).
 *
 * Usage (from /Users/alice/data/AnywhereAI/platform):
 *   node --experimental-strip-types e2e/projects/run-projects-e2e.mjs --self-test
 *   node --experimental-strip-types e2e/projects/run-projects-e2e.mjs --list
 *   node --experimental-strip-types e2e/projects/run-projects-e2e.mjs --check-coverage
 *   node --experimental-strip-types e2e/projects/run-projects-e2e.mjs --tier=1,2 --check-coverage
 *   node --experimental-strip-types e2e/projects/run-projects-e2e.mjs --filter=t1-f01-01
 *   node --experimental-strip-types e2e/projects/run-projects-e2e.mjs --report=/path/to/report.json
 */
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as clients from './harness/clients.mjs'
import * as dsh from './harness/dsh.mjs'
import * as envMod from './harness/env.mjs'
import * as uiAudit from './harness/ui-audit.mjs'

const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number)
assert.ok(
  nodeMajor > 24 || (nodeMajor === 24 && nodeMinor >= 9),
  `Node >= 24.9 required, got ${process.version}`,
)
delete process.env.AA_SSH_TARGET

const PROJECTS_E2E_DIR = fileURLToPath(new URL('./', import.meta.url))
const E2E_DIR = fileURLToPath(new URL('../', import.meta.url))
const PLATFORM_DIR = fileURLToPath(new URL('../../', import.meta.url))
const TIERS_DIR = join(PROJECTS_E2E_DIR, 'tiers')

const TOTAL_FEATURES = 23
const COVERAGE_THRESHOLDS = {
  1: { perFeature: 5, total: 115 },
  2: { perFeature: 5, total: 115 },
  3: { total: 23 },
  4: { total: 12 },
  overallTotal: 265,
}

function sha256File(path) {
  if (!existsSync(path)) return null
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function walkFiles(dir, out = []) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walkFiles(full, out)
    else if (entry.isFile()) out.push(full)
  }
  return out
}

function collectBaselineHashes() {
  const files = new Set()
  if (existsSync(E2E_DIR)) {
    for (const entry of readdirSync(E2E_DIR, { withFileTypes: true })) {
      if (entry.name.startsWith('adaptive-') && entry.isFile()) {
        files.add(join(E2E_DIR, entry.name))
      }
    }
  }
  for (const f of walkFiles(join(E2E_DIR, 'mcp'))) {
    files.add(f)
  }
  files.add(join(PLATFORM_DIR, 'package.json'))

  const hashes = {}
  for (const f of [...files].sort()) {
    hashes[f] = sha256File(f)
  }
  return hashes
}

function assertBaselineUntouched(beforeHashes, label = 'post-run') {
  const afterHashes = collectBaselineHashes()
  const allKeys = new Set([...Object.keys(beforeHashes), ...Object.keys(afterHashes)])
  const diffs = []
  for (const k of [...allKeys].sort()) {
    if (beforeHashes[k] !== afterHashes[k]) {
      diffs.push(k)
    }
  }
  assert.equal(diffs.length, 0, `Protected baseline files modified (${label}): ${diffs.join(', ')}`)
}

function parseArgs(argv) {
  const opts = {
    tiers: [],
    filter: null,
    list: false,
    selfTest: false,
    checkCoverage: false,
    report: process.env.AA_E2E_REPORT_PATH || null,
  }
  const addTiers = (raw) => {
    for (const part of String(raw).split(',')) {
      const trimmed = part.trim()
      if (!trimmed || trimmed === 'all') continue
      const n = Number(trimmed)
      if (!Number.isInteger(n) || n < 1 || n > 4) {
        throw new Error(`Invalid --tier value: ${trimmed} (expected 1|2|3|4)`)
      }
      if (!opts.tiers.includes(n)) opts.tiers.push(n)
    }
  }

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--tier' && i + 1 < argv.length) addTiers(argv[++i])
    else if (a.startsWith('--tier=')) addTiers(a.slice(7))
    else if (a === '--filter' && i + 1 < argv.length) opts.filter = argv[++i]
    else if (a.startsWith('--filter=')) opts.filter = a.slice(9)
    else if (a === '--list') opts.list = true
    else if (a === '--self-test' || a === '--self-check') opts.selfTest = true
    else if (a === '--check-coverage') opts.checkCoverage = true
    else if (a === '--report' && i + 1 < argv.length) opts.report = argv[++i]
    else if (a.startsWith('--report=')) opts.report = a.slice(9)
    else if (a === '--help' || a === '-h') {
      console.log(
        'Usage: node --experimental-strip-types e2e/projects/run-projects-e2e.mjs [--self-test] [--tier=1|2|3|4] [--filter=<pat>] [--list] [--check-coverage] [--report=<path>]',
      )
      process.exit(0)
    } else {
      throw new Error(`Unknown CLI argument: ${a}`)
    }
  }
  return opts
}

function buildFilterMatcher(pattern) {
  if (!pattern) return () => true
  if (pattern.startsWith('/') && pattern.lastIndexOf('/') > 0) {
    const lastSlash = pattern.lastIndexOf('/')
    const re = new RegExp(pattern.slice(1, lastSlash), pattern.slice(lastSlash + 1) || 'i')
    return (t) => re.test(t.id) || re.test(t.name) || (t.tags ?? []).some((tag) => re.test(tag))
  }
  const lower = pattern.toLowerCase()
  return (t) =>
    t.id.toLowerCase().includes(lower) ||
    t.name.toLowerCase().includes(lower) ||
    (t.tags ?? []).some((tag) => String(tag).toLowerCase().includes(lower))
}

function normalizeFeatures(feature) {
  const arr = Array.isArray(feature) ? feature : [feature]
  assert.ok(arr.length > 0, 'Test feature must not be empty')
  for (const f of arr) {
    assert.ok(Number.isInteger(f) && f >= 1 && f <= TOTAL_FEATURES, `Invalid feature number ${f} (expected 1..${TOTAL_FEATURES})`)
  }
  return arr
}

async function discoverTests() {
  if (!existsSync(TIERS_DIR)) return []
  const files = readdirSync(TIERS_DIR)
    .filter((f) => f.endsWith('.mjs'))
    .sort()
  const tests = []
  const seenIds = new Set()

  const registry = {
    add(def) {
      assert.ok(def && typeof def === 'object', 'Registry item must be an object')
      assert.ok(typeof def.id === 'string' && def.id.trim().length > 0, 'Test id must be a non-empty string')
      assert.ok(!seenIds.has(def.id), `Duplicate test id detected: ${def.id}`)
      seenIds.add(def.id)
      assert.ok([1, 2, 3, 4].includes(def.tier), `Test ${def.id} has invalid tier ${def.tier}`)
      const features = normalizeFeatures(def.feature)
      assert.ok(typeof def.name === 'string' && def.name.trim().length > 0, `Test ${def.id} missing name`)
      assert.equal(typeof def.run, 'function', `Test ${def.id} missing run() function`)
      tests.push({
        id: def.id,
        tier: def.tier,
        feature: def.feature,
        features,
        name: def.name,
        tags: Array.isArray(def.tags) ? [...def.tags] : [],
        run: def.run,
      })
    },
  }
  registry.test = registry.add

  for (const file of files) {
    const mod = await import(pathToFileURL(join(TIERS_DIR, file)).href)
    if (typeof mod.registerTests === 'function') {
      await mod.registerTests(registry)
    }
  }
  return tests
}

function computeCoverage(tests) {
  const byTier = { 1: 0, 2: 0, 3: 0, 4: 0 }
  const byTierFeature = { 1: new Map(), 2: new Map(), 3: new Map(), 4: new Map() }
  for (const t of tests) {
    byTier[t.tier] = (byTier[t.tier] ?? 0) + 1
    for (const f of t.features) {
      byTierFeature[t.tier].set(f, (byTierFeature[t.tier].get(f) ?? 0) + 1)
    }
  }
  return { byTier, byTierFeature, total: tests.length }
}

function printCoverageSummary(tests, selectedTiers = []) {
  const cov = computeCoverage(tests)
  const tiersToShow = selectedTiers.length > 0 ? selectedTiers : [1, 2, 3, 4]
  console.log('\nCoverage Matrix:')
  console.log(`  Total tests: ${cov.total} (T1=${cov.byTier[1]}, T2=${cov.byTier[2]}, T3=${cov.byTier[3]}, T4=${cov.byTier[4]})`)
  console.log('  Feature | T1 | T2 | T3 | T4')
  console.log('  --------+----+----+----+---')
  for (let f = 1; f <= TOTAL_FEATURES; f++) {
    const c1 = cov.byTierFeature[1].get(f) ?? 0
    const c2 = cov.byTierFeature[2].get(f) ?? 0
    const c3 = cov.byTierFeature[3].get(f) ?? 0
    const c4 = cov.byTierFeature[4].get(f) ?? 0
    if (selectedTiers.length > 0 && c1 + c2 + c3 + c4 === 0) continue
    console.log(
      `  F${String(f).padStart(2, '0')}     | ${String(c1).padStart(2)} | ${String(c2).padStart(2)} | ${String(c3).padStart(2)} | ${String(c4).padStart(2)}`,
    )
  }
  console.log(`  Selected tiers: ${tiersToShow.join(', ')}`)
}

function validateCoverage(tests, selectedTiers = [], allRegisteredTests = tests) {
  const cov = computeCoverage(tests)
  const errors = []

  if (selectedTiers.length === 0) {
    // Unfiltered full-suite check: all 23 features across Tiers 1-4
    for (const tier of [1, 2]) {
      const th = COVERAGE_THRESHOLDS[tier]
      if (cov.byTier[tier] < th.total) {
        errors.push(`Tier ${tier} total ${cov.byTier[tier]} < required ${th.total}`)
      }
      for (let f = 1; f <= TOTAL_FEATURES; f++) {
        const c = cov.byTierFeature[tier].get(f) ?? 0
        if (c < th.perFeature) {
          errors.push(`Tier ${tier} Feature F${String(f).padStart(2, '0')} count ${c} < required ${th.perFeature}`)
        }
      }
    }
    if (cov.byTier[3] < COVERAGE_THRESHOLDS[3].total) {
      errors.push(`Tier 3 total ${cov.byTier[3]} < required ${COVERAGE_THRESHOLDS[3].total}`)
    }
    if (cov.byTier[4] < COVERAGE_THRESHOLDS[4].total) {
      errors.push(`Tier 4 total ${cov.byTier[4]} < required ${COVERAGE_THRESHOLDS[4].total}`)
    }
    if (cov.total < COVERAGE_THRESHOLDS.overallTotal) {
      errors.push(`Overall total ${cov.total} < required ${COVERAGE_THRESHOLDS.overallTotal}`)
    }
  } else {
    // Filtered tier coverage check: validate selected tests against all registered features in selectedTiers
    const registeredFeatures = new Set()
    for (const t of allRegisteredTests) {
      if (selectedTiers.includes(t.tier)) {
        for (const f of t.features) registeredFeatures.add(f)
      }
    }
    const targetFeatures = registeredFeatures.size > 0 ? [...registeredFeatures].sort((a, b) => a - b) : []
    for (const tier of selectedTiers) {
      if (tier === 1 || tier === 2) {
        if (targetFeatures.length === 0) {
          errors.push(`Tier ${tier} has 0 tests`)
          continue
        }
        const minTotal = targetFeatures.length * COVERAGE_THRESHOLDS[tier].perFeature
        if (cov.byTier[tier] < minTotal) {
          errors.push(`Tier ${tier} total ${cov.byTier[tier]} < ${minTotal} (${targetFeatures.length} features × 5)`)
        }
        for (const f of targetFeatures) {
          const c = cov.byTierFeature[tier].get(f) ?? 0
          if (c < COVERAGE_THRESHOLDS[tier].perFeature) {
            errors.push(`Tier ${tier} Feature F${String(f).padStart(2, '0')} count ${c} < required ${COVERAGE_THRESHOLDS[tier].perFeature}`)
          }
        }
      } else if (tier === 3) {
        if (cov.byTier[3] < COVERAGE_THRESHOLDS[3].total) {
          errors.push(`Tier 3 total ${cov.byTier[3]} < required ${COVERAGE_THRESHOLDS[3].total}`)
        }
      } else if (tier === 4) {
        if (cov.byTier[4] < COVERAGE_THRESHOLDS[4].total) {
          errors.push(`Tier 4 total ${cov.byTier[4]} < required ${COVERAGE_THRESHOLDS[4].total}`)
        }
      }
    }
  }

  assert.equal(errors.length, 0, `Coverage check failed:\n  - ${errors.join('\n  - ')}`)
}

function checkPrereqs() {
  const requiredDists = [
    'packages/protocol/dist',
    'packages/docs/dist',
    'server/core/dist',
    'node/dist',
    'agents/dist',
    'web/dist',
  ]
  for (const rel of requiredDists) {
    const abs = join(PLATFORM_DIR, rel)
    assert.ok(existsSync(abs), `Missing build artifact directory: ${abs}`)
  }
  assert.ok(existsSync(join(PLATFORM_DIR, 'web/dist/index.html')), 'Missing web/dist/index.html')

  const browserInfo = uiAudit.resolveChromeBinary()
  assert.ok(browserInfo.resolvedBin && existsSync(browserInfo.resolvedBin), `Chrome/Chromium binary not found: ${browserInfo.resolvedBin}`)

  const dshInfo = dsh.resolveDshInstall()
  assert.ok(dshInfo.available, `DSH runtime dependencies unavailable (checked ${dshInfo.anchorPath} and ${dshInfo.agentsDist})`)

  return {
    nodeVersion: process.version,
    chromeBin: browserInfo.resolvedBin,
    dshAnchor: dshInfo.anchorPath,
  }
}

async function runSelfTest() {
  const started = Date.now()
  const basePids = envMod.baselineProcessIds()
  const beforeHashes = collectBaselineHashes()
  const steps = []

  const runStep = async (name, fn) => {
    const t0 = Date.now()
    try {
      const detail = await fn()
      const ms = Date.now() - t0
      steps.push({ name, status: 'PASS', ms, detail: detail ?? '' })
      console.log(`[PASS] ${name} (${ms}ms)${detail ? ` — ${detail}` : ''}`)
    } catch (err) {
      const ms = Date.now() - t0
      steps.push({ name, status: 'FAIL', ms, error: err?.message ?? String(err) })
      console.log(`[FAIL] ${name} (${ms}ms) — ${err?.message ?? err}`)
      throw err
    }
  }

  let env = null
  let envRoot = null
  let stagingRoot = null
  const runTag = randomBytes(4).toString('hex')
  const ownedRoots = []

  let emergencyRunning = false
  const selfTestEmergencyCleanup = async (label, exitCode = 1, detail = null) => {
    if (emergencyRunning) return
    emergencyRunning = true
    console.error(`\n[self-test ${label}] running emergency cleanup...`)
    if (detail) {
      console.error(detail?.stack ?? detail?.message ?? String(detail))
    }
    try {
      if (stagingRoot) {
        try {
          rmSync(stagingRoot, { recursive: true, force: true })
        } catch {
          // ignore
        }
        stagingRoot = null
      }
      if (env) {
        await env.cleanup().catch(() => {})
        env = null
      }
      await envMod.assertNoStrayProcesses(ownedRoots, basePids, new Set(), false).catch(() => {})
    } finally {
      process.exit(exitCode)
    }
  }
  const onSigint = () => void selfTestEmergencyCleanup('SIGINT', 130)
  const onSigterm = () => void selfTestEmergencyCleanup('SIGTERM', 130)
  const onUnhandledRejection = (reason) => void selfTestEmergencyCleanup('unhandledRejection', 1, reason)
  const onUncaughtException = (err) => void selfTestEmergencyCleanup('uncaughtException', 1, err)
  process.on('SIGINT', onSigint)
  process.on('SIGTERM', onSigterm)
  process.on('unhandledRejection', onUnhandledRejection)
  process.on('uncaughtException', onUncaughtException)

  try {
    await runStep('1. Prerequisites check (Node >= 24.9, dist/, Chromium, DSH)', () => {
      const p = checkPrereqs()
      return `node=${p.nodeVersion}, chrome=${p.chromeBin.split('/').pop()}`
    })

    await runStep('2. Baseline hashes & tier registry integrity', async () => {
      const tests = await discoverTests()
      return `protectedFiles=${Object.keys(beforeHashes).length}, registeredTests=${tests.length}`
    })

    await runStep('3. Standalone PG + bootCore + 2 TestDevices + disconnect/reconnect', async () => {
      env = await envMod.makeEnv({
        prefix: `aa-projects-e2e-${runTag}-`,
        standalonePg: true,
        devices: [{ name: 'SelfTest-DevA' }, { name: 'SelfTest-DevB' }],
        webProxy: true,
        browser: true,
        mockLlm: true,
      })
      envRoot = env.root
      ownedRoots.push(env.root)
      const health = await env.http.get('/healthz', { token: null })
      assert.equal(health.status, 200, `/healthz returned ${health.status}`)

      const [devA, devB] = env.devices
      const devsRes = await env.http.get('/api/v1/devices')
      assert.equal(devsRes.status, 200)
      const byId = new Map((devsRes.body?.devices ?? []).map((d) => [d.id, d]))
      assert.equal(byId.get(devA.deviceId)?.online, true, 'devA should be online')
      assert.equal(byId.get(devB.deviceId)?.online, true, 'devB should be online')

      await devB.disconnect()
      assert.equal(env.core.hub.isOnline(devB.deviceId), false, 'devB should be offline in hub')
      const devsAfterDisc = await env.http.get('/api/v1/devices')
      const devBRow = (devsAfterDisc.body?.devices ?? []).find((d) => d.id === devB.deviceId)
      assert.equal(devBRow?.online, false, 'GET /api/v1/devices should report devB offline')

      await devB.reconnect()
      assert.equal(env.core.hub.isOnline(devB.deviceId), true, 'devB should be back online')
      return `coreUrl=${env.baseUrl}, webUrl=${env.webUrl}`
    })

    await runStep('4. Tokens + McpClient + SSE streams (/client/events & /chief/events)', async () => {
      const clientTok = await env.tokens.pairClient('selftest-client', 'write')
      const chiefAgent = await env.tokens.pairAgent('selftest-chief')

      const unauth = await env.http.get('/api/v1/devices', { token: null })
      env.http.expectError(unauth, 401, 'E_UNAUTHENTICATED')

      const clientSse = await env.openSse('/api/v1/client/events', clientTok.token)
      assert.equal(clientSse.status, 200, `/api/v1/client/events returned ${clientSse.status}`)
      const chiefSse = await env.openSse('/api/v1/chief/events', chiefAgent.token)
      assert.equal(chiefSse.status, 200, `/api/v1/chief/events returned ${chiefSse.status}`)

      const chiefMcp = clients.createMcpClient(env.baseUrl, chiefAgent.token, env.secrets)
      await chiefMcp.initialize()
      const tools = await chiefMcp.listTools()
      assert.ok(tools.length > 0, 'Expected non-empty MCP tools list for Chief')

      clientSse.close()
      chiefSse.close()
      return `mcpTools=${tools.length}`
    })

    await runStep('5. WebProxy + Playwright Desktop (1440x900 zh light) & Mobile (390x844 en dark)', async () => {
      const desktop = await env.openAppPage({
        viewport: { width: 1440, height: 900 },
        lang: 'zh',
        theme: 'light',
        hash: '#/chat',
      })
      uiAudit.assertNoPageErrors(desktop, 'self-test desktop')
      await uiAudit.auditHorizontalOverflow(desktop.page)
      await uiAudit.auditAccessibleNames(desktop.page)
      await uiAudit.auditThemeAndI18n(desktop.page, { theme: 'light', lang: 'zh' })
      await desktop.close()

      const mobile = await env.openAppPage({
        viewport: { width: 390, height: 844 },
        phone: true,
        lang: 'en',
        theme: 'dark',
        hash: '#/chat',
      })
      uiAudit.assertNoPageErrors(mobile, 'self-test mobile')
      await uiAudit.auditHorizontalOverflow(mobile.page)
      await uiAudit.auditAccessibleNames(mobile.page)
      await uiAudit.auditThemeAndI18n(mobile.page, { theme: 'dark', lang: 'en' })
      const tapIssues = await uiAudit.auditMobileTapTargets(mobile.page, { failOnIssue: false })
      assert.ok(Array.isArray(tapIssues), 'auditMobileTapTargets should return issues array')
      await mobile.close()
      return `desktop+mobile clean (pre-M5 tapFindings=${tapIssues.length})`
    })

    await runStep('6. MockLlm + DSH staging check', async () => {
      const modelsRes = await fetch(`${env.mockLlm.baseUrl}/models`)
      assert.equal(modelsRes.status, 200)
      const modelsJson = await modelsRes.json()
      assert.ok(Array.isArray(modelsJson.data) && modelsJson.data.length > 0)

      const chatRes = await fetch(`${env.mockLlm.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'mock-mcp-model',
          stream: false,
          tools: [{ type: 'function', function: { name: 'project_board', parameters: { type: 'object' } } }],
          messages: [{ role: 'user', content: '调用 project_board {}' }],
        }),
      })
      assert.equal(chatRes.status, 200)
      const chatJson = await chatRes.json()
      const tc = chatJson.choices?.[0]?.message?.tool_calls?.[0]
      assert.equal(tc?.function?.name, 'project_board', 'MockLLM should emit tool_call for project_board')

      stagingRoot = envMod.createIsolatedRoot(`aa-projects-e2e-${runTag}-dsh-stage-`)
      ownedRoots.push(stagingRoot)
      const staged = dsh.stageDshRuntime(stagingRoot)
      assert.ok(existsSync(join(staged.dshDir, 'runtime', 'host.mjs')), 'Missing staged host.mjs')
      assert.ok(existsSync(join(staged.dshDir, 'runtime', 'bot-host.mjs')), 'Missing staged bot-host.mjs')
      assert.ok(existsSync(join(staged.dshDir, 'node_modules', '@anywhereai', 'protocol', 'package.json')))
      assert.ok(existsSync(join(staged.dshDir, 'node_modules', '@anywhereai', 'agents', 'dist', 'index.js')))
      return 'mockLlm+dshStage ok'
    })

    await runStep('7. Clean teardown, stray process check, secret leak & baseline hash guard', async () => {
      if (stagingRoot) {
        rmSync(stagingRoot, { recursive: true, force: true })
        stagingRoot = null
      }
      await env.cleanup()
      env = null
      await envMod.assertNoStrayProcesses(ownedRoots, basePids, new Set(), true)
      assert.equal(existsSync(envRoot), false, `env root ${envRoot} still exists`)
      assertBaselineUntouched(beforeHashes, 'self-test')
      return `elapsedMs=${Date.now() - started}`
    })

    console.log('\nSelf-test PASSED (7/7 steps).')
    return 0
  } finally {
    process.removeListener('SIGINT', onSigint)
    process.removeListener('SIGTERM', onSigterm)
    process.removeListener('unhandledRejection', onUnhandledRejection)
    process.removeListener('uncaughtException', onUncaughtException)
    if (stagingRoot) rmSync(stagingRoot, { recursive: true, force: true })
    if (env) await env.cleanup().catch(() => {})
    await envMod.assertNoStrayProcesses(ownedRoots, basePids, new Set(), false).catch(() => {})
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))

  if (opts.selfTest) {
    process.exitCode = await runSelfTest()
    return
  }

  const allTests = await discoverTests()
  const matcher = buildFilterMatcher(opts.filter)
  const selected = allTests.filter((t) => {
    if (opts.tiers.length > 0 && !opts.tiers.includes(t.tier)) return false
    return matcher(t)
  })

  if (opts.list) {
    for (const t of selected) {
      const fLabel = t.features.map((f) => `F${String(f).padStart(2, '0')}`).join(',')
      console.log(`[T${t.tier}] [${fLabel}] ${t.id} — ${t.name}`)
    }
    printCoverageSummary(selected, opts.tiers)
    if (opts.checkCoverage) {
      validateCoverage(selected, opts.tiers, allTests)
      console.log('\nCoverage check PASSED.')
    }
    return
  }

  if (opts.checkCoverage && selected.length === 0 && !opts.filter) {
    validateCoverage(allTests, opts.tiers, allTests)
    printCoverageSummary(allTests, opts.tiers)
    console.log('\nCoverage check PASSED.')
    return
  }

  if (opts.checkCoverage) {
    validateCoverage(selected, opts.tiers, allTests)
  }

  assert.ok(selected.length > 0, 'No tests matched the given --tier / --filter criteria')

  const beforeHashes = collectBaselineHashes()
  const basePids = envMod.baselineProcessIds()
  const runTag = randomBytes(4).toString('hex')
  const sharedPgRoot = envMod.createIsolatedRoot(`aa-projects-e2e-${runTag}-sharedpg-`)
  const ownedRoots = [sharedPgRoot]
  let sharedPg = null
  const activeEnvs = new Set()
  const tracker = clients.createSecretTracker()

  let interrupted = false
  const emergencyCleanup = async (label, exitCode = 130, detail = null) => {
    if (interrupted) return
    interrupted = true
    console.error(`\n[${label}] running emergency cleanup...`)
    if (detail) {
      console.error(tracker.redact(detail?.stack ?? detail?.message ?? String(detail)))
    }
    try {
      for (const e of [...activeEnvs]) {
        await e.cleanup().catch(() => {})
      }
      activeEnvs.clear()
      if (sharedPg) {
        await sharedPg.stop().catch(() => {})
        sharedPg = null
      }
      try {
        rmSync(sharedPgRoot, { recursive: true, force: true })
      } catch {
        // ignore
      }
      await envMod.assertNoStrayProcesses(ownedRoots, basePids, new Set(), false).catch(() => {})
    } finally {
      process.exit(exitCode)
    }
  }
  const onSigint = () => void emergencyCleanup('SIGINT', 130)
  const onSigterm = () => void emergencyCleanup('SIGTERM', 130)
  const onUnhandledRejection = (reason) => void emergencyCleanup('unhandledRejection', 1, reason)
  const onUncaughtException = (err) => void emergencyCleanup('uncaughtException', 1, err)
  process.on('SIGINT', onSigint)
  process.on('SIGTERM', onSigterm)
  process.on('unhandledRejection', onUnhandledRejection)
  process.on('uncaughtException', onUncaughtException)

  const results = []
  const startedAt = Date.now()

  try {
    const startEmbedded = await envMod.loadStartEmbedded()
    sharedPg = await startEmbedded({ dir: join(sharedPgRoot, 'pg') })
    try {
      const pw = new URL(sharedPg.url).password
      if (pw) tracker.track(pw)
    } catch {
      // ignore
    }

    const runWithContext = async (test) => {
      const testEnvs = []
      const makeEnv = async (envOpts = {}) => {
        const merged = {
          prefix: `aa-projects-e2e-${runTag}-`,
          pgUrl: envOpts.standalonePg ? undefined : sharedPg.url,
          secrets: tracker,
          ...envOpts,
        }
        const env = await envMod.makeEnv(merged)
        ownedRoots.push(env.root)
        testEnvs.push(env)
        activeEnvs.add(env)
        return env
      }

      const ctx = {
        harness: { clients, dsh, env: envMod, uiAudit },
        clients,
        dsh,
        uiAudit,
        makeEnv,
        assert,
        rootDir: PLATFORM_DIR,
        projectsE2eDir: PROJECTS_E2E_DIR,
      }

      const t0 = Date.now()
      try {
        await test.run(ctx)
        const ms = Date.now() - t0
        results.push({ id: test.id, tier: test.tier, features: test.features, name: test.name, status: 'PASS', ms })
        console.log(`[PASS] ${test.id} (${ms}ms) — ${test.name}`)
      } catch (err) {
        const ms = Date.now() - t0
        const msg = tracker.redact(err?.stack ?? err?.message ?? String(err))
        results.push({
          id: test.id,
          tier: test.tier,
          features: test.features,
          name: test.name,
          status: 'FAIL',
          ms,
          error: tracker.redact(err?.message ?? String(err)),
        })
        console.log(`[FAIL] ${test.id} (${ms}ms) — ${test.name}\n  ${msg.split('\n').slice(0, 6).join('\n  ')}`)
      } finally {
        for (const env of [...testEnvs].reverse()) {
          activeEnvs.delete(env)
          try {
            await env.cleanup()
          } catch (cleanupErr) {
            console.error(`[CLEANUP ERROR] ${test.id}: ${tracker.redact(cleanupErr?.message ?? String(cleanupErr))}`)
          }
        }
      }
    }

    for (const test of selected) {
      if (interrupted) break
      await runWithContext(test)
    }
  } finally {
    process.removeListener('SIGINT', onSigint)
    process.removeListener('SIGTERM', onSigterm)
    process.removeListener('unhandledRejection', onUnhandledRejection)
    process.removeListener('uncaughtException', onUncaughtException)
    for (const env of [...activeEnvs]) {
      await env.cleanup().catch(() => {})
    }
    activeEnvs.clear()
    if (sharedPg) {
      await sharedPg.stop().catch(() => {})
      sharedPg = null
    }
    rmSync(sharedPgRoot, { recursive: true, force: true })
  }

  await envMod.assertNoStrayProcesses(ownedRoots, basePids, new Set(), true)
  assertBaselineUntouched(beforeHashes, 'tier-run')

  const passed = results.filter((r) => r.status === 'PASS').length
  const failed = results.filter((r) => r.status === 'FAIL').length
  const totalMs = Date.now() - startedAt

  const summary = {
    startedAt: new Date(startedAt).toISOString(),
    durationMs: totalMs,
    total: results.length,
    passed,
    failed,
    results,
  }

  if (opts.report) {
    mkdirSync(dirname(opts.report), { recursive: true })
    writeFileSync(opts.report, JSON.stringify(summary, null, 2) + '\n', 'utf8')
    console.log(`\nReport written to ${opts.report}`)
  }

  console.log(`\nSummary: ${passed}/${results.length} passed, ${failed} failed (${totalMs}ms)`)
  if (failed > 0) {
    console.log('\nFailed tests:')
    for (const r of results.filter((x) => x.status === 'FAIL')) {
      console.log(`  - [T${r.tier}] ${r.id}: ${r.error}`)
    }
    process.exitCode = 1
  }
}

await main()
