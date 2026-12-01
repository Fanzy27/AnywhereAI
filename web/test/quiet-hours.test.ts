import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_QUIET_CATEGORIES,
  buildQuietPatch,
  describeQuietRange,
  normalizeQuietHours,
} from '../src/pages/settings/quietHours.ts'

test('quietHours UI helpers preserve defaults, normalize legacy hub payloads, and describe windows accurately', () => {
  const def = normalizeQuietHours(null, 'Asia/Shanghai')
  assert.deepEqual(def, {
    enabled: true,
    start: '23:00',
    end: '07:30',
    timezone: 'Asia/Shanghai',
    categories: DEFAULT_QUIET_CATEGORIES,
    onEnd: 'digest',
  })

  // Legacy hub payload without nested quietHours still normalizes safely
  const legacy = normalizeQuietHours({
    quietStart: '01:00',
    quietEnd: '06:00',
    timezone: 'America/New_York',
  })
  assert.equal(legacy.enabled, true)
  assert.equal(legacy.start, '01:00')
  assert.equal(legacy.end, '06:00')
  assert.equal(legacy.timezone, 'America/New_York')
  assert.deepEqual(legacy.categories, DEFAULT_QUIET_CATEGORIES)
  assert.equal(legacy.onEnd, 'digest')

  // Cross-midnight (start > end)
  assert.deepEqual(describeQuietRange({ enabled: true, start: '23:00', end: '07:30' }), {
    kind: 'cross_midnight',
    active: true,
    durationMinutes: 8 * 60 + 30,
  })

  // Same-day (start < end)
  assert.deepEqual(describeQuietRange({ enabled: true, start: '01:00', end: '06:00' }), {
    kind: 'same_day',
    active: true,
    durationMinutes: 5 * 60,
  })

  // Equal start == end treated as disabled
  assert.deepEqual(describeQuietRange({ enabled: true, start: '23:00', end: '23:00' }), {
    kind: 'equal',
    active: false,
    durationMinutes: 0,
  })

  // Disabled switch
  assert.deepEqual(describeQuietRange({ enabled: false, start: '23:00', end: '07:30' }), {
    kind: 'disabled',
    active: false,
    durationMinutes: 0,
  })

  // Patch builder emits both nested quietHours and legacy flat fields
  assert.deepEqual(
    buildQuietPatch({ enabled: false, start: '02:00', end: '05:00', categories: { reports: false }, onEnd: 'drop' }),
    {
      quietEnabled: false,
      quietStart: '02:00',
      quietEnd: '05:00',
      quietHours: {
        enabled: false,
        start: '02:00',
        end: '05:00',
        categories: { reports: false },
        onEnd: 'drop',
      },
    },
  )
})
