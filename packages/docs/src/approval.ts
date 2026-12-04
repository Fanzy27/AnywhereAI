// Which document changes need the user's confirmation (spec platform/docs/custom-modules.md §8). Pure; no React.
//   - `system/nav`  : every change (mount / rename / reorder). `system/` is read-only for agents; a human edit goes through the existing system-zone confirm.
//   - `system/home` : every change (layout).
//   - `<dir>/_module.md`: only a validating one (field marked `!`, `values:` / `min:` / `max:` or a `## rules` section). Heuristic until lib/moduleDef.ts exists (P3).
// Everything else (ordinary documents, new directories) never asks, to avoid confirmation fatigue.
import { NAV_PATH } from './navDoc.ts'
import { WORKBENCH_PATH, WORKBENCH_MOBILE_PATH } from './workbenchDoc.ts'

export type ApprovalKind = 'nav' | 'home' | 'module'
export interface ApprovalResult { needed: boolean; kind?: ApprovalKind }
const norm = (s: string | undefined) => (s ?? '').replace(/\r\n?/g, '\n').replace(/\s+$/, '')

const enforcesFields = (md: string) => {
  const text = md.replace(/\r\n?/g, '\n')
  return /^##\s+rules\s*$/im.test(text)
    || /^\s*[-*]\s.*(?:!\s*(?:[{:]|$)|\b(?:values|min|max)\s*:|\{[^}]*\b(?:unique|int)\b)/m.test(text)
}

/** `change.before` = the current text (undefined = the document does not exist yet), `change.after` = the proposed text. An unchanged text never needs approval. */
export function needsApproval(docPath: string, change: { before?: string; after: string }): ApprovalResult {
  if (norm(change.before) === norm(change.after)) return { needed: false }
  const lower = docPath.toLowerCase()
  if (lower === NAV_PATH) return { needed: true, kind: 'nav' }
  if (lower === WORKBENCH_PATH || lower === WORKBENCH_MOBILE_PATH) return { needed: true, kind: 'home' }
  if (/(^|\/)_module\.md$/i.test(docPath) && (enforcesFields(change.after) || enforcesFields(change.before ?? ''))) return { needed: true, kind: 'module' }
  return { needed: false }
}
