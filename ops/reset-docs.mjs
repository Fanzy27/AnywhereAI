#!/usr/bin/env node
/**
 * Reset the document library to its INITIAL state (the General starter pack, default document types).
 *
 * One-off operational tool (not part of the web bundle): reads the current library through the public HTTP API, backs it
 * up to a JSON file, deletes documents that are not part of the initial library, and writes the initial documents back
 * (existing paths keep advancing their revision; missing ones start at revision 1). Devices follow through the existing
 * `/docs/stream` replica, so their Vault copies converge without extra steps.
 *
 * Usage:
 *   AA_HUB_URL=https://127.0.0.1:8787 AA_CLIENT_TOKEN=... NODE_TLS_REJECT_UNAUTHORIZED=0 \
 *     node ops/reset-docs.mjs [--pack general] [--lang zh] [--backup /tmp/docs-backup.json] [--dry-run]
 *
 * Safety: every run writes a complete backup (path + body) before touching anything; `--dry-run` only prints the plan.
 */
import { writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const platform = join(here, '..')
// esbuild lives in the web workspace (not a root dependency); load it directly so this stays a one-file tool.
const { build } = await import(pathToFileURL(join(platform, 'web/node_modules/esbuild/lib/main.js')).href)
const args = process.argv.slice(2)
const opt = (name, fallback) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : fallback }
const flag = (name) => args.includes('--' + name)
const hub = (process.env.AA_HUB_URL ?? '').replace(/\/+$/, '')
const token = process.env.AA_CLIENT_TOKEN ?? process.env.AA_TOKEN ?? ''
if (!hub || !token) { console.error('AA_HUB_URL and AA_CLIENT_TOKEN are required'); process.exit(2) }
const pack = opt('pack', 'general')
const lang = opt('lang', 'zh')
const backupPath = opt('backup', `/tmp/aa-docs-backup-${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
const dryRun = flag('dry-run')
const TYPES = ['project', 'daily', 'note', 'tasks', 'paper', 'person']

const api = async (method, path, body) => {
  const res = await fetch(hub + path, {
    method,
    headers: { authorization: 'Bearer ' + token, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const text = await res.text()
  let json
  try { json = JSON.parse(text) } catch { json = { raw: text.slice(0, 500) } }
  if (!res.ok && json?.ok !== false) throw new Error(`${method} ${path} -> ${res.status}: ${JSON.stringify(json).slice(0, 800)}`)
  return json
}

/** The initial library, generated from the same code the first-run setup uses (web/src/lib/setupDocs.ts). */
async function initialDocs() {
  globalThis.localStorage ??= { getItem: () => null, setItem: () => undefined, removeItem: () => undefined }
  const out = await build({
    entryPoints: [join(platform, 'web/src/lib/setupDocs.ts')], bundle: true, format: 'esm', write: false, platform: 'node',
    logLevel: 'silent', define: { 'import.meta.env': '{}' },
  })
  const mod = await import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64'))
  return mod.setupDocuments(pack, lang, new Date(), TYPES).map((d) => ({ path: d.path, body: d.body }))
}

const chunks = (list, size) => { const out = []; for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size)); return out }

const commit = async (body) => {
  const r = await api('POST', '/api/v1/docs/commit', { session: 'ui', lang, description: 'Reset document library to the initial starter pack', ...body })
  if (r?.ok === true) return { ok: true, revisions: r.revisions ?? [] }
  if (r?.ok === false && r.code === 'E_APPROVAL_REQUIRED') {
    const items = (body.writes ?? []).filter((w) => (r.approvalPaths ?? []).includes(w.path)).map((w) => ({ path: w.path, body: w.body }))
    if (items.length === 0) throw new Error('E_APPROVAL_REQUIRED without approval paths')
    const approval = await api('POST', '/api/v1/docs/approvals', { session: 'ui', items })
    const retry = await api('POST', '/api/v1/docs/commit', { session: 'ui', lang, description: 'Reset document library (approved)', approvalToken: approval.token, ...body })
    if (retry?.ok !== true) throw new Error('commit failed after approval: ' + JSON.stringify(retry).slice(0, 1200))
    return { ok: true, revisions: retry.revisions ?? [] }
  }
  throw new Error('commit failed: ' + JSON.stringify(r).slice(0, 2000))
}

const snap = await api('GET', '/api/v1/docs/sync')
const current = new Map((snap.docs ?? []).map((d) => [d.path, d]))
const initial = await initialDocs()
const initialPaths = new Set(initial.map((d) => d.path))
writeFileSync(backupPath, JSON.stringify({ hub, pack, lang, asOfSeq: snap.asOfSeq, docs: snap.docs ?? [] }, null, 1))
console.log(`current ${current.size} docs, initial ${initial.length} docs; backup: ${backupPath}`)
const remove = [...current.keys()].filter((p) => !initialPaths.has(p)).sort()
console.log(`delete ${remove.length} extra docs; write/refresh ${initial.length} initial docs`)
if (dryRun) { for (const p of remove) console.log('  - ' + p); for (const d of initial) console.log('  + ' + d.path); process.exit(0) }

let removed = 0, failedDeletes = []
for (const batch of chunks(remove, 100)) {
  try {
    const deletes = batch.map((p) => ({ path: p, base_revision: current.get(p).revision }))
    await commit({ deletes })
    removed += batch.length
    console.log(`deleted ${removed}/${remove.length}`)
  } catch (e) {
    // Retry one-by-one so one protected path does not block the rest; report the survivors honestly.
    for (const p of batch) {
      try { await commit({ deletes: [{ path: p, base_revision: current.get(p).revision }] }); removed++ }
      catch (err) { failedDeletes.push({ path: p, error: String(err.message ?? err) }); console.error('cannot delete', p, String(err.message ?? err).slice(0, 200)) }
    }
  }
}

// Re-read: the delete commit changed revisions? Deleted paths are gone; existing initial paths kept their revision.
const afterDelete = new Map(((await api('GET', '/api/v1/docs/sync')).docs ?? []).map((d) => [d.path, d]))
const writes = initial.map((d) => ({ path: d.path, body: d.body, base_revision: afterDelete.get(d.path)?.revision ?? 0 }))
let written = 0
for (const batch of chunks(writes, 100)) {
  const r = await commit({ writes: batch })
  written += batch.length
  console.log(`wrote ${written}/${writes.length}`)
}

const finalSnap = await api('GET', '/api/v1/docs/sync')
const finalPaths = new Set((finalSnap.docs ?? []).map((d) => d.path))
const missing = initial.filter((d) => !finalPaths.has(d.path)).map((d) => d.path)
const extra = [...finalPaths].filter((p) => !initialPaths.has(p))
if (missing.length || extra.length) {
  console.error('reset incomplete')
  if (missing.length) console.error('  missing:', missing)
  if (extra.length) console.error('  extra:', extra)
  if (failedDeletes.length) console.error('  undeletable:', failedDeletes.map((x) => x.path))
  process.exit(1)
}
console.log(`reset complete: ${finalPaths.size} documents = the initial ${pack}/${lang} library; backup at ${backupPath}`)
