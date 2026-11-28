// Starter packs: declarative data (no behaviour). A pack = a home layout + document-system config + a starter directory skeleton.
// The pristine copy lives in @anywhereai/docs, is READ-ONLY and is the source of truth for "reset to pack defaults".
// Spec and how to add a pack: docs/starter-packs.md.
import type { Lang } from '../types.ts'

export type PackId = 'general' | 'researcher' | 'developer' | 'student'
export type L10n = Record<Lang, string>

/** One directory or document of the starter skeleton. Folders: `type: 'folder'`. */
export interface PackNode { path: string; type: string; title: L10n; zone?: 'open' | 'personal' | 'system' }

export interface PackDef {
  id: PackId
  name: L10n
  /** one line shown in the picker */
  description: L10n
  /** who it is for, two lines max */
  persona: L10n
  /** the `system/home` document */
  home: L10n
  /** optional variants of the resident guides (`AGENTS.md`, `system/AGENTS.md`, `calendar/AGENTS.md`); absent = the shared guide of guideSeeds.ts */
  guides?: Partial<Record<string, L10n>>
  /** starter skeleton: folders + documents (every document with a body in `docs`) */
  tree: PackNode[]
  /** starter documents by path, including `AGENTS.md` of the pack's own directories */
  docs: Record<string, L10n>
  /** placeholder for the navigation config document, only if the app has one (`system/nav`) */
  nav?: L10n
}

/** join lines into one document; the pack files use it so the Markdown stays readable */
export const md = (...lines: string[]) => lines.join('\n')
export const F3 = '```'
