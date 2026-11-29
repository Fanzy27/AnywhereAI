#!/usr/bin/env node
/**
 * Unified Opaque-Box E2E QA Runner for AnywhereAI Adaptive Slash Commands & Attachment Pipeline.
 *
 * Usage (from /Users/alice/data/AnywhereAI/platform):
 *   node --experimental-strip-types e2e/adaptive-commands-attachments-qa.mjs --self-test
 *   node --experimental-strip-types e2e/adaptive-commands-attachments-qa.mjs --tier=1
 *   node --experimental-strip-types e2e/adaptive-commands-attachments-qa.mjs --tier=2
 *   node --experimental-strip-types e2e/adaptive-commands-attachments-qa.mjs --tier=3
 *   node --experimental-strip-types e2e/adaptive-commands-attachments-qa.mjs --tier=4
 *   node --experimental-strip-types e2e/adaptive-commands-attachments-qa.mjs --filter=T1-F1-1
 *   node --experimental-strip-types e2e/adaptive-commands-attachments-qa.mjs
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  CleanupStack,
  assertNoStrayProcesses,
  checkPrereqs,
  createIsolatedRoot,
  launchBrowser,
  launchElectronApp,
  makePngBytes,
  openSeededPage,
  startHubHarness,
  startSelfTestDevice,
  startWebProxy,
} from './adaptive-e2e-lib.mjs'
import { TIER_1_TESTS, TIER_2_TESTS } from './adaptive-tiers-1-2.mjs'
import { TIER_3_TESTS, TIER_4_TESTS } from './adaptive-tiers-3-4.mjs'

const ALL_TESTS = [...TIER_1_TESTS, ...TIER_2_TESTS, ...TIER_3_TESTS, ...TIER_4_TESTS]

function verifyRegistryIntegrity() {
  const expectedIds = [
    ...Array.from({ length: 6 }, (_, i) => `T1-F1-${i + 1}`),
    ...Array.from({ length: 6 }, (_, i) => `T1-F2-${i + 1}`),
    ...Array.from({ length: 6 }, (_, i) => `T1-F3-${i + 1}`),
    ...Array.from({ length: 6 }, (_, i) => `T1-F4-${i + 1}`),
    ...Array.from({ length: 5 }, (_, i) => `T2-F1-${i + 1}`),
    ...Array.from({ length: 5 }, (_, i) => `T2-F2-${i + 1}`),
    ...Array.from({ length: 6 }, (_, i) => `T2-F3-${i + 1}`),
    ...Array.from({ length: 5 }, (_, i) => `T2-F4-${i + 1}`),
    ...Array.from({ length: 8 }, (_, i) => `T3-PAIR-${i + 1}`),
    ...Array.from({ length: 6 }, (_, i) => `T4-E2E-${i + 1}`),
  ]
  assert.equal(ALL_TESTS.length, 59, `Expected 59 total tests, got ${ALL_TESTS.length}`)
  const ids = ALL_TESTS.map((t) => t.id)
  assert.equal(new Set(ids).size, 59, 'Duplicate test IDs detected in registry')
  assert.deepEqual(ids, expectedIds, 'Test IDs do not match TEST_INFRA.md catalog order')
  for (const t of ALL_TESTS) {
    assert.ok(typeof t.run === 'function', `Test ${t.id} missing run()`)
    assert.ok(t.feature && /F[1-4]/.test(t.feature), `Test ${t.id} missing feature mapping F1-F4`)
  }
  return {
    total: ALL_TESTS.length,
    tier1: TIER_1_TESTS.length,
    tier2: TIER_2_TESTS.length,
    tier3: TIER_3_TESTS.length,
    tier4: TIER_4_TESTS.length,
  }
}

function baselineProcessIds() {
  try {
    return new Set(
      execFileSync('ps', ['-eo', 'pid,command'], { encoding: 'utf8' })
        .split('\n')
        .map((l) => l.trim().match(/^(\d+)\s+/)?.[1])
        .filter(Boolean),
    )
  } catch {
    return new Set()
  }
}

async function runSelfTest() {
  const started = Date.now()
  const steps = []
  const runStep = async (name, fn) => {
    const t0 = Date.now()
    try {
      const detail = await fn()
      const ms = Date.now() - t0
      steps.push({ name, status: 'PASS', ms, detail: detail ?? '' })
      console.log(`[PASS] ${name} (${ms}ms)${detail ? ` — ${detail}` : ''}`)
    } catch (e) {
      const ms = Date.now() - t0
      steps.push({ name, status: 'FAIL', ms, error: e?.message ?? String(e) })
      console.log(`[FAIL] ${name} (${ms}ms) — ${e?.message ?? String(e)}`)
      throw e
    }
  }

  const basePids = baselineProcessIds()
  const root = createIsolatedRoot('aa-adaptive-selftest-')
  const cleanup = new CleanupStack()

  try {
    await runStep('prereqs & binaries (Node, dist/, playwright-core, Chrome, Electron, DSH)', () => {
      const p = checkPrereqs()
      return `node=${p.nodeVersion}, chrome=${p.chromeBin.split('/').pop()}, electron=ok, dsh=ok`
    })

    await runStep('test registry integrity (59 tests across Tiers 1–4, F1–F4)', () => {
      const reg = verifyRegistryIntegrity()
      return `total=${reg.total} (T1=${reg.tier1}, T2=${reg.tier2}, T3=${reg.tier3}, T4=${reg.tier4})`
    })

    let harness
    let proxy
    let selfTestDeviceId
    await runStep('isolated PG + bootCore + web/dist proxy + TestDevice pairing', async () => {
      harness = await startHubHarness(root, cleanup)
      proxy = await startWebProxy(harness.corePort, cleanup)
      const { paired } = await startSelfTestDevice(harness, cleanup)
      selfTestDeviceId = paired.deviceId
      const h = await fetch(`${proxy.url}/healthz`)
      assert.equal(h.status, 200, `/healthz returned ${h.status}`)
      const att = await harness.uploadAttachment({
        name: 'selftest.png',
        mediaType: 'image/png',
        kind: 'image',
        buffer: makePngBytes(),
      })
      assert.equal(att.status, 201, `baseline attachment upload returned ${att.status}`)
      return `corePort=${harness.corePort}, proxyPort=${proxy.port}`
    })

    await runStep('Playwright Chromium Desktop (1280x800) & Phone (390x844) render .cx-composer', async () => {
      const browser = await launchBrowser(cleanup)
      const draftPath = `/#/chat/new~${encodeURIComponent(`${selfTestDeviceId}:selftest-claude`)}`

      const desktop = await openSeededPage(browser, proxy.url, harness.token, cleanup, {
        viewport: { width: 1280, height: 800 },
        urlPath: draftPath,
      })
      await desktop.page.locator('.cx-composer .chat-input').waitFor({ timeout: 15_000 })
      assert.equal(desktop.pageErrors.length, 0, `Desktop pageErrors: ${JSON.stringify(desktop.pageErrors)}`)

      const phone = await openSeededPage(browser, proxy.url, harness.token, cleanup, {
        viewport: { width: 390, height: 844 },
        phone: true,
        urlPath: draftPath,
      })
      await phone.page.locator('.cx-composer.ph-composer .chat-input').waitFor({ timeout: 15_000 })
      await phone.page.locator('button.ph-round').waitFor({ timeout: 10_000 })
      assert.equal(phone.pageErrors.length, 0, `Phone pageErrors: ${JSON.stringify(phone.pageErrors)}`)
      return 'desktop + phone .cx-composer rendered'
    })

    await runStep('Electron _electron boot + window.aaNative preload contract', async () => {
      const el = await launchElectronApp(root, cleanup)
      await el.page.locator('.onb, #main').first().waitFor({ timeout: 20_000 })
      const nativeInfo = await el.page.evaluate(() => ({
        hasNative: typeof window.aaNative === 'object' && window.aaNative !== null,
        platform: window.aaNative?.platform,
        hasNotify: typeof window.aaNative?.notify === 'function',
      }))
      assert.equal(nativeInfo.hasNative, true, 'window.aaNative missing in Electron')
      assert.equal(nativeInfo.hasNotify, true, 'window.aaNative.notify missing in Electron')
      return `platform=${nativeInfo.platform}`
    })
  } finally {
    await cleanup.run()
    assertNoStrayProcesses(root, basePids)
    rmSync(root, { recursive: true, force: true })
  }

  console.log(`\nSELF-TEST PASSED (${steps.length}/${steps.length} checks in ${Date.now() - started}ms)`)
}

function parseCliArgs(argv) {
  let selfTest = false
  let tier
  let filter
  for (const arg of argv) {
    if (arg === '--self-test') selfTest = true
    else if (arg.startsWith('--tier=')) {
      const n = Number(arg.slice('--tier='.length))
      if (![1, 2, 3, 4].includes(n)) throw new Error(`Invalid --tier value: ${arg}`)
      tier = n
    } else if (arg.startsWith('--filter=')) {
      filter = arg.slice('--filter='.length)
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: adaptive-commands-attachments-qa.mjs [--self-test] [--tier=1|2|3|4] [--filter=<pattern>]')
      process.exit(0)
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`)
    }
  }
  return { selfTest, tier, filter }
}

function sanitizeError(err) {
  const msg = String(err?.stack ?? err?.message ?? err)
  return msg.replace(/Bearer\s+[A-Za-z0-9._-]+/g, 'Bearer [REDACTED]').slice(0, 1500)
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2))

  if (args.selfTest) {
    await runSelfTest()
    return
  }

  verifyRegistryIntegrity()
  checkPrereqs()

  let selected = ALL_TESTS
  if (args.tier !== undefined) {
    selected = selected.filter((t) => t.tier === args.tier)
  }
  if (args.filter) {
    const pat = args.filter.toLowerCase()
    selected = selected.filter((t) => t.id.toLowerCase().includes(pat) || t.title.toLowerCase().includes(pat))
  }
  if (selected.length === 0) {
    console.error('No tests matched selection.')
    process.exitCode = 1
    return
  }

  const started = Date.now()
  const results = []
  const basePids = baselineProcessIds()

  console.log(`Running ${selected.length} E2E test(s)...\n`)
  for (const tc of selected) {
    const t0 = Date.now()
    try {
      await tc.run()
      const ms = Date.now() - t0
      results.push({ id: tc.id, tier: tc.tier, feature: tc.feature, title: tc.title, status: 'PASS', ms })
      console.log(`[PASS] ${tc.id} (${ms}ms) — ${tc.title}`)
    } catch (e) {
      const ms = Date.now() - t0
      const error = e?.message ?? String(e)
      results.push({
        id: tc.id,
        tier: tc.tier,
        feature: tc.feature,
        title: tc.title,
        status: 'FAIL',
        ms,
        error,
        detail: sanitizeError(e),
      })
      console.log(`[FAIL] ${tc.id} (${ms}ms) — ${tc.title}\n       ${error}`)
    }
  }

  const totalMs = Date.now() - started
  const passed = results.filter((r) => r.status === 'PASS').length
  const failed = results.filter((r) => r.status === 'FAIL').length

  console.log('\n=== Tier Summary ===')
  for (const tierNum of [1, 2, 3, 4]) {
    const sub = results.filter((r) => r.tier === tierNum)
    if (sub.length === 0) continue
    const p = sub.filter((r) => r.status === 'PASS').length
    const f = sub.filter((r) => r.status === 'FAIL').length
    console.log(`Tier ${tierNum}: ${p}/${sub.length} passed, ${f} failed`)
  }
  console.log(`Total: ${passed}/${results.length} passed, ${failed} failed (${totalMs}ms)`)

  const reportPath = process.env.AA_E2E_REPORT_PATH || join(tmpdir(), 'aa-adaptive-qa-results.json')
  writeFileSync(
    reportPath,
    JSON.stringify({ totalMs, passed, failed, total: results.length, results }, null, 2) + '\n',
  )
  console.log(`Report: ${reportPath}`)

  assertNoStrayProcesses('aa-e2e-', basePids)
  if (failed > 0) process.exitCode = 1
}

main().catch((e) => {
  console.error('FATAL:', sanitizeError(e))
  process.exitCode = 1
})
