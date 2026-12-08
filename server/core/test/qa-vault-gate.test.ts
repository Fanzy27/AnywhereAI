import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeEnv, openSse, stopShared, TestDevice, waitFor, type Env } from './helpers.ts'
import { commit, revert, getDoc, getRevisions, markGuideRead, type CommitIssue, type DocWrittenEvent } from '../src/docs/index.ts'

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')
const note = (title: string, extra = '') => `---\ntype: note\ncreated: 2026-12-01\n---\n# ${title}\n\n${extra}\n`
const guide = (title: string) => `---\ntype: guide\ncreated: 2026-12-01\n---\n# ${title}\nRead before writing.\n`

function assertCommitIssueShape(i: CommitIssue, ctx: string): void {
  assert.deepEqual(Object.keys(i).sort(), ['code', 'expected', 'fix', 'line', 'params'], `${ctx}: shape`)
  assert.match(i.code, /^E_[A-Z0-9_]+$/, `${ctx}: code ${i.code}`)
  assert.ok(Number.isInteger(i.line) && i.line >= 1, `${ctx}: 1-based line`)
  assert.equal(typeof i.params, 'object', `${ctx}: params`)
  assert.ok(typeof i.expected === 'string' && i.expected.length > 0, `${ctx}: expected`)
  assert.ok(typeof i.fix === 'string' && i.fix.length > 0, `${ctx}: fix`)
}

let env: Env
let clientToken: string
let readClientToken: string
let deviceToken: string

before(async () => {
  env = await makeEnv({ AA_DOC_WRITES_PER_MIN: '1000' })
  clientToken = (await env.pairDevice('qa-vg-cli', 'client', 'write')).token
  readClientToken = (await env.pairDevice('qa-vg-read', 'client', 'read')).token
  deviceToken = (await env.pairDevice('qa-vg-dev', 'device', 'write')).token
})

after(async () => {
  await env.close()
  await stopShared()
})

