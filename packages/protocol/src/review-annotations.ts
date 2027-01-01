import { z } from 'zod'
import { looseObject, Id } from './common.ts'

export const MESSAGE_REVIEW_COMMENT_LIMIT = 50
export const MESSAGE_QUOTE_REF_LIMIT = 20
export const MESSAGE_ANNOTATION_MAX_LINE = 10_000_000

const nonBlankString = (max: number) =>
  z.string().min(1).max(max).refine((s) => s.trim().length > 0, 'must not be blank')

/** Structured inline review comment anchored to a right-sidebar file passage (batched in Composer `N Comments`). */
export const MessageReviewCommentSchema = looseObject({
  id: Id,
  /** Relative or absolute path of the commented file (matching Inspector's file path). */
  path: nonBlankString(1_000),
  /** Optional short basename for display when `path` is nested. */
  fileName: nonBlankString(500).optional(),
  /** 1-based start line in source/code/markdown (when available). */
  lineStart: z.number().int().min(1).max(MESSAGE_ANNOTATION_MAX_LINE).optional(),
  /** 1-based end line (inclusive, when multi-line). */
  lineEnd: z.number().int().min(1).max(MESSAGE_ANNOTATION_MAX_LINE).optional(),
  /** 1-based PDF page number (for PDF viewer annotations). */
  page: z.number().int().min(1).max(MESSAGE_ANNOTATION_MAX_LINE).optional(),
  /** Original highlighted/quoted passage from the file. */
  quote: z.string().max(2_000),
  /** User's review comment text. */
  comment: nonBlankString(2_500),
  /** Optional device id when commenting on a cross-device / remote file. */
  deviceId: Id.optional(),
})
export type MessageReviewComment = z.infer<typeof MessageReviewCommentSchema>

/** Structured inline file quote chip (`引用 ⌘L`) attached to a user message. */
export const MessageQuoteRefSchema = looseObject({
  id: Id,
  path: nonBlankString(1_000),
  fileName: nonBlankString(500).optional(),
  lineStart: z.number().int().min(1).max(MESSAGE_ANNOTATION_MAX_LINE).optional(),
  lineEnd: z.number().int().min(1).max(MESSAGE_ANNOTATION_MAX_LINE).optional(),
  page: z.number().int().min(1).max(MESSAGE_ANNOTATION_MAX_LINE).optional(),
  quote: nonBlankString(2_000),
  deviceId: Id.optional(),
})
export type MessageQuoteRef = z.infer<typeof MessageQuoteRefSchema>
