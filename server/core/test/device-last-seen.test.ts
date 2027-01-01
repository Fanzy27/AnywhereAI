import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, stopShared, ADMIN } from './helpers.ts'

after(async () => { await stopShared() })

describe('GET /api/v1/devices durable presence lastSeenAt (#45)', () => {
  test('exposes device_presence.last_seen_at and offline_since distinct from presence.lastActivityAt and createdAt', async () => {
    const env = await makeEnv()
    try {
      const pairRes = await env.app.inject({
        method: 'POST',
        url: '/api/v1/pairing',
        headers: { authorization: `Bearer ${ADMIN}` },
        payload: { role: 'device', label: 'Linux Super Agent' },
      })
      assert.equal(pairRes.statusCode, 200)
      const code = (pairRes.json() as { pairingCode: string }).pairingCode

      const joinRes = await env.app.inject({
        method: 'POST',
        url: '/api/v1/join',
        payload: { code, deviceName: 'Linux Super Agent', platform: 'linux', appVersion: '0.2.0' },
      })
      assert.equal(joinRes.statusCode, 200)
      const joined = joinRes.json() as { deviceId: string }

      // Before any presence row is written, lastSeenAt / offlineSince are omitted cleanly
      const beforeRes = await env.app.inject({
        method: 'GET',
        url: '/api/v1/devices',
        headers: { authorization: `Bearer ${ADMIN}` },
      })
      assert.equal(beforeRes.statusCode, 200)
      const beforeDev = (beforeRes.json() as { devices: Array<{ id: string; lastSeenAt?: number; offlineSince?: number }> }).devices
        .find((d) => d.id === joined.deviceId)
      assert.ok(beforeDev)
      assert.equal(beforeDev.lastSeenAt, undefined)
      assert.equal(beforeDev.offlineSince, undefined)

      // Persist an online presence with an older lastActivityAt (3 days ago) vs fresh device_presence.last_seen_at
      const now = Date.now()
      const threeDaysAgo = now - 3 * 86_400_000
      const recentSeen = now - 60_000
      env.hub.setPresence(joined.deviceId, { state: 'online', active: true, lastActivityAt: threeDaysAgo })
      await env.hub.db.query(
        `INSERT INTO device_presence(device_id, state, last_seen_at, offline_since, revision)
         VALUES ($1, 'online', $2, NULL, 1)
         ON CONFLICT (device_id) DO UPDATE SET state = 'online', last_seen_at = $2, offline_since = NULL`,
        [joined.deviceId, recentSeen],
      )

      const onlineRes = await env.app.inject({
        method: 'GET',
        url: '/api/v1/devices',
        headers: { authorization: `Bearer ${ADMIN}` },
      })
      assert.equal(onlineRes.statusCode, 200)
      const onlineDev = (onlineRes.json() as {
        devices: Array<{ id: string; lastSeenAt?: number; offlineSince?: number; presence?: { lastActivityAt?: number } | null }>
      }).devices.find((d) => d.id === joined.deviceId)
      assert.ok(onlineDev)
      assert.equal(onlineDev.lastSeenAt, recentSeen, 'lastSeenAt must come from device_presence.last_seen_at')
      assert.equal(onlineDev.offlineSince, undefined, 'offlineSince must be omitted while online')
      assert.equal(onlineDev.presence?.lastActivityAt, threeDaysAgo, 'presence.lastActivityAt remains preserved separately')

      // Once offline, both lastSeenAt and offlineSince are exposed
      const offlineAt = now - 30_000
      await env.hub.db.query(
        `UPDATE device_presence SET state = 'offline', last_seen_at = $2, offline_since = $2 WHERE device_id = $1`,
        [joined.deviceId, offlineAt],
      )
      const offlineRes = await env.app.inject({
        method: 'GET',
        url: '/api/v1/devices',
        headers: { authorization: `Bearer ${ADMIN}` },
      })
      assert.equal(offlineRes.statusCode, 200)
      const offlineDev = (offlineRes.json() as {
        devices: Array<{ id: string; lastSeenAt?: number; offlineSince?: number }>
      }).devices.find((d) => d.id === joined.deviceId)
      assert.ok(offlineDev)
      assert.equal(offlineDev.lastSeenAt, offlineAt)
      assert.equal(offlineDev.offlineSince, offlineAt)
    } finally {
      await env.close()
    }
  })
})
