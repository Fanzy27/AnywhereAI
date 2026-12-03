import { test } from 'node:test'
import assert from 'node:assert/strict'
import { access, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ADMIN, makeEnv } from './helpers.ts'
import { commit, getDoc, rewriteLinksInBody } from '../src/docs/index.ts'

// Real 1x1 PNG fixtures
const PNG_1X1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
)
const PNG_ALT = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8cfc000000301010018dd8db0000000049454e44ae426082',
  'hex',
)
const SAFE_SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4" fill="#333"/></svg>', 'utf8')
const XSS_SVG_SCRIPT = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8')
const XSS_SVG_ONLOAD = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><rect width="10" height="10"/></svg>', 'utf8')
const XSS_SVG_SLASH = Buffer.from('<svg/onload=alert(1)></svg>', 'utf8')
const XSS_SVG_FOREIGN = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><body onload="alert(1)"/></foreignObject></svg>', 'utf8')
const XSS_SVG_ENTITY = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><a href="&#106;avascript:alert(1)"><rect width="10" height="10"/></a></svg>', 'utf8')

const note = (title: string, extra = '') => `---\ntype: note\ncreated: 2026-12-01\n---\n# ${title}\n\n${extra}\n`
const proj = (title: string, extra = '') =>
  `---\ntype: project\ncreated: 2026-12-01\nstatus: active\n---\n# ${title}\n\n## 目标\nGoal\n\n## 下一步\nNext\n\n## 待办\n- [ ] Task for ${title}\n\n## 近期日志\n${extra}\n`

test('rewriteLinksInBody: protects inline code & tilde fences, handles escaped pipes, .md suffix, metacharacters, basenames, and relative Markdown links', () => {
  const rewrites = new Map([
    ['projects/alpha', 'projects/omega'],
    ['notes/c++ (v2) [draft].$1', 'archive/c++ (v2) [final].$2'],
    ['notes/中文 笔记', 'archive/中文 新笔记'],
  ])
  const uniqueBasenames = new Map([
    ['alpha', 'projects/omega'],
  ])

  const body = [
    'Wiki: [[projects/alpha]], [[projects/alpha|别名]], [[projects/alpha#目标]], [[projects/alpha#目标|别名]], [[projects/alpha.md|带后缀]], [[projects/alpha\\|表格管道]].',
    'Basename: [[alpha]], [[alpha|短链别名]], [[alpha#目标]].',
    'Special: [[notes/c++ (v2) [draft].$1|C++]] and [[notes/中文 笔记]].',
    'Inline code MUST stay untouched: `[[projects/alpha]]` and ``[[alpha|x]] and [a](./alpha.md)``.',
    'Relative MD links: [Alpha](./alpha.md), [AlphaSec](./alpha.md#目标), [Ext](https://example.com/alpha.md), ![Img](./assets/alpha.png).',
    '```md',
    '[[projects/alpha]] and [Alpha](./alpha.md) in backtick fence',
    '```',
    '~~~md',
    '[[projects/alpha]] and [Alpha](./alpha.md) in tilde fence',
    '~~~',
  ].join('\n')

  const out = rewriteLinksInBody(body, rewrites, {
    fromDoc: 'projects/index',
    uniqueBasenames,
  })

  assert.ok(out.includes('[[projects/omega]], [[projects/omega|别名]], [[projects/omega#目标]], [[projects/omega#目标|别名]], [[projects/omega|带后缀]], [[projects/omega\\|表格管道]]'), out)
  assert.ok(out.includes('Basename: [[projects/omega]], [[projects/omega|短链别名]], [[projects/omega#目标]].'), out)
  assert.ok(out.includes('Special: [[archive/c++ (v2) [final].$2|C++]] and [[archive/中文 新笔记]].'), out)
  assert.ok(out.includes('`[[projects/alpha]]`'), 'single-backtick inline code must not be rewritten')
  assert.ok(out.includes('``[[alpha|x]] and [a](./alpha.md)``'), 'double-backtick inline code must not be rewritten')
  assert.ok(out.includes('[Alpha](./omega.md)'), `relative md link should rewrite: ${out}`)
  assert.ok(out.includes('[AlphaSec](./omega.md#目标)'), `relative md link with anchor should rewrite: ${out}`)
  assert.ok(out.includes('[Ext](https://example.com/alpha.md)'), 'external URL must stay untouched')
  assert.ok(out.includes('![Img](./assets/alpha.png)'), 'image link must stay untouched')
  assert.ok(out.includes('[[projects/alpha]] and [Alpha](./alpha.md) in backtick fence'))
  assert.ok(out.includes('[[projects/alpha]] and [Alpha](./alpha.md) in tilde fence'))

  // Auto-managed <!-- vault-atlas:start -->...<!-- vault-atlas:end --> block must stay untouched while curated links outside rewrite
  const memBody = [
    'Curated: [[projects/alpha|Curated]]',
    '<!-- vault-atlas:start -->',
    '- [[projects/alpha|Atlas]]',
    '<!-- vault-atlas:end -->',
  ].join('\n')
  const memOut = rewriteLinksInBody(memBody, rewrites, { fromDoc: 'memory', uniqueBasenames })
  assert.ok(memOut.includes('Curated: [[projects/omega|Curated]]'))
  assert.ok(memOut.includes('- [[projects/alpha|Atlas]]'), 'vault-atlas block must stay untouched')

  const atlasOnly = '<!-- vault-atlas:start -->\n- [[projects/alpha|Atlas]]\n<!-- vault-atlas:end -->\n'
  assert.equal(rewriteLinksInBody(atlasOnly, rewrites, { fromDoc: 'memory', uniqueBasenames }), atlasOnly)
})

