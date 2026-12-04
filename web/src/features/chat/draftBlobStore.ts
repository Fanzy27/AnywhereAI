/**
 * Durable draft attachment blob store (IndexedDB with in-memory fallback).
 * Keeps raw File/Blob bytes across page reloads until upload succeeds, attachment is removed, or message is sent.
 */
const DB_NAME = 'anywhereai-draft-blobs'
const DB_VERSION = 1
const STORE = 'blobs'

export interface DraftBlobRecord {
  id: string
  blob: Blob
  kind: 'image' | 'file' | 'paste'
  name: string
  mediaType?: string
  updatedAt: number
}

const DRAFT_MEMORY_LRU = 16
const memory = new Map<string, DraftBlobRecord>()
let dbPromise: Promise<IDBDatabase | null> | null = null

function setMemoryLru(id: string, rec: DraftBlobRecord): void {
  memory.delete(id)
  memory.set(id, rec)
  while (memory.size > DRAFT_MEMORY_LRU) {
    const oldest = memory.keys().next().value
    if (oldest === undefined) break
    memory.delete(oldest)
  }
}

/** Diagnostic/test hook exposing in-memory draft blob count. */
export function __draftBlobDebugStats(): { memoryEntries: number } {
  return { memoryEntries: memory.size }
}

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null)
  dbPromise ??= new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION)
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE)
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => resolve(null)
      req.onblocked = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
  return dbPromise
}

function txDone(tx: IDBTransaction): Promise<boolean> {
  return new Promise((resolve) => {
    tx.oncomplete = () => resolve(true)
    tx.onerror = () => resolve(false)
    tx.onabort = () => resolve(false)
  })
}

export async function saveDraftBlob(
  id: string,
  data: { blob: Blob; kind: 'image' | 'file' | 'paste'; name: string; mediaType?: string },
): Promise<void> {
  const rec: DraftBlobRecord = {
    id,
    blob: data.blob,
    kind: data.kind,
    name: data.name,
    ...(data.mediaType ? { mediaType: data.mediaType } : {}),
    updatedAt: Date.now(),
  }
  setMemoryLru(id, rec)
  const db = await openDb()
  if (!db) return
  try {
    const tx = db.transaction(STORE, 'readwrite')
    tx.objectStore(STORE).put(rec, id)
    const ok = await txDone(tx)
    // Durable IndexedDB holds the raw Blob bytes only if the tx actually completed; keep RAM fallback on quota/abort failure.
    if (ok && memory.get(id) === rec) memory.delete(id)
  } catch {
    /* best-effort persistence; rec remains in bounded memory LRU */
  }
}

export async function loadDraftBlob(id: string): Promise<DraftBlobRecord | undefined> {
  const mem = memory.get(id)
  if (mem) {
    setMemoryLru(id, mem)
    return mem
  }
  const db = await openDb()
  if (!db) return undefined
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE, 'readonly')
      const req = tx.objectStore(STORE).get(id)
      req.onsuccess = () => {
        const res = req.result as DraftBlobRecord | undefined
        resolve(res)
      }
      req.onerror = () => resolve(undefined)
    } catch {
      resolve(undefined)
    }
  })
}

export async function deleteDraftBlob(id: string): Promise<void> {
  memory.delete(id)
  const db = await openDb()
  if (!db) return
  try {
    const tx = db.transaction(STORE, 'readwrite')
    tx.objectStore(STORE).delete(id)
    await txDone(tx)
  } catch {
    /* best-effort cleanup */
  }
}

export async function __clearDraftBlobStore(): Promise<void> {
  memory.clear()
  const db = await openDb()
  if (!db) return
  try {
    const tx = db.transaction(STORE, 'readwrite')
    tx.objectStore(STORE).clear()
    await txDone(tx)
  } catch {
    /* best-effort cleanup */
  }
}
