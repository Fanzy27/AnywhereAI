import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { NodeHello } from '@anywhereai/protocol'
import { deviceIdentityKeys } from '../src/hub/hub.ts'
import { makeEnv, TestDevice, openSse, waitFor, nodeHello } from './helpers.ts'

test('deviceIdentityKeys derives strong keys for ssh-relay, machineFingerprint, and super-agent without loose name matching', () => {
  const plain = nodeHello('my-mac', 1)
  assert.deepEqual(deviceIdentityKeys(plain), [], 'device without fingerprint or ssh-relay must not match by display name')

  const shortFp: NodeHello = { ...plain, meta: { machineFingerprint: 'too-short' } }
  assert.deepEqual(deviceIdentityKeys(shortFp), [], 'short machineFingerprint must be ignored')

  const desktop: NodeHello = { ...plain, meta: { machineFingerprint: 'C9D69982514C4683E4AE992161BE86FE' } }
  assert.deepEqual(deviceIdentityKeys(desktop), ['machine:linux::c9d69982514c4683e4ae992161be86fe'])

  const relay: NodeHello = {
    ...plain,
    meta: {
      transport: 'ssh-relay',
      sshHost: 'remote-box',
      sshUser: 'alice',
      remoteHostname: 'remote-host-01',
      remoteHome: '/home/alice',
    },
  }
  assert.deepEqual(deviceIdentityKeys(relay), [
    'ssh-host:remote-host-01::/home/alice',
    'ssh-target:remote-box::alice',
  ])

  const chief: NodeHello = {
    ...plain,
    agents: [{
      id: 'chief',
      kind: 'super',
      engine: { runtime: 'dsh' },
      state: 'ready',
      capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false },
    }],
  }
  assert.deepEqual(deviceIdentityKeys(chief), ['super-agent:singleton'])
})

test('SSH remote device re-added under a new deviceId automatically adopts projects, sessions, preferences, and resumes via engineRef', async () => {
  const env = await makeEnv()
  const clientToken = (await env.pairDevice('ui-client', 'client', 'full')).token
  const sse = await openSse(env.base + '/api/v1/client/events', clientToken)

  try {
    // 1) Initial remote-box SSH relay pairs and hosts a project + session with engineRef + agent preferences.
    const oldPair = await env.pairDevice('remote-box', 'device')
    const oldDev = new TestDevice(env, oldPair.token, 'remote-box')
    oldDev.meta = {
      transport: 'ssh-relay',
      sshHost: 'remote-box',
      sshUser: 'alice',
      remoteHostname: 'remote-box-box-01',
      remoteHome: '/home/alice',
    }
    await oldDev.connect()
    await waitFor(() => env.hub.isOnline(oldPair.deviceId), 3000)

    await oldDev.upsertSession('ses_remote-box_hist', {
      agentId: 'agent-1',
      title: 'RemoteBox Historical Session',
      cwd: '/home/alice/projects/demo',
      engineRef: 'eng_claude_999',
      state: 'idle',
      startedBy: 'you',
      writes: true,
    })
    await env.db.query(
      `INSERT INTO projects (id, name, slug, description, status, device_id, root_path, doc_path, created_at, updated_at)
       VALUES ($1,$2,$3,'','active',$4,$5,$6,$7,$7)`,
      ['prj_dc_1', 'demo-proj', 'demo-proj', oldPair.deviceId, '/home/alice/projects/demo', 'projects/demo-proj', Date.now()],
    )
    await env.db.query(
      `INSERT INTO agent_preferences (device_id, agent_id, permission_mode, model, updated_at)
       VALUES ($1,$2,'full','claude-sonnet',$3)`,
      [oldPair.deviceId, 'agent-1', Date.now()],
    )

    // 2) Old remote-box disconnects (and even gets revoked, simulating deleting and re-adding the SSH relay).
    oldDev.close()
    await waitFor(() => !env.hub.isOnline(oldPair.deviceId), 3000)
    await env.auth.revokeDevice({ kind: 'admin' }, oldPair.deviceId, 'user_removed_old_relay')

    // 3) User re-adds the SAME remote host under a new deviceId (even with a different alias `remote-box`).
    const newPair = await env.pairDevice('remote-box', 'device')
    const newDev = new TestDevice(env, newPair.token, 'remote-box')
    newDev.meta = {
      transport: 'ssh-relay',
      sshHost: 'remote-box',
      sshUser: 'alice',
      remoteHostname: 'remote-box-box-01',
      remoteHome: '/home/alice',
    }
    const openedPayloads: any[] = []
    const sentPayloads: any[] = []
    let hasOpenedLocally = false
    newDev.handlers.set('node.session.send', (p) => {
      if (!hasOpenedLocally) {
        throw Object.assign(new Error('session not open on fresh relay'), { code: 'E_SESSION_NOT_FOUND' })
      }
      sentPayloads.push(p)
      return { sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }
    })
    newDev.handlers.set('node.session.open', (p) => {
      openedPayloads.push(p)
      hasOpenedLocally = true
      return {
        session: {
          id: p.sessionId,
          agentId: p.agentId,
          title: p.title ?? 'RemoteBox Historical Session',
          cwd: p.cwd,
          engineRef: p.engineRef,
          state: 'idle',
          startedBy: 'you',
          writes: true,
        },
      }
    })
    newDev.handlers.set('node.session.list', () => ({ sessions: [] }))

    const helloRes = await newDev.connect()
    await waitFor(() => env.hub.isOnline(newPair.deviceId), 3000)
    assert.ok(Array.isArray(helloRes.cursors), 'hello returns cursors after adoption')

    // Verify DB ownership migrated atomically to newPair.deviceId.
    const sessRow = (await env.db.query<{ device_id: string }>(`SELECT device_id FROM sessions WHERE id=$1`, ['ses_remote-box_hist'])).rows[0]
    assert.equal(sessRow?.device_id, newPair.deviceId, 'historical session must now belong to the reconnected remote-box device')

    const projRow = (await env.db.query<{ device_id: string }>(`SELECT device_id FROM projects WHERE id=$1`, ['prj_dc_1'])).rows[0]
    assert.equal(projRow?.device_id, newPair.deviceId, 'project must now belong to the reconnected remote-box device')

    const prefRow = (await env.db.query<{ device_id: string; model: string }>(`SELECT device_id, model FROM agent_preferences WHERE agent_id='agent-1'`)).rows
    assert.equal(prefRow.length, 1)
    assert.equal(prefRow[0]?.device_id, newPair.deviceId)
    assert.equal(prefRow[0]?.model, 'claude-sonnet')

    // Verify SSE notified connected clients of project update.
    await waitFor(() => sse.msgs.some((m) => m.type === 'project_updated' && m.projectId === 'prj_dc_1'), 3000)

    // 4) Sending a message to the historical session seamlessly re-opens it via engineRef on the NEW device!
    const sendRes = await env.http('POST', '/api/v1/sessions/ses_remote-box_hist/messages', {
      token: clientToken,
      body: { text: 'continue where we left off', clientMessageId: 'cm_resume_1' },
    })
    assert.equal(sendRes.status, 202, JSON.stringify(sendRes.body))
    assert.equal(sendRes.body.delivery, 'landed')
    assert.equal(openedPayloads.length, 1, 'Hub must reopen missing session on fresh relay once')
    assert.equal(openedPayloads[0].mode, 'resume')
    assert.equal(openedPayloads[0].engineRef, 'eng_claude_999')
    assert.equal(sentPayloads.length, 1, 'message must be delivered after resume')

    newDev.close()
  } finally {
    sse.abort()
    await env.close()
  }
})

