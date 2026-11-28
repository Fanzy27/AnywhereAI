import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, stat, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { makeEnv } from './helpers.ts'
import { commit, getDoc, rewriteLinksInBody } from '../src/docs/index.ts'

const note = (title: string, extra = '') => `---\ntype: note\ncreated: 2026-11-28\n---\n# ${title}\n\n${extra}\n`

test('folders API: create, list, sync snapshot, delete empty & recursive, core-lock protection', async () => {
  const env = await makeEnv()
  try {
    // Create nested empty folder
    const c1 = await env.http('POST', '/api/v1/docs/folders', { body: { path: 'knowledge/papers/rl' } })
    assert.equal(c1.status, 200)
    assert.equal(c1.body.ok, true)
    assert.deepEqual(c1.body.folders, ['knowledge', 'knowledge/papers', 'knowledge/papers/rl'])

    // GET /api/v1/docs/folders returns all ancestor dirs
    const list1 = await env.http('GET', '/api/v1/docs/folders')
    assert.equal(list1.status, 200)
    assert.deepEqual(list1.body.folders, ['knowledge', 'knowledge/papers', 'knowledge/papers/rl'])

    // /api/v1/docs/sync snapshot includes folders and redirects
    const sync1 = await env.http('GET', '/api/v1/docs/sync')
    assert.equal(sync1.status, 200)
    assert.deepEqual(sync1.body.folders, ['knowledge', 'knowledge/papers', 'knowledge/papers/rl'])
    assert.deepEqual(sync1.body.redirects, {})

    // Add a doc inside knowledge/papers/rl
    const w = await commit({ session: 'ui', source: 'human', lang: 'zh', writes: [{ path: 'knowledge/papers/rl/paper-alpha', body: note('Paper-Alpha') }], deletes: [], docScope: [] }, { db: env.db })
    assert.equal(w.ok, true)

    // Non-recursive delete of non-empty folder fails with E_CONFLICT
    const dFail = await env.http('DELETE', '/api/v1/docs/folders', { body: { path: 'knowledge/papers/rl', recursive: false } })
    assert.equal(dFail.status, 409)
    assert.equal(dFail.body.code, 'E_CONFLICT')

    // Deleting a core root is blocked
    const dCore = await env.http('DELETE', '/api/v1/docs/folders', { body: { path: 'projects', recursive: true } })
    assert.equal(dCore.status, 403)
    assert.equal(dCore.body.code, 'E_CORE_LOCKED')

    // Recursive delete removes both child doc and folder, and produces an undoable changeset
    const dOk = await env.http('DELETE', '/api/v1/docs/folders', { body: { path: 'knowledge/papers/rl', recursive: true } })
    assert.equal(dOk.status, 200)
    assert.equal(dOk.body.ok, true)
    assert.ok(dOk.body.changeset_id)
    assert.equal(await getDoc(env.db, 'knowledge/papers/rl/paper-alpha'), null)
    assert.deepEqual(dOk.body.folders, ['knowledge', 'knowledge/papers'])
  } finally {
    await env.close()
  }
})

