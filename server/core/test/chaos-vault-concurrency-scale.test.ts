import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { MEMORY_PATH, VAULT_ATLAS_START, parseTodos } from '@anywhereai/docs'
import { makeEnv, stopShared } from './helpers.ts'
import { commit, onDocCommitted } from '../src/docs/commit.ts'
import { revert } from '../src/docs/revert.ts'
import { movePath } from '../src/docs/move.ts'
import { getDoc, searchDocs } from '../src/docs/query.ts'
import { markGuideRead } from '../src/docs/guides.ts'
import { readObsidianZip } from '../src/docs/obsidian-zip.ts'
import { listRedirects } from '../src/docs/folders.ts'
import { createCjkBigramTokenizer } from '../src/docs/tokenize.ts'

after(async () => { await stopShared() })

const note = (title: string, extra = '') => `---\ntype: note\ncreated: 2026-12-01\n---\n# ${title}\n\n${extra}\n`
const guide = `---\ntype: guide\ncreated: 2026-12-01\n---\n# Guide\nRead before writing.\n`

function buildZip(entries: { name: string; content: Buffer; deflate?: boolean; fakeUncompSize?: number }[]): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8')
    const method = e.deflate !== false ? 8 : 0
    const comp = method === 8 ? deflateRawSync(e.content) : e.content
    const declaredUncomp = e.fakeUncompSize ?? e.content.length

    const lfh = Buffer.alloc(30)
    lfh.writeUInt32LE(0x04034b50, 0)
    lfh.writeUInt16LE(20, 4)
    lfh.writeUInt16LE(method, 8)
    lfh.writeUInt32LE(comp.length, 18)
    lfh.writeUInt32LE(declaredUncomp, 22)
    lfh.writeUInt16LE(nameBuf.length, 26)
    localParts.push(lfh, nameBuf, comp)

    const cdh = Buffer.alloc(46)
    cdh.writeUInt32LE(0x02014b50, 0)
    cdh.writeUInt16LE(20, 4)
    cdh.writeUInt16LE(20, 6)
    cdh.writeUInt16LE(method, 10)
    cdh.writeUInt32LE(comp.length, 20)
    cdh.writeUInt32LE(declaredUncomp, 24)
    cdh.writeUInt16LE(nameBuf.length, 28)
    cdh.writeUInt32LE(offset, 42)
    centralParts.push(cdh, nameBuf)
    offset += lfh.length + nameBuf.length + comp.length
  }
  const cdBuf = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...localParts, cdBuf, eocd])
}

