import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(here, '..')
const cacheRoot = join(webDir, 'node_modules', '.cache', 'model-effort-errors-test')

const loadTs = async <T = Record<string, unknown>>(rel: string): Promise<T> => {
  const entry = resolve(here, rel)
  mkdirSync(cacheRoot, { recursive: true })
  const tmpDir = mkdtempSync(join(cacheRoot, 'mod-'))
  const outFile = join(tmpDir, 'bundle.mjs')
  try {
    await build({
      entryPoints: [entry],
      outfile: outFile,
      bundle: true,
      format: 'esm',
      platform: 'node',
      logLevel: 'silent',
      define: { 'import.meta.env': '{}' },
      plugins: [{
        name: 'stub-i18n',
        setup(b) {
          b.onLoad({ filter: /web[\\/]src[\\/]lib[\\/]i18n\.tsx$/ }, (args) => {
            const src = readFileSync(args.path, 'utf8').replace(/import\.meta\.glob\([^)]*\)/g, '{}')
            return { contents: src, loader: 'tsx' }
          })
        },
      }],
    })
    return (await import(pathToFileURL(outFile).href)) as T
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

function makeT(dict: Record<string, string>) {
  return (key: string, params?: Record<string, string | number>): string => {
    let out = dict[key] ?? key
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        out = out.replaceAll(`{${k}}`, String(v))
      }
    }
    return out
  }
}

test('errText maps E_MODEL_UNSUPPORTED and E_EFFORT_UNSUPPORTED (direct & legacy E_VALIDATION reason) cleanly in zh and en', async () => {
  const { errText } = await loadTs<{
    errText: (t: ReturnType<typeof makeT>, code: string, details?: unknown, message?: string) => string
  }>('../src/features/live/errors.ts')
  const zhLive = (await loadTs<{ default: Record<string, string> }>('../src/i18n/zh/live.ts')).default
  const enLive = (await loadTs<{ default: Record<string, string> }>('../src/i18n/en/live.ts')).default
  const tz = makeT(zhLive)
  const te = makeT(enLive)

  // Direct E_MODEL_UNSUPPORTED (with & without model detail)
  const zhModelWithName = errText(tz, 'E_MODEL_UNSUPPORTED', { model: 'gpt-5.4[ultra]' })
  const enModelWithName = errText(te, 'E_MODEL_UNSUPPORTED', { model: 'gpt-5.4[ultra]' })
  assert.ok(zhModelWithName.includes('gpt-5.4[ultra]') && !zhModelWithName.includes('E_MODEL_UNSUPPORTED'))
  assert.ok(enModelWithName.includes('gpt-5.4[ultra]') && !enModelWithName.includes('E_MODEL_UNSUPPORTED'))
  assert.notEqual(zhModelWithName, zhLive['live.err.E_AGENT_UNAVAILABLE'])
  assert.notEqual(enModelWithName, enLive['live.err.E_AGENT_UNAVAILABLE'])

  assert.equal(errText(tz, 'E_MODEL_UNSUPPORTED'), zhLive['live.err.E_MODEL_UNSUPPORTED'])
  assert.equal(errText(te, 'E_MODEL_UNSUPPORTED'), enLive['live.err.E_MODEL_UNSUPPORTED'])

  // Direct E_EFFORT_UNSUPPORTED (with & without effort detail)
  const zhEffWithName = errText(tz, 'E_EFFORT_UNSUPPORTED', { effort: 'ultra', model: 'gpt-5.3-codex' })
  const enEffWithName = errText(te, 'E_EFFORT_UNSUPPORTED', { effort: 'ultra', model: 'gpt-5.3-codex' })
  assert.ok(zhEffWithName.includes('ultra') && !zhEffWithName.includes('E_EFFORT_UNSUPPORTED'))
  assert.ok(enEffWithName.includes('ultra') && !enEffWithName.includes('E_EFFORT_UNSUPPORTED'))
  assert.notEqual(zhEffWithName, zhLive['live.err.E_AGENT_UNAVAILABLE'])
  assert.notEqual(enEffWithName, enLive['live.err.E_AGENT_UNAVAILABLE'])

  assert.equal(errText(tz, 'E_EFFORT_UNSUPPORTED'), zhLive['live.err.E_EFFORT_UNSUPPORTED'])
  assert.equal(errText(te, 'E_EFFORT_UNSUPPORTED'), enLive['live.err.E_EFFORT_UNSUPPORTED'])

  // Backward compatibility: older nodes sending E_VALIDATION + details.reason
  assert.equal(errText(tz, 'E_VALIDATION', { reason: 'E_MODEL_UNSUPPORTED' }), zhLive['live.err.E_MODEL_UNSUPPORTED'])
  assert.equal(errText(te, 'E_VALIDATION', { reason: 'E_MODEL_UNSUPPORTED' }), enLive['live.err.E_MODEL_UNSUPPORTED'])
  assert.equal(errText(tz, 'E_VALIDATION', { reason: 'E_EFFORT_UNSUPPORTED', effort: 'xhigh' }), tz('live.err.effortUnsupported.withEffort', { effort: 'xhigh' }))
  assert.equal(errText(te, 'E_VALIDATION', { reason: 'E_EFFORT_UNSUPPORTED', effort: 'xhigh' }), te('live.err.effortUnsupported.withEffort', { effort: 'xhigh' }))
})