test('DocAssetStore: rejects spoofed MIME/extensions, SVG XSS, path traversal, case-bypass System/SEALED, and cleans orphan blobs on overwrite', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aa-qa-assets-'))
  const vault = join(root, 'vault')
  const env = await makeEnv({ AA_VAULT: vault, AA_DATA_DIR: join(root, 'data') })
  try {
    // 1. Non-image Content-Type without explicit path MUST NOT silently fall back to .png!
    const htmlUp = await fetch(`${env.base}/api/v1/docs/assets`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${ADMIN}`,
        'content-type': 'text/html',
        'x-asset-name': 'evil.html',
      },
      body: Buffer.from('<script>alert(1)</script>'),
    })
    assert.equal(htmlUp.status, 400, `text/html asset upload should fail with 400, got ${htmlUp.status}`)

    const exeUp = await fetch(`${env.base}/api/v1/docs/assets`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${ADMIN}`,
        'content-type': 'application/octet-stream',
        'x-asset-name': 'malware.exe',
      },
      body: Buffer.from('MZfake-exe'),
    })
    assert.equal(exeUp.status, 400, `octet-stream .exe upload should fail with 400, got ${exeUp.status}`)

    // 2. Spoofed extension: text/html header or HTML bytes disguised as .png
    const spoofHeader = await fetch(`${env.base}/api/v1/docs/assets`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${ADMIN}`,
        'content-type': 'text/html',
        'x-asset-path': 'notes/assets/fake.png',
      },
      body: PNG_1X1,
    })
    assert.equal(spoofHeader.status, 400, 'non-image Content-Type with .png path must be rejected')

    const spoofBytes = await fetch(`${env.base}/api/v1/docs/assets`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${ADMIN}`,
        'content-type': 'image/png',
        'x-asset-path': 'notes/assets/fake-bytes.png',
      },
      body: Buffer.from('<html><script>alert(1)</script></html>'),
    })
    assert.equal(spoofBytes.status, 400, 'HTML payload disguised as PNG magic bytes must be rejected')

    // 3. Path traversal rejected
    const trav = await fetch(`${env.base}/api/v1/docs/assets`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${ADMIN}`,
        'content-type': 'image/png',
        'x-asset-path': encodeURIComponent('../../etc/passwd.png'),
      },
      body: PNG_1X1,
    })
    assert.equal(trav.status, 400)

    // 4. Case-sensitivity bypass on System/ and agent SEALED/
    const sysUpper = await fetch(`${env.base}/api/v1/docs/assets`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${ADMIN}`,
        'content-type': 'image/png',
        'x-asset-path': 'System/bypass.png',
      },
      body: PNG_1X1,
    })
    assert.equal(sysUpper.status, 403, 'System/ (uppercase) must be forbidden just like system/')

    const dev = await env.pairDevice('qa-asset-agent')
    const agentSealedUpper = await fetch(`${env.base}/api/v1/docs/assets`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${dev.token}`,
        'content-type': 'image/png',
        'x-asset-path': 'SEALED/leak.png',
      },
      body: PNG_1X1,
    })
    assert.equal(agentSealedUpper.status, 403, 'agent upload to SEALED/ must be forbidden')

    // 5. SVG XSS rejected; static safe SVG accepted
    for (const [label, payload] of [
      ['script', XSS_SVG_SCRIPT],
      ['onload', XSS_SVG_ONLOAD],
      ['slash-onload', XSS_SVG_SLASH],
      ['foreignObject', XSS_SVG_FOREIGN],
      ['entity-js-href', XSS_SVG_ENTITY],
    ] as const) {
      const r = await fetch(`${env.base}/api/v1/docs/assets`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${ADMIN}`,
          'content-type': 'image/svg+xml',
          'x-asset-path': `notes/assets/xss-${label}.svg`,
        },
        body: payload,
      })
      assert.equal(r.status, 400, `SVG XSS (${label}) must be rejected with 400`)
    }
    const okSvg = await fetch(`${env.base}/api/v1/docs/assets`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${ADMIN}`,
        'content-type': 'image/svg+xml',
        'x-asset-path': 'notes/assets/diagram.svg',
      },
      body: SAFE_SVG,
    })
    assert.equal(okSvg.status, 201, 'static safe SVG should still be accepted')

    // 6. Overwriting an existing asset path with different content cleans up the unreferenced old blob (no orphan leak)
    const first = await env.core.hub.docAssets!.save({ path: 'notes/assets/overwrite.png', data: PNG_1X1, mediaType: 'image/png' })
    assert.equal(env.core.hub.docAssets!.blobExists(first.sha256), true)
    const second = await env.core.hub.docAssets!.save({ path: 'notes/assets/overwrite.png', data: PNG_ALT, mediaType: 'image/png' })
    assert.notEqual(second.sha256, first.sha256)
    assert.equal(env.core.hub.docAssets!.blobExists(second.sha256), true)
    assert.equal(env.core.hub.docAssets!.blobExists(first.sha256), false, 'old unreferenced blob must be unlinked on overwrite')

    // 7. Uploading an asset attached to a near-200-char docPath falls back cleanly to assets/ (or sealed/assets/ for sealed docs!)
    const deepDoc = `notes/${'a'.repeat(92)}/${'b'.repeat(91)}/leaf`
    const deepUp = await fetch(`${env.base}/api/v1/docs/assets`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${ADMIN}`,
        'content-type': 'image/png',
        'x-doc-path': deepDoc,
        'x-asset-name': 'shot.png',
      },
      body: PNG_1X1,
    })
    assert.equal(deepUp.status, 201, `deep docPath upload should succeed via assets/ fallback, got ${deepUp.status}`)
    const { asset: deepAsset } = await deepUp.json() as { asset: { path: string } }
    assert.ok(deepAsset.path.startsWith('assets/') && deepAsset.path.length <= 200, `unexpected fallback path: ${deepAsset.path}`)

    const deepSealedDoc = `sealed/${'a'.repeat(91)}/${'b'.repeat(91)}/leaf`
    const deepSealedUp = await fetch(`${env.base}/api/v1/docs/assets`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${ADMIN}`,
        'content-type': 'image/png',
        'x-doc-path': deepSealedDoc,
        'x-asset-name': 'secret.png',
      },
      body: PNG_1X1,
    })
    assert.equal(deepSealedUp.status, 201, `deep sealed docPath upload must stay inside sealed/assets/, got ${deepSealedUp.status}`)
    const { asset: deepSealedAsset } = await deepSealedUp.json() as { asset: { path: string } }
    assert.ok(deepSealedAsset.path.startsWith('sealed/assets/') && deepSealedAsset.path.length <= 200, `deep sealed fallback leaked outside sealed/: ${deepSealedAsset.path}`)
  } finally {
    await env.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('POST /api/v1/docs/move: security (sealed/agent/html-bypass/3-level project nesting), redirects A->B->C & round-trip, HTML FTS, and clean undo with memory.md', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aa-qa-move-'))
  const vault = join(root, 'vault')
  const env = await makeEnv({ AA_VAULT: vault, AA_DATA_DIR: join(root, 'data') })
  try {
    const deps = { db: env.db }
    const write = async (path: string, body: string, access?: 'open' | 'read' | 'none') => {
      const r = await commit(
        { session: 'ui', source: 'human', lang: 'zh', writes: [{ path, body }], deletes: [], docScope: [] },
        deps,
        access ? { agentAccessByPath: new Map([[path, access]]) } : undefined,
      )
      assert.equal(r.ok, true, JSON.stringify(r))
    }

    await write('notes/a', note('Doc A', 'Ref to [[notes/b]] and `[[notes/b]]`.'))
    await write('notes/b', note('Doc B', 'Back to [[notes/a]] and [A](./a.md).'))
    await write('notes/existing', note('Existing'))
    await write('sealed/secret', note('Secret', 'Mentions [[notes/a]]'), 'none')
    await write('notes/ro', note('ReadOnly'), 'read')
    await write('notes/folder/AGENTS.md', '---\ntype: guide\ncreated: 2026-12-01\n---\n# Guide\n')
    await write('notes/folder/child', note('Child'))
    await write('notes/page.html', '<!doctype html><html><head><title>Page</title><style>.hidden-css-tok { color: red; }</style></head><body><h1>VisibleHtmlToken99</h1><script>const arr = [[notes/a]];</script></body></html>')

    // 1. Moving into existing target -> 409 E_MOVE_EXISTS
    const clash = await env.http('POST', '/api/v1/docs/move', { body: { from: 'notes/a', to: 'notes/existing' } })
    assert.equal(clash.status, 409)
    assert.equal(clash.body.code, 'E_MOVE_EXISTS')

    // 2. HTML <-> non-HTML move rejected (prevents HTML injection validation bypass)
    const htmlBypass = await env.http('POST', '/api/v1/docs/move', { body: { from: 'notes/page.html', to: 'notes/page' } })
    assert.equal(htmlBypass.status, 400)
    assert.equal(htmlBypass.body.code, 'E_VALIDATION')

    const mdToHtml = await env.http('POST', '/api/v1/docs/move', { body: { from: 'notes/a', to: 'notes/a.html' } })
    assert.equal(mdToHtml.status, 400)
    assert.equal(mdToHtml.body.code, 'E_VALIDATION')

    // 3. Agent security boundaries on move
    const dev = await env.pairDevice('qa-move-agent')
    // Agent cannot move sealed/ out
    const agentSealedOut = await env.http('POST', '/api/v1/docs/move', { token: dev.token, body: { from: 'sealed/secret', to: 'notes/leaked' } })
    assert.equal(agentSealedOut.status, 403)
    assert.equal(agentSealedOut.body.code, 'E_CORE_LOCKED')

    // Agent cannot move into sealed/ or System/ (uppercase)
    const agentSealedIn = await env.http('POST', '/api/v1/docs/move', { token: dev.token, body: { from: 'notes/a', to: 'sealed/a' } })
    assert.equal(agentSealedIn.status, 403)
    const sysUpper = await env.http('POST', '/api/v1/docs/move', { body: { from: 'notes/a', to: 'System/a' } })
    assert.equal(sysUpper.status, 403)

    // Agent cannot move read-only doc
    const agentRo = await env.http('POST', '/api/v1/docs/move', { token: dev.token, body: { from: 'notes/ro', to: 'notes/ro2' } })
    assert.equal(agentRo.status, 403)

    // Agent cannot move a folder subtree containing AGENTS.md
    const agentSubGuide = await env.http('POST', '/api/v1/docs/move', { token: dev.token, body: { from: 'notes/folder', to: 'notes/folder2' } })
    assert.equal(agentSubGuide.status, 403)

    // Agent moving notes/a MUST NOT rewrite or leak sealed/secret in updatedLinks!
    const agentMv = await env.http('POST', '/api/v1/docs/move', { token: dev.token, body: { from: 'notes/a', to: 'notes/a1' } })
    assert.equal(agentMv.status, 200, JSON.stringify(agentMv.body))
    assert.ok(!agentMv.body.updatedLinks.includes('sealed/secret'), `sealed doc leaked to agent updatedLinks: ${JSON.stringify(agentMv.body.updatedLinks)}`)
    assert.ok(!agentMv.body.updatedLinks.includes('notes/page.html'), 'HTML doc JS array [[notes/a]] must not be rewritten as wikilink')
    const sealedAfterAgent = await getDoc(env.db, 'sealed/secret')
    assert.ok(sealedAfterAgent?.body.includes('[[notes/a]]'), 'agent move must not touch sealed doc body')
    const htmlAfterAgent = await getDoc(env.db, 'notes/page.html')
    assert.ok(htmlAfterAgent?.body.includes('const arr = [[notes/a]];'), 'HTML doc script must remain untouched')

    // 4. Redirect chain A -> B -> C and round-trip C -> A (must NOT create A -> A self-loop!)
    const mv2 = await env.http('POST', '/api/v1/docs/move', { body: { from: 'notes/a1', to: 'notes/a2' } })
    assert.equal(mv2.status, 200)
    let sync = await env.http('GET', '/api/v1/docs/sync')
    assert.equal(sync.body.redirects['notes/a'], 'notes/a2')
    assert.equal(sync.body.redirects['notes/a1'], 'notes/a2')

    const mvBack = await env.http('POST', '/api/v1/docs/move', { body: { from: 'notes/a2', to: 'notes/a' } })
    assert.equal(mvBack.status, 200)
    sync = await env.http('GET', '/api/v1/docs/sync')
    assert.equal(sync.body.redirects['notes/a'], undefined, 'round-trip move must NEVER create self-redirect notes/a -> notes/a')
    assert.equal(sync.body.redirects['notes/a2'], 'notes/a')

    // 5. Human moving notes/existing -> sealed/moved enforces agent_access='none'
    const toSealed = await env.http('POST', '/api/v1/docs/move', { body: { from: 'notes/existing', to: 'sealed/moved' } })
    assert.equal(toSealed.status, 200)
    const acc = await env.http('GET', '/api/v1/doc-access?path=sealed/moved')
    assert.equal(acc.body.access, 'none', 'doc moved into sealed/ must have agent_access=none')

    // 6. Moving HTML doc preserves clean plain-text FTS tokens (no CSS leakage!) and allows revert even after memory.md sync
    const mvHtml = await env.http('POST', '/api/v1/docs/move', { body: { from: 'notes/page.html', to: 'projects/page.html' } })
    assert.equal(mvHtml.status, 200)
    const searchGood = await env.http('GET', '/api/v1/docs/search?q=VisibleHtmlToken99')
    const htmlHit = searchGood.body.hits.find((h: { path: string }) => h.path === 'projects/page.html')
    assert.ok(htmlHit, 'moved HTML doc must remain FTS-searchable')
    assert.ok(!htmlHit.snippet.includes('hidden-css-tok'), `moved HTML snippet must not leak <style>: ${htmlHit.snippet}`)
    const ftsRow = (await env.db.query<{ fts_tokens: string }>('SELECT fts_tokens FROM documents WHERE path = $1', ['projects/page.html'])).rows[0]
    const ftsLower = (ftsRow?.fts_tokens ?? '').toLowerCase()
    assert.ok(ftsLower.includes('visiblehtmltoken99'), `moved HTML fts_tokens must include plain text, got: ${ftsRow?.fts_tokens}`)
    assert.ok(!ftsLower.includes('hidden-css-tok'), `moved HTML fts_tokens must strip <style> CSS, got: ${ftsRow?.fts_tokens}`)
    assert.equal(await readFile(join(vault, 'projects/page.html'), 'utf8'), htmlAfterAgent!.body)

    // Revert HTML move: restores disk + removes stale redirect from /api/v1/docs/sync!
    const revHtml = await env.http('POST', `/api/v1/docs/revert/${mvHtml.body.changeset_id}`, { body: { session: 'ui' } })
    assert.equal(revHtml.status, 200, JSON.stringify(revHtml.body))
    assert.equal(await readFile(join(vault, 'notes/page.html'), 'utf8'), htmlAfterAgent!.body)
    await assert.rejects(access(join(vault, 'projects/page.html')))
    const syncAfterRevert = await env.http('GET', '/api/v1/docs/sync')
    assert.equal(syncAfterRevert.body.redirects['notes/page.html'], undefined, 'reverted move redirect must not remain active in sync')

    // 7. 3-level sub-project nesting enforcement on move (L1 -> L2 -> L3 OK; moving into L3 to create L4 rejected with E_TREE_DEPTH)
    await write('projects/p1', proj('P1'))
    await write('projects/p1/p2', proj('P2'))
    await write('projects/p1/p2/p3', proj('P3'))
    await write('projects/extra', proj('Extra'))
    await write('projects/pair', proj('Pair'))
    await write('projects/pair/child', proj('PairChild'))

    // Moving projects/extra under L3 projects/p1/p2/p3 would make it L4 -> rejected!
    const l4Direct = await env.http('POST', '/api/v1/docs/move', { body: { from: 'projects/extra', to: 'projects/p1/p2/p3/extra' } })
    assert.equal(l4Direct.status, 422)
    assert.equal(l4Direct.body.code, 'E_TREE_DEPTH')

    // Moving 2-level subtree projects/pair (+ child) under L2 projects/p1/p2 would make pair=L3 and pair/child=L4 -> rejected!
    const l4Subtree = await env.http('POST', '/api/v1/docs/move', { body: { from: 'projects/pair', to: 'projects/p1/p2/pair' } })
    assert.equal(l4Subtree.status, 422)
    assert.equal(l4Subtree.body.code, 'E_TREE_DEPTH')

    // Moving 1-level project projects/extra under L2 projects/p1/p2 makes it L3 -> ALLOWED!
    const l3Ok = await env.http('POST', '/api/v1/docs/move', { body: { from: 'projects/extra', to: 'projects/p1/p2/extra' } })
    assert.equal(l3Ok.status, 200, JSON.stringify(l3Ok.body))

    // 8. memory.md: curated link outside vault-atlas markers IS rewritten, while moving a doc referenced ONLY in atlas does not touch memory (so undo never hits E_CONFLICT)
    await write('notes/atlas-only', note('Atlas Only Doc'))
    const mvAtlas = await env.http('POST', '/api/v1/docs/move', { body: { from: 'notes/atlas-only', to: 'archive/atlas-only-moved' } })
    assert.equal(mvAtlas.status, 200, JSON.stringify(mvAtlas.body))
    assert.ok(!mvAtlas.body.updatedLinks.includes('memory'), `atlas-only move must not touch memory.md: ${JSON.stringify(mvAtlas.body.updatedLinks)}`)
    const revAtlas = await env.http('POST', `/api/v1/docs/revert/${mvAtlas.body.changeset_id}`, { body: { session: 'ui' } })
    assert.equal(revAtlas.status, 200, `reverting atlas-only move must never hit E_CONFLICT: ${JSON.stringify(revAtlas.body)}`)

    await write(
      'memory',
      [
        '---',
        'type: memory',
        'created: 2026-12-01',
        '---',
        '# Memory',
        '',
        '## 关于我',
        'Curated ref: [[notes/b|Curated B]]',
        '',
        '## 文档库全景',
        '<!-- vault-atlas:start -->',
        '- [[notes/b|Atlas B]]',
        '<!-- vault-atlas:end -->',
        '',
      ].join('\n'),
    )
    const mvB = await env.http('POST', '/api/v1/docs/move', { body: { from: 'notes/b', to: 'archive/b-moved' } })
    assert.equal(mvB.status, 200, JSON.stringify(mvB.body))
    assert.ok(mvB.body.updatedLinks.includes('memory'), 'curated link in memory.md must be rewritten')
    const memAfter = await getDoc(env.db, 'memory')
    assert.ok(memAfter?.body.includes('Curated ref: [[archive/b-moved|Curated B]]'), 'curated memory link must be rewritten')

    // 9. Underscore in path must not act as SQL LIKE wildcard and steal sibling `myXdoc/sub`
    await write('notes/my_doc', note('My Doc'))
    await write('notes/myXdoc/sub', note('Sibling Sub'))
    const mvUnder = await env.http('POST', '/api/v1/docs/move', { body: { from: 'notes/my_doc', to: 'notes/my_doc_renamed' } })
    assert.equal(mvUnder.status, 200)
    assert.equal(mvUnder.body.moved.length, 1)
    assert.ok(await getDoc(env.db, 'notes/myXdoc/sub'), 'underscore in source path must not match unrelated myXdoc/sub')
  } finally {
    await env.close()
    await rm(root, { recursive: true, force: true })
  }
})