test('commit() 5-layer validation: CRLF + BOM docs, CRLF _module.md enforcement, malformed YAML, duplicate keys, huge frontmatter, and data:text/html XSS', async () => {
  // 1. Valid CRLF + BOM doc with fenced <script> must succeed cleanly
  const crlfWithFence = [
    '\uFEFF---',
    'type: "note"',
    "created: '2026-12-01'",
    'summary: "safe # hash"',
    '---',
    '# CRLF Safe',
    '',
    '```html',
    '<script>alert(1)</script>',
    '```',
    '',
    '~~~~html',
    '```',
    '<script>alert(2)</script>',
    '~~~',
    '<script>alert(3)</script>',
    '~~~~',
    '',
  ].join('\r\n')
  const okCrlf = await env.http('POST', '/api/v1/docs/commit', {
    token: clientToken,
    body: { session: 'ui', lang: 'en', writes: [{ path: 'qa/crlf-ok', base_revision: 0, body: crlfWithFence }] },
  })
  assert.equal(okCrlf.status, 200, JSON.stringify(okCrlf.body))
  assert.equal(okCrlf.body.ok, true)

  // 2. CRLF validating _module.md MUST NOT silently degrade to hint tier; core validating _module.md must still fail E_MODULE_CORE_LOCKED
  const coreModCrlf = [
    '---',
    'type: module',
    'created: 2026-12-01',
    '---',
    '# Core Mod',
    '',
    '## fields',
    '- status: enum ! {values: a|b}',
    '',
  ].join('\r\n')
  const coreModFail = await env.http('POST', '/api/v1/docs/commit', {
    token: clientToken,
    body: { session: 'ui', lang: 'en', writes: [{ path: 'projects/_module.md', base_revision: 0, body: coreModCrlf }] },
  })
  assert.equal(coreModFail.status, 422, JSON.stringify(coreModFail.body))
  assert.ok(coreModFail.body.issues[0].issues.some((i: CommitIssue) => i.code === 'E_MODULE_CORE_LOCKED'))

  // Custom dir CRLF validating _module.md enforces required field
  const modOk = await env.http('POST', '/api/v1/docs/commit', {
    token: clientToken,
    body: {
      session: 'ui',
      lang: 'en',
      writes: [{
        path: 'qa-mod/_module.md',
        base_revision: 0,
        body: ['---', 'type: module', 'created: 2026-12-01', '---', '# Mod', '', '## fields', '- rating: number ! {min: 1, max: 5, int}', ''].join('\r\n'),
      }],
    },
  })
  // Needs approval because it's validating!
  assert.equal(modOk.status, 428, JSON.stringify(modOk.body))
  assert.equal(modOk.body.code, 'E_APPROVAL_REQUIRED')
  const modBody = ['---', 'type: module', 'created: 2026-12-01', '---', '# Mod', '', '## fields', '- rating: number ! {min: 1, max: 5, int}', ''].join('\r\n')
  const tok = await env.http('POST', '/api/v1/docs/approvals', {
    token: clientToken,
    body: { session: 'ui', items: [{ path: 'qa-mod/_module.md', body: modBody }] },
  })
  assert.equal(tok.status, 200)
  const modApproved = await env.http('POST', '/api/v1/docs/commit', {
    token: clientToken,
    body: { session: 'ui', lang: 'en', approvalToken: tok.body.token, writes: [{ path: 'qa-mod/_module.md', base_revision: 0, body: modBody }] },
  })
  assert.equal(modApproved.status, 200, JSON.stringify(modApproved.body))

  const modMissingField = await env.http('POST', '/api/v1/docs/commit', {
    token: clientToken,
    body: { session: 'ui', lang: 'en', writes: [{ path: 'qa-mod/item1', base_revision: 0, body: note('No Rating') }] },
  })
  assert.equal(modMissingField.status, 422)
  assert.ok(modMissingField.body.issues[0].issues.some((i: CommitIssue) => i.code === 'E_FIELD_REQUIRED'))

  // 3. Malformed YAML in frontmatter -> E_FM_SYNTAX with exact 1-based line & structured shape
  const badYaml = [
    '---',
    'type: note',
    'created: 2026-12-01',
    'totally broken yaml line without colon',
    'summary: "unclosed quote',
    '---',
    '# Broken',
    '',
  ].join('\n')
  const yamlRes = await env.http('POST', '/api/v1/docs/commit', {
    token: clientToken,
    body: { session: 'ui', lang: 'en', writes: [{ path: 'qa/bad-yaml', base_revision: 0, body: badYaml }] },
  })
  assert.equal(yamlRes.status, 422, JSON.stringify(yamlRes.body))
  assert.equal(yamlRes.body.code, 'E_DOC_INVALID')
  const yamlIssues: CommitIssue[] = yamlRes.body.issues[0].issues
  for (const i of yamlIssues) assertCommitIssueShape(i, 'bad-yaml')
  assert.deepEqual(yamlIssues.filter((i) => i.code === 'E_FM_SYNTAX').map((i) => i.line), [4, 5])

  // 4. Duplicate frontmatter keys -> E_FM_DUP with exact 1-based line
  const dupYaml = [
    '---',
    'type: project',
    'created: 2026-12-01',
    'type: note',
    '---',
    '# Dup',
    '',
  ].join('\n')
  const dupRes = await env.http('POST', '/api/v1/docs/commit', {
    token: clientToken,
    body: { session: 'ui', lang: 'en', writes: [{ path: 'qa/dup-yaml', base_revision: 0, body: dupYaml }] },
  })
  assert.equal(dupRes.status, 422, JSON.stringify(dupRes.body))
  const dupIssues: CommitIssue[] = dupRes.body.issues[0].issues
  for (const i of dupIssues) assertCommitIssueShape(i, 'dup-yaml')
  assert.ok(dupIssues.some((i) => i.code === 'E_FM_DUP' && i.line === 4))

  // 5. Huge frontmatter (> 32 KiB) -> E_FM_LIMIT
  const hugeFm = `---\ntype: note\ncreated: 2026-12-01\nsummary: "${'x'.repeat(35_000)}"\n---\n# Huge\n`
  const hugeRes = await env.http('POST', '/api/v1/docs/commit', {
    token: clientToken,
    body: { session: 'ui', lang: 'en', writes: [{ path: 'qa/huge-fm', base_revision: 0, body: hugeFm }] },
  })
  assert.equal(hugeRes.status, 422, JSON.stringify(hugeRes.body))
  const hugeIssues: CommitIssue[] = hugeRes.body.issues[0].issues
  for (const i of hugeIssues) assertCommitIssueShape(i, 'huge-fm')
  assert.ok(hugeIssues.some((i) => i.code === 'E_FM_LIMIT'))

  // 6. XSS via data:text/html;base64 and <img/onerror=...> rejected with E_HTML_INJECTION + exact line after CRLF frontmatter
  const xssDoc = [
    '---',
    'type: note',
    'created: 2026-12-01',
    'tags:',
    '  - sec',
    '---',
    '# XSS',
    '[click](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)',
    '<img/src=x/onerror=alert(1)>',
    '',
  ].join('\r\n')
  const xssRes = await env.http('POST', '/api/v1/docs/commit', {
    token: clientToken,
    body: { session: 'ui', lang: 'en', writes: [{ path: 'qa/xss', base_revision: 0, body: xssDoc }] },
  })
  assert.equal(xssRes.status, 422, JSON.stringify(xssRes.body))
  const xssIssues: CommitIssue[] = xssRes.body.issues[0].issues
  for (const i of xssIssues) assertCommitIssueShape(i, 'xss')
  assert.deepEqual(xssIssues.filter((i) => i.code === 'E_HTML_INJECTION').map((i) => i.line), [8, 9])

  // 7. NUL byte rejected with structured E_BODY_INVALID
  const nulRes = await env.http('POST', '/api/v1/docs/commit', {
    token: clientToken,
    body: { session: 'ui', lang: 'en', writes: [{ path: 'qa/nul', base_revision: 0, body: note('NUL', 'abc\u0000def') }] },
  })
  assert.equal(nulRes.status, 422)
  assertCommitIssueShape(nulRes.body.issues[0].issues[0], 'nul')
  assert.equal(nulRes.body.issues[0].issues[0].code, 'E_BODY_INVALID')
})

