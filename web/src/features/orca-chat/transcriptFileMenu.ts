import { createContext, type MouseEvent as ReactMouseEvent } from 'react'
import type { FileOpenRequest } from '../inspector/model'

export type TranscriptFileContextMenuHandler = (
  target: FileOpenRequest,
  ev: ReactMouseEvent<HTMLElement>,
) => void

/**
 * Stable ref-backed context menu handler provided by `OrcaTranscript` so deeply nested
 * memoized rows (`AssistantMsg`, `ToolRow`, `ToolDetails`, `TurnDiffRollup`, inline acceptance chips)
 * can open the unified artifact context menu without breaking `React.memo`.
 */
export const TranscriptFileMenuContext = createContext<TranscriptFileContextMenuHandler | undefined>(undefined)
