// Registry of the shipped starter packs. READ-ONLY: never mutate these objects; user state lives in the document store.
import type { PackDef, PackId } from './types.ts'
import { general } from './general.ts'
import { researcher } from './researcher.ts'
import { developer } from './developer.ts'
import { student } from './student.ts'

export type { PackDef, PackId, PackNode, L10n } from './types.ts'
export { md, F3 } from './types.ts'
export { memorySeed, journalSeed, projectSeed, lifeSeed, LIFE_NAV_ENTRY } from './shared.ts'
export { general, researcher, developer, student }
export const DEFAULT_PACK: PackId = 'general'
export const PACKS: readonly PackDef[] = Object.freeze([general, researcher, developer, student])
export const PACK_IDS: readonly PackId[] = PACKS.map((p) => p.id)
export const packById = (id: string): PackDef | undefined => PACKS.find((p) => p.id === id)
