import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeEnv, TestDevice } from './helpers.ts'
import { onDocCommitted } from '../src/docs/commit.ts'
import { markGuideRead } from '../src/docs/guides.ts'

const note = (title: string, extra = '') => `---\ntype: note\ncreated: 2026-11-29\n---\n# ${title}\n\n${extra}\n`
const guide = `---\ntype: guide\ncreated: 2026-11-29\n---\n# Rules\nRead before writing.\n`

test('MarkdownVault: concurrent commit() during scanOnce() (inScan=true) is queued and mirrored without deadlock or E_STALE_BASE', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aa-vault-race-'))
  const vaultDir = join(root, 'vault')
  const env = await makeEnv({ AA_VAULT: vaultDir, AA_DATA_DIR: join(root, 'data'), AA_DOC_WRITES_PER_MIN: '500' })
  let off: (() => void) | undefined
  try {
    const seed = await env.http('POST', '/api/v1/docs/commit', {
      body: {
        session: 'system',
        lang: 'en',
        writes: [
          { path: 'AGENTS.md', body: guide },
          { path: 'notes/existing', body: note('Existing', 'v1') },
        ],
      },
    })
    assert.equal(seed.status, 200)
    assert.equal(seed.body.ok, true)

    await markGuideRead('vault-files', 'vault-files', 'AGENTS.md', env.db)

    const concurrentBody = note('Concurrent', 'written during inScan')
    const updatedExistingBody = note('Existing', 'v2 from http during inScan')
    let concurrentReq: Promise<{ status: number; body: any }> | undefined

    // Register listener BEFORE writing trigger.md so the 250ms background scan timer cannot race ahead of it.
    off = onDocCommitted(env.db, (paths) => {
      if (paths.includes('notes/trigger') && !concurrentReq) {
        // Fires synchronously while scanOnce() holds inScan=true (outside DB lock).
        concurrentReq = env.http('POST', '/api/v1/docs/commit', {
          body: {
            session: 'ui',
            lang: 'en',
            writes: [
              { path: 'notes/concurrent', base_revision: 0, body: concurrentBody },
              { path: 'notes/existing', base_revision: 1, body: updatedExistingBody },
            ],
          },
        })
      }
    })

    // Write a new file on disk so scanOnce() enters commit() with inScan=true.
    await writeFile(join(vaultDir, 'notes/trigger.md'), note('Trigger', 'from disk'))

    await env.core.vault!.scan()
    assert.ok(concurrentReq, 'concurrent commit should have been triggered during scanOnce')
    const res = await concurrentReq!
    assert.equal(res.status, 200)
    assert.equal(res.body.ok, true)

    // Wait for any asynchronous drain if needed; scan() already drains pendingSync before resolving.
    assert.equal(await readFile(join(vaultDir, 'notes/concurrent.md'), 'utf8'), concurrentBody)
    assert.equal(await readFile(join(vaultDir, 'notes/existing.md'), 'utf8'), updatedExistingBody)
    assert.deepEqual(env.core.vault!.diagnostics(), [])
  } finally {
    off?.()
    await env.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('MarkdownVault RC-7: observe() during active scanOnce() + immediate back-to-back observe() advances rev 1->2->3 with 0 E_STALE_BASE / E_GUIDE_UNREAD', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aa-vault-rc7-a-'))
  const vaultDir = join(root, 'vault')
  const env = await makeEnv({ AA_VAULT: vaultDir, AA_DATA_DIR: join(root, 'data'), AA_DOC_WRITES_PER_MIN: '500' })
  let dev: TestDevice | undefined
  let off: (() => void) | undefined
  try {
    const seed = await env.http('POST', '/api/v1/docs/commit', {
      body: {
        session: 'system',
        lang: 'en',
        writes: [
          { path: 'AGENTS.md', body: guide },
          { path: 'projects/AGENTS.md', body: guide },
          { path: 'projects/first-paper', body: note('First Paper', 'v1') },
        ],
      },
    })
    assert.equal(seed.body.ok, true)

    const paired = await env.pairDevice('vault-rc7-a')
    dev = new TestDevice(env, paired.token, 'vault-rc7-a')
    await dev.connect()
    await dev.upsertSession('ses_rc7_a', { agentId: 'chief' })
    // Grant vault-files only root AGENTS.md (so notes/trigger commits during scanOnce), NOT projects/AGENTS.md
    // (mirroring production where vault-files cannot steal agent commits under projects/).
    await markGuideRead('vault-files', 'vault-files', 'AGENTS.md', env.db)

    // Record guide reads for the agent session via observe()
    await dev.rpc('core.vault.observe', {
      sessionId: 'ses_rc7_a',
      reads: [
        { path: 'AGENTS.md', body: guide },
        { path: 'projects/AGENTS.md', body: guide },
      ],
      writes: [],
    })

    await mkdir(join(vaultDir, 'notes'), { recursive: true })
    const body2 = note('First Paper', 'v2 from edit #1')
    const body3 = note('First Paper', 'v3 from edit #2')
    let edit1Promise: Promise<any> | undefined
    let edit2Promise: Promise<any> | undefined

    // Register listener BEFORE writing trigger.md so the 250ms background scan timer cannot race ahead of it.
    off = onDocCommitted(env.db, (paths) => {
      if (paths.includes('notes/trigger') && !edit1Promise) {
        // Triggered while scanOnce() has inScan=true
        edit1Promise = (async () => {
          await writeFile(join(vaultDir, 'projects/first-paper.md'), body2)
          return dev!.rpc('core.vault.observe', {
            sessionId: 'ses_rc7_a',
            reads: [],
            writes: [{ path: 'projects/first-paper', body: body2 }],
          })
        })()
        edit2Promise = edit1Promise.then(async () => {
          await writeFile(join(vaultDir, 'projects/first-paper.md'), body3)
          return dev!.rpc('core.vault.observe', {
            sessionId: 'ses_rc7_a',
            reads: [],
            writes: [{ path: 'projects/first-paper', body: body3 }],
          })
        })
      }
    })

    // Write trigger file so scanOnce() enters inScan=true, then fire back-to-back native edits without base_revision
    await writeFile(join(vaultDir, 'notes/trigger.md'), note('Trigger', 'kick scan'))

    await env.core.vault!.scan()
    assert.ok(edit1Promise && edit2Promise)
    const r1 = await edit1Promise
    const r2 = await edit2Promise
    assert.equal(r1.accepted, 1, JSON.stringify(r1))
    assert.equal(r1.results[0].revisions[0].revision, 2)
    assert.equal(r2.accepted, 1, JSON.stringify(r2))
    assert.equal(r2.results[0].revisions[0].revision, 3)

    // Subsequent scan must NOT emit E_GUIDE_UNREAD or E_STALE_BASE
    await env.core.vault!.scan()
    assert.equal(await readFile(join(vaultDir, 'projects/first-paper.md'), 'utf8'), body3)
    assert.deepEqual(env.core.vault!.diagnostics(), [])
  } finally {
    off?.()
    dev?.close()
    await env.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('MarkdownVault RC-7: DB commit (e.g. Monitor auto_append) followed immediately by native observe() succeeds cleanly', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aa-vault-rc7-b-'))
  const vaultDir = join(root, 'vault')
  const env = await makeEnv({ AA_VAULT: vaultDir, AA_DATA_DIR: join(root, 'data'), AA_DOC_WRITES_PER_MIN: '500' })
  let dev: TestDevice | undefined
  try {
    await env.http('POST', '/api/v1/docs/commit', {
      body: {
        session: 'system',
        lang: 'en',
        writes: [
          { path: 'AGENTS.md', body: guide },
          { path: 'projects/alpha', body: note('Alpha', 'v1') },
        ],
      },
    })
    const paired = await env.pairDevice('vault-rc7-b')
    dev = new TestDevice(env, paired.token, 'vault-rc7-b')
    await dev.connect()
    await dev.upsertSession('ses_rc7_b', { agentId: 'chief' })
    await dev.rpc('core.vault.observe', { sessionId: 'ses_rc7_b', reads: [{ path: 'AGENTS.md', body: guide }], writes: [] })

    // DB-side commit bumps rev 1 -> 2
    const dbUpd = await env.http('POST', '/api/v1/docs/commit', {
      body: { session: 'system', lang: 'en', writes: [{ path: 'projects/alpha', base_revision: 1, body: note('Alpha', 'v2 from monitor') }] },
    })
    assert.equal(dbUpd.body.ok, true)

    // Native agent edits disk and calls observe() without base_revision -> must succeed rev 2 -> 3
    const body3 = note('Alpha', 'v2 from monitor\nv3 from chief')
    await writeFile(join(vaultDir, 'projects/alpha.md'), body3)
    const obs = await dev.rpc('core.vault.observe', {
      sessionId: 'ses_rc7_b',
      reads: [],
      writes: [{ path: 'projects/alpha', body: body3 }],
    })
    assert.equal(obs.accepted, 1, JSON.stringify(obs))
    assert.equal(obs.results[0].revisions[0].revision, 3)
    assert.deepEqual(env.core.vault!.diagnostics(), [])
  } finally {
    dev?.close()
    await env.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('MarkdownVault RC-7: genuine external human disk edit conflicting with UI commit is still preserved with E_STALE_BASE', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aa-vault-rc7-c-'))
  const vaultDir = join(root, 'vault')
  const env = await makeEnv({ AA_VAULT: vaultDir, AA_DATA_DIR: join(root, 'data'), AA_DOC_WRITES_PER_MIN: '500' })
  try {
    await env.http('POST', '/api/v1/docs/commit', {
      body: {
        session: 'system',
        lang: 'en',
        writes: [
          { path: 'AGENTS.md', body: guide },
          { path: 'notes/human', body: note('Human', 'v1') },
        ],
      },
    })
    // External human modifies file on disk without going through observe()
    const humanLocal = note('Human', 'unsaved human edit on disk')
    await writeFile(join(vaultDir, 'notes/human.md'), humanLocal)

    // Concurrent UI commit bumps DB to rev 2
    const uiUpd = await env.http('POST', '/api/v1/docs/commit', {
      body: { session: 'ui', lang: 'en', writes: [{ path: 'notes/human', base_revision: 1, body: note('Human', 'v2 from UI') }] },
    })
    assert.equal(uiUpd.body.ok, true)

    // Human local disk edit MUST be preserved (never silently clobbered) and flagged E_STALE_BASE
    assert.equal(await readFile(join(vaultDir, 'notes/human.md'), 'utf8'), humanLocal)
    assert.ok(env.core.vault!.diagnostics().some((i) => i.path === 'notes/human' && i.code === 'E_STALE_BASE'))
  } finally {
    await env.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('MarkdownVault RC-7: external HTTP revert overlapping active scanOnce() waits for disk mirror before resolving HTTP 200', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aa-vault-rc7-revert-'))
  const vaultDir = join(root, 'vault')
  const env = await makeEnv({ AA_VAULT: vaultDir, AA_DATA_DIR: join(root, 'data'), AA_DOC_WRITES_PER_MIN: '500' })
  let off: (() => void) | undefined
  try {
    const v1 = note('RevertTarget', 'v1 original')
    const v2 = note('RevertTarget', 'v2 updated')
    const seed = await env.http('POST', '/api/v1/docs/commit', {
      body: {
        session: 'system',
        lang: 'en',
        writes: [
          { path: 'AGENTS.md', body: guide },
          { path: 'notes/rev-target', body: v1 },
        ],
      },
    })
    assert.equal(seed.body.ok, true)
    const upd = await env.http('POST', '/api/v1/docs/commit', {
      body: {
        session: 'ui',
        lang: 'en',
        writes: [{ path: 'notes/rev-target', base_revision: 1, body: v2 }],
      },
    })
    assert.equal(upd.body.ok, true)
    const cs2 = upd.body.changeset_id as string
    assert.equal(await readFile(join(vaultDir, 'notes/rev-target.md'), 'utf8'), v2)

    await markGuideRead('vault-files', 'vault-files', 'AGENTS.md', env.db)

    let revertCheckedDisk: Promise<string> | undefined
    off = onDocCommitted(env.db, (paths) => {
      if (paths.includes('notes/trigger') && !revertCheckedDisk) {
        // Fires while scanOnce() is active (inScan=true). External HTTP revert MUST wait for syncFromDbOnce
        // before HTTP 200 resolves, so reading disk immediately after revert returns v1 without racing.
        revertCheckedDisk = (async () => {
          const rev = await env.http('POST', `/api/v1/docs/revert/${cs2}`, { body: { session: 'ui' } })
          assert.equal(rev.status, 200)
          assert.equal(rev.body.ok, true)
          return readFile(join(vaultDir, 'notes/rev-target.md'), 'utf8')
        })()
      }
    })

    await writeFile(join(vaultDir, 'notes/trigger.md'), note('Trigger', 'kick scan during revert'))
    await env.core.vault!.scan()
    assert.ok(revertCheckedDisk, 'revert should have fired during active scanOnce')
    assert.equal(await revertCheckedDisk!, v1)
    assert.deepEqual(env.core.vault!.diagnostics(), [])
  } finally {
    off?.()
    await env.close()
    await rm(root, { recursive: true, force: true })
  }
})
