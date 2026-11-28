import test from 'node:test'
import assert from 'node:assert/strict'
import { validate, validateDocument, shardWarningOf } from '../src/validate.ts'

test('validate() still emits ONLY E_* codes even for mis-sharded journal/calendar paths', () => {
  const daily = '---\ntype: daily\ncreated: 2026-11-28\n---\n# 2026-11-28\n\n## 今日重点\n\n## 记录\n'
  const errs = validate(daily, {
    path: 'journal/2026-11-28',
    source: 'human',
    receipts: [],
    getBody: () => undefined,
  })
  assert.deepEqual(errs, [])
})

test('shardWarningOf detects legacy flat journal paths and wrong month folders', () => {
  const flat = shardWarningOf('journal/2026-11-28')
  assert.ok(flat)
  assert.equal(flat.code, 'W_SHARD_PATH')
  assert.equal(flat.params.expected, 'journal/2026/11/2026-11-28')
  assert.equal(flat.params.legacy, 1)

  const wrongMonth = shardWarningOf('journal/2026/10/2026-11-28')
  assert.ok(wrongMonth)
  assert.equal(wrongMonth.code, 'W_SHARD_PATH')
  assert.equal(wrongMonth.params.expected, 'journal/2026/11/2026-11-28')

  const okDaily = shardWarningOf('journal/2026/11/2026-11-28')
  assert.equal(okDaily, null)

  const dailyByBody = shardWarningOf('journal/my-day', '---\ntype: daily\ncreated: 2026-11-28\n---\n# Day\n')
  assert.ok(dailyByBody)
  assert.equal(dailyByBody.code, 'W_SHARD_PATH')
  assert.equal(dailyByBody.params.expected, 'journal/2026/11/2026-11-28')

  assert.equal(shardWarningOf('journal/AGENTS.md'), null)
  assert.equal(shardWarningOf('journal/_module.md'), null)
})

test('shardWarningOf detects calendar/ and user _module.md shard: YYYY and YYYY/MM mismatches', () => {
  const badCal = shardWarningOf('calendar/2026-11-events', '---\ntype: calendar\ncreated: 2026-11-01\nmonth: 2026-11\n---\n# Nov\n')
  assert.ok(badCal)
  assert.equal(badCal.code, 'W_SHARD_PATH')
  assert.equal(badCal.params.expected, 'calendar/2026-11')
  assert.equal(shardWarningOf('calendar/2026-11'), null)
  assert.equal(shardWarningOf('calendar/recurring'), null)

  const badModYear = shardWarningOf('ledger/expense', '---\ntype: note\ncreated: 2026-11-28\n---\n# Exp\n', { shard: 'YYYY', moduleDir: 'ledger' })
  assert.ok(badModYear)
  assert.equal(badModYear.code, 'W_SHARD_PATH')
  assert.equal(badModYear.params.expected, 'ledger/2026/expense')
  assert.equal(shardWarningOf('ledger/2026/expense', undefined, { shard: 'YYYY', moduleDir: 'ledger' }), null)

  const badModYm = shardWarningOf('notes/2026/10/2026-11-28-log', undefined, { shard: 'YYYY/MM', moduleDir: 'notes' })
  assert.ok(badModYm)
  assert.equal(badModYm.code, 'W_SHARD_PATH')
  assert.equal(badModYm.params.expected, 'notes/2026/11/2026-11-28-log')
  assert.equal(shardWarningOf('notes/2026/11/2026-11-28-log', undefined, { shard: 'YYYY/MM', moduleDir: 'notes' }), null)
})

test('validateDocument returns both blocking errors and non-blocking warnings cleanly', () => {
  const body = '---\ntype: daily\ncreated: 2026-11-28\n---\n# 2026-11-28\n\n## 今日重点\n\n## 记录\n'
  const res = validateDocument(body, {
    path: 'journal/2026-11-28',
    source: 'human',
    receipts: [],
    getBody: () => undefined,
  })
  assert.equal(res.errors.length, 0)
  assert.equal(res.warnings.length, 1)
  assert.equal(res.warnings[0]!.code, 'W_SHARD_PATH')
})