test('W_SHARD_PATH warning channel: agent calendar writes warn cleanly, no duplicate warnings with _module.md, and invalid week E_SHARD_PATH suggests valid range', async () => {
  // Seed root guide and mark read for agent session
  await env.http('POST', '/api/v1/docs/commit', {
    token: clientToken,
    body: { session: 'ui', lang: 'en', writes: [{ path: 'AGENTS.md', body: guide('Root') }] },
  })
  await markGuideRead('ag-shard', 'ag-shard', 'AGENTS.md', env.db)

  // Agent write to mis-sharded calendar path succeeds with non-blocking W_SHARD_PATH
  const agCal = await env.http('POST', '/api/v1/docs/commit', {
    token: deviceToken,
    body: {
      session: 'ag-shard',
      lang: 'en',
      writes: [{
        path: 'calendar/december-notes',
        base_revision: 0,
        body: '---\ntype: calendar\ncreated: 2026-12-01\nmonth: 2026-12\n---\n# Dec\n',
      }],
    },
  })
  assert.equal(agCal.status, 200, JSON.stringify(agCal.body))
  assert.equal(agCal.body.ok, true)
  assert.equal(agCal.body.warnings?.length, 1)
  assert.equal(agCal.body.warnings[0].warnings[0].code, 'W_SHARD_PATH')
  assert.equal(agCal.body.warnings[0].warnings[0].params.expected, 'calendar/2026-12')

  // Hint-tier journal/_module.md with shard: YYYY/MM must NOT cause duplicate W_SHARD_PATH warnings
  const jMod = await env.http('POST', '/api/v1/docs/commit', {
    token: clientToken,
    body: {
      session: 'ui',
      lang: 'en',
      writes: [{
        path: 'journal/_module.md',
        base_revision: 0,
        body: '---\ntype: module\ncreated: 2026-12-01\nshard: YYYY/MM\n---\n# Journal Mod\n',
      }],
    },
  })
  assert.equal(jMod.status, 200, JSON.stringify(jMod.body))
  const flatJ = await env.http('POST', '/api/v1/docs/commit', {
    token: clientToken,
    body: {
      session: 'ui',
      lang: 'en',
      writes: [{
        path: 'journal/2026-12-02',
        base_revision: 0,
        body: '---\ntype: daily\ncreated: 2026-12-02\n---\n# 2026-12-02\n\n## Focus\n\n## Notes\n',
      }],
    },
  })
  assert.equal(flatJ.status, 200)
  assert.equal(flatJ.body.warnings.length, 1)
  assert.equal(flatJ.body.warnings[0].warnings.length, 1, 'must NOT duplicate W_SHARD_PATH')

  // Agent invalid ISO week E_SHARD_PATH must not suggest moving to itself
  const badW = await env.http('POST', '/api/v1/docs/commit', {
    token: deviceToken,
    body: {
      session: 'ag-shard',
      lang: 'en',
      writes: [{
        path: 'journal/2026/2026-W99',
        base_revision: 0,
        body: '---\ntype: review-week\ncreated: 2026-12-01\n---\n# W99\n',
      }],
    },
  })
  assert.equal(badW.status, 422)
  assert.equal(badW.body.code, 'E_SHARD_PATH')
  assert.notEqual(badW.body.issues[0].issues[0].params.expected, 'journal/2026/2026-W99')
})

test('Stage C E_AGENT_TODO_DONE blocks newly inserted state=done todos on existing docs while keeping pre-existing - [x] allowed', async () => {
  await markGuideRead('ag-todo', 'ag-todo', 'AGENTS.md', env.db)
  const seed = await env.http('POST', '/api/v1/docs/commit', {
    token: clientToken,
    body: {
      session: 'ui',
      lang: 'en',
      writes: [{
        path: 'qa/todo-guard',
        base_revision: 0,
        body: note('Todo Guard', '- [x] Pre-existing done item <!-- todo:td_old -->\n- [ ] Open item <!-- todo:td_open -->'),
      }],
    },
  })
  assert.equal(seed.status, 200)

  // Agent inserting brand-new `- [x] ... <!-- todo:td_sneaky state=done -->` on existing doc MUST be blocked
  const sneaky = await env.http('POST', '/api/v1/docs/commit', {
    token: deviceToken,
    body: {
      session: 'ag-todo',
      lang: 'en',
      writes: [{
        path: 'qa/todo-guard',
        base_revision: 1,
        body: note('Todo Guard', '- [x] Pre-existing done item <!-- todo:td_old -->\n- [ ] Open item <!-- todo:td_open -->\n- [x] Sneaky done <!-- todo:td_sneaky state=done -->'),
      }],
    },
  })
  assert.equal(sneaky.status, 403, JSON.stringify(sneaky.body))
  assert.ok(sneaky.body.issues[0].issues.some((i: CommitIssue) => i.code === 'E_AGENT_TODO_DONE'))

  // Agent keeping pre-existing `- [x]` and adding a new open todo succeeds
  const allowed = await env.http('POST', '/api/v1/docs/commit', {
    token: deviceToken,
    body: {
      session: 'ag-todo',
      lang: 'en',
      writes: [{
        path: 'qa/todo-guard',
        base_revision: 1,
        body: note('Todo Guard', '- [x] Pre-existing done item <!-- todo:td_old -->\n- [ ] Open item <!-- todo:td_open -->\n- [ ] New open item <!-- todo:td_new state=ready -->'),
      }],
    },
  })
  assert.equal(allowed.status, 200, JSON.stringify(allowed.body))
})

