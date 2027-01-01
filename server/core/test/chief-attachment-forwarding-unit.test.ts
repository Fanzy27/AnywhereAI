import assert from 'node:assert/strict'
import test from 'node:test'
import { ProtocolError } from '@anywhereai/protocol'
import { resolveSameSessionCachedAttachmentPathHelper, type CachedAttachmentPathResolverDeps } from '../src/chief/tools.ts'

interface FakeAttRow {
  id: string
  sha256: string
  name: string
  kind: 'image' | 'file' | 'paste'
  media_type: string
  size_bytes: number
  session_id: string | null
}

function makeFakeDeps(opts: {
  attachments: FakeAttRow[]
  blobs: Set<string>
  deliveries?: Array<{ sessionId: string; attId: string; status?: 'sending' | 'landed' | 'rejected' | 'failed' | 'unknown' }>
  events?: Array<{ sessionId: string; attId: string }>
}): CachedAttachmentPathResolverDeps {
  return {
    blobExists: (sha256) => opts.blobs.has(sha256),
    db: {
      async query<R extends Record<string, any> = Record<string, any>>(sql: string, params: unknown[] = []): Promise<{ rows: R[]; rowCount?: number | null }> {
        if (sql.includes('FROM attachments')) {
          const candidates = (params[0] as string[]) ?? []
          const rows = opts.attachments.filter((r) => candidates.includes(r.id))
          return { rows: rows as unknown as R[], rowCount: rows.length }
        }
        if (sql.includes('FROM deliveries')) {
          const [sid, attId] = params as [string, string]
          const requiresActiveStatus = sql.includes("status IN ('sending', 'landed')")
          const hit = (opts.deliveries ?? []).some((d) => {
            if (d.sessionId !== sid || d.attId !== attId) return false
            if (!requiresActiveStatus) return true
            const st = d.status ?? 'landed'
            return st === 'sending' || st === 'landed'
          })
          return { rows: (hit ? [{ '?column?': 1 }] : []) as unknown as R[], rowCount: hit ? 1 : 0 }
        }
        if (sql.includes('FROM session_events')) {
          const [sid, attId] = params as [string, string]
          const hit = (opts.events ?? []).some((e) => e.sessionId === sid && e.attId === attId)
          return { rows: (hit ? [{ '?column?': 1 }] : []) as unknown as R[], rowCount: hit ? 1 : 0 }
        }
        return { rows: [], rowCount: 0 }
      },
    },
  }
}

test('resolveSameSessionCachedAttachmentPathHelper resolves macOS, Linux server, Windows, normalized, and multi-underscore IDs strictly for verified caller session', async () => {
  const deps = makeFakeDeps({
    attachments: [
      {
        id: 'att_abc123',
        sha256: 'sha_a',
        name: 'screen.png',
        kind: 'image',
        media_type: 'image/png',
        size_bytes: 1234,
        session_id: 'ses_caller',
      },
      {
        id: 'att_with_under_score',
        sha256: 'sha_u',
        name: 'photo.heic',
        kind: 'image',
        media_type: 'image/png',
        size_bytes: 2345,
        session_id: null,
      },
      {
        id: 'att_ev_only',
        sha256: 'sha_e',
        name: 'log.txt',
        kind: 'file',
        media_type: 'text/plain',
        size_bytes: 99,
        session_id: null,
      },
    ],
    blobs: new Set(['sha_a', 'sha_u', 'sha_e']),
    deliveries: [{ sessionId: 'ses_caller', attId: 'att_with_under_score' }],
    events: [{ sessionId: 'ses_caller', attId: 'att_ev_only' }],
  })

  // 1. macOS ~/.anywhereai/attachments/<sid>/<attId>_<name>
  const macRes = await resolveSameSessionCachedAttachmentPathHelper(
    deps,
    '/Users/alice/.anywhereai/attachments/ses_caller/att_abc123_screen.png',
    'ses_caller',
  )
  assert.deepEqual(macRes, {
    id: 'att_abc123',
    name: 'screen.png',
    kind: 'image',
    mediaType: 'image/png',
    size: 1234,
    ref: '/api/v1/attachments/att_abc123',
  })

  // 2. Linux server /var/lib/anywhereai-chief/home/attachments/<sid>/<attId>_<name>
  const srvRes = await resolveSameSessionCachedAttachmentPathHelper(
    deps,
    '/var/lib/anywhereai-chief/home/attachments/ses_caller/att_abc123_screen.png',
    'ses_caller',
  )
  assert.equal(srvRes?.id, 'att_abc123')

  // 3. Windows path + normalized `.norm.png` + multi-underscore attachment_id authorized via deliveries
  const winRes = await resolveSameSessionCachedAttachmentPathHelper(
    deps,
    'C:\\Users\\alice\\.anywhereai\\attachments\\ses_caller\\att_with_under_score_photo.heic.norm.png',
    'ses_caller',
  )
  assert.equal(winRes?.id, 'att_with_under_score')
  assert.equal(winRes?.ref, '/api/v1/attachments/att_with_under_score')

  // 4. Authorized via session_events user_message
  const evRes = await resolveSameSessionCachedAttachmentPathHelper(
    deps,
    '/Users/alice/.anywhereai/attachments/ses_caller/att_ev_only_log.txt',
    'ses_caller',
  )
  assert.equal(evRes?.id, 'att_ev_only')
})

