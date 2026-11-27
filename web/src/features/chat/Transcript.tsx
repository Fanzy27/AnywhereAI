/**
 * Transcript facade — delegates to the modular Orca-architecture renderer (`features/orca-chat/`) while preserving
 * every exported symbol (`Transcript`, `Rich`, `lineDiff`) for existing pages, phone chat, and browser QA fixtures.
 */
export { OrcaTranscript as Transcript, Rich, lineDiff } from '../orca-chat'
export type { OrcaTranscriptProps as TranscriptProps } from '../orca-chat'