test('Security boundaries: AGENTS disk collision, case-insensitive System/Sealed/guide locks, guide chain isolation, ?revision=N bypass, PATCH /doc-access privilege escalation, and E_AGENT_ACCESS code', async () => {
  // Seed nested 3-level guides + system + sealed + restricted docs
  const seed = await env.http('POST', '/api/v1/docs/commit', {
    token: clientToken,
    body: {
      session: 'ui',
      lang: 'en',
      writes: [
        { path: 'AGENTS.md', body: guide('Root') },
        { path: 'projects/AGENTS.md', body: guide('Projects') },
        { path: 'projects/deep/AGENTS.md', body: guide('Deep') },
        { path: 'research/AGENTS.md', body: guide('Research') },
        { path: 'sealed/vault-secret', base_revision: 0, body: note('Vault Secret', 'top secret key 999') },
        { path: 'qa/none-access', base_revision: 0, body: note('None Access', 'private rev1 secret') },
        { path: 'qa/read-access', base_revision: 0, body: note('Read Access', 'read only doc') },
      ],
    },
  })
  assert.equal(seed.status, 200, JSON.stringify(seed.body))

  // 1. sealed/ created via normal commit() MUST automatically have agent_access = 'none'
  const sealedAccess = await env.http('GET', '/api/v1/doc-access?path=sealed/vault-secret', { token: clientToken })
  assert.equal(sealedAccess.status, 200)
  assert.equal(sealedAccess.body.access, 'none')

  // Lock qa/none-access to 'none' and qa/read-access to 'read'
  assert.equal((await env.http('PATCH', '/api/v1/doc-access', { token: clientToken, body: { path: 'qa/none-access', access: 'none' } })).status, 200)
  assert.equal((await env.http('PATCH', '/api/v1/doc-access', { token: clientToken, body: { path: 'qa/read-access', access: 'read' } })).status, 200)

  // 2. PATCH /api/v1/doc-access MUST reject device tokens AND read-only client tokens (403)
  const devEsc = await env.http('PATCH', '/api/v1/doc-access', {
    token: deviceToken,
    body: { path: 'qa/none-access', access: 'open' },
  })
  assert.equal(devEsc.status, 403, 'device token must NEVER change doc-access')
  const readEsc = await env.http('PATCH', '/api/v1/doc-access', {
    token: readClientToken,
    body: { path: 'qa/none-access', access: 'open' },
  })
  assert.equal(readEsc.status, 403, 'read-scope token must NEVER change doc-access')

  // 3. GET /api/v1/docs/qa/none-access?revision=1 MUST return uniform 404 for agent token (no ?revision=N bypass or existence oracle!)
  const revBypass = await env.http('GET', '/api/v1/docs/qa/none-access?revision=1', { token: deviceToken })
  assert.equal(revBypass.status, 404, 'agent must NOT read agent_access=none doc via ?revision=1')
  const sealedRevBypass = await env.http('GET', '/api/v1/docs/sealed/vault-secret?revision=1', { token: deviceToken })
  assert.equal(sealedRevBypass.status, 404)

  // 4. Nested 3-level guide chain + per-session receipt isolation
  await markGuideRead('ag-sec-1', 'ag-sec-1', 'AGENTS.md', env.db)
  await markGuideRead('ag-sec-1', 'ag-sec-1', 'projects/AGENTS.md', env.db)
  const missDeep = await env.http('POST', '/api/v1/docs/commit', {
    token: deviceToken,
    body: { session: 'ag-sec-1', lang: 'en', writes: [{ path: 'projects/deep/doc1', body: note('D1') }] },
  })
  assert.equal(missDeep.status, 428)
  assert.equal(missDeep.body.code, 'E_GUIDE_UNREAD')
  assert.equal(missDeep.body.issues[0].issues[0].params.paths, 'projects/deep/AGENTS.md')

  await markGuideRead('ag-sec-1', 'ag-sec-1', 'projects/deep/AGENTS.md', env.db)
  const okDeep = await env.http('POST', '/api/v1/docs/commit', {
    token: deviceToken,
    body: { session: 'ag-sec-1', lang: 'en', writes: [{ path: 'projects/deep/doc1', body: note('D1') }] },
  })
  assert.equal(okDeep.status, 200, JSON.stringify(okDeep.body))

  // Session 2 does NOT inherit Session 1's receipts
  const otherSes = await env.http('POST', '/api/v1/docs/commit', {
    token: deviceToken,
    body: { session: 'ag-sec-2', lang: 'en', writes: [{ path: 'projects/deep/doc2', body: note('D2') }] },
  })
  assert.equal(otherSes.status, 428)
  assert.equal(otherSes.body.code, 'E_GUIDE_UNREAD')

  // 5. Case-insensitive guide check: writing `Research/paper` MUST still require `research/AGENTS.md`!
  const caseGuideBypass = await env.http('POST', '/api/v1/docs/commit', {
    token: deviceToken,
    body: { session: 'ag-sec-1', lang: 'en', writes: [{ path: 'Research/paper1', body: note('P1') }] },
  })
  assert.equal(caseGuideBypass.status, 428, `expected E_GUIDE_UNREAD for Research/paper1, got ${JSON.stringify(caseGuideBypass.body)}`)
  assert.equal(caseGuideBypass.body.code, 'E_GUIDE_UNREAD')

  // 6. AGENTS disk collision & case-insensitive System/Sealed/core-guide locks
  for (const lockedPath of [
    'AGENTS',
    'agents',
    'agents.md',
    'projects/AGENTS',
    'projects/agents.md',
    'Projects/AGENTS.md',
    'System/evil',
    'SYSTEM/AGENTS.md',
    'system/AGENTS.md',
  ]) {
    const r = await env.http('POST', '/api/v1/docs/commit', {
      token: deviceToken,
      body: { session: 'ag-sec-1', lang: 'en', writes: [{ path: lockedPath, body: note('Evil') }] },
    })
    assert.equal(r.status, 403, `${lockedPath} must be 403, got ${r.status} ${JSON.stringify(r.body)}`)
    assert.equal(r.body.code, 'E_CORE_LOCKED', `${lockedPath}: expected E_CORE_LOCKED, got ${JSON.stringify(r.body)}`)
  }

  // 7. E_AGENT_ACCESS returned as top-level code (403) for read/none/sealed/Sealed/SEALED
  for (const restrictedPath of ['qa/read-access', 'qa/none-access', 'sealed/new-file', 'Sealed/bypass', 'sealed', 'SEALED']) {
    const r = await env.http('POST', '/api/v1/docs/commit', {
      token: deviceToken,
      body: { session: 'ag-sec-1', lang: 'en', writes: [{ path: restrictedPath, body: note('Blocked') }] },
    })
    assert.equal(r.status, 403, `${restrictedPath} must be 403, got ${r.status} ${JSON.stringify(r.body)}`)
    assert.equal(r.body.code, 'E_AGENT_ACCESS', `${restrictedPath}: expected top-level E_AGENT_ACCESS, got ${JSON.stringify(r.body)}`)
  }

  // 8. Sync snapshot & changes exclude exact `sealed` and `Sealed/...` for agents
  await env.http('POST', '/api/v1/docs/commit', {
    token: clientToken,
    body: { session: 'ui', lang: 'en', writes: [{ path: 'sealed', body: note('Bare Sealed') }, { path: 'Sealed/mixed', body: note('Mixed Sealed') }] },
  })
  const agSync = await env.http('GET', '/api/v1/docs/sync', { token: deviceToken })
  assert.ok(!agSync.body.docs.some((d: { path: string }) => d.path.toLowerCase() === 'sealed' || d.path.toLowerCase().startsWith('sealed/')))
  const agChanges = await env.http('GET', '/api/v1/docs/changes?after=0&limit=500', { token: deviceToken })
  assert.ok(!agChanges.body.changes.some((c: { path: string }) => c.path.toLowerCase() === 'sealed' || c.path.toLowerCase().startsWith('sealed/')))
})

