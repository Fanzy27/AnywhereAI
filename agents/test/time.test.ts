import { test } from 'node:test'
import assert from 'node:assert/strict'
import { TIME_CONTEXT_PREFIX, TimeZoneSource, localParts, timeContextLine, validTimeZone } from '../src/time.ts'
// @ts-expect-error production runtime is plain ESM
import { TIME_CONTEXT_PREFIX as CONTRACT_PREFIX, platformContract } from '../runtime/platform-prompt.mjs'

test('time line gives the user-local date, weekday and zone, not the server clock', () => {
  // 2026-11-25 09:30 UTC is still Wednesday 01:30 in Los Angeles and 17:30 in Shanghai.
  const now = new Date('2026-11-25T09:30:00Z')
  assert.deepEqual(localParts(now, 'America/Los_Angeles'), { date: '2026-11-25', time: '01:30', weekday: '周三' })
  assert.deepEqual(localParts(new Date('2026-11-25T07:30:00Z'), 'America/Los_Angeles'), { date: '2026-11-24', time: '23:30', weekday: '周二' })
  const line = timeContextLine(now, 'Asia/Shanghai')
  assert.ok(line.startsWith(TIME_CONTEXT_PREFIX))
  assert.match(line, /2026-11-25（周三）17:30，时区 Asia\/Shanghai/)
})

test('the platform contract names the same prefix the bridge injects', () => {
  assert.equal(CONTRACT_PREFIX, TIME_CONTEXT_PREFIX)
  assert.ok(platformContract('/v', 'chief').includes(TIME_CONTEXT_PREFIX))
})

test('time zone: Core setting wins and is cached; failures fall back without blocking', async () => {
  let calls = 0, answer: string | undefined = 'America/Los_Angeles', clock = 0
  const src = new TimeZoneSource(async () => { calls += 1; return answer }, 'Europe/Berlin', 1000, () => clock)
  assert.equal(await src.zone(), 'America/Los_Angeles')
  assert.equal(await src.zone(), 'America/Los_Angeles')
  assert.equal(calls, 1, 'cached inside the TTL')
  clock = 5000; answer = undefined
  assert.equal(await src.zone(), 'America/Los_Angeles', 'a failed refresh keeps the last Core answer')
  const cold = new TimeZoneSource(async () => { throw new Error('down') }, 'Europe/Berlin')
  assert.equal(await cold.zone(), 'Europe/Berlin', 'operator fallback when Core is unreachable')
  const bad = new TimeZoneSource(async () => 'Not/AZone', 'also-bad')
  assert.equal(await bad.zone(), Intl.DateTimeFormat().resolvedOptions().timeZone, 'invalid zones are ignored')
  assert.equal(validTimeZone(' Asia/Shanghai '), 'Asia/Shanghai')
})