test('resolveSameSessionCachedAttachmentPathHelper fails closed on cross-session, forged attId, traversal, missing callerSession, and missing blob while passing through ordinary repo fixtures', async () => {
  const deps = makeFakeDeps({
    attachments: [
      {
        id: 'att_secret_other',
        sha256: 'sha_other',
        name: 'secret.png',
        kind: 'image',
        media_type: 'image/png',
        size_bytes: 555,
        session_id: 'ses_other',
      },
      {
        id: 'att_missing_blob',
        sha256: 'sha_gone',
        name: 'gone.png',
        kind: 'image',
        media_type: 'image/png',
        size_bytes: 100,
        session_id: 'ses_caller',
      },
    ],
    blobs: new Set(['sha_other']),
  })

  // Cross-session path under .anywhereai -> E_FORBIDDEN
  await assert.rejects(
    () =>
      resolveSameSessionCachedAttachmentPathHelper(
        deps,
        '/Users/alice/.anywhereai/attachments/ses_other/att_secret_other_secret.png',
        'ses_caller',
      ),
    (err: unknown) => err instanceof ProtocolError && err.code === 'E_FORBIDDEN',
  )

  // Cross-session path under Linux server chief home -> E_FORBIDDEN
  await assert.rejects(
    () =>
      resolveSameSessionCachedAttachmentPathHelper(
        deps,
        '/var/lib/anywhereai-chief/home/attachments/ses_other/att_secret_other_secret.png',
        'ses_caller',
      ),
    (err: unknown) => err instanceof ProtocolError && err.code === 'E_FORBIDDEN',
  )

  // Forged path placing another session's attId under caller's session directory -> E_FORBIDDEN
  await assert.rejects(
    () =>
      resolveSameSessionCachedAttachmentPathHelper(
        deps,
        '/Users/alice/.anywhereai/attachments/ses_caller/att_secret_other_secret.png',
        'ses_caller',
      ),
    (err: unknown) => err instanceof ProtocolError && err.code === 'E_FORBIDDEN',
  )

  // Missing callerSessionId with cached AnywhereAI path -> E_FORBIDDEN
  await assert.rejects(
    () =>
      resolveSameSessionCachedAttachmentPathHelper(
        deps,
        '/Users/alice/.anywhereai/attachments/ses_other/att_secret_other_secret.png',
        undefined,
      ),
    (err: unknown) => err instanceof ProtocolError && err.code === 'E_FORBIDDEN',
  )

  // Path traversal (`..`) -> E_FORBIDDEN
  await assert.rejects(
    () =>
      resolveSameSessionCachedAttachmentPathHelper(
        deps,
        '/Users/alice/.anywhereai/attachments/ses_caller/../ses_other/att_secret_other_secret.png',
        'ses_caller',
      ),
    (err: unknown) => err instanceof ProtocolError && err.code === 'E_FORBIDDEN',
  )

  // Missing blob on Hub -> E_NOT_FOUND
  await assert.rejects(
    () =>
      resolveSameSessionCachedAttachmentPathHelper(
        deps,
        '/Users/alice/.anywhereai/attachments/ses_caller/att_missing_blob_gone.png',
        'ses_caller',
      ),
    (err: unknown) => err instanceof ProtocolError && err.code === 'E_NOT_FOUND',
  )

  // Ordinary project repo path (not AnywhereAI cache and not caller session) returns null so normal device staging proceeds
  const repoFixture = await resolveSameSessionCachedAttachmentPathHelper(
    deps,
    '/Users/alice/myrepo/attachments/fixtures/att_mock_sample.png',
    'ses_caller',
  )
  assert.equal(repoFixture, null)

  // Ordinary unrelated repo path returns null
  const normalFile = await resolveSameSessionCachedAttachmentPathHelper(
    deps,
    '/Users/alice/myrepo/docs/diagram.png',
    'ses_caller',
  )
  assert.equal(normalFile, null)
})