test('Atomic changeset & revert(): multi-file create+update+delete rollback, concurrent double-undo, move redirect cleanup, lang restore, sealed agent_access restore, and SSE+timeline events', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aa-qa-revert-'))
  const vaultDir = join(root, 'vault')
  const events: DocWrittenEvent[] = []
  const localEnv = await makeEnv({ AA_VAULT: vaultDir, AA_DATA_DIR: join(root, 'data'), AA_DOC_WRITES_PER_MIN: '1000' })
  const cli = (await localEnv.pairDevice('rev-cli', 'client', 'write')).token
  const dev = (await localEnv.pairDevice('rev-dev', 'device', 'write')).token
  let sse: Awaited<ReturnType<typeof openSse>> | undefined
  try {
    // Seed initial docs (including a zh doc and a sealed doc)
    const s1 = await commit({
      session: 'ui',
      source: 'human',
      lang: 'zh',
      description: 'seed',
      writes: [
        { path: 'notes/upd', body: note('Update Target', 'v1 zh') },
        { path: 'notes/del', body: note('Delete Target', 'original content for fts_canary_xyz') },
        { path: 'sealed/keep-private', body: note('Keep Private', 'secret payload') },
        { path: 'notes/move-src', body: note('Move Src', 'hello') },
      ],
    }, { db: localEnv.db, log: localEnv.core.hub.log, emit: (e) => { events.push(e) } })
    assert.equal(s1.ok, true)

    // Subscribe to SSE stream to verify revert emits SSE change events
    const ticket = await localEnv.http('POST', '/api/v1/docs/sync-ticket', { token: cli, body: {} })
    const startSeq = (await localEnv.http('GET', '/api/v1/docs/sync', { token: cli })).body.asOfSeq as number
    sse = await openSse(`${localEnv.base}/api/v1/docs/stream?ticket=${ticket.body.ticket}&after=${startSeq}`, null)
    assert.equal(sse.status, 200)

    // 1. Atomic multi-file changeset: create + update (changing lang zh->en) + delete (including sealed/)
    const mixed = await commit({
      session: 'ui',
      source: 'human',
      lang: 'en',
      description: 'mixed op',
      writes: [
        { path: 'notes/created', base_revision: 0, body: note('Created') },
        { path: 'notes/upd', base_revision: 1, body: note('Update Target', 'v2 en') },
      ],
      deletes: [
        { path: 'notes/del', base_revision: 1 },
        { path: 'sealed/keep-private', base_revision: 1 },
      ],
    }, { db: localEnv.db, log: localEnv.core.hub.log, emit: (e) => { events.push(e) } })
    assert.equal(mixed.ok, true)
    assert.ok(mixed.ok && mixed.changeset_id)
    const mixedCsId = mixed.changeset_id!

    assert.equal((await getDoc(localEnv.db, 'notes/upd'))?.lang, 'en')
    assert.equal(await getDoc(localEnv.db, 'notes/del'), null)
    assert.equal(await getDoc(localEnv.db, 'sealed/keep-private'), null)

    // 2. Concurrent double-undo: exactly 1 succeeds, 1 gets E_ALREADY_REVERTED
    events.length = 0
    const [rv1, rv2] = await Promise.all([
      revert(mixedCsId, 'ui', { db: localEnv.db, log: localEnv.core.hub.log, emit: (e) => { events.push(e) } }),
      revert(mixedCsId, 'ui', { db: localEnv.db, log: localEnv.core.hub.log, emit: (e) => { events.push(e) } }),
    ])
    const wins = [rv1, rv2].filter((r) => r.ok)
    const fails = [rv1, rv2].filter((r) => !r.ok)
    assert.equal(wins.length, 1, JSON.stringify([rv1, rv2]))
    assert.equal(fails.length, 1)
    assert.equal(fails[0]!.ok ? '' : fails[0]!.code, 'E_ALREADY_REVERTED')

    // Verify all 4 files restored atomically in DB + disk + FTS + lang + sealed agent_access + timeline + SSE
    assert.equal(await getDoc(localEnv.db, 'notes/created'), null)
    await assert.rejects(stat(join(vaultDir, 'notes/created.md')))

    const updRestored = await getDoc(localEnv.db, 'notes/upd')
    assert.match(updRestored!.body, /v1 zh/)
    assert.equal(updRestored!.lang, 'zh', 'revert must restore original lang (zh)')
    assert.equal(await readFile(join(vaultDir, 'notes/upd.md'), 'utf8'), updRestored!.body)

    const delRestored = await getDoc(localEnv.db, 'notes/del')
    assert.match(delRestored!.body, /fts_canary_xyz/)
    assert.equal(await readFile(join(vaultDir, 'notes/del.md'), 'utf8'), delRestored!.body)
    const ftsHit = await localEnv.http('GET', '/api/v1/docs/search?q=fts_canary_xyz&prefix=notes/', { token: cli })
    assert.equal(ftsHit.body.hits[0]?.path, 'notes/del', 'FTS index restored on undo of delete')

    const sealedRestored = await getDoc(localEnv.db, 'sealed/keep-private')
    assert.equal(sealedRestored?.agent_access, 'none', 'undo of deleted sealed/ doc MUST restore agent_access=none')
    assert.equal((await localEnv.http('GET', '/api/v1/docs/sealed/keep-private', { token: dev })).status, 404)

    assert.equal(events.length, 4)
    assert.ok(events.every((e) => e.kind === 'doc_written' && e.change === 'revert'))
    await waitFor(() => sse!.msgs.filter((m) => m.change === 'revert').length >= 4, 5000)

    // 3. Subsequent edit blocks revert atomically (zero partial rollback)
    const batch = await localEnv.http('POST', '/api/v1/docs/commit', {
      token: cli,
      body: {
        session: 'ui',
        lang: 'en',
        writes: [
          { path: 'notes/batch-a', base_revision: 0, body: note('A', 'v1') },
          { path: 'notes/batch-b', base_revision: 0, body: note('B', 'v1') },
        ],
      },
    })
    assert.equal(batch.status, 200)
    await localEnv.http('POST', '/api/v1/docs/commit', {
      token: cli,
      body: { session: 'ui', lang: 'en', writes: [{ path: 'notes/batch-b', base_revision: 1, body: note('B', 'v2 later') }] },
    })
    const conflictRev = await localEnv.http('POST', `/api/v1/docs/revert/${batch.body.changeset_id}`, { token: cli, body: { session: 'ui' } })
    assert.equal(conflictRev.status, 409)
    assert.equal(conflictRev.body.code, 'E_CONFLICT')
    assert.deepEqual(conflictRev.body.paths, ['notes/batch-b'])
    assert.ok(await getDoc(localEnv.db, 'notes/batch-a'), 'batch-a must NOT be partially rolled back')

    // 4. Undo of movePath MUST remove stale document_redirects
    const mv = await localEnv.http('POST', '/api/v1/docs/move', { token: cli, body: { from: 'notes/move-src', to: 'notes/move-dst' } })
    assert.equal(mv.status, 200)
    const syncAfterMove = await localEnv.http('GET', '/api/v1/docs/sync', { token: cli })
    assert.equal(syncAfterMove.body.redirects['notes/move-src'], 'notes/move-dst')

    const undoMv = await localEnv.http('POST', `/api/v1/docs/revert/${mv.body.changeset_id}`, { token: cli, body: { session: 'ui' } })
    assert.equal(undoMv.status, 200)
    const syncAfterUndo = await localEnv.http('GET', '/api/v1/docs/sync', { token: cli })
    assert.equal(syncAfterUndo.body.redirects['notes/move-src'], undefined, 'undo of move MUST clear stale redirect')
    const redirRows = await localEnv.db.query<{ n: number }>('SELECT count(*)::int AS n FROM document_redirects WHERE changeset_id = $1', [mv.body.changeset_id])
    assert.equal(redirRows.rows[0]?.n, 0, 'document_redirects row must be deleted by revert()')
  } finally {
    sse?.abort()
    await localEnv.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('MarkdownVault disk<->DB sync races: no false E_STALE_BASE, stale diagnostics cleared, invalid UTF-8 / NUL / empty / swap files, symlink rmdir protection, and external delete during commit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aa-qa-vault-'))
  const vaultDir = join(root, 'vault')
  const outsideDir = join(root, 'outside')
  await mkdir(outsideDir, { recursive: true })
  await mkdir(join(outsideDir, 'sub'), { recursive: true })
  const localEnv = await makeEnv({ AA_VAULT: vaultDir, AA_DATA_DIR: join(root, 'data'), AA_DOC_WRITES_PER_MIN: '1000' })
  const cli = (await localEnv.pairDevice('v-cli', 'client', 'write')).token
  let dev: TestDevice | undefined
  try {
    const v1 = note('SyncDoc', 'line 1')
    const seed = await localEnv.http('POST', '/api/v1/docs/commit', {
      token: cli,
      body: {
        session: 'ui',
        lang: 'en',
        writes: [
          { path: 'AGENTS.md', body: guide('Root') },
          { path: 'notes/sync-doc', base_revision: 0, body: v1 },
          { path: 'notes/del-race', base_revision: 0, body: note('DelRace', 'v1') },
        ],
      },
    })
    assert.equal(seed.status, 200)

    // 1. syncFromDb() when DB has NOT moved past accepted must preserve uncommitted local disk edit WITHOUT false E_STALE_BASE!
    const localEdit = note('SyncDoc', 'uncommitted local edit')
    await writeFile(join(vaultDir, 'notes/sync-doc.md'), localEdit)
    await localEnv.core.vault!.syncFromDb(['notes/sync-doc'])
    assert.equal(await readFile(join(vaultDir, 'notes/sync-doc.md'), 'utf8'), localEdit)
    assert.equal(
      localEnv.core.vault!.diagnostics().some((i) => i.path === 'notes/sync-doc' && i.code === 'E_STALE_BASE'),
      false,
      `must NOT raise false E_STALE_BASE when DB did not change: ${JSON.stringify(localEnv.core.vault!.diagnostics())}`,
    )

    // Restore sync-doc.md back to accepted v1 -> scan() must leave diagnostics completely clean
    await writeFile(join(vaultDir, 'notes/sync-doc.md'), v1)
    await localEnv.core.vault!.scan()
    assert.deepEqual(localEnv.core.vault!.diagnostics(), [])

    // 2. Stale diagnostics cleanup:
    // (a) Broken disk file -> E_DOC_INVALID -> delete broken file -> diagnostics cleared!
    await writeFile(join(vaultDir, 'broken.md'), 'no frontmatter')
    await localEnv.core.vault!.scan()
    assert.ok(localEnv.core.vault!.diagnostics().some((i) => i.path === 'broken'))
    await unlink(join(vaultDir, 'broken.md'))
    await localEnv.core.vault!.scan()
    assert.ok(!localEnv.core.vault!.diagnostics().some((i) => i.path === 'broken'), 'deleting broken file must clear diagnostic')

    // (b) Symlink -> E_VAULT_SYMLINK -> remove symlink -> diagnostics cleared!
    await symlink(outsideDir, join(vaultDir, 'sym-escape'))
    await localEnv.core.vault!.scan()
    assert.ok(localEnv.core.vault!.diagnostics().some((i) => i.code === 'E_VAULT_SYMLINK'))
    // Also verify mirrorFolders rmdir cannot delete outsideDir/sub through symlink!
    await (localEnv.core.vault as any).mirrorFolders([], ['sym-escape/sub'])
    assert.equal((await stat(join(outsideDir, 'sub'))).isDirectory(), true, 'mirrorFolders must NEVER rmdir through a symlink')
    await unlink(join(vaultDir, 'sym-escape'))
    await localEnv.core.vault!.scan()
    assert.ok(!localEnv.core.vault!.diagnostics().some((i) => i.code === 'E_VAULT_SYMLINK'), 'removing symlink must clear E_VAULT_SYMLINK')

    // (c) External disk delete of accepted file -> E_AGENT_DELETE -> restore exact file -> diagnostics cleared!
    await unlink(join(vaultDir, 'notes/sync-doc.md'))
    await localEnv.core.vault!.scan()
    assert.ok(localEnv.core.vault!.diagnostics().some((i) => i.path === 'notes/sync-doc' && i.code === 'E_AGENT_DELETE'))
    await writeFile(join(vaultDir, 'notes/sync-doc.md'), v1)
    await localEnv.core.vault!.scan()
    assert.ok(!localEnv.core.vault!.diagnostics().some((i) => i.path === 'notes/sync-doc'), 'restoring deleted file must clear E_AGENT_DELETE')

    // (d) External disk delete followed by legitimate DB delete -> diagnostics cleared!
    await unlink(join(vaultDir, 'notes/del-race.md'))
    await localEnv.core.vault!.scan()
    assert.ok(localEnv.core.vault!.diagnostics().some((i) => i.path === 'notes/del-race' && i.code === 'E_AGENT_DELETE'))
    const dbDel = await localEnv.http('POST', '/api/v1/docs/commit', {
      token: cli,
      body: { session: 'ui', lang: 'en', deletes: [{ path: 'notes/del-race', base_revision: 1 }] },
    })
    assert.equal(dbDel.status, 200)
    assert.ok(!localEnv.core.vault!.diagnostics().some((i) => i.path === 'notes/del-race'), 'DB delete must clear stale E_AGENT_DELETE')

    // 3. Invalid UTF-8 bytes on disk MUST be rejected (never silently corrupted into U+FFFD in DB)
    await markGuideRead('vault-files', 'vault-files', 'AGENTS.md', localEnv.db)
    const badUtf8 = Buffer.concat([Buffer.from('---\ntype: note\ncreated: 2026-12-01\n---\n# BadUTF8\n'), Buffer.from([0xff, 0xfe, 0x80])])
    await writeFile(join(vaultDir, 'notes/bad-utf8.md'), badUtf8)
    await localEnv.core.vault!.scan()
    assert.equal(await getDoc(localEnv.db, 'notes/bad-utf8'), null, 'invalid UTF-8 file must NEVER be committed to DB')
    assert.ok(localEnv.core.vault!.diagnostics().some((i) => i.path === 'notes/bad-utf8' && i.code === 'E_VAULT_PATH'))
    assert.deepEqual(await readFile(join(vaultDir, 'notes/bad-utf8.md')), badUtf8, 'invalid UTF-8 disk file stays untouched')
    await unlink(join(vaultDir, 'notes/bad-utf8.md'))

    // 4. NUL bytes & empty .md file on disk rejected cleanly, never corrupt DB
    await writeFile(join(vaultDir, 'notes/nul-disk.md'), note('NUL', 'a\u0000b'))
    await writeFile(join(vaultDir, 'notes/empty-disk.md'), '')
    await localEnv.core.vault!.scan()
    assert.equal(await getDoc(localEnv.db, 'notes/nul-disk'), null)
    assert.equal(await getDoc(localEnv.db, 'notes/empty-disk'), null)
    assert.ok(localEnv.core.vault!.diagnostics().some((i) => i.path === 'notes/nul-disk' && i.code === 'E_DOC_INVALID'))
    assert.ok(localEnv.core.vault!.diagnostics().some((i) => i.path === 'notes/empty-disk' && i.code === 'E_DOC_INVALID'))
    await unlink(join(vaultDir, 'notes/nul-disk.md'))
    await unlink(join(vaultDir, 'notes/empty-disk.md'))

    // 5. Editor swap & temp files ignored cleanly by scan()
    await writeFile(join(vaultDir, 'notes/.sync-doc.md.swp'), 'vim swap')
    await writeFile(join(vaultDir, 'notes/sync-doc.md.tmp'), 'atomic tmp')
    await writeFile(join(vaultDir, 'notes/sync-doc.md~'), 'emacs backup')
    await writeFile(join(vaultDir, 'notes/~$sync-doc.md'), 'office temp')
    await localEnv.core.vault!.scan()
    assert.equal(await getDoc(localEnv.db, 'notes/~$sync-doc'), null, 'editor ~$ temp files must be ignored')
    assert.deepEqual(localEnv.core.vault!.diagnostics(), [])

    // 6. External file delete during DB commit recreates committed version cleanly on disk
    await unlink(join(vaultDir, 'notes/sync-doc.md'))
    const v2 = note('SyncDoc', 'line 2 recreated after external delete')
    const updAfterDel = await localEnv.http('POST', '/api/v1/docs/commit', {
      token: cli,
      body: { session: 'ui', lang: 'en', writes: [{ path: 'notes/sync-doc', base_revision: 1, body: v2 }] },
    })
    assert.equal(updAfterDel.status, 200)
    assert.equal(await readFile(join(vaultDir, 'notes/sync-doc.md'), 'utf8'), v2)
    assert.deepEqual(localEnv.core.vault!.diagnostics(), [])

    // 7. Invalid observe() path throws ProtocolError('E_VALIDATION') instead of raw ZodError
    const paired = await localEnv.pairDevice('v-dev')
    dev = new TestDevice(localEnv, paired.token, 'v-dev')
    await dev.connect()
    await dev.upsertSession('ses_vqa', { agentId: 'chief' })
    await assert.rejects(
      dev.rpc('core.vault.observe', { sessionId: 'ses_vqa', writes: [{ path: '../escape', body: v2 }] }),
      (e: { code?: string }) => e.code === 'E_VALIDATION',
    )

    // 8a. Deterministic 3-way merge: DB advances rev 1->2 before native observe() submits stale-base disk edit -> rev 3 merges both cleanly
    // Scope under projects/ with projects/AGENTS.md read only by ses_vqa (not vault-files) so the 250ms background scan timer cannot steal agent edits under load.
    await localEnv.http('POST', '/api/v1/docs/commit', {
      token: cli,
      body: { session: 'ui', lang: 'en', writes: [{ path: 'projects/AGENTS.md', body: guide('Projects') }] },
    })
    await dev.rpc('core.vault.observe', {
      sessionId: 'ses_vqa',
      reads: [
        { path: 'AGENTS.md', body: guide('Root') },
        { path: 'projects/AGENTS.md', body: guide('Projects') },
      ],
      writes: [],
    })
    const baseMulti = '---\ntype: note\ncreated: 2026-12-01\n---\n# Multi\n\n## Top\ninitial top\n\n## Bottom\ninitial bottom\n'
    const diskVersion = baseMulti.replace('initial top', 'agent edited top')
    const dbVersion = baseMulti.replace('initial bottom', 'human edited bottom')
    await localEnv.http('POST', '/api/v1/docs/commit', {
      token: cli,
      body: { session: 'ui', lang: 'en', writes: [{ path: 'projects/merge-det', base_revision: 0, body: baseMulti }] },
    })
    const dbStep = await localEnv.http('POST', '/api/v1/docs/commit', {
      token: cli,
      body: { session: 'ui', lang: 'en', writes: [{ path: 'projects/merge-det', base_revision: 1, body: dbVersion }] },
    })
    assert.equal(dbStep.status, 200)
    await writeFile(join(vaultDir, 'projects/merge-det.md'), diskVersion)
    const detObs = await dev.rpc('core.vault.observe', {
      sessionId: 'ses_vqa',
      writes: [{ path: 'projects/merge-det', body: diskVersion, base_body: baseMulti, base_body_hash: sha256(baseMulti) }],
    })
    assert.equal(detObs.accepted, 1, JSON.stringify(detObs))
    assert.equal(detObs.results[0].merged, true)
    const detDoc = await getDoc(localEnv.db, 'projects/merge-det')
    assert.ok(detDoc!.body.includes('agent edited top'), 'agent edit must survive DB commit')
    assert.ok(detDoc!.body.includes('human edited bottom'), 'human DB edit must survive observe')
    assert.equal(await readFile(join(vaultDir, 'projects/merge-det.md'), 'utf8'), detDoc!.body)
    assert.equal((await getRevisions(localEnv.db, 'projects/merge-det')).revisions.length, 3)

    // 8b. True concurrent Promise.all([HTTP commit (base_revision: 1), native observe()]) race:
    //     either HTTP wins rev 2 and observe() 3-way merges both edits into rev 3, OR observe() wins rev 2 and HTTP cleanly gets 409 E_CONFLICT (zero silent clobber).
    await localEnv.http('POST', '/api/v1/docs/commit', {
      token: cli,
      body: { session: 'ui', lang: 'en', writes: [{ path: 'projects/merge-race', base_revision: 0, body: baseMulti }] },
    })
    const [dbCommit, obsRes] = await Promise.all([
      localEnv.http('POST', '/api/v1/docs/commit', {
        token: cli,
        body: { session: 'ui', lang: 'en', writes: [{ path: 'projects/merge-race', base_revision: 1, body: dbVersion }] },
      }),
      (async () => {
        await writeFile(join(vaultDir, 'projects/merge-race.md'), diskVersion)
        return dev!.rpc('core.vault.observe', {
          sessionId: 'ses_vqa',
          writes: [{ path: 'projects/merge-race', body: diskVersion, base_body: baseMulti, base_body_hash: sha256(baseMulti) }],
        })
      })(),
    ])
    assert.equal(obsRes.accepted, 1, JSON.stringify(obsRes))
    const finalDoc = await getDoc(localEnv.db, 'projects/merge-race')
    if (dbCommit.status === 200) {
      assert.ok(finalDoc!.body.includes('agent edited top'), 'agent edit must survive concurrent DB commit')
      assert.ok(finalDoc!.body.includes('human edited bottom'), 'human DB edit must survive concurrent observe')
      assert.equal((await getRevisions(localEnv.db, 'projects/merge-race')).revisions.length, 3)
    } else {
      assert.equal(dbCommit.status, 409, `unexpected status ${dbCommit.status}: ${JSON.stringify(dbCommit.body)}`)
      assert.equal(dbCommit.body.code, 'E_CONFLICT')
      assert.equal(finalDoc!.body, diskVersion)
      assert.equal((await getRevisions(localEnv.db, 'projects/merge-race')).revisions.length, 2)
    }
    assert.equal(await readFile(join(vaultDir, 'projects/merge-race.md'), 'utf8'), finalDoc!.body)
    // 9. _module.md mirrors cleanly to disk as `_module.md` (not `_module.md.md`) and round-trips through scan() without phantom `_module` doc
    const modRes = await localEnv.http('POST', '/api/v1/docs/commit', {
      token: cli,
      body: {
        session: 'ui',
        lang: 'en',
        writes: [{
          path: 'notes/_module.md',
          base_revision: 0,
          body: '---\ntype: module\ncreated: 2026-12-01\n---\n# Notes Mod\n\n## fields\n- tag: string\n',
        }],
      },
    })
    assert.equal(modRes.status, 200)
    assert.equal((await stat(join(vaultDir, 'notes/_module.md'))).isFile(), true)
    await localEnv.core.vault!.scan()
    assert.equal(await getDoc(localEnv.db, 'notes/_module'), null, 'scan() must not create phantom notes/_module doc')
    assert.deepEqual(localEnv.core.vault!.diagnostics(), [])
  } finally {
    dev?.close()
    await localEnv.close()
    await rm(root, { recursive: true, force: true })
  }
})
