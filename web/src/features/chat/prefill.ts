// A tiny hand-off for "open the chat with this text already typed in the composer" (Settings → Home → Ask the agent …).
// The chat page may not be mounted yet (pages are lazy / kept alive), so the text waits here until the page takes it.
const pending = new Map<string, string>()
const EVT = 'anywhereai:prefill-draft'

/** The chief's standing session (data/mock.ts). */
export const CHIEF_SESSION = 'se_chief'

/** Queue `text` as the draft of `sessionId` and tell a mounted chat page. Navigation is the caller's job: `go('chat', sessionId)`. */
export function prefillDraft(sessionId: string, text: string) {
  pending.set(sessionId, text)
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(EVT))
}
export function takePrefills(): [string, string][] { const all = [...pending]; pending.clear(); return all }
export const onPrefill = (fn: () => void) => { window.addEventListener(EVT, fn); return () => window.removeEventListener(EVT, fn) }
