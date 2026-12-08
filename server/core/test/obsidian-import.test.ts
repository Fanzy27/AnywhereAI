import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { deflateRawSync } from 'node:zlib'
import { makeEnv, stopShared, type Env } from './helpers.ts'

let env: Env
let clientToken: string
let deviceToken: string

before(async () => {
  env = await makeEnv({ AA_DOC_WRITES_PER_MIN: '500' })
  clientToken = (await env.pairDevice('obs-cli', 'client', 'write')).token
  deviceToken = (await env.pairDevice('obs-dev', 'device', 'write')).token
})

after(async () => {
  await env.close()
  await stopShared()
})

/** Build a valid standard .zip buffer in memory (method 8 deflate for .md/.base, method 0 store for others). */
function buildZip(entries: { name: string; content: Buffer; deflate?: boolean }[]): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8')
    const method = e.deflate !== false ? 8 : 0
    const comp = method === 8 ? deflateRawSync(e.content) : e.content

    const lfh = Buffer.alloc(30)
    lfh.writeUInt32LE(0x04034b50, 0)
    lfh.writeUInt16LE(20, 4)
    lfh.writeUInt16LE(0, 6)
    lfh.writeUInt16LE(method, 8)
    lfh.writeUInt16LE(0, 10)
    lfh.writeUInt16LE(0, 12)
    lfh.writeUInt32LE(0, 14)
    lfh.writeUInt32LE(comp.length, 18)
    lfh.writeUInt32LE(e.content.length, 22)
    lfh.writeUInt16LE(nameBuf.length, 26)
    lfh.writeUInt16LE(0, 28)

    localParts.push(lfh, nameBuf, comp)

    const cdh = Buffer.alloc(46)
    cdh.writeUInt32LE(0x02014b50, 0)
    cdh.writeUInt16LE(20, 4)
    cdh.writeUInt16LE(20, 6)
    cdh.writeUInt16LE(0, 8)
    cdh.writeUInt16LE(method, 10)
    cdh.writeUInt16LE(0, 12)
    cdh.writeUInt16LE(0, 14)
    cdh.writeUInt32LE(0, 16)
    cdh.writeUInt32LE(comp.length, 20)
    cdh.writeUInt32LE(e.content.length, 24)
    cdh.writeUInt16LE(nameBuf.length, 28)
    cdh.writeUInt16LE(0, 30)
    cdh.writeUInt16LE(0, 32)
    cdh.writeUInt16LE(0, 34)
    cdh.writeUInt16LE(0, 36)
    cdh.writeUInt32LE(0, 38)
    cdh.writeUInt32LE(offset, 42)

    centralParts.push(cdh, nameBuf)
    offset += lfh.length + nameBuf.length + comp.length
  }

  const cdBuf = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...localParts, cdBuf, eocd])
}

