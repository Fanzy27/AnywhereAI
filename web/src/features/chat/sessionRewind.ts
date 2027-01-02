/**
 * Pure helpers for in-place "edit last sent user message & rewind" eligibility and draft restoration.
 * Keeps UI state transitions deterministic and directly unit-testable.
 */
import type { TNode, UserAttachment } from '../../lib/agentEvents'
import type { Draft } from './useChatRuns'
import { normalizeQuoteRefs, normalizeReviewComments } from './reviewComments'

/**
 * Resolve the last user-visible message eligible for in-place rewind & edit:
 * must be the very last `k === 'user'` node AND sent by the human (`from === 'you'`, not `chief`/`project_bot`,
 * and not `automation`/`notification` origin).
 */
export function findLastEditableUserNode(nodes: readonly TNode[]): Extract<TNode, { k: 'user' }> | null {
  for (let i = nodes.length - 1; i >= 0; i--) {
    const n = nodes[i]
    if (!n) continue
    // An automated/hub wake turn after the last human message disqualifies editing the earlier human message.
    if (n.k === 'hub') return null
    if (n.k !== 'user') continue
    if (n.from !== 'you') return null
    if (n.originKind === 'automation' || n.originKind === 'notification') return null
    const hasContent = n.text.trim() !== ''
      || Boolean(n.attachments?.length)
      || Boolean(n.reviewComments?.length)
      || Boolean(n.quoteRefs?.length)
    if (!hasContent) return null
    return n
  }
  return null
}

export interface SessionRewindEligibilityInput {
  liveOn: boolean
  isArchived: boolean
  awaitingChiefModel: boolean
  online: boolean
  agentDeviceOffline: boolean
  showOfflineDock: boolean
  isBotAgent: boolean
  worker?: boolean
  executorKind?: 'dsh-builtin' | 'local-cli' | 'acp' | 'external-mcp' | 'custom' | null
}

/**
 * True when the current conversation may safely offer in-place rewind & edit on its latest human message.
 * Honestly excludes built-in permanent DSH Bot sessions (`dsh-builtin`) and `external-mcp` webhook bots
 * whose backend sessions cannot be truncated in place, while enabling all ordinary CLI/ACP/DSH sessions
 * as well as `local-cli` / `acp` Bot sessions.
 */
export function canSessionRewindInPlace(input: SessionRewindEligibilityInput): boolean {
  if (input.isArchived || input.worker === true) return false
  if (!input.liveOn) return true
  if (input.awaitingChiefModel || !input.online || input.agentDeviceOffline || input.showOfflineDock) return false
  if (input.executorKind === 'external-mcp') return false
  if (input.executorKind === 'dsh-builtin') return false
  if (!input.executorKind && input.isBotAgent) return false
  return true
}

/** Snapshot a draft before entering rewind-edit mode so Cancel restores it losslessly. */
export function snapshotDraftForStash(draft: Draft): Draft {
  const reviewComments = normalizeReviewComments(draft.reviewComments)
  const quoteRefs = normalizeQuoteRefs(draft.quoteRefs)
  return {
    text: draft.text,
    attachments: draft.attachments.map((a) => ({ ...a })),
    ...(draft.references?.length ? { references: draft.references.map((r) => ({ ...r })) } : {}),
    ...(reviewComments.length ? { reviewComments: reviewComments.map((c) => ({ ...c })) } : {}),
    ...(quoteRefs.length ? { quoteRefs: quoteRefs.map((q) => ({ ...q })) } : {}),
  }
}

/**
 * Build the Composer draft pre-populated from the target user message.
 * In live mode, only attachments backed by a pinned Hub `ref` can be re-sent without re-uploading;
 * any non-reusable attachment is counted in `omittedAttachmentCount` so the UI can inform the user honestly.
 */
export function prepareRewindDraftFromMessage(
  node: Extract<TNode, { k: 'user' }>,
  opts: { liveOn: boolean },
): { draft: Draft; omittedAttachmentCount: number } {
  const rawAtts = node.attachments ?? []
  const attachments: UserAttachment[] = []
  let omittedAttachmentCount = 0
  for (const att of rawAtts) {
    if (opts.liveOn) {
      if (att.ref) {
        attachments.push({
          ...att,
          status: 'ready',
          progress: undefined,
          error: undefined,
        })
      } else {
        omittedAttachmentCount += 1
      }
    } else {
      attachments.push({ ...att, status: 'ready', progress: undefined, error: undefined })
    }
  }
  const reviewComments = normalizeReviewComments(node.reviewComments)
  const quoteRefs = normalizeQuoteRefs(node.quoteRefs)
  return {
    draft: {
      text: node.text,
      attachments,
      ...(reviewComments.length ? { reviewComments: reviewComments.map((c) => ({ ...c })) } : {}),
      ...(quoteRefs.length ? { quoteRefs: quoteRefs.map((q) => ({ ...q })) } : {}),
    },
    omittedAttachmentCount,
  }
}