test('Chaos 1: 24 concurrent writers hammering the SAME document with optimistic base_revision lose zero updates and suffer zero deadlocks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aa-chaos-commit-'))
  const env = await makeEnv({
    AA_VAULT: join(root, 'vault'),
    AA_DATA_DIR: join(root, 'data'),
    AA_DOC_WRITES_PER_MIN: '5000',
    AA_REST_RATE_PER_MIN: '5000',
  })
  try {
    const seed = await commit(
      {
        session: 'system',
        source: 'human',
        lang: 'en',
        writes: [{ path: 'projects/hot-doc', body: note('Hot Doc', '## Todos\n- [ ] Seed <!-- todo:td_0 by=human -->'), base_revision: 0 }],
        deletes: [],
        docScope: [],
      },
      { db: env.db, log: env.core.hub.log },
    )
    assert.equal(seed.ok, true)

    const writerCount = 24
    const results = await Promise.all(
      Array.from({ length: writerCount }, (_, i) =>
        (async () => {
          const marker = `writer_${String(i).padStart(2, '0')}`
          let conflicts = 0
          for (let attempt = 0; attempt < 40; attempt++) {
            const cur = await getDoc(env.db, 'projects/hot-doc')
            assert.ok(cur)
            const nextBody = `${cur.body.trimEnd()}\n- [ ] Task from ${marker} <!-- todo:td_${marker} by=human -->\n`
            const res = await commit(
              {
                session: marker,
                source: 'human',
                lang: 'en',
                writes: [{ path: 'projects/hot-doc', body: nextBody, base_revision: cur.revision }],
                deletes: [],
                docScope: [],
              },
              { db: env.db, log: env.core.hub.log },
            )
            if (res.ok) return { marker, conflicts, rev: res.revisions[0]!.revision }
            assert.equal(res.code, 'E_CONFLICT', `unexpected error: ${JSON.stringify(res)}`)
            conflicts++
          }
          throw new Error(`writer ${marker} exhausted retries`)
        })(),
      ),
    )

    const finalDoc = await getDoc(env.db, 'projects/hot-doc')
    assert.ok(finalDoc)
    assert.equal(finalDoc.revision, 1 + writerCount, 'every writer must advance revision monotonically by 1')
    const todos = parseTodos('projects/hot-doc', finalDoc.body)
    assert.equal(todos.length, 1 + writerCount, 'zero lost updates across 24 concurrent writers')
    for (const r of results) {
      assert.ok(todos.some((t) => t.id === `td_${r.marker}`), `missing update from ${r.marker}`)
    }

    // Verify revision log and document_changes log are contiguous and complete
    const revRows = (await env.db.query<{ revision: number }>(`SELECT revision FROM document_revisions WHERE path = 'projects/hot-doc' ORDER BY revision`)).rows
    assert.deepEqual(revRows.map((r) => r.revision), Array.from({ length: 1 + writerCount }, (_, i) => i + 1))

    const changeRows = (await env.db.query<{ revision: number }>(`SELECT revision FROM document_changes WHERE path = 'projects/hot-doc' ORDER BY seq`)).rows
    assert.deepEqual(changeRows.map((r) => r.revision), Array.from({ length: 1 + writerCount }, (_, i) => i + 1))

    // Verify vault disk mirror converges byte-for-byte with DB
    await env.core.vault!.syncFromDb(['projects/hot-doc'])
    assert.equal(await readFile(join(root, 'vault', 'projects/hot-doc.md'), 'utf8'), finalDoc.body)
    assert.deepEqual(env.core.vault!.diagnostics(), [])
  } finally {
    await env.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('Chaos 2: MarkdownVault scanOnce() rev/hash corruption, false E_STALE_BASE on post-commit disk edits, and stale E_AGENT_DELETE clearing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aa-chaos-vault-scan-'))
  const vaultDir = join(root, 'vault')
  const env = await makeEnv({
    AA_VAULT: vaultDir,
    AA_DATA_DIR: join(root, 'data'),
    AA_DOC_WRITES_PER_MIN: '5000',
    AA_REST_RATE_PER_MIN: '5000',
  })
  let off: (() => void) | undefined
  try {
    const v1 = note('ScanRace', 'Line A: v1\n\nLine B: v1\n\nLine C: v1')
    const seed = await commit(
      {
        session: 'system',
        source: 'human',
        lang: 'en',
        writes: [
          { path: 'AGENTS.md', body: guide },
          { path: 'notes/race', body: v1 },
        ],
        deletes: [],
        docScope: [],
      },
      { db: env.db, log: env.core.hub.log },
    )
    assert.equal(seed.ok, true)
    await markGuideRead('vault-files', 'vault-files', 'AGENTS.md', env.db)

    // Sub-case A: Delete file on disk -> E_AGENT_DELETE -> restore identical body on disk -> diagnostic MUST clear!
    const filePath = join(vaultDir, 'notes/race.md')
    await unlink(filePath)
    await env.core.vault!.scan()
    assert.ok(env.core.vault!.diagnostics().some((d) => d.path === 'notes/race' && d.code === 'E_AGENT_DELETE'))

    await writeFile(filePath, v1, 'utf8')
    await env.core.vault!.scan()
    assert.deepEqual(
      env.core.vault!.diagnostics(),
      [],
      'restoring accepted body on disk must clear stale E_AGENT_DELETE diagnostic',
    )

    // Sub-case B: Concurrent HTTP commit to the SAME doc lands right after scanOnce()'s commit() emits onDocCommitted,
    // AND disk also gets a disjoint edit before scanOnce() finishes. accepted must NOT pair rev 3 with rev 2's hash
    // and must NOT falsely raise E_STALE_BASE!
    const v2Disk = v1.replace('Line A: v1', 'Line A: v2-from-disk')
    const v3Http = v2Disk.replace('Line B: v1', 'Line B: v3-from-http')
    const v2DiskExtra = v2Disk.replace('Line C: v1', 'Line C: v2-extra-disk-edit')

    let httpReq: Promise<any> | undefined
    off = onDocCommitted(env.db, (paths) => {
      if (paths.includes('notes/race') && !httpReq) {
        httpReq = (async () => {
          // Concurrent local edit on disk + concurrent HTTP commit bumping rev 2 -> 3
          await writeFile(filePath, v2DiskExtra, 'utf8')
          return commit(
            {
              session: 'ui',
              source: 'human',
              lang: 'en',
              writes: [{ path: 'notes/race', body: v3Http, base_revision: 2 }],
              deletes: [],
              docScope: [],
            },
            { db: env.db, log: env.core.hub.log },
          )
        })()
      }
    })

    await writeFile(filePath, v2Disk, 'utf8')
    await env.core.vault!.scan()
    assert.ok(httpReq, 'concurrent commit hook should have fired')
    const httpRes = await httpReq
    assert.equal(httpRes.ok, true, JSON.stringify(httpRes))
    off()
    off = undefined

    // Wait for a follow-up scan to commit the merged extra disk edit cleanly
    await env.core.vault!.scan()
    const finalDb = await getDoc(env.db, 'notes/race')
    const finalDisk = await readFile(filePath, 'utf8')
    assert.ok(finalDb)
    assert.equal(finalDisk, finalDb.body, 'DB and disk must converge byte-for-byte')
    assert.ok(finalDb.body.includes('Line A: v2-from-disk'), 'must preserve initial disk edit')
    assert.ok(finalDb.body.includes('Line B: v3-from-http'), 'must preserve concurrent HTTP commit')
    assert.ok(finalDb.body.includes('Line C: v2-extra-disk-edit'), 'must preserve concurrent extra disk edit without false E_STALE_BASE')
    assert.deepEqual(env.core.vault!.diagnostics(), [], 'must finish with zero false E_STALE_BASE diagnostics')
  } finally {
    off?.()
    await env.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('Chaos 3: movePath + revert consistency (redirects cleaned, transitive redirects restored, round-trip A->B->A has no self-loop, overlapping move change_type & redirects, sealed agent_access preserved, HTML FTS stripped)', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aa-chaos-move-'))
  const env = await makeEnv({
    AA_VAULT: join(root, 'vault'),
    AA_DATA_DIR: join(root, 'data'),
    AA_DOC_WRITES_PER_MIN: '5000',
  })
  const tokenize = createCjkBigramTokenizer()
  const deps = { db: env.db, log: env.core.hub.log, tokenize }
  try {
    const seed = await commit(
      {
        session: 'system',
        source: 'human',
        lang: 'en',
        writes: [
          { path: 'projects/a', body: note('A', 'Ref [[projects/a/child]]') },
          { path: 'projects/a/child', body: note('Child', 'Back to [[projects/a]]') },
          { path: 'knowledge/ref', body: note('Ref', 'Points to [[projects/a]] and [[projects/a/child]]') },
          { path: 'sealed/secret-doc', body: note('Secret', 'Top secret payload') },
          { path: 'notes/page.html', body: '<!doctype html><html><head><title>HTML Move</title></head><body><h1>Dashboard</h1><p>QuarterlyMetricNeedle</p></body></html>' },
          { path: 'notes/p/x', body: note('PX', 'Parent X') },
          { path: 'notes/p/x/x', body: note('PXX', 'Child XX links [[notes/p/x]]') },
        ],
        deletes: [],
        docScope: [],
      },
      deps,
      { agentAccessByPath: new Map([['sealed/secret-doc', 'none']]) },
    )
    assert.equal(seed.ok, true)

    // 1. Move A -> B, then B -> C (transitive redirect A -> C, B -> C), with MemoryAtlasMaintainer flushing between every step
    await env.core.memoryAtlas?.flush()
    const mv1 = await movePath({ from: 'projects/a', to: 'projects/b', session: 'ui', source: 'human' }, deps)
    assert.equal(mv1.ok, true, JSON.stringify(mv1))
    assert.ok(!mv1.updatedLinks.includes(MEMORY_PATH), 'movePath must not dirty memory.md by rewriting inside auto-maintained Vault Atlas markers')
    await env.core.memoryAtlas?.flush()

    const mv2 = await movePath({ from: 'projects/b', to: 'projects/c', session: 'ui', source: 'human' }, deps)
    assert.equal(mv2.ok, true, JSON.stringify(mv2))
    assert.ok(!mv2.updatedLinks.includes(MEMORY_PATH), 'second movePath must not dirty memory.md atlas region either')
    await env.core.memoryAtlas?.flush()

    let redirects = await listRedirects(env.db)
    assert.equal(redirects['projects/a'], 'projects/c')
    assert.equal(redirects['projects/b'], 'projects/c')

    const rev2 = await revert(mv2.changeset_id!, 'ui', deps)
    assert.equal(rev2.ok, true, JSON.stringify(rev2))
    await env.core.memoryAtlas?.flush()
    redirects = await listRedirects(env.db)
    assert.equal(redirects['projects/b'], undefined, 'reverted move must remove dangling redirect projects/b -> projects/c')
    assert.equal(redirects['projects/b/child'], undefined, 'reverted move must remove dangling child redirect')
    assert.equal(redirects['projects/a'], 'projects/b', 'reverting B->C must restore transitive redirect A->B')
    assert.equal(redirects['projects/a/child'], 'projects/b/child', 'reverting B->C must restore transitive child redirect')

    // Now revert A -> B as well: zero redirects must remain for projects/a*
    const rev1 = await revert(mv1.changeset_id!, 'ui', deps)
    assert.equal(rev1.ok, true, JSON.stringify(rev1))
    await env.core.memoryAtlas?.flush()
    redirects = await listRedirects(env.db)
    assert.equal(redirects['projects/a'], undefined, 'reverting A->B must remove redirect A->B')
    assert.equal(redirects['projects/a/child'], undefined, 'reverting A->B must remove redirect A/child->B/child')
    const refAfterRev = await getDoc(env.db, 'knowledge/ref')
    assert.ok(refAfterRev?.body.includes('[[projects/a]]') && refAfterRev?.body.includes('[[projects/a/child]]'))

    // 1b. Curated wikilink in memory.md (outside Vault Atlas) IS rewritten on move, and revert succeeds even after atlas refresh
    const memBefore = await getDoc(env.db, MEMORY_PATH)
    assert.ok(memBefore && memBefore.body.includes(VAULT_ATLAS_START))
    const curatedWithLink = memBefore.body.replace(
      VAULT_ATLAS_START,
      `- Curated focus: [[projects/a]]\n\n${VAULT_ATLAS_START}`,
    )
    const memCuratedCommit = await commit(
      { session: 'ui', source: 'human', lang: memBefore.lang, writes: [{ path: MEMORY_PATH, body: curatedWithLink, base_revision: memBefore.revision }], deletes: [], docScope: [] },
      deps,
    )
    assert.equal(memCuratedCommit.ok, true, JSON.stringify(memCuratedCommit))
    const mvCurated = await movePath({ from: 'projects/a', to: 'projects/b', session: 'ui', source: 'human' }, deps)
    assert.equal(mvCurated.ok, true, JSON.stringify(mvCurated))
    assert.ok(mvCurated.updatedLinks.includes(MEMORY_PATH), 'curated link outside atlas markers must still be rewritten')
    await env.core.memoryAtlas?.flush()
    const memAfterMove = await getDoc(env.db, MEMORY_PATH)
    assert.ok(memAfterMove?.body.includes('- Curated focus: [[projects/b]]'))
    const revCurated = await revert(mvCurated.changeset_id!, 'ui', deps)
    assert.equal(revCurated.ok, true, JSON.stringify(revCurated))
    const memAfterRev = await getDoc(env.db, MEMORY_PATH)
    assert.ok(memAfterRev?.body.includes('- Curated focus: [[projects/a]]'), 'curated link must revert cleanly even after atlas refresh')
    await env.core.memoryAtlas?.flush()

    // 1c. Genuine human edit to curated memory.md AFTER a move must still fail revert with E_CONFLICT
    const mvGuard = await movePath({ from: 'projects/a', to: 'projects/b', session: 'ui', source: 'human' }, deps)
    assert.equal(mvGuard.ok, true, JSON.stringify(mvGuard))
    await env.core.memoryAtlas?.flush()
    const memAfterGuardMove = (await getDoc(env.db, MEMORY_PATH))!
    const humanEdit = await commit(
      {
        session: 'ui',
        source: 'human',
        lang: memAfterGuardMove.lang,
        writes: [{
          path: MEMORY_PATH,
          body: memAfterGuardMove.body.replace('- Curated focus: [[projects/b]]', '- Curated focus: [[projects/b]] + manual human note'),
          base_revision: memAfterGuardMove.revision,
        }],
        deletes: [],
        docScope: [],
      },
      deps,
    )
    assert.equal(humanEdit.ok, true)
    const blockedRev = await revert(mvGuard.changeset_id!, 'ui', deps)
    assert.equal(blockedRev.ok, false)
    assert.equal(blockedRev.code, 'E_CONFLICT')
    // Move B back to A so section 2 starts from projects/a
    const restoreA = await movePath({ from: 'projects/b', to: 'projects/a', session: 'ui', source: 'human' }, deps)
    assert.equal(restoreA.ok, true)

    // 2. Round-trip move A -> B then B -> A must NEVER create a self-redirect loop A -> A!
    const rt1 = await movePath({ from: 'projects/a', to: 'projects/b', session: 'ui', source: 'human' }, deps)
    assert.equal(rt1.ok, true)
    const rt2 = await movePath({ from: 'projects/b', to: 'projects/a', session: 'ui', source: 'human' }, deps)
    assert.equal(rt2.ok, true)
    redirects = await listRedirects(env.db)
    assert.equal(redirects['projects/a'], undefined, 'round-trip A->B->A must NOT leave a self-redirect A->A')
    assert.equal(redirects['projects/a/child'], undefined, 'round-trip child must NOT leave a self-redirect')
    assert.equal(redirects['projects/b'], 'projects/a')

    // 3. Sealed / restricted agent_access must survive move + revert!
    const mvSealed = await movePath({ from: 'sealed/secret-doc', to: 'sealed/secret-moved', session: 'ui', source: 'human' }, deps)
    assert.equal(mvSealed.ok, true)
    const movedSealedDoc = await getDoc(env.db, 'sealed/secret-moved')
    assert.equal(movedSealedDoc?.agent_access, 'none')
    const revSealed = await revert(mvSealed.changeset_id!, 'ui', deps)
    assert.equal(revSealed.ok, true)
    const restoredSealedDoc = await getDoc(env.db, 'sealed/secret-doc')
    assert.equal(restoredSealedDoc?.agent_access, 'none', 'reverting a moved sealed/restricted doc must preserve agent_access=none')

    // 4. Overlapping move (`notes/p/x` + `notes/p/x/x` -> `notes/p` + `notes/p/x`)
    const mvOverlap = await movePath({ from: 'notes/p/x', to: 'notes/p', session: 'ui', source: 'human' }, deps)
    assert.equal(mvOverlap.ok, true)
    redirects = await listRedirects(env.db)
    assert.equal(redirects['notes/p/x'], undefined, 'live target path notes/p/x must NOT be redirected away to notes/p')
    assert.equal(redirects['notes/p/x/x'], 'notes/p/x')
    const revTypes = (await env.db.query<{ path: string; change_type: string }>(
      `SELECT path, change_type FROM document_revisions WHERE changeset_id = $1 ORDER BY path`,
      [mvOverlap.changeset_id],
    )).rows
    const byPath = new Map(revTypes.map((r) => [r.path, r.change_type]))
    assert.equal(byPath.get('notes/p'), 'create', 'newly created target notes/p must have change_type=create')
    assert.equal(byPath.get('notes/p/x'), 'update', 'overwritten target notes/p/x must have change_type=update')
    assert.equal(byPath.get('notes/p/x/x'), 'delete', 'deleted source notes/p/x/x must have change_type=delete')

    // 5. Moving an HTML doc must strip HTML tags for fts_tokens just like commit() / revert()
    const mvHtml = await movePath({ from: 'notes/page.html', to: 'notes/page-moved.html', session: 'ui', source: 'human' }, deps)
    assert.equal(mvHtml.ok, true)
    const htmlRow = (await env.db.query<{ fts_tokens: string }>(`SELECT fts_tokens FROM documents WHERE path = 'notes/page-moved.html'`)).rows[0]
    assert.ok(htmlRow && !htmlRow.fts_tokens.includes('<html>') && !htmlRow.fts_tokens.includes('<body>'), 'moved HTML doc fts_tokens must not contain raw HTML tags')
    const htmlSearch = await searchDocs(env.db, 'QuarterlyMetricNeedle', { limit: 10, tokenize })
    assert.ok(htmlSearch.hits.some((h) => h.path === 'notes/page-moved.html'))
  } finally {
    await env.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('Chaos 4: concurrent move + commit + disk scan race maintains DB/disk consistency and wikilink integrity', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aa-chaos-move-race-'))
  const vaultDir = join(root, 'vault')
  const env = await makeEnv({
    AA_VAULT: vaultDir,
    AA_DATA_DIR: join(root, 'data'),
    AA_DOC_WRITES_PER_MIN: '5000',
  })
  const tokenize = createCjkBigramTokenizer()
  const deps = { db: env.db, log: env.core.hub.log, tokenize }
  try {
    await commit(
      {
        session: 'system',
        source: 'human',
        lang: 'en',
        writes: [
          { path: 'AGENTS.md', body: guide },
          { path: 'projects/target', body: note('Target', 'Body v1') },
          { path: 'notes/linker-1', body: note('L1', 'Links [[projects/target]]') },
          { path: 'notes/linker-2', body: note('L2', 'Links [[projects/target|Alias]]') },
        ],
        deletes: [],
        docScope: [],
      },
      deps,
    )

    // Fire concurrent move + commits on target & linkers + vault scan
    const [mvRes, c1, c2] = await Promise.all([
      movePath({ from: 'projects/target', to: 'projects/target-v2', session: 'ui', source: 'human' }, deps),
      commit({ session: 'w1', source: 'human', lang: 'en', writes: [{ path: 'projects/target', base_revision: 1, body: note('Target', 'Body v2') }], deletes: [], docScope: [] }, deps),
      commit({ session: 'w2', source: 'human', lang: 'en', writes: [{ path: 'notes/linker-1', base_revision: 1, body: note('L1', 'Links [[projects/target]] + edit') }], deletes: [], docScope: [] }, deps),
      env.core.vault!.scan(),
    ])

    assert.equal(mvRes.ok, true, JSON.stringify(mvRes))
    // Whether c1 landed before or after move, final state must be completely consistent:
    // - projects/target no longer exists
    // - projects/target-v2 exists (either v1 or v2 if c1 won first)
    // - linker-1 and linker-2 both point to [[projects/target-v2]] if they didn't conflict
    assert.equal(await getDoc(env.db, 'projects/target'), null)
    const movedDoc = await getDoc(env.db, 'projects/target-v2')
    assert.ok(movedDoc)
    if (c1.ok) assert.ok(movedDoc.body.includes('Body v2'))
    else assert.equal(c1.code, 'E_CONFLICT')

    const l1 = await getDoc(env.db, 'notes/linker-1')
    const l2 = await getDoc(env.db, 'notes/linker-2')
    assert.ok(l1 && l2)
    assert.ok(l2.body.includes('[[projects/target-v2|Alias]]'))
    if (c2.ok) {
      // If c2 won before move, move rewrote its link to target-v2; if move won first, c2 got E_CONFLICT.
      assert.ok(l1.body.includes('[[projects/target-v2]]'))
    } else {
      assert.equal(c2.code, 'E_CONFLICT')
      assert.ok(l1.body.includes('[[projects/target-v2]]'))
    }

    await env.core.vault!.syncFromDb()
    assert.equal(await readFile(join(vaultDir, 'projects/target-v2.md'), 'utf8'), movedDoc.body)
    assert.equal(await readFile(join(vaultDir, 'notes/linker-2.md'), 'utf8'), l2.body)
  } finally {
    await env.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('Chaos 5: readObsidianZip enforces actual decompressed total byte cap even when zip headers spoof uncompSize=0', () => {
  // 40 entries of 2 MiB each = 80 MiB actual uncompressed (> 64 MiB limit), but spoofed CD uncompSize = 10 bytes!
  const chunk = Buffer.from('# Big\n' + 'A'.repeat(2 * 1024 * 1024 - 16) + '\n', 'utf8')
  const entries = Array.from({ length: 36 }, (_, i) => ({
    name: `Vault/doc-${i}.md`,
    content: chunk,
    deflate: true,
    fakeUncompSize: 10,
  }))
  const zipBase64 = buildZip(entries).toString('base64')
  assert.throws(
    () => readObsidianZip(zipBase64),
    /64 MiB|uncompressed|limit/i,
    'readObsidianZip must enforce total uncompressed size on actual inflated bytes, not only untrusted central-directory headers',
  )
})
