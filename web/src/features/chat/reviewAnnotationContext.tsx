/**
 * Session-scoped React Context connecting the Right Inspector viewers, Chat Composer,
 * and Transcript User Bubbles for `评论 C` / `+` review comments and `引用 ⌘L` quote chips.
 */
import { createContext, useContext } from 'react'
import type { MessageQuoteRef, MessageReviewComment } from '../../lib/api/protocol'
import type { InspectorJumpTarget } from './reviewComments'

export interface AddReviewCommentInput {
  path: string
  fileName?: string
  lineStart?: number
  lineEnd?: number
  page?: number
  quote: string
  comment: string
  deviceId?: string
}

export interface AddQuoteRefInput {
  path: string
  fileName?: string
  lineStart?: number
  lineEnd?: number
  page?: number
  quote: string
  deviceId?: string
}

export interface ActiveJumpFlash {
  seq: number
  path: string
  line?: number
  page?: number
  quote?: string
  deviceId?: string
}

export interface SentCommentBatch {
  turnId: string
  comments: readonly MessageReviewComment[]
}

export interface ReviewAnnotationContextValue {
  sessionId: string
  /** True for archived/read-only sessions where Composer is hidden and staging new annotations is disabled. */
  readOnly?: boolean
  stagedComments: readonly MessageReviewComment[]
  quoteRefs: readonly MessageQuoteRef[]
  /** Already-sent review comment batches from the current session transcript (for subtle dashed anchors). */
  sentBatches: readonly SentCommentBatch[]
  /** Counter bumped when clicking a staged anchor in the right sidebar to open the Composer popover. */
  popoverOpenTick: number
  /** Latest jump target so Right Inspector viewers scroll & flash the exact line/passage. */
  jumpFlash: ActiveJumpFlash | null
  addReviewComment: (input: AddReviewCommentInput) => void
  updateReviewComment: (id: string, nextComment: string) => void
  removeReviewComment: (id: string) => void
  addQuoteRef: (input: AddQuoteRefInput) => void
  removeQuoteRef: (id: string) => void
  jumpToAnnotation: (target: InspectorJumpTarget) => void
  requestOpenStagedPopover: () => void
  openSentCommentsModal: (comments: readonly MessageReviewComment[]) => void
}

export const ReviewAnnotationContext = createContext<ReviewAnnotationContextValue | null>(null)

export function useReviewAnnotationContext(): ReviewAnnotationContextValue | null {
  return useContext(ReviewAnnotationContext)
}
