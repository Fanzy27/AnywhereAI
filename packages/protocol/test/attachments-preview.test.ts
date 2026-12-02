import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  ATTACHMENT_LIMITS,
  ATTACHMENT_RETENTION_LIMITS,
  FILE_RAW_MAX_BYTES,
  FILE_DOWNLOAD_MAX_BYTES,
  fileMimeTypeForPath,
  AcceptanceFileLinkSchema,
  SessionMetaSchema,
  AgentEventSchema,
  SessionEventDraftSchema,
  sealEvent,
} from '../src/index.ts'
import { fromAgentEvent, toAgentEvents } from '../src/web-bridge.ts'

test('ATTACHMENT_LIMITS & file download limits export expected 100 MiB bounds', () => {
  assert.equal(ATTACHMENT_LIMITS.maxBytes, 100 * 1024 * 1024)
  assert.equal(ATTACHMENT_LIMITS.maxImageBytes, 10 * 1024 * 1024)
  assert.equal(ATTACHMENT_LIMITS.maxPasteBytes, 2 * 1024 * 1024)
  assert.equal(ATTACHMENT_LIMITS.maxCount, 20)
  assert.equal(ATTACHMENT_RETENTION_LIMITS.defaultDays, 3)
  assert.equal(ATTACHMENT_RETENTION_LIMITS.minDays, 1)
  assert.equal(ATTACHMENT_RETENTION_LIMITS.maxDays, 3650)
  assert.equal(FILE_RAW_MAX_BYTES, 50 * 1024 * 1024)
  assert.equal(FILE_DOWNLOAD_MAX_BYTES, 100 * 1024 * 1024)
})

test('fileMimeTypeForPath maps desktop/mobile installer extensions and AcceptanceFileLinkSchema supports Hub-hosted files', () => {
  assert.equal(fileMimeTypeForPath('/dist/AnywhereAI.dmg'), 'application/x-apple-diskimage')
  assert.equal(fileMimeTypeForPath('/dist/AnywhereAI.pkg'), 'application/x-newton-compatible-pkg')
  assert.equal(fileMimeTypeForPath('/dist/app-release.apk'), 'application/vnd.android.package-archive')
  assert.equal(fileMimeTypeForPath('/dist/setup.exe'), 'application/vnd.microsoft.portable-executable')
  assert.equal(fileMimeTypeForPath('/dist/setup.msi'), 'application/x-msi')
  assert.equal(fileMimeTypeForPath('/dist/app.deb'), 'application/vnd.debian.binary-package')
  assert.equal(fileMimeTypeForPath('/dist/app.rpm'), 'application/x-rpm')
  assert.equal(fileMimeTypeForPath('/dist/app.AppImage'), 'application/octet-stream')
  assert.equal(fileMimeTypeForPath('/dist/app.ipa'), 'application/octet-stream')

  const hubHosted = AcceptanceFileLinkSchema.safeParse({
    attachmentId: 'att_abc123',
    name: 'AnywhereAI-1.0.dmg',
    title: 'macOS 安装包',
    size: 85_000_000,
    sha256: 'a'.repeat(64),
  })
  assert.equal(hubHosted.success, true)

  const deviceHosted = AcceptanceFileLinkSchema.safeParse({
    deviceId: 'dev_mac',
    path: '/Users/dev/dist/AnywhereAI-1.0.dmg',
    size: 85_000_000,
  })
  assert.equal(deviceHosted.success, true)

  const invalid = AcceptanceFileLinkSchema.safeParse({ label: 'orphan' })
  assert.equal(invalid.success, false)
})

test('web-bridge preserves mediaType and ref additively while remaining backward compatible', () => {
  const withRef = AgentEventSchema.parse({
    t: 'user',
    at: 1_700_000_000_000,
    id: 'u-att-1',
    text: '',
    attachments: [
      { id: 'att_1', name: 'shot.png', kind: 'image', mediaType: 'image/png', size: 1234, ref: '/api/v1/attachments/att_1' },
      { id: 'att_2', name: 'notes.txt', kind: 'file', size: 42 },
    ],
  })
  const drafts = fromAgentEvent(withRef, { sessionId: 'ses-1' })
  assert.equal(drafts.length, 1)
  assert.ok(SessionEventDraftSchema.safeParse(drafts[0]).success)
  const projected = toAgentEvents([sealEvent(drafts[0]!, 1)])
  assert.equal(projected.length, 1)
  const u = projected[0]!
  assert.equal(u.t, 'user')
  if (u.t === 'user') {
    assert.deepEqual(u.attachments, [
      { id: 'att_1', name: 'shot.png', kind: 'image', mediaType: 'image/png', size: 1234, ref: '/api/v1/attachments/att_1' },
      { id: 'att_2', name: 'notes.txt', kind: 'file', size: 42 },
    ])
  }
})

test('SessionMetaSchema accepts lastPreview up to 300 chars and rejects longer values', () => {
  const ok = SessionMetaSchema.safeParse({
    id: 'ses_123',
    agentId: 'ag_1',
    title: 'Demo',
    state: 'idle',
    startedBy: 'you',
    writes: false,
    lastPreview: 'a'.repeat(300),
  })
  assert.ok(ok.success)
  assert.equal(ok.data.lastPreview?.length, 300)

  const tooLong = SessionMetaSchema.safeParse({
    id: 'ses_123',
    agentId: 'ag_1',
    title: 'Demo',
    state: 'idle',
    startedBy: 'you',
    writes: false,
    lastPreview: 'a'.repeat(301),
  })
  assert.equal(tooLong.success, false)
})