test('Desktop machineFingerprint adoption migrates offline duplicate without touching unrelated or actively online devices', async () => {
  const env = await makeEnv()
  try {
    const fpA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const fpB = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'

    const macOld = await env.pairDevice('Mac-Old', 'device')
    const devMacOld = new TestDevice(env, macOld.token, 'Mac-Old')
    devMacOld.meta = { machineFingerprint: fpA }
    await devMacOld.connect()
    await devMacOld.upsertSession('ses_mac_a', { title: 'Mac A Session' })
    devMacOld.close()
    await waitFor(() => !env.hub.isOnline(macOld.deviceId), 3000)

    const otherMac = await env.pairDevice('Other-Mac', 'device')
    const devOther = new TestDevice(env, otherMac.token, 'Other-Mac')
    devOther.meta = { machineFingerprint: fpB }
    await devOther.connect()
    await devOther.upsertSession('ses_mac_b', { title: 'Mac B Session' })
    devOther.close()
    await waitFor(() => !env.hub.isOnline(otherMac.deviceId), 3000)

    // Re-pair Mac A under a new deviceId -> adopts macOld (and revokes macOld), never touches otherMac.
    const macNew = await env.pairDevice('Mac-New', 'device')
    const devMacNew = new TestDevice(env, macNew.token, 'Mac-New')
    devMacNew.meta = { machineFingerprint: fpA }
    await devMacNew.connect()
    await waitFor(() => env.hub.isOnline(macNew.deviceId), 3000)

    const sA = (await env.db.query<{ device_id: string }>(`SELECT device_id FROM sessions WHERE id='ses_mac_a'`)).rows[0]
    const sB = (await env.db.query<{ device_id: string }>(`SELECT device_id FROM sessions WHERE id='ses_mac_b'`)).rows[0]
    assert.equal(sA?.device_id, macNew.deviceId, 'same machineFingerprint session must be adopted')
    assert.equal(sB?.device_id, otherMac.deviceId, 'different machineFingerprint session must NEVER be touched')

    const dOld = (await env.db.query<{ revoked_at: string | null; revoked_reason: string | null }>(`SELECT revoked_at, revoked_reason FROM devices WHERE id=$1`, [macOld.deviceId])).rows[0]
    assert.ok(dOld?.revoked_at !== null, 'superseded offline device must be automatically revoked')
    assert.equal(dOld?.revoked_reason, 'superseded_by_reconnected_device')

    // Safety guard: while macNew is STILL actively connected, a second device with the same fingerprint MUST NOT steal from macNew.
    const macThird = await env.pairDevice('Mac-Third', 'device')
    const devMacThird = new TestDevice(env, macThird.token, 'Mac-Third')
    devMacThird.meta = { machineFingerprint: fpA }
    await devMacThird.connect()
    await waitFor(() => env.hub.isOnline(macThird.deviceId), 3000)

    const sAAfterLive = (await env.db.query<{ device_id: string }>(`SELECT device_id FROM sessions WHERE id='ses_mac_a'`)).rows[0]
    assert.equal(sAAfterLive?.device_id, macNew.deviceId, 'must never steal sessions from an actively connected live socket')

    devMacNew.close()
    devMacThird.close()
  } finally {
    await env.close()
  }
})
