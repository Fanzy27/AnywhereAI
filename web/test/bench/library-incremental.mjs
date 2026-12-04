// Library cache start-up: full snapshot vs change-log catch-up from the persisted cursor.
// Real Core on embedded PG, production docSync bundled with esbuild, in-memory library store (Node has no IndexedDB).
// Run from web/: node test/bench/library-incremental.mjs [docCount] [bodyBytes]
import { build } from 'esbuild'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeEnv, stopShared, waitFor } from '../../../server/core/test/helpers.ts'

const here = dirname(fileURLToPath(import.meta.url))
const DOCS = Number(process.argv[2] ?? 400), BYTES = Number(process.argv[3] ?? 4000)
const storage = new Map()
globalThis.localStorage = { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v), removeItem: (k) => storage.delete(k) }
globalThis.window = Object.assign(new EventTarget(), { setTimeout, clearTimeout, setInterval, clearInterval })
const out = await build({ stdin: { contents: "export {docSync} from './src/features/live/docSync';export {setHub} from './src/lib/api/hub';export {memoryLibraryStore,setLibraryStoreForTest} from './src/features/live/libraryCache'", resolveDir: join(here, '../..'), sourcefile: 'library-incremental.ts' }, bundle: true, format: 'esm', write: false, platform: 'node', logLevel: 'silent' })
const { docSync, setHub, memoryLibraryStore, setLibraryStoreForTest } = await import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64'))

// Count library requests and bytes.
const realFetch = globalThis.fetch
let log = []
globalThis.fetch = async (input, init) => {
  const url = String(typeof input === 'string' ? input : input.url)
  const res = await realFetch(input, init)
  if (url.includes('/api/v1/docs/') && !url.includes('/api/v1/docs/stream')) {
    const buf = await res.clone().arrayBuffer().catch(() => new ArrayBuffer(0))
    log.push({ path: new URL(url).pathname, bytes: buf.byteLength })
  }
  return res
}
const summary = () => { const by = {}; for (const r of log) { by[r.path] ??= { n: 0, bytes: 0 }; by[r.path].n++; by[r.path].bytes += r.bytes } return by }

