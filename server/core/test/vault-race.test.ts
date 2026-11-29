import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeEnv } from './helpers.ts'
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

    // Write a new file on disk so scanOnce() enters commit() with inScan=true.
    await writeFile(join(vaultDir, 'notes/trigger.md'), note('Trigger', 'from disk'))

    const concurrentBody = note('Concurrent', 'written during inScan')
    const updatedExistingBody = note('Existing', 'v2 from http during inScan')
    let concurrentReq: Promise<{ status: number; body: any }> | undefined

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
