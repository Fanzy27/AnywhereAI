/**
 * Data-location resolver (data-locations.md §2). Pure: all inputs are passed in, nothing is read from the process.
 * Precedence per location: arguments > environment (AA_HOME / AA_VAULT / AA_WORKSPACE / AA_SHELL_DATA) > locations.json > defaults.
 * Own work.
 */
import { join } from 'node:path'
import { z } from 'zod'
import { expandTilde } from './paths.ts'

export const LOCATION_KEYS = ['home', 'vault', 'workspace', 'shellData'] as const
export type LocationKey = (typeof LOCATION_KEYS)[number]
export type LocationSource = 'arg' | 'env' | 'locations' | 'default'

export const ENV_NAMES: Readonly<Record<LocationKey, string>> = {
  home: 'AA_HOME', vault: 'AA_VAULT', workspace: 'AA_WORKSPACE', shellData: 'AA_SHELL_DATA',
}

/** locations.json (written by first run / the move flow). Unknown keys are kept on rewrite by the caller, ignored here. */
export const LocationsFileSchema = z.looseObject({
  version: z.literal(1).default(1),
  home: z.string().min(1).max(4096).optional(),
  vault: z.string().min(1).max(4096).optional(),
  workspace: z.string().min(1).max(4096).optional(),
  /** Free bytes on the data volume when the location was chosen (data-locations §3.2). */
  freeAtStart: z.number().int().min(0).optional(),
})
export type LocationsFile = z.infer<typeof LocationsFileSchema>

export interface ResolveInput {
  /** Command-line overrides (`--data-dir`, `--vault-dir`, `--workspace-dir`, `--shell-data`). */
  args?: Partial<Record<LocationKey, string | undefined>>
  env?: Readonly<Record<string, string | undefined>>
  /** Parsed locations.json, if any. */
  locations?: LocationsFile | undefined
  /** User home directory (for defaults and `~` expansion). */
  homeDir: string
  /** Application-state directory (Electron `userData`), the default of `shellData`. */
  userDataDir: string
}

export interface ResolvedLocation { path: string; source: LocationSource }
export type ResolvedLocations = Record<LocationKey, ResolvedLocation>

/** Default locations (data-locations §1). Vault is user-visible, data is hidden. */
export function defaultLocations(homeDir: string, userDataDir: string): Record<LocationKey, string> {
  return {
    home: join(homeDir, '.anywhereai'),
    vault: join(homeDir, 'AnywhereAI', 'Vault'),
    workspace: join(homeDir, 'AnywhereAI Workspace'),
    shellData: userDataDir,
  }
}

const nonEmpty = (v: string | undefined): string | undefined => (v !== undefined && v.trim() !== '' ? v : undefined)

export function resolveLocations(input: ResolveInput): ResolvedLocations {
  const defaults = defaultLocations(input.homeDir, input.userDataDir)
  const out = {} as ResolvedLocations
  for (const key of LOCATION_KEYS) {
    const fromArg = nonEmpty(input.args?.[key])
    const fromEnv = nonEmpty(input.env?.[ENV_NAMES[key]])
    // shellData is never stored in locations.json: it IS where locations.json lives.
    const fromFile = key === 'shellData' ? undefined : nonEmpty(input.locations?.[key])
    if (fromArg !== undefined) out[key] = { path: expandTilde(fromArg, input.homeDir), source: 'arg' }
    else if (fromEnv !== undefined) out[key] = { path: expandTilde(fromEnv, input.homeDir), source: 'env' }
    else if (fromFile !== undefined) out[key] = { path: expandTilde(fromFile, input.homeDir), source: 'locations' }
    else out[key] = { path: defaults[key], source: 'default' }
  }
  return out
}