const root = await mkdtemp(join(tmpdir(), 'aa-web-libinc-')), env = await makeEnv({ AA_DATA_DIR: join(root, 'data') })
const body = (i, text) => `---\ntype: note\ncreated: 2026-11-22\n---\n# Doc ${i}\n\n${text}\n\n${'x'.repeat(BYTES)}\n`
const rows = []
let stop
try {
  const web = await env.pairDevice('web-libinc', 'client', 'write'); setHub({ url: env.base, token: web.token })
  const commit = async (writes) => { const r = await env.http('POST', '/api/v1/docs/commit', { token: web.token, body: { session: 'ui', lang: 'en', writes } }); assert.equal(r.body.ok, true, JSON.stringify(r.body)); return r.body }
  for (let i = 0; i < DOCS; i += 50) await commit(Array.from({ length: Math.min(50, DOCS - i) }, (_, k) => ({ path: `notes/n${i + k}`, body: body(i + k, 'v1'), base_revision: 0 })))
  const mem = memoryLibraryStore(); setLibraryStoreForTest(mem)
  const local = new Map()
  docSync.attach({ putLocal: (p, b) => b === undefined ? local.delete(p) : local.set(p, b), bodyOf: (p) => local.get(p), paths: () => [...local.keys()], lang: () => 'en', toast: () => {}, t: (k) => k, setFolders: () => {}, setRedirects: () => {} })
  const persisted = () => [...mem.libs.values()][0]

  // 1) No cache: full snapshot, then the cache is written with its cursor.
  log = []; let t0 = performance.now()
  stop = docSync.startLibrary(); await waitFor(() => docSync.state.hydrated && local.size === DOCS, 20_000)
  const cold = { ms: performance.now() - t0, ...summary() }
  stop(); docSync.reset(); await waitFor(() => persisted()?.meta?.asOfSeq > 0 && persisted().docs.size === DOCS, 10_000)
  rows.push({ case: 'no cache → snapshot', ms: cold.ms.toFixed(0), sync: cold['/api/v1/docs/sync']?.n ?? 0, changes: cold['/api/v1/docs/changes']?.n ?? 0, kb: ((cold['/api/v1/docs/sync']?.bytes ?? 0) / 1024).toFixed(0) })

  // 2) Cache + 3 remote edits while closed: change log only, no snapshot.
  await commit([1, 2, 3].map((i) => ({ path: `notes/n${i}`, body: body(i, 'v2'), base_revision: 1 })))
  local.clear(); log = []; t0 = performance.now()
  stop = docSync.startLibrary(); await waitFor(() => docSync.state.hydrated && local.get('notes/n3') === body(3, 'v2'), 20_000)
  const warm = { ms: performance.now() - t0, ...summary() }
  assert.equal(warm['/api/v1/docs/sync'], undefined, 'warm start must not download the snapshot')
  assert.equal(local.size, DOCS); assert.equal(local.get('notes/n0'), body(0, 'v1'))
  rows.push({ case: 'cache + 3 remote edits → change log', ms: warm.ms.toFixed(0), sync: 0, changes: warm['/api/v1/docs/changes']?.n ?? 0, kb: ((warm['/api/v1/docs/changes']?.bytes ?? 0) / 1024).toFixed(1) })

  // 3) Live change while open advances the persisted cursor; next start fetches nothing new.
  await commit([{ path: 'notes/n4', body: body(4, 'v2'), base_revision: 1 }]); await waitFor(() => local.get('notes/n4') === body(4, 'v2'))
  stop(); docSync.reset(); await waitFor(() => persisted().meta.asOfSeq >= 404 || persisted().docs.get('notes/n4')?.body === body(4, 'v2')); const seqAfterLive = persisted().meta.asOfSeq
  local.clear(); log = []
  stop = docSync.startLibrary(); await waitFor(() => docSync.state.hydrated && local.size === DOCS, 20_000)
  const s3 = summary()
  assert.equal(s3['/api/v1/docs/sync'], undefined); assert.equal(local.get('notes/n4'), body(4, 'v2'))
  rows.push({ case: 'cursor advanced by live stream → nothing to fetch', ms: '-', sync: 0, changes: s3['/api/v1/docs/changes']?.n ?? 0, kb: ((s3['/api/v1/docs/changes']?.bytes ?? 0) / 1024).toFixed(1), cursor: seqAfterLive })

  // 4) A delete while closed → snapshot fallback (redirects may have changed); the deleted doc disappears.
  stop(); docSync.reset()
  const del = await env.http('POST', '/api/v1/docs/commit', { token: web.token, body: { session: 'ui', lang: 'en', deletes: [{ path: 'notes/n5', base_revision: 1 }] } }); assert.equal(del.body.ok, true, JSON.stringify(del.body))
  local.clear(); log = []
  stop = docSync.startLibrary(); await waitFor(() => docSync.state.hydrated && local.size === DOCS - 1 && !local.has('notes/n5'), 20_000)
  const s4 = summary()
  assert.equal(s4['/api/v1/docs/sync']?.n, 1)
  rows.push({ case: 'cache + remote delete → change log, then snapshot', ms: '-', sync: s4['/api/v1/docs/sync']?.n ?? 0, changes: s4['/api/v1/docs/changes']?.n ?? 0, kb: ((s4['/api/v1/docs/sync']?.bytes ?? 0) / 1024).toFixed(0) })
  stop(); docSync.reset(); await waitFor(() => persisted().docs.size === DOCS - 1 && !persisted().docs.has('notes/n5'))
  rows.push({ case: 'persisted rows after delete', ms: '-', sync: '-', changes: '-', kb: '-', cursor: persisted().meta.asOfSeq, docs: persisted().docs.size })
  stop = undefined
  console.table(rows)
  console.log(`PASS (${DOCS} docs × ~${BYTES} B)`)
} finally {
  stop?.(); docSync.reset(); setLibraryStoreForTest(null); globalThis.fetch = realFetch
  await env.close?.(); await stopShared?.(); await rm(root, { recursive: true, force: true })
}
