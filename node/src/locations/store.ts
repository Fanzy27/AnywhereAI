/** locations.json read / atomic write + free-space check (data-locations §3). Own work. */
import { join } from 'node:path'
import { statfsSync, existsSync } from 'node:fs'
import { dirname } from 'node:path'
import { LocationsFileSchema, type LocationsFile } from './resolve.ts'
import { readJsonFile, writeFileAtomic } from '../fsutil.ts'

export const LOCATIONS_FILE = 'locations.json'

/** Read `<userData>/locations.json`; a missing or malformed file is `undefined` (never throws, never guesses). */
export function readLocationsFile(userDataDir: string): LocationsFile | undefined {
  const raw = readJsonFile(join(userDataDir, LOCATIONS_FILE))
  const parsed = LocationsFileSchema.safeParse(raw)
  return parsed.success ? parsed.data : undefined
}

/** Atomic write (temp file + fsync + rename). Unknown keys of the existing file survive. */
export function writeLocationsFile(userDataDir: string, patch: Partial<Omit<LocationsFile, 'version'>>): LocationsFile {
  const prev = readLocationsFile(userDataDir) ?? { version: 1 as const }
  const next = LocationsFileSchema.parse({ ...prev, ...patch, version: 1 })
  writeFileAtomic(join(userDataDir, LOCATIONS_FILE), `${JSON.stringify(next, null, 2)}\n`, 0o644)
  return next
}

/** Free bytes on the volume that holds `path` (walks up to the nearest existing ancestor). */
export function freeBytes(path: string): number {
  let at = path
  while (!existsSync(at)) {
    const up = dirname(at)
    if (up === at) break
    at = up
  }
  const s = statfsSync(at)
  return Number(s.bavail) * Number(s.bsize)
}