test('obsidian preview + atomic single-changeset apply from .zip + sealed isolation + one-click revert', async () => {
  const zip = buildZip([
    { name: 'MyVault/.obsidian/app.json', content: Buffer.from('{}') },
    { name: 'MyVault/_private/credentials.md', content: Buffer.from('# Credentials\n\nTop secret token.\n') },
    { name: 'MyVault/20_Projects/Apollo.md', content: Buffer.from('---\ncreated: 2026-11-20\n---\n# Apollo\n\n- [ ] Ship release 🆔 t1 📅 2026-11-30 ⏫\n') },
    { name: 'MyVault/Daily/2026-11-28.md', content: Buffer.from('# 2026-11-28\n\n- 10:00 - 11:00 Review\n') },
    { name: 'MyVault/Tasks.base', content: Buffer.from('source: tasks\nfilters:\n  - done == false\n') },
    { name: 'MyVault/Graph.base', content: Buffer.from('{"views":[{"type":"cards"}],"formulas":{"x":"1"}}') },
    { name: 'MyVault/files/cover.png', content: Buffer.from('PNGDATA'), deflate: false },
  ])
  const zipBase64 = zip.toString('base64')

  // Device token cannot import Obsidian vaults
  const devForbidden = await env.http('POST', '/api/v1/docs/import/obsidian/preview', {
    token: deviceToken,
    body: { zipBase64, lang: 'en' },
  })
  assert.equal(devForbidden.status, 403)

  // Preview
  const prev = await env.http('POST', '/api/v1/docs/import/obsidian/preview', {
    token: clientToken,
    body: { zipBase64, lang: 'en' },
  })
  assert.equal(prev.status, 200)
  assert.equal(prev.body.ok, true)
  assert.equal(prev.body.summary.sealedCount, 1)
  assert.equal(prev.body.summary.baseConvertedCount, 1)
  assert.equal(prev.body.summary.unconvertedBasesCount, 1)
  assert.equal(prev.body.summary.tasksConvertedCount, 1)
  assert.equal(prev.body.summary.dayPlannerCount, 1)
  assert.equal(prev.body.summary.attachmentCount, 1)
  assert.equal(prev.body.summary.calendarDocs, 1)

  // Apply
  const apply = await env.http('POST', '/api/v1/docs/import/obsidian/apply', {
    token: clientToken,
    body: { zipBase64, lang: 'en', session: 'ui' },
  })
  assert.equal(apply.status, 200)
  assert.equal(apply.body.ok, true)
  assert.ok(apply.body.changesetId)
  assert.equal(apply.body.changesetId, apply.body.undoId)
  assert.equal(apply.body.sealedCount, 1)
  assert.ok(apply.body.folders.includes('sealed'))
  assert.ok(apply.body.folders.includes('projects'))

  // Verify sealed doc has agent_access = 'none' and is invisible to device token
  const sealedRow = (await env.db.query<{ agent_access: string }>(`SELECT agent_access FROM documents WHERE path = 'sealed/credentials'`)).rows[0]
  assert.equal(sealedRow?.agent_access, 'none')
  const devReadSealed = await env.http('GET', '/api/v1/docs/sealed/credentials', { token: deviceToken })
  assert.equal(devReadSealed.status, 404)

  // Verify calendar doc was written with extracted Day Planner event
  const calDoc = await env.http('GET', '/api/v1/docs/calendar/2026-11', { token: clientToken })
  assert.equal(calDoc.status, 200)
  assert.match(calDoc.body.doc.body, /2026-11-28 10:00-11:00 Review/)

  // One-click revert removes every imported document cleanly
  const rev = await env.http('POST', `/api/v1/docs/revert/${apply.body.undoId}`, {
    token: clientToken,
    body: { session: 'ui' },
  })
  assert.equal(rev.status, 200)
  assert.equal(rev.body.ok, true)
  const afterRev = await env.http('GET', '/api/v1/docs/projects/Apollo', { token: clientToken })
  assert.equal(afterRev.status, 404)
})

test('obsidian apply supports >200 docs in ONE atomic changeset and handles skip/rename collisions', async () => {
  const bulkFiles = Array.from({ length: 215 }, (_, i) => ({
    path: `Notes/note-${String(i).padStart(3, '0')}.md`,
    content: `# Note ${String(i)}\n\nBulk import item ${String(i)}.\n`,
  }))

  const bulkApply = await env.http('POST', '/api/v1/docs/import/obsidian/apply', {
    token: clientToken,
    body: { files: bulkFiles, lang: 'en', session: 'ui' },
  })
  assert.equal(bulkApply.status, 200)
  assert.equal(bulkApply.body.ok, true)
  assert.equal(bulkApply.body.importedCount, 215)

  // Collision strategy: rename
  const renameApply = await env.http('POST', '/api/v1/docs/import/obsidian/apply', {
    token: clientToken,
    body: {
      files: [{ path: 'Notes/note-000.md', content: '# Note 0 duplicate\n' }],
      lang: 'en',
      collisionStrategy: 'rename',
      session: 'ui',
    },
  })
  assert.equal(renameApply.status, 200)
  assert.equal(renameApply.body.renamedCount, 1)
  assert.equal(renameApply.body.imported[0].targetPath, 'knowledge/note-000-imported')

  // Collision strategy: skip
  const skipApply = await env.http('POST', '/api/v1/docs/import/obsidian/apply', {
    token: clientToken,
    body: {
      files: [{ path: 'Notes/note-000.md', content: '# Note 0 duplicate 2\n' }],
      lang: 'en',
      collisionStrategy: 'skip',
      session: 'ui',
    },
  })
  assert.equal(skipApply.status, 200)
  assert.equal(skipApply.body.importedCount, 0)
  assert.equal(skipApply.body.skippedCount, 1)
})
