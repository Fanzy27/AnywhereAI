/**
 * Storage-location service used by the desktop IPC (`aa.storage.{get,validate,move,reveal}`): resolver + validator + mover
 * glued together with locations.json. Pure of Electron; the desktop main process only supplies paths. Own work.
 */
import { homedir } from 'node:os'
import { z } from 'zod'
import { LOCATION_KEYS, resolveLocations, type LocationKey, type ResolvedLocations } from './locations/resolve.ts'
import { validateLocation, type LocationCheck } from './locations/validate.ts'
import { readLocationsFile, writeLocationsFile, freeBytes } from './locations/store.ts'
import { moveData, treeSize, type MoveResult } from './locations/move.ts'
import { existsSync } from 'node:fs'

export const StorageKeySchema = z.enum(LOCATION_KEYS)
export const ValidateInputSchema = z.object({ key: StorageKeySchema, path: z.string().min(1).max(4096) })
export const MoveInputSchema = ValidateInputSchema

export interface StorageContext {
  userDataDir: string
  homeDir?: string
  /** Program (install) directory, rejected as a data location. */
  programDir?: string
  env?: Readonly<Record<string, string | undefined>>
  args?: Partial<Record<LocationKey, string | undefined>>
}

export interface StorageView { locations: ResolvedLocations; freeBytes: Record<LocationKey, number | null>; usedBytes: Partial<Record<LocationKey, number>>; locked: LocationKey[] }

export function createStorageService(ctx: StorageContext) {
  const homeDir = ctx.homeDir ?? homedir()
  const resolve = (): ResolvedLocations => resolveLocations({ homeDir, userDataDir: ctx.userDataDir, locations: readLocationsFile(ctx.userDataDir), env: ctx.env ?? process.env, args: ctx.args ?? {} })
  return {
    resolve,
    async get(): Promise<StorageView> {
      const locations = resolve()
      const free = {} as Record<LocationKey, number | null>
      const used: Partial<Record<LocationKey, number>> = {}
      for (const k of LOCATION_KEYS) {
        try { free[k] = freeBytes(locations[k].path) } catch { free[k] = null }
        if ((k === 'home' || k === 'vault') && existsSync(locations[k].path)) used[k] = await treeSize(locations[k].path).catch(() => 0)
      }
      // A location chosen by argument/env cannot be changed from the UI (precedence): the UI shows it as locked.
      return { locations, freeBytes: free, usedBytes: used, locked: LOCATION_KEYS.filter((k) => locations[k].source === 'arg' || locations[k].source === 'env') }
    },
    validate(input: unknown): LocationCheck {
      const p = ValidateInputSchema.safeParse(input)
      if (!p.success) return { ok: false, problem: 'relative', detail: 'invalid input' }
      const locations = resolve()
      const others = Object.fromEntries(LOCATION_KEYS.map((k) => [k, locations[k].path])) as Record<LocationKey, string>
      return validateLocation({ key: p.data.key, candidate: p.data.path, others, from: locations[p.data.key].path, homeDir, ...(ctx.programDir ? { program: ctx.programDir } : {}) })
    },
    /** Validate, check space, copy, then write locations.json. The caller must have stopped the node first. Old dir is kept. */
    async move(input: unknown, opts: { signal?: AbortSignal } = {}): Promise<MoveResult & { locations: ResolvedLocations }> {
      const p = MoveInputSchema.parse(input)
      if (p.key === 'shellData') throw new Error('the shell-data location cannot be moved from the UI')
      const before = resolve()
      if (before[p.key].source === 'arg' || before[p.key].source === 'env') throw new Error(`${p.key} is fixed by ${before[p.key].source} and cannot be moved`)
      const check = this.validate(input)
      if (!check.ok) throw Object.assign(new Error(`location rejected: ${check.problem ?? 'unknown'}`), { problem: check.problem, detail: check.detail })
      const free = freeBytes(p.path)
      const res = await moveData(before[p.key].path, p.path, { ...(opts.signal ? { signal: opts.signal } : {}), freeBytesFn: () => free })
      writeLocationsFile(ctx.userDataDir, { [p.key]: res.to, freeAtStart: free })
      return { ...res, locations: resolve() }
    },
  }
}
export type StorageService = ReturnType<typeof createStorageService>
