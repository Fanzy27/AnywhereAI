import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, nodeHello, stopShared, ADMIN } from './helpers.ts'

after(async () => { await stopShared() })

describe('multi-device version visibility (#24)', () => {
  test('GET /api/v1/devices prefers live node_hello.device.app.version over stale initial-pairing devices.info', async () => {
    const env = await makeEnv()
    try {
      // 1. Pair a desktop device while running old version 0.1.0
      const pairRes = await env.app.inject({
        method: 'POST',
        url: '/api/v1/pairing',
        headers: { authorization: `Bearer ${ADMIN}` },
        payload: { role: 'device', label: 'MacBook Pro' },
      })
      assert.equal(pairRes.statusCode, 200)
      const code = (pairRes.json() as { pairingCode: string }).pairingCode

      const joinRes = await env.app.inject({
        method: 'POST',
        url: '/api/v1/join',
        payload: { code, deviceName: 'MacBook Pro', platform: 'macos', appVersion: '0.1.0' },
      })
      assert.equal(joinRes.statusCode, 200)
      const joined = joinRes.json() as { deviceId: string; deviceToken: string; clientToken?: string }
      assert.ok(joined.deviceId)
      assert.ok(joined.clientToken)

      // Before WS hello, falls back to pairing-time devices.info version
      const beforeRes = await env.app.inject({
        method: 'GET',
        url: '/api/v1/devices',
        headers: { authorization: `Bearer ${ADMIN}` },
      })
      assert.equal(beforeRes.statusCode, 200)
      const beforeDev = (beforeRes.json() as { devices: Array<{ id: string; appVersion?: string }> }).devices
        .find((d) => d.id === joined.deviceId)
      assert.equal(beforeDev?.appVersion, '0.1.0')

      // 2. Device upgrades in place to 0.1.3 and reconnects with a fresh node.hello
      const upgradedHello = nodeHello('MacBook Pro', 1)
      upgradedHello.device.app = { name: 'AnywhereAI', version: '0.1.3' }
      await env.hub.saveNodeHello(joined.deviceId, upgradedHello, { force: true })

      const afterRes = await env.app.inject({
        method: 'GET',
        url: '/api/v1/devices',
        headers: { authorization: `Bearer ${ADMIN}` },
      })
      assert.equal(afterRes.statusCode, 200)
      const afterDev = (afterRes.json() as { devices: Array<{ id: string; appVersion?: string }> }).devices
        .find((d) => d.id === joined.deviceId)
      assert.equal(afterDev?.appVersion, '0.1.3', 'live node_hello version must override stale pairing-time info')

      // 3. Leading `v` prefix in node_hello is normalized cleanly
      const prefixedHello = nodeHello('MacBook Pro', 2)
      prefixedHello.device.app = { name: 'AnywhereAI', version: 'v0.1.4' }
      await env.hub.saveNodeHello(joined.deviceId, prefixedHello, { force: true })

      const prefixedRes = await env.app.inject({
        method: 'GET',
        url: '/api/v1/devices',
        headers: { authorization: `Bearer ${ADMIN}` },
      })
      const prefixedDev = (prefixedRes.json() as { devices: Array<{ id: string; appVersion?: string }> }).devices
        .find((d) => d.id === joined.deviceId)
      assert.equal(prefixedDev?.appVersion, '0.1.4')

      // 4. Desktop's clientToken reporting a different clientVersion must NOT clobber authoritative node_hello version
      const svDesktop = await env.app.inject({
        method: 'GET',
        url: '/api/v1/server/version?clientVersion=9.9.9',
        headers: { authorization: `Bearer ${joined.clientToken}` },
      })
      assert.equal(svDesktop.statusCode, 200)
      const afterClientPing = await env.app.inject({
        method: 'GET',
        url: '/api/v1/devices',
        headers: { authorization: `Bearer ${ADMIN}` },
      })
      const devAfterPing = (afterClientPing.json() as { devices: Array<{ id: string; appVersion?: string }> }).devices
        .find((d) => d.id === joined.deviceId)
      assert.equal(devAfterPing?.appVersion, '0.1.4')

      // 5. Zero placeholder (`0`, `0.0.0`, `v0.0.0`, `0.0.0-dev`), invalid, overlong, or malformed node_hello
      //    versions safely fall back to devices.info without throwing
      for (const [idx, badNodeVer] of ['0', '0.0.0', 'v0.0.0', '0.0.0-dev', 'bad version!', '1.' + '0'.repeat(50)].entries()) {
        const badHello = nodeHello('MacBook Pro', 3 + idx)
        badHello.device.app = { name: 'AnywhereAI', version: badNodeVer }
        await env.hub.saveNodeHello(joined.deviceId, badHello, { force: true })

        const fallbackRes = await env.app.inject({
          method: 'GET',
          url: '/api/v1/devices',
          headers: { authorization: `Bearer ${ADMIN}` },
        })
        assert.equal(fallbackRes.statusCode, 200)
        const fallbackDev = (fallbackRes.json() as { devices: Array<{ id: string; appVersion?: string }> }).devices
          .find((d) => d.id === joined.deviceId)
        assert.equal(
          fallbackDev?.appVersion,
          '0.1.0',
          `placeholder/invalid node_hello version (${badNodeVer}) must fall back to devices.info`,
        )
      }

      await env.db.query(`UPDATE devices SET node_hello = '{"device": null}'::jsonb WHERE id = $1`, [joined.deviceId])
      const malformedRes = await env.app.inject({
        method: 'GET',
        url: '/api/v1/devices',
        headers: { authorization: `Bearer ${ADMIN}` },
      })
      assert.equal(malformedRes.statusCode, 200)
      const malformedDev = (malformedRes.json() as { devices: Array<{ id: string; appVersion?: string }> }).devices
        .find((d) => d.id === joined.deviceId)
      assert.equal(malformedDev?.appVersion, '0.1.0', 'malformed node_hello must not crash and must fall back to devices.info')
    } finally {
      await env.close()
    }
  })

  test('upgraded mobile/web client-role devices refresh their reported appVersion via /api/v1/server/version without breaking existing info fields', async () => {
    const env = await makeEnv()
    try {
      // Pair a mobile client-role device at v0.1.1
      const pairRes = await env.app.inject({
        method: 'POST',
        url: '/api/v1/pairing',
        headers: { authorization: `Bearer ${ADMIN}` },
        payload: { role: 'client', label: 'Pixel 9' },
      })
      const code = (pairRes.json() as { pairingCode: string }).pairingCode
      const joinRes = await env.app.inject({
        method: 'POST',
        url: '/api/v1/join',
        payload: { code, deviceName: 'Pixel 9', platform: 'android', appVersion: '0.1.1' },
      })
      assert.equal(joinRes.statusCode, 200)
      const { deviceId, deviceToken } = joinRes.json() as { deviceId: string; deviceToken: string }

      // Verify initial version
      const d1 = await env.app.inject({
        method: 'GET',
        url: '/api/v1/devices',
        headers: { authorization: `Bearer ${ADMIN}` },
      })
      const phone1 = (d1.json() as { devices: Array<{ id: string; appVersion?: string; clientKind?: string }> }).devices
        .find((d) => d.id === deviceId)
      assert.equal(phone1?.appVersion, '0.1.1')
      assert.equal(phone1?.clientKind, 'mobile')

      // Mobile client upgrades to 0.1.2 and calls /api/v1/server/version?clientVersion=0.1.2
      const sv1 = await env.app.inject({
        method: 'GET',
        url: '/api/v1/server/version?clientVersion=0.1.2',
        headers: { authorization: `Bearer ${deviceToken}` },
      })
      assert.equal(sv1.statusCode, 200)

      const d2 = await env.app.inject({
        method: 'GET',
        url: '/api/v1/devices',
        headers: { authorization: `Bearer ${ADMIN}` },
      })
      const phone2 = (d2.json() as { devices: Array<{ id: string; appVersion?: string; clientKind?: string }> }).devices
        .find((d) => d.id === deviceId)
      assert.equal(phone2?.appVersion, '0.1.2', 'client-role device version must update after upgrade')
      assert.equal(phone2?.clientKind, 'mobile', 'existing info.client.kind must be preserved')

      // Also accepts optional X-AA-App-Version header and normalizes leading `v`
      const sv2 = await env.app.inject({
        method: 'GET',
        url: '/api/v1/server/version',
        headers: { authorization: `Bearer ${deviceToken}`, 'x-aa-app-version': 'v0.1.3' },
      })
      assert.equal(sv2.statusCode, 200)

      const d3 = await env.app.inject({
        method: 'GET',
        url: '/api/v1/devices',
        headers: { authorization: `Bearer ${ADMIN}` },
      })
      const phone3 = (d3.json() as { devices: Array<{ id: string; appVersion?: string; clientKind?: string }> }).devices
        .find((d) => d.id === deviceId)
      assert.equal(phone3?.appVersion, '0.1.3')

      // Invalid / zero-placeholder clientVersion values (query or header) must never overwrite valid stored version
      for (const bad of ['0', '0.0.0', 'v0.0.0', '0.0.0-dev', 'bad version!', '0.1.4;DROP']) {
        const svBad = await env.app.inject({
          method: 'GET',
          url: `/api/v1/server/version?clientVersion=${encodeURIComponent(bad)}`,
          headers: { authorization: `Bearer ${deviceToken}` },
        })
        assert.equal(svBad.statusCode, 200)
      }
      const svBadHeader = await env.app.inject({
        method: 'GET',
        url: '/api/v1/server/version',
        headers: { authorization: `Bearer ${deviceToken}`, 'x-aa-app-version': 'v0.0.0' },
      })
      assert.equal(svBadHeader.statusCode, 200)
      const d4 = await env.app.inject({
        method: 'GET',
        url: '/api/v1/devices',
        headers: { authorization: `Bearer ${ADMIN}` },
      })
      const phone4 = (d4.json() as { devices: Array<{ id: string; appVersion?: string }> }).devices
        .find((d) => d.id === deviceId)
      assert.equal(phone4?.appVersion, '0.1.3')

      // Admin token calling /api/v1/server/version?clientVersion=9.9.9 must not affect paired devices
      const svAdmin = await env.app.inject({
        method: 'GET',
        url: '/api/v1/server/version?clientVersion=9.9.9',
        headers: { authorization: `Bearer ${ADMIN}` },
      })
      assert.equal(svAdmin.statusCode, 200)
      const d5 = await env.app.inject({
        method: 'GET',
        url: '/api/v1/devices',
        headers: { authorization: `Bearer ${ADMIN}` },
      })
      const phone5 = (d5.json() as { devices: Array<{ id: string; appVersion?: string }> }).devices
        .find((d) => d.id === deviceId)
      assert.equal(phone5?.appVersion, '0.1.3')

      // Empty `{}` devices.info (missing both `client` and `app` keys) must be populated cleanly without error or no-op
      await env.db.query(`UPDATE devices SET info = '{}'::jsonb WHERE id = $1`, [deviceId])
      const svEmptyInfo = await env.app.inject({
        method: 'GET',
        url: '/api/v1/server/version?clientVersion=0.1.5',
        headers: { authorization: `Bearer ${deviceToken}` },
      })
      assert.equal(svEmptyInfo.statusCode, 200)

      const infoRow = (await env.db.query<{ info: { client?: { version?: string }; app?: { version?: string } } }>(
        `SELECT info FROM devices WHERE id = $1`,
        [deviceId],
      )).rows[0]
      assert.equal(infoRow?.info?.client?.version, '0.1.5', 'empty info JSONB must get info.client.version populated')
      assert.equal(infoRow?.info?.app?.version, '0.1.5', 'empty info JSONB must get info.app.version populated')

      const d6 = await env.app.inject({
        method: 'GET',
        url: '/api/v1/devices',
        headers: { authorization: `Bearer ${ADMIN}` },
      })
      const phone6 = (d6.json() as { devices: Array<{ id: string; appVersion?: string }> }).devices
        .find((d) => d.id === deviceId)
      assert.equal(phone6?.appVersion, '0.1.5')
    } finally {
      await env.close()
    }
  })
})
