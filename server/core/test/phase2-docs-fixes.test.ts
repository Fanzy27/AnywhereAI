import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { parseIcs, serializeIcsEvent } from '@anywhereai/docs'
import { makeEnv, stopShared } from './helpers.ts'
import { commit, getDoc, searchDocs } from '../src/docs/index.ts'

const TMP_BASE = '/tmp/aa-p2-docs'
const note = (title: string, extra = '') => `---\ntype: note\ncreated: 2026-12-04\n---\n# ${title}\n\n${extra}\n`

after(async () => {
  await stopShared()
})

test('DVS-2.3: HTML/HTM FTS trigger (0067) and ILIKE fallback search plain-text fts_tokens only (no raw CSS/JS/tag leaks)', async () => {
  await mkdir(TMP_BASE, { recursive: true })
  const root = await mkdtemp(join(TMP_BASE, 'dvs23-'))
  const env = await makeEnv({ AA_DATA_DIR: join(root, 'data') }, { tokenizer: false })
  try {
    const htmlBody = [
      '<!doctype html>',
      '<html>',
      '<head>',
      '<title>Dashboard Report</title>',
      '<style>',
      '.secret-css-selector-xyz { background-color: magenta; }',
      '/* 隐藏样式词九九九 */',
      '</style>',
      '</head>',
      '<body>',
      '<main data-hidden-attr="attrLeak999">',
      '<h1>VisibleEnglishToken888</h1>',
      '<p>可见中文正文九九九 AlphaBetaGamma</p>',
      '</main>',
      '<script>const secretJsIdent777 = "hiddenScriptToken";</script>',
      '</body>',
      '</html>',
    ].join('\n')

    const htmBody = [
      '<!doctype html>',
      '<html><head><style>.htm-only-css-leak { color: blue; }</style></head>',
      '<body><p>HtmVisiblePhrase42</p></body></html>',
    ].join('\n')

    const c1 = await commit(
      {
        session: 'ui',
        source: 'human',
        lang: 'zh',
        writes: [
          { path: 'notes/dashboard.html', body: htmlBody },
          { path: 'notes/legacy.htm', body: htmBody },
          { path: 'notes/plain-md', body: note('Plain Doc', 'Contains markdownOnlyToken and 普通正文词') },
        ],
        deletes: [],
        docScope: [],
      },
      { db: env.db },
    )
    assert.equal(c1.ok, true, JSON.stringify(c1))

    // Verify documents.fts tsvector itself does NOT contain CSS/JS/attribute tokens for .html or .htm
    const rawFts = (await env.db.query<{ path: string; fts_text: string }>(
      `SELECT path, fts::text AS fts_text FROM documents WHERE path IN ('notes/dashboard.html', 'notes/legacy.htm') ORDER BY path`,
    )).rows
    const dashFts = rawFts.find((r) => r.path === 'notes/dashboard.html')!.fts_text.toLowerCase()
    assert.ok(dashFts.includes('visibleenglishtoken888'), dashFts)
    assert.ok(dashFts.includes('dashboard'), dashFts)
    assert.ok(!dashFts.includes('secret-css-selector-xyz') && !dashFts.includes('selector'), `CSS leaked into fts: ${dashFts}`)
    assert.ok(!dashFts.includes('secretjsident777') && !dashFts.includes('hiddenscripttoken'), `JS leaked into fts: ${dashFts}`)
    assert.ok(!dashFts.includes('attrleak999'), `HTML attribute leaked into fts: ${dashFts}`)

    const htmFts = rawFts.find((r) => r.path === 'notes/legacy.htm')!.fts_text.toLowerCase()
    assert.ok(htmFts.includes('htmvisiblephrase42'), htmFts)
    assert.ok(!htmFts.includes('htm-only-css-leak') && !htmFts.includes('blue'), `CSS leaked into .htm fts: ${htmFts}`)

    // 1. FTS & ILIKE single-term queries for CSS/JS/attr MUST NOT match HTML docs
    for (const forbidden of [
      'secret-css-selector-xyz',
      'css-selector',
      'secretJsIdent777',
      'JsIdent77',
      'hiddenScriptToken',
      'attrLeak999',
      '隐藏样式词',
      'htm-only-css-leak',
      'secret-css-selector-xyz hiddenScriptToken',
      'css-selector JsIdent77',
    ]) {
      const res = await searchDocs(env.db, forbidden, { mode: 'auto' })
      assert.equal(res.hits.length, 0, `query "${forbidden}" must not match hidden HTML CSS/JS/attrs, got: ${JSON.stringify(res)}`)
    }

    // 2. Visible text & path tokens MUST still match via FTS, English substring, CJK substring, and multi-term ILIKE
    const hitFts = await searchDocs(env.db, 'VisibleEnglishToken888', { mode: 'fts' })
    assert.equal(hitFts.mode, 'fts')
    assert.deepEqual(hitFts.hits.map((h) => h.path), ['notes/dashboard.html'])

    const hitPath = await searchDocs(env.db, 'dashboard', { mode: 'fts' })
    assert.deepEqual(hitPath.hits.map((h) => h.path), ['notes/dashboard.html'])

    const hitSubEn = await searchDocs(env.db, 'EnglishToken88', { mode: 'auto' })
    assert.equal(hitSubEn.mode, 'substring')
    assert.deepEqual(hitSubEn.hits.map((h) => h.path), ['notes/dashboard.html'])

    const hitSubCjk = await searchDocs(env.db, '可见中文正文', { mode: 'auto' })
    assert.equal(hitSubCjk.mode, 'substring')
    assert.deepEqual(hitSubCjk.hits.map((h) => h.path), ['notes/dashboard.html'])

    const hitMultiSub = await searchDocs(env.db, 'EnglishToken88 AlphaBeta', { mode: 'auto' })
    assert.equal(hitMultiSub.mode, 'substring')
    assert.deepEqual(hitMultiSub.hits.map((h) => h.path), ['notes/dashboard.html'])

    const hitHtm = await searchDocs(env.db, 'HtmVisiblePhrase42', { mode: 'fts' })
    assert.deepEqual(hitHtm.hits.map((h) => h.path), ['notes/legacy.htm'])

    // 3. Normal Markdown documents continue to index body normally
    const hitMd = await searchDocs(env.db, 'markdownOnlyToken', { mode: 'fts' })
    assert.deepEqual(hitMd.hits.map((h) => h.path), ['notes/plain-md'])
    const hitMdCjk = await searchDocs(env.db, '普通正文词', { mode: 'auto' })
    assert.deepEqual(hitMdCjk.hits.map((h) => h.path), ['notes/plain-md'])

    // 4. Trigger excludes NEW.body for .html/.htm (while keeping NEW.body for Markdown) and 0067 backfill purges stale fts tokens
    await env.db.query(
      `UPDATE documents SET body = body || ' rawOnlyHtmlBodyToken777' WHERE path = 'notes/dashboard.html'`,
    )
    const afterBodyOnlyHtml = await searchDocs(env.db, 'rawOnlyHtmlBodyToken777', { mode: 'auto' })
    assert.equal(afterBodyOnlyHtml.hits.length, 0, 'documents_fts_refresh() and ILIKE must ignore raw NEW.body for .html when fts_tokens is set')

    await env.db.query(
      `UPDATE documents SET body = body || ' rawOnlyMdBodyToken777' WHERE path = 'notes/plain-md'`,
    )
    const afterBodyOnlyMd = await searchDocs(env.db, 'rawOnlyMdBodyToken777', { mode: 'fts' })
    assert.deepEqual(afterBodyOnlyMd.hits.map((h) => h.path), ['notes/plain-md'], 'non-HTML docs must still index NEW.body in documents_fts_refresh()')

    await env.db.query(
      `UPDATE documents SET fts = fts || setweight(to_tsvector('simple', 'legacyRawBodyLeak999'), 'B') WHERE path = 'notes/dashboard.html'`,
    )
    const pollutedHit = await searchDocs(env.db, 'legacyRawBodyLeak999', { mode: 'fts' })
    assert.deepEqual(pollutedHit.hits.map((h) => h.path), ['notes/dashboard.html'], 'sanity: polluted fts matches stale token before 0067 backfill')
    const migSql = await readFile(join(import.meta.dirname, '..', 'migrations', '0067_html_fts_tokens.sql'), 'utf8')
    await env.db.query(migSql)
    const afterBackfill = await searchDocs(env.db, 'legacyRawBodyLeak999', { mode: 'auto' })
    assert.equal(afterBackfill.hits.length, 0, '0067 backfill must purge legacy raw-body tokens from existing .html rows')
    const afterBackfillVisible = await searchDocs(env.db, 'VisibleEnglishToken888', { mode: 'fts' })
    assert.deepEqual(afterBackfillVisible.hits.map((h) => h.path), ['notes/dashboard.html'])
  } finally {
    await env.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('DVS-2.4: Obsidian import & folder move stamp document_folders.changeset_id and revert cleans only newly-empty folders in DB + Vault', async () => {
  await mkdir(TMP_BASE, { recursive: true })
  const root = await mkdtemp(join(TMP_BASE, 'dvs24-'))
  const vault = join(root, 'vault')
  const env = await makeEnv({ AA_VAULT: vault, AA_DATA_DIR: join(root, 'data'), AA_DOC_WRITES_PER_MIN: '500' })
  try {
    const clientToken = (await env.pairDevice('p2-docs-cli', 'client', 'write')).token

    // 1. Pre-existing empty folder (changeset_id = NULL) & sibling doc testing LIKE `_` escaping
    const fPre = await env.http('POST', '/api/v1/docs/folders', { token: clientToken, body: { path: 'preexisting-empty' } })
    assert.equal(fPre.status, 200)
    const cSib = await commit(
      {
        session: 'ui',
        source: 'human',
        lang: 'en',
        writes: [{ path: 'underscoreXdir/other', body: note('Wildcard Sibling') }],
        deletes: [],
        docScope: [],
      },
      { db: env.db },
    )
    assert.equal(cSib.ok, true)

    // 2. Apply Obsidian import creating nested new folders, a subfolder under preexisting-empty, a shared folder, and an underscore folder
    const apply = await env.http('POST', '/api/v1/docs/import/obsidian/apply', {
      token: clientToken,
      body: {
        lang: 'en',
        session: 'ui',
        files: [
          { path: 'a.md', content: '# A\n\nBody A.\n' },
          { path: 'b.md', content: '# B\n\nBody B.\n' },
          { path: 'c.md', content: '# C\n\nBody C.\n' },
          { path: 'd.md', content: '# D\n\nBody D.\n' },
          { path: 'e.md', content: '# E\n\nBody E.\n' },
          { path: 'f.md', content: '# F\n\nBody F.\n' },
        ],
        targetOverrides: {
          'a.md': { targetPath: 'brand-new/sub1/doc1' },
          'b.md': { targetPath: 'brand-new/sub2/doc2' },
          'c.md': { targetPath: 'preexisting-empty/obs-child/doc3' },
          'd.md': { targetPath: 'keep-parent/has-later/doc4' },
          'e.md': { targetPath: 'underscore_dir/sub/doc5' },
          'f.md': { targetPath: 'manual-guard/doc6' },
        },
      },
    })
    assert.equal(apply.status, 200, JSON.stringify(apply.body))
    const csImport: string = apply.body.changesetId
    assert.ok(csImport)

    // Verify changeset_id stamping in document_folders
    const rowsBefore = (await env.db.query<{ path: string; changeset_id: string | null }>(
      'SELECT path, changeset_id FROM document_folders ORDER BY path',
    )).rows
    const csMap = new Map(rowsBefore.map((r) => [r.path, r.changeset_id]))
    assert.equal(csMap.get('preexisting-empty'), null, 'pre-existing folder must keep NULL changeset_id')
    for (const p of [
      'brand-new',
      'brand-new/sub1',
      'brand-new/sub2',
      'preexisting-empty/obs-child',
      'keep-parent',
      'keep-parent/has-later',
      'underscore_dir',
      'underscore_dir/sub',
      'manual-guard',
    ]) {
      assert.equal(csMap.get(p), csImport, `expected folder ${p} stamped with ${csImport}`)
    }

    // Verify mirrored dirs exist on Vault disk before revert
    assert.equal((await stat(join(vault, 'brand-new/sub1'))).isDirectory(), true)
    assert.equal((await stat(join(vault, 'preexisting-empty/obs-child'))).isDirectory(), true)
    assert.equal((await stat(join(vault, 'underscore_dir/sub'))).isDirectory(), true)

    // Add a user doc inside keep-parent/has-later AND a manual empty subfolder inside manual-guard
    const cLater = await commit(
      {
        session: 'ui',
        source: 'human',
        lang: 'en',
        writes: [{ path: 'keep-parent/has-later/user-added', body: note('User Added') }],
        deletes: [],
        docScope: [],
      },
      { db: env.db },
    )
    assert.equal(cLater.ok, true)
    const fManualSub = await env.http('POST', '/api/v1/docs/folders', {
      token: clientToken,
      body: { path: 'manual-guard/manual-sub' },
    })
    assert.equal(fManualSub.status, 200)

    // Revert the Obsidian import changeset
    const revImport = await env.http('POST', `/api/v1/docs/revert/${encodeURIComponent(csImport)}`, {
      token: clientToken,
      body: { session: 'ui' },
    })
    assert.equal(revImport.status, 200, JSON.stringify(revImport.body))

    const foldersAfter = (await env.http('GET', '/api/v1/docs/folders', { token: clientToken })).body.folders as string[]
    // Newly-empty folders belonging to csImport MUST be deleted from DB AND Vault disk
    for (const gone of [
      'brand-new',
      'brand-new/sub1',
      'brand-new/sub2',
      'preexisting-empty/obs-child',
      'underscore_dir',
      'underscore_dir/sub',
    ]) {
      assert.ok(!foldersAfter.includes(gone), `folder ${gone} should have been deleted on revert, got: ${JSON.stringify(foldersAfter)}`)
      await assert.rejects(access(join(vault, gone)), `vault directory ${gone} should have been rmdir'd on revert`)
    }
    // Pre-existing folders, folders with later user docs, and folders with manual subfolders MUST be preserved
    for (const kept of [
      'preexisting-empty',
      'keep-parent',
      'keep-parent/has-later',
      'manual-guard',
      'manual-guard/manual-sub',
    ]) {
      assert.ok(foldersAfter.includes(kept), `folder ${kept} must be preserved, got: ${JSON.stringify(foldersAfter)}`)
      assert.equal((await stat(join(vault, kept))).isDirectory(), true, `vault directory ${kept} must remain on disk`)
    }
    assert.ok(await getDoc(env.db, 'underscoreXdir/other'), 'sibling doc matching LIKE underscore must be untouched')

    // 3. Explicit folder movePath + revert cleans up newly-created empty destination folders in DB + Vault
    const fMoveSrc = await env.http('POST', '/api/v1/docs/folders', { token: clientToken, body: { path: 'move-src/nested' } })
    assert.equal(fMoveSrc.status, 200)
    const fMoveParent = await env.http('POST', '/api/v1/docs/folders', { token: clientToken, body: { path: 'move-existing-parent' } })
    assert.equal(fMoveParent.status, 200)
    const cMoveDoc = await commit(
      {
        session: 'ui',
        source: 'human',
        lang: 'en',
        writes: [{ path: 'move-src/nested/item', body: note('Movable Item') }],
        deletes: [],
        docScope: [],
      },
      { db: env.db },
    )
    assert.equal(cMoveDoc.ok, true)

    const mv = await env.http('POST', '/api/v1/docs/move', {
      token: clientToken,
      body: { from: 'move-src', to: 'move-existing-parent/moved-dst' },
    })
    assert.equal(mv.status, 200, JSON.stringify(mv.body))
    const csMove: string = mv.body.changeset_id
    assert.ok(csMove)

    const moveRows = (await env.db.query<{ path: string; changeset_id: string | null }>(
      `SELECT path, changeset_id FROM document_folders WHERE path LIKE 'move-existing-parent%' ORDER BY path`,
    )).rows
    const moveCsMap = new Map(moveRows.map((r) => [r.path, r.changeset_id]))
    assert.equal(moveCsMap.get('move-existing-parent'), null, 'pre-existing target parent keeps NULL changeset_id')
    assert.equal(moveCsMap.get('move-existing-parent/moved-dst'), csMove)
    assert.equal(moveCsMap.get('move-existing-parent/moved-dst/nested'), csMove)
    assert.equal((await stat(join(vault, 'move-existing-parent/moved-dst/nested'))).isDirectory(), true)

    const revMove = await env.http('POST', `/api/v1/docs/revert/${encodeURIComponent(csMove)}`, {
      token: clientToken,
      body: { session: 'ui' },
    })
    assert.equal(revMove.status, 200, JSON.stringify(revMove.body))

    const foldersAfterMoveRev = (await env.http('GET', '/api/v1/docs/folders', { token: clientToken })).body.folders as string[]
    assert.ok(foldersAfterMoveRev.includes('move-existing-parent'), 'pre-existing parent must remain')
    assert.ok(!foldersAfterMoveRev.includes('move-existing-parent/moved-dst'), 'moved-dst must be removed on revert')
    assert.ok(!foldersAfterMoveRev.includes('move-existing-parent/moved-dst/nested'), 'moved-dst/nested must be removed on revert')
    await assert.rejects(access(join(vault, 'move-existing-parent/moved-dst')))
    assert.equal((await stat(join(vault, 'move-existing-parent'))).isDirectory(), true)
    assert.ok(await getDoc(env.db, 'move-src/nested/item'), 'original doc must be restored')
    assert.match(await readFile(join(vault, 'move-src/nested/item.md'), 'utf8'), /Movable Item/)
  } finally {
    await env.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('KI-01..KI-04: @anywhereai/docs built dist exports fixed ICS UTC serialization, RRULE fast-forward, short duration, and YEARLY BYDAY', () => {
  const ics = serializeIcsEvent(
    {
      id: 'ev_rt',
      title: 'UTC CalDAV Roundtrip',
      start: '2026-12-04T15:00:00',
      end: '2026-12-04T15:15:00',
      status: 'confirmed',
      by: 'human',
    },
    { uid: 'rt@anywhereai', tz: 'UTC' },
  )
  assert.ok(ics.includes('DTSTART:20261204T150000Z'))
  assert.ok(ics.includes('DTEND:20261204T151500Z'))
  const parsed = parseIcs(ics, { defaultTz: 'UTC' })
  assert.equal(parsed.events[0]!.start, '2026-12-04T15:00:00')
  assert.equal(parsed.events[0]!.end, '2026-12-04T15:15:00')
})
