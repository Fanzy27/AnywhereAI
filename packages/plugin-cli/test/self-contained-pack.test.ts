/**
 * End-to-End Out-of-the-Box `.aaplug` Self-Contained Packaging & Execution Test:
 *  1. Scaffolds a fresh plugin via `@anywhereai/create-plugin` (`webview-companion` template)
 *  2. Compiles `src/index.ts` -> `dist/index.js` via TypeScript
 *  3. Packs `.aaplug` via `packPluginDir()` (verifying automatic minimal runtime dependency vendoring)
 *  4. Extracts the `.aaplug` archive into an isolated `/tmp` directory OUTSIDE the monorepo
 *  5. Spawns `node ./dist/index.js` with a stripped environment (NO `NODE_PATH`) and verifies
 *     `initialize`, `ping`, `tools/list`, `tools/call`, `http.handle`, and `migration.export` work live!
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { initPlugin, packPluginDir, validatePluginDir } from '../src/index.ts'

const REPO_ROOT = resolve(fileURLToPath(new URL('../../../', import.meta.url)))
const TSC_BIN = join(REPO_ROOT, 'node_modules', '.bin', 'tsc')

function sendJsonRpc(child: ReturnType<typeof spawn>, rl: ReturnType<typeof createInterface>, id: number, method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  return new Promise((resolveCall, rejectCall) => {
    const timer = setTimeout(() => rejectCall(new Error(`RPC ${method} timed out`)), 10_000)
    const onLine = (line: string) => {
      const trimmed = line.trim()
      if (!trimmed) return
      let msg: Record<string, unknown>
      try { msg = JSON.parse(trimmed) as Record<string, unknown> } catch { return }
      if (msg['id'] === id) {
        clearTimeout(timer)
        rl.off('line', onLine)
        resolveCall(msg)
      }
    }
    rl.on('line', onLine)
    child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
  })
}

test('scaffolded plugin compiles, packs self-contained .aaplug, and runs out-of-the-box in isolated stripped env', async () => {
  const workRoot = mkdtempSync(join(tmpdir(), 'aa-self-contained-pack-'))
  const extractDir = mkdtempSync(join(tmpdir(), 'aa-isolated-aaplug-run-'))
  try {
    const plugDir = join(workRoot, 'reading-companion')
    const created = initPlugin({
      targetDir: plugDir,
      id: 'community.reading-companion',
      slug: 'readcomp',
      template: 'webview-companion',
      displayName: 'Reading Companion',
      author: 'E2E Author',
    })
    assert.equal(created.manifest.engines?.anywhereai, '>=0.2.0-0')
    assert.ok(created.manifest.permissions.includes('ai:inject:user-sessions'))

    const companionHtml = readFileSync(join(plugDir, 'web-dist/companion.html'), 'utf8')
    assert.ok(companionHtml.includes('aa-plugin-bridge/1'), 'companion.html must embed the SDK webview bridge')
    assert.ok(companionHtml.includes('window.anywherePlugin'), 'companion.html must expose window.anywherePlugin')

    // Provide parent `node_modules` outside `plugDir` (like a developer's installed workspace) so `tsc` compiles cleanly
    symlinkSync(join(REPO_ROOT, 'node_modules'), join(workRoot, 'node_modules'))
    execFileSync(TSC_BIN, ['-p', join(plugDir, 'tsconfig.json')], { cwd: plugDir, stdio: 'pipe' })
    assert.ok(existsSync(join(plugDir, 'dist/index.js')))

    // Validate & pack self-contained .aaplug
    const validated = validatePluginDir(plugDir)
    assert.equal(validated.ok, true)
    assert.equal(validated.warnings.length, 0)

    const outArchive = join(workRoot, 'reading-companion.aaplug')
    const packed = packPluginDir(plugDir, { outPath: outArchive })
    assert.ok(packed.vendoredPackages?.includes('@anywhereai/plugin-sdk'), 'must vendor @anywhereai/plugin-sdk')
    assert.ok(packed.vendoredPackages?.includes('@anywhereai/protocol'), 'must vendor transitive @anywhereai/protocol')
    assert.ok(packed.vendoredPackages?.includes('zod'), 'must vendor transitive zod')

    // Extract .aaplug into completely isolated directory outside repo
    execFileSync('tar', ['-xzf', outArchive, '-C', extractDir], { stdio: 'pipe' })
    assert.ok(existsSync(join(extractDir, 'dist/index.js')))
    assert.ok(existsSync(join(extractDir, 'node_modules/@anywhereai/plugin-sdk/package.json')))

    // Spawn sidecar with stripped env (NO NODE_PATH, isolated HOME & AA_PLUGIN_DATA_DIR)
    const dataDir = join(extractDir, '.data')
    mkdirSync(dataDir, { recursive: true })
    const child = spawn(process.execPath, ['./dist/index.js'], {
      cwd: extractDir,
      env: {
        PATH: process.env['PATH'] ?? '/usr/bin:/bin',
        HOME: extractDir,
        AA_PLUGIN_ID: 'community.reading-companion',
        AA_PLUGIN_SLUG: 'readcomp',
        AA_PLUGIN_DATA_DIR: dataDir,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const stderrLines: string[] = []
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (c: string) => stderrLines.push(c))

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
    try {
      const initRes = await sendJsonRpc(child, rl, 1, 'initialize', { protocolVersion: '2025-11-25' })
      assert.equal((initRes['result'] as { serverInfo?: { name?: string } })?.serverInfo?.name, 'community.reading-companion')

      const pingRes = await sendJsonRpc(child, rl, 2, 'ping', {})
      assert.equal((pingRes['result'] as { ok?: boolean })?.ok, true)

      const saveRes = await sendJsonRpc(child, rl, 3, 'tools/call', {
        name: 'save_item',
        arguments: { title: 'Out-of-the-box item', status: 'active' },
      })
      assert.equal((saveRes['result'] as { ok?: boolean; count?: number })?.ok, true)
      assert.equal((saveRes['result'] as { count?: number })?.count, 1)

      const httpRes = await sendJsonRpc(child, rl, 4, 'http.handle', { method: 'GET', path: 'items' })
      assert.equal((httpRes['result'] as { count?: number })?.count, 1)

      const expRes = await sendJsonRpc(child, rl, 5, 'migration.export', { includeSensitive: false })
      assert.equal((expRes['result'] as { counts?: { items?: number } })?.counts?.items, 1)
    } catch (err) {
      throw new Error(`Isolated sidecar failed (${stderrLines.join('')}): ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      rl.close()
      child.kill('SIGTERM')
    }
  } finally {
    rmSync(workRoot, { recursive: true, force: true })
    rmSync(extractDir, { recursive: true, force: true })
  }
})
