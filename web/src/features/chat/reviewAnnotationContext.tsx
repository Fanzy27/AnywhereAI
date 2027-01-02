/**
 * Session-scoped React Context connecting the Right Inspector viewers, Chat Composer,
 * and Transcript User Bubbles for `评论 C` / `+` review comments and `引用 ⌘L` quote chips.
 */
import { createContext, useContext } from 'react'
import type { MessageQuoteRef, MessageReviewComment } from '../../lib/api/protocol'
import type { InspectorJumpTarget } from './reviewComments'
import type { PdfAnnotationAnchor, PdfNormalizedRect } from './pdfAnnotationAnchors'
import type { SideAskTarget } from './sideAsk'

export interface AddReviewCommentInput {
  path: string
  fileName?: string
  lineStart?: number
  lineEnd?: number
  page?: number
  quote: string
  comment: string
  deviceId?: string
  /** Optional PDF normalized coordinates + document fingerprint for on-page highlight marks (invalidated on file update). */
  pdfAnchor?: {
    fileFingerprint: string
    rects: PdfNormalizedRect[]
  }
}

export interface AddQuoteRefInput {
  path: string
  fileName?: string
  lineStart?: number
  lineEnd?: number
  page?: number
  quote: string
  deviceId?: string
  sourceKind?: 'file' | 'agent_reply'
  messageId?: string
  turnSeq?: number
  /** Optional PDF normalized coordinates + document fingerprint for on-page quote marks (invalidated on file update). */
  pdfAnchor?: {
    fileFingerprint: string
    rects: PdfNormalizedRect[]
  }
}

export interface AgentReplyJumpTarget {
  messageId?: string
  seq?: number
  quote?: string
}

export interface ActiveJumpFlash {
  seq: number
  path: string
  line?: number
  page?: number
  quote?: string
  deviceId?: string
  /** Optional ID of the clicked comment/quote so PDF viewers can resolve valid normalized rects for exact scroll & flash. */
  anchorId?: string
}

export interface ReviewAnnotationContextValue {
  sessionId: string
  /** True for archived/read-only sessions where Composer is hidden and staging new annotations is disabled. */
  readOnly?: boolean
  stagedComments: readonly MessageReviewComment[]
  quoteRefs: readonly MessageQuoteRef[]
  /** Session-scoped PDF coordinate anchors keyed by comment/quote ID (auto-invalidated when PDF content fingerprint changes). */
  pdfAnchors: Readonly<Record<string, PdfAnnotationAnchor>>
  /** Latest known content fingerprint per PDF file key (`${deviceId ?? ''}\0${path}`). */
  pdfFingerprints: Readonly<Record<string, string>>
  /** Counter bumped when clicking a staged anchor in the right sidebar to open the Composer popover. */
  popoverOpenTick: number
  /** Latest jump target so Right Inspector viewers scroll & briefly flash the exact line/passage. */
  jumpFlash: ActiveJumpFlash | null
  addReviewComment: (input: AddReviewCommentInput) => void
  updateReviewComment: (id: string, nextComment: string) => void
  removeReviewComment: (id: string) => void
  addQuoteRef: (input: AddQuoteRefInput) => void
  removeQuoteRef: (id: string) => void
  reportPdfDocumentLoaded: (path: string, deviceId: string | undefined, fingerprint: string) => void
  jumpToAnnotation: (target: InspectorJumpTarget & { anchorId?: string }) => void
  /** Scroll & transiently highlight an Agent reply referenced by an agent-reply quote chip or side-ask excerpt. */
  jumpToAgentReply?: (target: AgentReplyJumpTarget) => void
  /** Open the read-only side-channel ask panel anchored to a selected excerpt from an Agent reply. */
  openSideAsk?: (target: SideAskTarget) => void
  /** Mark a jump-flash sequence as consumed so switching away and back never replays a stale flash. */
  consumeJumpFlash?: (seq: number) => void
  requestOpenStagedPopover: () => void
  openSentCommentsModal: (comments: readonly MessageReviewComment[]) => void
}

export const ReviewAnnotationContext = createContext<ReviewAnnotationContextValue | null>(null)

export function useReviewAnnotationContext(): ReviewAnnotationContextValue | null {
  return useContext(ReviewAnnotationContext)
}
