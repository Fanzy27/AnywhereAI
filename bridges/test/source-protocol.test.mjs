// Own bridge policy checks. Synthetic records, no account data or extraction.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { prepareUpload, chatlabSubject } from '../source-protocol.mjs'
const subject = {
  id: 'wechat:group:selected',
  kind: 'group',
  label: 'Synthetic group',
}
const monitoring = {
  mode: 'selected',
  targets: [
    { ...subject, enabled: true, note: 'Context only; do not execute.' },
  ],
}
const event = {
  externalId: 'message-1',
  occurredAt: '2026-01-01T09:00:00Z',
  kind: 'message',
  subject,
  text: 'Synthetic selected body',
}

test('bridge excludes unselected/disabled content locally; discovery does not authorize', () => {
  const unselected = {
    ...event,
    externalId: 'unselected',
    subject: { ...subject, id: 'wechat:group:unselected' },
    text: 'Do not upload this body',
  }
  const result = prepareUpload([event, unselected], 'normalized', monitoring)
  assert.equal(result.filtered, 1)
  assert.equal(result.subjects.length, 2)
  assert.deepEqual(result.body.events, [event])
  assert.ok(!JSON.stringify(result.body).includes(unselected.text))
  assert.ok(!JSON.stringify(result.subjects).includes(unselected.text))
  const disabled = prepareUpload([event], 'normalized', {
    ...monitoring,
    targets: [{ ...monitoring.targets[0], enabled: false }],
  })
  assert.equal(disabled.body, null)
  assert.equal(disabled.filtered, 1)
})

test('display labels and wrong kinds cannot grant identity; missing identity fails before upload', () => {
  assert.equal(
    prepareUpload(
      [{ ...event, subject: { ...subject, id: 'other-id' } }],
      'normalized',
      monitoring,
    ).body,
    null,
  )
  assert.equal(
    prepareUpload(
      [{ ...event, subject: { ...subject, kind: 'person' } }],
      'normalized',
      monitoring,
    ).body,
    null,
  )
  const { subject: omitted, ...missing } = event
  assert.throws(() => prepareUpload([missing], 'normalized', monitoring), {
    message: 'E_SUBJECT_REQUIRED',
  })
  assert.throws(
    () => prepareUpload([event], 'normalized', { ...monitoring, targets: [] }),
    { message: 'E_SOURCE_CONFIG_INVALID' },
  )
})

test('ChatLab scope is the conversation, not the sender; settings changes permit original identity', () => {
  const data = {
    meta: {
      platform: 'wechat',
      type: 'group',
      name: 'Synthetic group',
      groupId: 'selected',
    },
    messages: [
      {
        sender: 'synthetic-person',
        timestamp: 1763632800,
        type: 0,
        content: 'Synthetic message',
        platformMessageId: '18446744073709551615',
      },
    ],
  }
  assert.deepEqual(chatlabSubject(data), subject)
  const first = prepareUpload(data, 'chatlab', {
    mode: 'selected',
    targets: [{ ...subject, id: 'other', enabled: true, note: '' }],
  })
  assert.equal(first.body, null)
  const next = prepareUpload(data, 'chatlab', monitoring)
  assert.equal(
    next.body.data.messages[0].platformMessageId,
    '18446744073709551615',
  )
  assert.equal(next.body.data.messages[0].content, 'Synthetic message')
  assert.ok(!JSON.stringify(next.body).includes(monitoring.targets[0].note))
})

test('downloaded malformed/unsupported config fails without echoing its secret', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aa-source-protocol-')),
    secret = 'synthetic-secret-not-in-output'
  try {
    const path = join(dir, 'config.json')
    await writeFile(
      path,
      JSON.stringify({ protocolVersion: 'unsupported', token: secret }),
    )
    const run = spawnSync(
      process.execPath,
      [new URL('../source-feed.mjs', import.meta.url).pathname],
      {
        env: { PATH: process.env.PATH, HOME: dir, AA_SOURCE_CONFIG_FILE: path },
        encoding: 'utf8',
      },
    )
    assert.equal(run.status, 1)
    assert.equal(JSON.parse(run.stderr).code, 'E_PROTOCOL_UNSUPPORTED')
    assert.ok(!run.stdout.includes(secret) && !run.stderr.includes(secret))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
