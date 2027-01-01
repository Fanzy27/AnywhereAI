import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DeliverParamsSchema,
  MESSAGE_QUOTE_REF_LIMIT,
  MESSAGE_REVIEW_COMMENT_LIMIT,
  MessageQuoteRefSchema,
  MessageReviewCommentSchema,
  SessionEventSchema,
  parseRequest,
} from '../src/index.ts'
import { fromAgentEvent, toAgentEvents } from '../src/web-bridge.ts'

const UUID_1 = '22222222-2222-4222-8222-222222222222'

describe('MessageReviewCommentSchema & MessageQuoteRefSchema protocol contract', () => {
  test('validates structured review comments and quote refs with line/page locators', () => {
    const comment = MessageReviewCommentSchema.parse({
      id: 'rc_1',
      path: 'docs/paper_outline.md',
      fileName: 'paper_outline.md',
      lineStart: 69,
      quote: '暂定题目：Tree-SCL',
      comment: '换一个标题',
    })
    assert.equal(comment.path, 'docs/paper_outline.md')
    assert.equal(comment.lineStart, 69)

    const pdfComment = MessageReviewCommentSchema.parse({
      id: 'rc_pdf',
      path: 'papers/grpo.pdf',
      page: 3,
      quote: 'Equation (4)',
      comment: '展开推导细节',
    })
    assert.equal(pdfComment.page, 3)

    const quote = MessageQuoteRefSchema.parse({
      id: 'qr_1',
      path: 'src/rl/trainer.py',
      fileName: 'trainer.py',
      lineStart: 18,
      lineEnd: 21,
      quote: 'fork_count = batch.edit_mask.sum(dim=-1, keepdim=True)',
    })
    assert.equal(quote.lineStart, 18)
    assert.equal(quote.lineEnd, 21)
  })

  test('rejects invalid empty/whitespace comment/quote, out-of-range line numbers, or caps', () => {
    assert.equal(
      MessageReviewCommentSchema.safeParse({ id: 'rc_bad', path: 'a.md', quote: 'x', comment: '' }).success,
      false,
    )
    assert.equal(
      MessageReviewCommentSchema.safeParse({ id: 'rc_ws', path: 'a.md', quote: 'x', comment: '   \n\t ' }).success,
      false,
    )
    assert.equal(
      MessageReviewCommentSchema.safeParse({ id: 'rc_path_ws', path: '   ', quote: 'x', comment: 'ok' }).success,
      false,
    )
    assert.equal(
      MessageReviewCommentSchema.safeParse({ id: 'rc_line_huge', path: 'a.md', lineStart: 99_999_999, quote: 'x', comment: 'ok' }).success,
      false,
    )
    assert.equal(
      MessageQuoteRefSchema.safeParse({ id: 'qr_bad', path: 'a.md', quote: '' }).success,
      false,
    )
    assert.equal(
      MessageQuoteRefSchema.safeParse({ id: 'qr_ws', path: 'a.md', quote: '   ' }).success,
      false,
    )

    const tooManyComments = DeliverParamsSchema.safeParse({
      sessionId: 'ses_1',
      inputId: UUID_1,
      text: 'fix',
      reviewComments: Array.from({ length: MESSAGE_REVIEW_COMMENT_LIMIT + 1 }, (_, i) => ({
        id: `rc_${String(i)}`,
        path: 'a.md',
        quote: 'q',
        comment: 'c',
      })),
    })
    assert.equal(tooManyComments.success, false)

    const tooManyQuotes = DeliverParamsSchema.safeParse({
      sessionId: 'ses_1',
      inputId: UUID_1,
      text: 'explain',
      quoteRefs: Array.from({ length: MESSAGE_QUOTE_REF_LIMIT + 1 }, (_, i) => ({
        id: `qr_${String(i)}`,
        path: 'a.md',
        quote: 'q',
      })),
    })
    assert.equal(tooManyQuotes.success, false)
  })

  test('round-trips reviewComments and quoteRefs losslessly across user_message <-> web AgentEvent', () => {
    const req = parseRequest(
      {
        type: 'request',
        id: 'req_rc1',
        method: 'node.session.send',
        params: {
          sessionId: 'ses_1',
          inputId: UUID_1,
          text: '根据我的评论，改一下大纲',
          reviewComments: [
            { id: 'rc_1', path: 'docs/paper_outline.md', fileName: 'paper_outline.md', lineStart: 14, quote: '平面 RL', comment: '不要说 flat rl' },
          ],
          quoteRefs: [
            { id: 'qr_1', path: 'docs/paper_outline.md', fileName: 'paper_outline.md', lineStart: 19, lineEnd: 22, quote: '双重稀疏' },
          ],
        },
      },
      'hub_to_device',
    )
    assert.equal(req.ok, true)

    const protoEvent = SessionEventSchema.parse({
      sessionId: 'ses_1',
      seq: 7,
      receivedAt: 1730000000000,
      agentPath: [],
      kind: 'user_message',
      input: '根据我的评论，改一下大纲',
      inputId: UUID_1,
      evidence: 'conversation',
      reviewComments: [
        { id: 'rc_1', path: 'docs/paper_outline.md', fileName: 'paper_outline.md', lineStart: 14, quote: '平面 RL', comment: '不要说 flat rl' },
      ],
      quoteRefs: [
        { id: 'qr_1', path: 'docs/paper_outline.md', fileName: 'paper_outline.md', lineStart: 19, lineEnd: 22, quote: '双重稀疏' },
      ],
    })

    const webEvents = toAgentEvents([protoEvent])
    assert.equal(webEvents.length, 1)
    assert.equal(webEvents[0]!.t, 'user')
    if (webEvents[0]!.t === 'user') {
      assert.equal(webEvents[0]!.reviewComments?.length, 1)
      assert.equal(webEvents[0]!.reviewComments?.[0]?.comment, '不要说 flat rl')
      assert.equal(webEvents[0]!.quoteRefs?.length, 1)
      assert.equal(webEvents[0]!.quoteRefs?.[0]?.lineEnd, 22)

      const back = fromAgentEvent(webEvents[0]!, { sessionId: 'ses_1' })
      assert.equal(back.length, 1)
      assert.equal(back[0]!.kind, 'user_message')
      if (back[0]!.kind === 'user_message') {
        assert.equal(back[0]!.reviewComments?.length, 1)
        assert.equal(back[0]!.quoteRefs?.length, 1)
      }
    }
  })
})
