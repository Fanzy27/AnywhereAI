#!/usr/bin/env node
/**
 * Offline operator / research export tool for AnywhereAI backend analytics.
 * No UI entry is exposed; this connects directly to the core Postgres database, optionally runs
 * idempotent historical backfill, and exports either a full traceable bundle or an anonymized
 * research bundle ready for academic analysis / platform optimization.
 *
 * Usage:
 *   AA_DB_URL=postgres://... node ops/export-analytics.mjs [--out ./export.json] [--anonymize] [--strip-free-text] [--backfill] [--from 2026-11-01] [--to 2026-12-01] [--no-events] [--no-records]
 */
import { writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const platform = join(here, '..')

const args = process.argv.slice(2)
const opt = (name, fallback) => {
  const i = args.indexOf('--' + name)
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback
}
const flag = (name) => args.includes('--' + name)

if (flag('help') || flag('h')) {
  console.log([
    'Usage: AA_DB_URL=postgres://... node ops/export-analytics.mjs [options]',
    '',
    'Options:',
    '  --db <url>           Postgres URL (defaults to AA_DB_URL env)',
    '  --out <path>         Write JSON bundle to file (defaults to stdout)',
    '  --anonymize          Pseudonymize entity IDs with stable keyed HMAC for research sharing',
    '  --strip-free-text    Replace free-text notes/excerpts with length placeholders (implies --anonymize)',
    '  --backfill           Run idempotent historical backfill before exporting',
    '  --from <time>        Start bound (ISO date/time or epoch ms)',
    '  --to <time>          End bound (ISO date/time or epoch ms)',
    '  --no-events          Exclude raw analytics_events list',
    '  --no-records         Exclude per-record trace arrays (metrics & funnels only)',
  ].join('\n'))
  process.exit(0)
}

const dbUrl = opt('db', process.env.AA_DB_URL ?? '')
if (!dbUrl) {
  console.error('AA_DB_URL (or --db <postgres-url>) is required')
  process.exit(2)
}

const parseTime = (raw) => {
  if (!raw) return null
  if (/^\d+$/.test(raw)) return Number(raw)
  const ms = Date.parse(raw)
  if (!Number.isFinite(ms)) {
    console.error(`Invalid timestamp: ${raw}`)
    process.exit(2)
  }
  return ms
}

const fromAt = parseTime(opt('from', ''))
const toAt = parseTime(opt('to', ''))
const stripFreeText = flag('strip-free-text')
const anonymize = flag('anonymize') || stripFreeText
const doBackfill = flag('backfill')
const outPath = opt('out', '')
const includeEvents = !flag('no-events')
const includeRecords = !flag('no-records')

async function loadCore() {
  for (const candidate of [
    join(platform, 'server/core/dist/index.js'),
    join(platform, 'server/core/src/index.ts'),
  ]) {
    try {
      return await import(pathToFileURL(candidate).href)
    } catch { /* try next */ }
  }
  return await import('@anywhereai/core')
}

const core = await loadCore()
const noopLog = {
  level: 'silent',
  isLevelEnabled: () => false,
  trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {},
  child() { return noopLog },
}

const db = new core.Db(dbUrl, noopLog, 4)
try {
  await core.runMigrations(db)
  if (doBackfill) await core.backfillFromExistingData(db, noopLog)
  const bundle = await core.exportBundle(db, {
    fromAt,
    toAt,
    anonymize,
    stripFreeText,
    includeEvents,
    includeRecords,
  })
  const json = JSON.stringify(bundle, null, 2) + '\n'
  if (outPath) {
    const abs = resolve(outPath)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, json, { mode: 0o600 })
    console.error(`Exported analytics bundle (${bundle.mode}) -> ${abs}`)
  } else {
    process.stdout.write(json)
  }
} finally {
  await db.close()
}
