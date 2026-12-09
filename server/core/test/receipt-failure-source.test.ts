// Regression (2026-12-02): dispatch receipts for turns that failed with Antigravity's upstream
// `⚠ NOT_FOUND (code 404)` banner only said "⚠ NOT_FOUND ..." — the requester could not tell a model-side failure
// from a platform delivery failure, nor that the worker had already changed files on disk.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { describeFailure, receiptTextFor } from '../src/chief/receipts.ts'
import type { EntryEvent } from '../src/digest/service.ts'

const base: EntryEvent = {
  sessionId: 'ses_w', turn: 3, outcome: 'done', querySummary: 'q', replySummary: 'all good', endedAt: 1,
  agentId: 'antigravity', deviceId: 'dev_1', startedBy: 'chief', taskId: null, privacy: 'normal',
}

test('completed turn receipt is unchanged', () => {
  assert.equal(describeFailure(base), undefined)
  assert.equal(receiptTextFor(base), 'all good')
})

test('provider 404 is labelled model-side, mentions on-disk work, and does not repeat the reason', () => {
  const e: EntryEvent = {
    ...base, outcome: 'failed', replySummary: '⚠ NOT_FOUND (code 404): Requested entity was not found.',
    outcomeDetail: 'provider: NOT_FOUND (code 404): Requested entity was not found.', filesTouched: 7,
  }
  const f = describeFailure(e)
  assert.equal(f?.source, 'model')
  assert.equal(f?.failureClass, 'provider')
  const text = receiptTextFor(e)
  assert.match(text, /上游模型\/CLI 返回错误，非平台投递问题/)
  assert.match(text, /NOT_FOUND \(code 404\)/)
  assert.match(text, /已改动 7 个文件/)
  assert.equal(text.split('NOT_FOUND').length - 1, 1, 'reason printed once')
})

test('interrupted / runtime_exited turns are labelled runtime-side; unknown detail stays honest', () => {
  assert.equal(describeFailure({ outcome: 'interrupted', outcomeDetail: 'exit_code=137' })?.source, 'runtime')
  assert.equal(describeFailure({ outcome: 'failed', outcomeDetail: 'runtime_exited: exit 1' })?.source, 'runtime')
  assert.equal(describeFailure({ outcome: 'failed', outcomeDetail: null })?.source, 'unknown')
  assert.equal(receiptTextFor({ ...base, outcome: 'failed', replySummary: null }).startsWith('⚠ 执行未完成（原因未分类）'), true)
})

test('provider 404 with zero files touched advises resuming the existing session without duplicating reason', () => {
  const e: EntryEvent = {
    ...base, outcome: 'failed', replySummary: '⚠ NOT_FOUND (code 404): Requested entity was not found.',
    outcomeDetail: 'provider: NOT_FOUND (code 404): Requested entity was not found.', filesTouched: 0,
  }
  const text = receiptTextFor(e)
  assert.match(text, /上游模型\/CLI 返回错误，非平台投递问题/)
  assert.match(text, /瞬态异常，可直接在原会话续发继续执行/)
  assert.equal(text.split('NOT_FOUND').length - 1, 1, 'reason printed once')
})

test('private sessions never leak failure text', () => {
  assert.equal(receiptTextFor({ ...base, privacy: 'private', outcome: 'failed', outcomeDetail: 'provider: x' }), '(private result; inspect on the owning device)')
})
