/**
 * Location validator (data-locations.md §2): rejects disk root, nesting with other locations / the old location,
 * the program directory, non-empty directories that are not ours, and other software's homes (~/.dsh ~/.claude ~/.codex).
 * Modelled on DS-Bot app/src/move-data.mjs `moveProblem` (Apache-2.0), re-written in TypeScript. See NOTICE.
 */
import { existsSync, readdirSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { real, within, tildify } from './paths.ts'
import type { LocationKey } from './resolve.ts'

/** A directory carrying this file was created by us and may be reused/replaced even when non-empty. */
export const APP_MARKER = '.anywhereai-data'

export const DENIED_TILDE = ['~/.dsh', '~/.claude', '~/.codex'] as const

export type LocationProblem =
  | 'relative' | 'drive' | 'nested' | 'program' | 'denied' | 'notDirectory' | 'notEmpty' | 'unwritable'

export interface ValidateInput {
  /** Which location is being validated. */
  key: LocationKey
  /** Candidate absolute path. */
  candidate: string
  /** The other current locations; the candidate must not nest with any of them (except the one it replaces). */
  others: Partial<Record<LocationKey, string>>
  /** The location being replaced (move flow): nesting with it is rejected too, because a copy into itself never ends. */
  from?: string | undefined
  /** Install directory of the program (app bundle / exe folder). */
  program?: string | undefined
  homeDir: string
  /** Extra denied directories (absolute). */
  deniedExtra?: readonly string[]
}

export interface LocationCheck { ok: boolean; problem?: LocationProblem; detail?: string }

/** Denied directories as absolute paths for `homeDir`. */
export function deniedDirs(homeDir: string, extra: readonly string[] = []): string[] {
  return [...DENIED_TILDE.map((t) => join(homeDir, t.slice(2))), ...extra]
}

export function validateLocation(v: ValidateInput): LocationCheck {
  if (v.candidate.includes('\0')) return { ok: false, problem: 'relative', detail: 'NUL in path' }
  if (!isAbsolute(v.candidate)) return { ok: false, problem: 'relative' }
  const to = real(v.candidate)
  if (dirname(to) === to) return { ok: false, problem: 'drive' }
  for (const d of deniedDirs(v.homeDir, v.deniedExtra)) {
    const rd = real(d)
    // either direction: inside ~/.claude, or a parent (e.g. the home directory itself) that contains it
    if (within(to, rd) || within(rd, to)) return { ok: false, problem: 'denied', detail: tildify(d, v.homeDir) }
  }
  const peers = [...Object.entries(v.others).filter(([k]) => k !== v.key).map(([, p]) => p), v.from]
  for (const p of peers) {
    if (p === undefined || p === '') continue
    const rp = real(p)
    if (within(to, rp) || within(rp, to)) return { ok: false, problem: 'nested', detail: tildify(p, v.homeDir) }
  }
  if (v.program !== undefined && within(to, real(v.program))) return { ok: false, problem: 'program' }
  if (existsSync(to)) {
    let st
    try { st = statSync(to) } catch { return { ok: false, problem: 'unwritable' } }
    if (!st.isDirectory()) return { ok: false, problem: 'notDirectory' }
    let entries: string[]
    try { entries = readdirSync(to) } catch { return { ok: false, problem: 'unwritable' } }
    if (entries.length > 0 && !entries.includes(APP_MARKER)) return { ok: false, problem: 'notEmpty' }
  }
  return { ok: true }
}

/** Resolve a user-supplied path to absolute (against `cwd`) without touching the disk. */
export const absolute = (p: string, cwd: string): string => resolve(cwd, p)