test('resolveSameSessionCachedAttachmentPathHelper rejects rejected/failed deliveries, nested .anywhereai/.dsh cross-session caches, dot-only callerSessionId, and Windows ADS/UNC/trailing-space bypasses', async () => {
  const deps = makeFakeDeps({
    attachments: [
      {
        id: 'att_rejected_only',
        sha256: 'sha_rej',
        name: 'rej.png',
        kind: 'image',
        media_type: 'image/png',
        size_bytes: 200,
        session_id: 'ses_other',
      },
      {
        id: 'att_session_seg',
        sha256: 'sha_ses',
        name: 'doc.png',
        kind: 'image',
        media_type: 'image/png',
        size_bytes: 300,
        session_id: '...',
      },
    ],
    blobs: new Set(['sha_rej', 'sha_ses']),
    deliveries: [
      { sessionId: 'ses_caller', attId: 'att_rejected_only', status: 'rejected' },
      { sessionId: 'ses_caller', attId: 'att_rejected_only', status: 'failed' },
    ],
  })

  // Rejected/failed delivery MUST NOT authorize forwarding
  await assert.rejects(
    () =>
      resolveSameSessionCachedAttachmentPathHelper(
        deps,
        '/Users/alice/.anywhereai/attachments/ses_caller/att_rejected_only_rej.png',
        'ses_caller',
      ),
    (err: unknown) => err instanceof ProtocolError && err.code === 'E_FORBIDDEN',
  )

  // Nested `.anywhereai/dsh/attachments/<nonSesPrefix>/att_*` and `.dsh/attachments/...` MUST fail closed immediately
  for (const badPath of [
    '/Users/alice/.anywhereai/dsh/attachments/custom_other_id/att_rejected_only_rej.png',
    '/Users/alice/.dsh/attachments/custom_other_id/att_rejected_only_rej.png',
    'C:\\Users\\alice\\.anywhereai\\attachments\\ses_caller\\.. \\ses_other\\att_rejected_only_rej.png',
    'C:\\Users\\alice\\.anywhereai\\attachments\\ses_caller\\att_rejected_only_rej.png:Zone.Identifier',
    '\\\\?\\C:\\Users\\alice\\.anywhereai\\attachments\\ses_caller\\att_rejected_only_rej.png',
    '\\??\\C:\\Users\\alice\\.anywhereai\\attachments\\ses_caller\\att_rejected_only_rej.png',
  ]) {
    await assert.rejects(
      () => resolveSameSessionCachedAttachmentPathHelper(deps, badPath, 'ses_caller'),
      (err: unknown) => err instanceof ProtocolError && err.code === 'E_FORBIDDEN',
      `expected E_FORBIDDEN for ${badPath}`,
    )
  }

  // Blank or dot-only callerSessionId MUST NOT collapse into `'session'`
  await assert.rejects(
    () =>
      resolveSameSessionCachedAttachmentPathHelper(
        deps,
        '/Users/alice/.anywhereai/attachments/session/att_session_seg_doc.png',
        '...',
      ),
    (err: unknown) => err instanceof ProtocolError && err.code === 'E_FORBIDDEN',
  )
})
