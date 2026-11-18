// Starter packs: declarative data (no behaviour). A pack = a home layout + document-system config + a starter directory skeleton.
// The pristine copy lives in the app bundle, is READ-ONLY and is the source of truth for "reset to pack defaults" (lib/presets.ts).
// Spec and how to add a pack: platform/docs/starter-packs.md.
import type { Lang } from '../data/types'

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
  /** optional variants of the three resident guides (`AGENTS.md`, `system/AGENTS.md`, `calendar/AGENTS.md`); absent = the shared guide of pages/docs/guides.ts */
  guides?: Partial<Record<string, L10n>>
  /** starter skeleton: folders + documents (every document with a body in `docs`) */
  tree: PackNode[]
  /** starter documents by path, including `AGENTS.md` of the pack's own directories */
  docs: Record<string, L10n>
  /** placeholder for the navigation config document, only if the app has one (`system/nav`); no pack sets it today */
  nav?: L10n
}

/** join lines into one document; the pack files use it so the Markdown stays readable */
export const md = (...lines: string[]) => lines.join('\n')
export const F3 = '```'