test('POST /api/v1/docs/move: moves owner doc + subtree atomically, rewrites wikilinks, records redirects, and reverts cleanly', async () => {
  const env = await makeEnv()
  try {
    const deps = { db: env.db }
    const write = async (path: string, body: string) => {
      const r = await commit({ session: 'ui', source: 'human', lang: 'zh', writes: [{ path, body }], deletes: [], docScope: [] }, deps)
      assert.equal(r.ok, true, JSON.stringify(r))
    }

    await write('projects/alpha', note('Alpha', 'See [[projects/alpha/log|日志]] and ![[projects/alpha/sub#结果]]'))
    await write('projects/alpha/log', note('Alpha Log', 'Back to [[projects/alpha]]'))
    await write('projects/alpha/sub', note('Alpha Sub', '## 结果\nOK'))
    await write('knowledge/overview', note('Overview', [
      'Active: [[projects/alpha|Alpha]] and [[projects/alpha/sub]].',
      '```md',
      '[[projects/alpha]] inside fence should stay verbatim',
      '```',
    ].join('\n')))

    // Reject cycle (moving into own subtree)
    const cyc = await env.http('POST', '/api/v1/docs/move', { body: { from: 'projects/alpha', to: 'projects/alpha/nested' } })
    assert.equal(cyc.status, 422)
    assert.equal(cyc.body.code, 'E_MOVE_CYCLE')

    // Reject core root rename
    const coreLock = await env.http('POST', '/api/v1/docs/move', { body: { from: 'projects', to: 'my-projects' } })
    assert.equal(coreLock.status, 403)
    assert.equal(coreLock.body.code, 'E_CORE_LOCKED')

    // Move owner doc `projects/alpha` -> `projects/omega` (UTF-8 or ASCII both supported)
    const mv = await env.http('POST', '/api/v1/docs/move', { body: { from: 'projects/alpha', to: 'projects/omega' } })
    assert.equal(mv.status, 200)
    assert.equal(mv.body.ok, true)
    assert.ok(mv.body.changeset_id)
    assert.deepEqual(
      mv.body.moved.map((x: { from: string; to: string }) => [x.from, x.to]),
      [
        ['projects/alpha', 'projects/omega'],
        ['projects/alpha/log', 'projects/omega/log'],
        ['projects/alpha/sub', 'projects/omega/sub'],
      ],
    )
    assert.deepEqual(mv.body.updatedLinks, ['knowledge/overview'])

    // Old docs gone, new docs present with internal links rewritten
    assert.equal(await getDoc(env.db, 'projects/alpha'), null)
    const omega = await getDoc(env.db, 'projects/omega')
    assert.ok(omega?.body.includes('[[projects/omega/log|日志]]'))
    assert.ok(omega?.body.includes('![[projects/omega/sub#结果]]'))
    const omegaLog = await getDoc(env.db, 'projects/omega/log')
    assert.ok(omegaLog?.body.includes('[[projects/omega]]'))

    // Referencing doc updated outside code fences only
    const ov = await getDoc(env.db, 'knowledge/overview')
    assert.ok(ov?.body.includes('[[projects/omega|Alpha]]'))
    assert.ok(ov?.body.includes('[[projects/omega/sub]]'))
    assert.ok(ov?.body.includes('[[projects/alpha]] inside fence should stay verbatim'))

    // Redirects recorded and returned in /api/v1/docs/sync
    const sync = await env.http('GET', '/api/v1/docs/sync')
    assert.equal(sync.body.redirects['projects/alpha'], 'projects/omega')
    assert.equal(sync.body.redirects['projects/alpha/sub'], 'projects/omega/sub')

    // 1-click revert restores old paths and old links atomically
    const rev = await env.http('POST', `/api/v1/docs/revert/${encodeURIComponent(mv.body.changeset_id)}`, { body: { session: 'ui' } })
    assert.equal(rev.status, 200)
    assert.equal(rev.body.ok, true)
    assert.ok(await getDoc(env.db, 'projects/alpha'))
    assert.equal(await getDoc(env.db, 'projects/omega'), null)
    const ovRestored = await getDoc(env.db, 'knowledge/overview')
    assert.ok(ovRestored?.body.includes('[[projects/alpha|Alpha]]'))
  } finally {
    await env.close()
  }
})

test('MarkdownVault mirrors created empty folders to disk and scans externally created empty folders into DB', async () => {
  const base = await mkdtemp(join(tmpdir(), 'aa-vault-folders-'))
  const vaultRoot = join(base, 'vault')
  const env = await makeEnv({ AA_VAULT: vaultRoot, AA_DATA_DIR: join(base, 'data') })
  try {
    const c = await env.http('POST', '/api/v1/docs/folders', { body: { path: 'knowledge/notes-empty' } })
    assert.equal(c.status, 200)
    const st = await stat(join(vaultRoot, 'knowledge', 'notes-empty'))
    assert.equal(st.isDirectory(), true)

    // Externally created empty folder on disk gets picked up on scan
    await mkdir(join(vaultRoot, 'reading-room'), { recursive: true })
    await env.core.vault!.scan()
    const list = await env.http('GET', '/api/v1/docs/folders')
    assert.ok(list.body.folders.includes('reading-room'))
  } finally {
    await env.close()
    await rm(base, { recursive: true, force: true })
  }
})

test('rewriteLinksInBody rewrites aliases, sections, and embeds without touching fenced code', () => {
  const map = new Map([['a/b', 'c/d']])
  const input = 'Link [[a/b]], [[a/b|Alias]], [[a/b#Sec]], ![[a/b#S2]].\n```\n[[a/b]]\n```\n'
  const out = rewriteLinksInBody(input, map)
  assert.equal(out, 'Link [[c/d]], [[c/d|Alias]], [[c/d#Sec]], ![[c/d#S2]].\n```\n[[a/b]]\n```\n')
})
