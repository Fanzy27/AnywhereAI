/**
 * Persistent accepted-library cache for live mode. Own work.
 *
 * One IndexedDB record per document plus one meta record per library (hub + credential), so a change rewrites only the
 * documents it touched instead of re-serialising the whole library into localStorage (the old cache was one JSON blob up
 * to 4 MB, parsed synchronously before the first frame). The meta record stores the change-log cursor (`asOfSeq`) the
 * cached bodies correspond to, which lets the next start ask the hub only for changes after it.
 *
 * Where IndexedDB is missing (Node tests, some private modes) every call resolves to "no cache" and the caller falls back
 * to the full snapshot. Tests can swap the backend with `setLibraryStoreForTest`.
 */

export interface CachedDoc { body: string; revision: number }
export interface LibraryMeta {
  v: 2
  /** Change-log seq the cached bodies are complete up to. */
  asOfSeq: number
  folders: string[]
  redirects: Record<string, string>
  /** asOfSeq of the snapshot the cached redirects came from. */
  redirectsAt: number
  /** Highest seq of an applied delete/revert change; moves record redirects that only a snapshot returns. */
  structSeq: number
}
export interface LoadedLibrary { meta: LibraryMeta | null; docs: Map<string, CachedDoc> }
export interface LibraryWrite {
  /** Drop every cached doc of this library first (full snapshot applied). */
  replaceAll: boolean
  docs: Array<[string, CachedDoc | null]>
  meta: LibraryMeta | null
}
export interface LibraryStore {
  load(lib: string): Promise<LoadedLibrary | null>
  write(lib: string, w: LibraryWrite): Promise<boolean>
  drop(lib: string): Promise<void>
}

const DB_NAME = 'aa-doc-library'
const DB_VERSION = 1
const DOCS = 'docs'
const META = 'meta'
interface DocRow { lib: string; path: string; body: string; revision: number }
interface MetaRow extends LibraryMeta { lib: string }

let dbPromise: Promise<IDBDatabase | null> | null = null
function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined' || indexedDB === null) return Promise.resolve(null)
  dbPromise ??= new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION)
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains(DOCS)) db.createObjectStore(DOCS, { keyPath: ['lib', 'path'] })
        if (!db.objectStoreNames.contains(META)) db.createObjectStore(META, { keyPath: 'lib' })
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => resolve(null)
      req.onblocked = () => resolve(null)
    } catch { resolve(null) }
  })
  return dbPromise
}
const done = (tx: IDBTransaction): Promise<boolean> => new Promise((resolve) => {
  tx.oncomplete = () => resolve(true)
  tx.onerror = () => resolve(false)
  tx.onabort = () => resolve(false)
})
const range = (lib: string): IDBKeyRange => IDBKeyRange.bound([lib, ''], [lib, '￿'])

function validMeta(m: unknown): m is MetaRow {
  if (!m || typeof m !== 'object') return false
  const r = m as Partial<MetaRow>
  return r.v === 2 && Number.isSafeInteger(r.asOfSeq) && (r.asOfSeq ?? -1) >= 0 && Array.isArray(r.folders)
    && !!r.redirects && typeof r.redirects === 'object' && Number.isSafeInteger(r.redirectsAt) && Number.isSafeInteger(r.structSeq)
}

const idbStore: LibraryStore = {
  async load(lib) {
    const db = await openDb(); if (!db) return null
    return new Promise((resolve) => {
      try {
        const tx = db.transaction([DOCS, META], 'readonly')
        const docsReq = tx.objectStore(DOCS).getAll(range(lib))
        const metaReq = tx.objectStore(META).get(lib)
        tx.oncomplete = () => {
          const docs = new Map<string, CachedDoc>()
          for (const row of (docsReq.result ?? []) as DocRow[]) {
            if (row && typeof row.path === 'string' && typeof row.body === 'string' && Number.isSafeInteger(row.revision)) docs.set(row.path, { body: row.body, revision: row.revision })
          }
          const m: unknown = metaReq.result
          let meta: LibraryMeta | null = null
          if (validMeta(m)) { const { lib: _lib, ...rest } = m; void _lib; meta = rest }
          resolve({ meta, docs })
        }
        tx.onerror = () => resolve(null)
        tx.onabort = () => resolve(null)
      } catch { resolve(null) }
    })
  },
  async write(lib, w) {
    const db = await openDb(); if (!db) return false
    try {
      const tx = db.transaction([DOCS, META], 'readwrite')
      const docs = tx.objectStore(DOCS), meta = tx.objectStore(META)
      if (w.replaceAll) docs.delete(range(lib))
      for (const [path, d] of w.docs) {
        if (d === null) docs.delete([lib, path])
        else docs.put({ lib, path, body: d.body, revision: d.revision } satisfies DocRow)
      }
      // Same transaction as the docs it describes: the cursor never runs ahead of the bodies on disk.
      if (w.meta) meta.put({ lib, ...w.meta } satisfies MetaRow)
      else meta.delete(lib)
      return await done(tx)
    } catch { return false }
  },
  async drop(lib) {
    const db = await openDb(); if (!db) return
    try {
      const tx = db.transaction([DOCS, META], 'readwrite')
      tx.objectStore(DOCS).delete(range(lib))
      tx.objectStore(META).delete(lib)
      await done(tx)
    } catch { /* unavailable */ }
  },
}

let store: LibraryStore = idbStore
export const libraryStore = (): LibraryStore => store
/** Swap the persistence backend (tests). Pass null to restore IndexedDB. */
export function setLibraryStoreForTest(s: LibraryStore | null): void { store = s ?? idbStore }

/** In-memory backend with the same semantics, for tests and harnesses. */
export function memoryLibraryStore(): LibraryStore & { libs: Map<string, { meta: LibraryMeta | null; docs: Map<string, CachedDoc> }> } {
  const libs = new Map<string, { meta: LibraryMeta | null; docs: Map<string, CachedDoc> }>()
  return {
    libs,
    async load(lib) { const l = libs.get(lib); return l ? { meta: l.meta ? { ...l.meta } : null, docs: new Map(l.docs) } : { meta: null, docs: new Map() } },
    async write(lib, w) {
      const l = libs.get(lib) ?? { meta: null, docs: new Map<string, CachedDoc>() }
      if (w.replaceAll) l.docs.clear()
      for (const [path, d] of w.docs) { if (d === null) l.docs.delete(path); else l.docs.set(path, { ...d }) }
      l.meta = w.meta ? { ...w.meta } : null
      libs.set(lib, l)
      return true
    },
    async drop(lib) { libs.delete(lib) },
  }
}
