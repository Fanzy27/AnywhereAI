// Registry of the shipped starter packs. READ-ONLY: never mutate these objects; user state lives in the document store.
import type { PackDef, PackId } from './types'
import { general } from './general'
import { researcher } from './researcher'
import { developer } from './developer'
import { student } from './student'

export type { PackDef, PackId, PackNode, L10n } from './types'
export const DEFAULT_PACK: PackId = 'general'
export const PACKS: readonly PackDef[] = Object.freeze([general, researcher, developer, student])
export const PACK_IDS: readonly PackId[] = PACKS.map((p) => p.id)
export const packById = (id: string): PackDef | undefined => PACKS.find((p) => p.id === id)
