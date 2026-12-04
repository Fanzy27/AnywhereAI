import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { makeEnv, stopShared, type Env } from './helpers.ts'
import {
  PACKS,
  packDocs,
  resetPlan,
  MAX_PATH_LEN,
  type PackId,
} from '@anywhereai/docs'
import { commit, SYSTEM_SESSION } from '../src/docs/commit.ts'
import { ApprovalStore } from '../src/docs/approvals.ts'
import { readObsidianZip } from '../src/docs/obsidian-zip.ts'
import { previewObsidianImport, applyObsidianImport } from '../src/docs/obsidian.ts'
import { loadJiebaTokenizer, createCjkBigramTokenizer, getTokenizerStatus } from '../src/docs/tokenize.ts'
import { getDoc, searchDocs } from '../src/docs/query.ts'
import { backfillDocs } from '../src/docs/backfill.ts'
import { formatDocEmbeddingInput, type EmbeddingClient } from '../src/docs/embeddings.ts'
import type { DocQ } from '../src/docs/types.ts'

let env: Env
let clientToken: string
let deviceToken: string
let tempDataDir: string

before(async () => {
  tempDataDir = mkdtempSync(join(tmpdir(), 'aa-qa-ps-'))
  env = await makeEnv({ AA_DOC_WRITES_PER_MIN: '1000', AA_DATA_DIR: tempDataDir })
  clientToken = (await env.pairDevice('qa-ps-cli', 'client', 'write')).token
  deviceToken = (await env.pairDevice('qa-ps-dev', 'device', 'write')).token
})

after(async () => {
  await env.close()
  await stopShared()
  rmSync(tempDataDir, { recursive: true, force: true })
})

interface ZipEntrySpec {
  name: string
  content: Buffer
  deflate?: boolean
  flags?: number
  overrideUncompSize?: number
  overrideCompSize?: number
  overrideNameLen?: number
  extra?: Buffer
}

function buildCustomZip(entries: ZipEntrySpec[]): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8')
    const method = e.deflate !== false ? 8 : 0
    const comp = method === 8 ? deflateRawSync(e.content) : e.content
    const flags = e.flags ?? 0
    const extra = e.extra ?? Buffer.alloc(0)
    const compLen = e.overrideCompSize ?? comp.length
    const uncompLen = e.overrideUncompSize ?? e.content.length

    const lfh = Buffer.alloc(30)
    lfh.writeUInt32LE(0x04034b50, 0)
    lfh.writeUInt16LE(20, 4)
    lfh.writeUInt16LE(flags, 6)
    lfh.writeUInt16LE(method, 8)
    lfh.writeUInt16LE(0, 10)
    lfh.writeUInt16LE(0, 12)
    lfh.writeUInt32LE(0, 14)
    lfh.writeUInt32LE(compLen, 18)
    lfh.writeUInt32LE(uncompLen, 22)
    lfh.writeUInt16LE(nameBuf.length, 26)
    lfh.writeUInt16LE(0, 28)

    localParts.push(lfh, nameBuf, comp)

    const cdh = Buffer.alloc(46)
    cdh.writeUInt32LE(0x02014b50, 0)
    cdh.writeUInt16LE(20, 4)
    cdh.writeUInt16LE(20, 6)
    cdh.writeUInt16LE(flags, 8)
    cdh.writeUInt16LE(method, 10)
    cdh.writeUInt16LE(0, 12)
    cdh.writeUInt16LE(0, 14)
    cdh.writeUInt32LE(0, 16)
    cdh.writeUInt32LE(compLen, 20)
    cdh.writeUInt32LE(uncompLen, 24)
    cdh.writeUInt16LE(e.overrideNameLen ?? nameBuf.length, 28)
    cdh.writeUInt16LE(extra.length, 30)
    cdh.writeUInt16LE(0, 32)
    cdh.writeUInt16LE(0, 34)
    cdh.writeUInt16LE(0, 36)
    cdh.writeUInt32LE(0, 38)
    cdh.writeUInt32LE(offset, 42)

    centralParts.push(cdh, nameBuf, extra)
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

/** Build an Info-ZIP Unicode Path Extra Field (`0x7075`) carrying a UTF-8 filename. */
function unicodePathExtra(utf8Name: string): Buffer {
  const utf8 = Buffer.from(utf8Name, 'utf8')
  const payload = Buffer.alloc(1 + 4 + utf8.length)
  payload.writeUInt8(1, 0) // version 1
  payload.writeUInt32LE(0, 1) // crc placeholder
  utf8.copy(payload, 5)
  const hdr = Buffer.alloc(4)
  hdr.writeUInt16LE(0x7075, 0)
  hdr.writeUInt16LE(payload.length, 2)
  return Buffer.concat([hdr, payload])
}

test('4a: all 4 starter packs x zh/en pass full 5-layer server commit() and double pack switch preserves user notes', async () => {
  const approvals = new ApprovalStore()
  const loadMap = async () => {
    const rows = (await env.db.query<{ path: string; body: string; revision: number }>('SELECT path, body, revision FROM documents')).rows
    return {
      bodies: Object.fromEntries(rows.map((r) => [r.path, r.body])),
      revs: new Map(rows.map((r) => [r.path, r.revision])),
    }
  }

  // Seed user-authored doc first
  const uRes = await commit({
    session: 'ui',
    lang: 'zh',
    source: 'human',
    writes: [{ path: 'knowledge/user-precious', base_revision: 0, body: '---\ntype: note\ncreated: 2026-12-01\n---\n# Precious\n\nDo not lose me.\n' }],
    deletes: [],
    docScope: [],
  }, { db: env.db, approvals })
  assert.equal(uRes.ok, true)

  // Commit every pack x locale in sequence (including double switch)
  const seq: [PackId, 'zh' | 'en'][] = [
    ['general', 'zh'],
    ['researcher', 'zh'],
    ['developer', 'en'],
    ['student', 'zh'],
    ['student', 'en'],
    ['researcher', 'en'],
    ['developer', 'zh'],
    ['general', 'en'],
  ]
  for (const [packId, lang] of seq) {
    const { bodies, revs } = await loadMap()
    const plan = resetPlan(packId, 'all-pack-docs', bodies, lang)
    if (plan.writes.length === 0) continue
    const { token } = approvals.mint(SYSTEM_SESSION, plan.writes.map((w) => ({ path: w.path, body: w.body })))
    const res = await commit({
      session: SYSTEM_SESSION,
      lang,
      source: 'human',
      description: `qa pack ${packId}/${lang}`,
      approvalToken: token,
      writes: plan.writes.map((w) => ({ path: w.path, body: w.body, base_revision: revs.get(w.path) ?? 0 })),
      deletes: [],
      docScope: [],
    }, { db: env.db, approvals })
    assert.equal(res.ok, true, `${packId}/${lang} commit failed: ${JSON.stringify(res)}`)
    assert.equal(res.warnings, undefined, `${packId}/${lang} must emit 0 W_SHARD_PATH warnings: ${JSON.stringify(res.warnings)}`)
  }

  // Verify user doc survived all 8 pack/language switches untouched
  const userDoc = await env.http('GET', '/api/v1/docs/knowledge/user-precious', { token: clientToken })
  assert.equal(userDoc.status, 200)
  assert.match(userDoc.body.doc.body, /Do not lose me/)

  // Verify no duplicate system/home or AGENTS.md entries
  const { bodies } = await loadMap()
  for (const d of packDocs('general', 'en')) {
    assert.ok(bodies[d.path], `expected ${d.path} present`)
  }
})

test('4b regression [BUG C1]: macOS Finder .zip with __MACOSX/._*.md strips wrapper folder and preserves Chinese & sealed paths', () => {
  const zip = buildCustomZip([
    { name: 'MyVault/_private/secret.md', content: Buffer.from('# Secret\n\nTop secret body.\n'), flags: 0x0800 },
    { name: 'MyVault/Projects/中文项目.md', content: Buffer.from('# 中文项目\n\n内容。\n'), flags: 0x0800, deflate: true },
    { name: 'MyVault/Notes/stored-中文.md', content: Buffer.from('# 存储\n\n方法0。\n'), flags: 0x0800, deflate: false },
    { name: 'MyVault/Notes/fallback.md', content: Buffer.from('# 额外字段\n'), flags: 0, extra: unicodePathExtra('MyVault/Notes/额外字段中文.md') },
    { name: 'MyVault/.DS_Store', content: Buffer.from([0, 0, 0, 1]), deflate: false },
    { name: 'MyVault/.obsidian/workspace.json', content: Buffer.from('{}') },
    // macOS Finder ALWAYS adds __MACOSX/<Vault>/._<file>.md with binary AppleDouble bytes!
    { name: '__MACOSX/MyVault/_private/._secret.md', content: Buffer.from([0x00, 0x05, 0x16, 0x07, 0x00, 0x02, 0x00, 0x00]), deflate: false },
    { name: '__MACOSX/MyVault/Projects/._中文项目.md', content: Buffer.from([0x00, 0x05, 0x16, 0x07]), flags: 0x0800, deflate: true },
  ])

  const entries = readObsidianZip(zip.toString('base64'))
  const paths = entries.map((e) => e.path)

  assert.ok(!paths.some((p) => p.startsWith('__MACOSX/')), `must filter __MACOSX entries, got: ${JSON.stringify(paths)}`)
  assert.ok(!paths.some((p) => p.endsWith('.DS_Store')), `must filter .DS_Store, got: ${JSON.stringify(paths)}`)
  assert.ok(paths.includes('_private/secret.md'), `must strip MyVault/ wrapper even when __MACOSX/ is present, got: ${JSON.stringify(paths)}`)
  assert.ok(paths.includes('Projects/中文项目.md'), `must preserve UTF-8 Chinese filename, got: ${JSON.stringify(paths)}`)
  assert.ok(paths.includes('Notes/stored-中文.md'), `must support stored (method 0) UTF-8 entry, got: ${JSON.stringify(paths)}`)
  assert.ok(paths.includes('Notes/额外字段中文.md'), `must decode Info-ZIP 0x7075 Unicode extra field, got: ${JSON.stringify(paths)}`)
})

test('4b regression [BUG C2]: obsidian-zip rejects zip-slip, spoofed uncompSize, zip-bomb ratio, and CD bounds overflow', () => {
  // 1. Zip-slip traversal
  for (const evil of ['../evil.md', 'notes/../../etc/passwd.md', '/etc/passwd.md', 'C:\\Windows\\win.md', 'notes/a\0b.md']) {
    const z = buildCustomZip([{ name: evil, content: Buffer.from('# evil') }])
    assert.throws(
      () => readObsidianZip(z.toString('base64')),
      (err: unknown) => err instanceof Error && /unsafe|traversal|invalid/i.test(err.message),
      `zip-slip path "${evil}" must be rejected`,
    )
  }

  // Leading ./ is allowed (common from `zip -r out.zip .`)
  const dotSlashZip = buildCustomZip([{ name: './Notes/ok.md', content: Buffer.from('# OK\n') }])
  const dotEntries = readObsidianZip(dotSlashZip.toString('base64'))
  assert.equal(dotEntries[0]?.path, 'Notes/ok.md')

  // 2. Spoofed uncompSize on stored (method 0) entry
  const storedSpoof = buildCustomZip([
    { name: 'Notes/spoof.md', content: Buffer.from('A'.repeat(200)), deflate: false, overrideUncompSize: 0 },
  ])
  assert.throws(() => readObsidianZip(storedSpoof.toString('base64')), /size|mismatch|corrupted/i)

  // 3. Spoofed uncompSize on deflated (method 8) entry
  const deflateSpoof = buildCustomZip([
    { name: 'Notes/spoof-deflate.md', content: Buffer.from('B'.repeat(4000)), deflate: true, overrideUncompSize: 10 },
  ])
  assert.throws(() => readObsidianZip(deflateSpoof.toString('base64')), /size|mismatch|exceeds|bomb|ratio/i)

  // 4. High compression ratio zip bomb (1.5 MiB zeros compresses to ~1.5 KiB, ~1000:1 ratio)
  const zeroPayload = Buffer.alloc(1_500_000, 0x20)
  const bombZip = buildCustomZip([{ name: 'Notes/bomb.md', content: zeroPayload, deflate: true }])
  assert.throws(() => readObsidianZip(bombZip.toString('base64')), /ratio|bomb|limit|exceeds/i)

  // 5. Out-of-bounds central directory nameLen
  const oobZip = buildCustomZip([{ name: 'Notes/a.md', content: Buffer.from('# a'), overrideNameLen: 60000 }])
  assert.throws(() => readObsidianZip(oobZip.toString('base64')), /corrupted|bounds|central directory/i)
})

test('4b regression [BUG C3]: Obsidian dry-run preview matches apply target paths when -imported already exists, plus atomic undo preserves pre-existing notes', async () => {
  // Pre-seed existing user notes including an existing -imported collision
  const seed = await commit({
    session: 'ui',
    lang: 'en',
    source: 'human',
    writes: [
      { path: 'knowledge/existing-doc', base_revision: 0, body: '---\ntype: note\ncreated: 2026-11-01\n---\n# Existing\n\nOriginal user note.\n' },
      { path: 'knowledge/existing-doc-imported', base_revision: 0, body: '---\ntype: note\ncreated: 2026-11-02\n---\n# Existing Imported\n\nSecond user note.\n' },
    ],
    deletes: [],
    docScope: [],
  }, { db: env.db })
  assert.equal(seed.ok, true)

  const files = [
    { path: 'Notes/existing-doc.md', content: '# Incoming Colliding Doc\n\nShould land at -imported-2.\n' },
    { path: 'Notes/brand-new.md', content: '# Brand New\n\nFresh doc.\n' },
    { path: 'projects/alpha/_private/vault-secret.md', content: '# Vault Secret\n\nOMEGA_SEALED_LEAK_TOKEN\n- 10:00 - 11:00 Secret Therapy\n- [ ] Secret Todo OMEGA_SEALED_LEAK_TOKEN\n' },
  ]

  const prev = await previewObsidianImport(env.db, { files, lang: 'en', collisionStrategy: 'rename' })
  const prevDup = prev.items.find((i) => i.sourcePath === 'Notes/existing-doc.md')!
  assert.equal(prevDup.targetPath, 'knowledge/existing-doc-imported-2', 'preview must inspect full DB paths to match apply')
  assert.equal(prevDup.action, 'rename')

  const applied = await applyObsidianImport(
    { files, lang: 'en', collisionStrategy: 'rename', session: 'ui' },
    { db: env.db },
  )
  assert.equal(applied.ok, true)
  if (!applied.ok) return

  const appliedDup = applied.imported.find((i) => i.sourcePath === 'Notes/existing-doc.md')!
  assert.equal(appliedDup.targetPath, prevDup.targetPath, 'apply targetPath must match dry-run preview exactly')
  assert.equal(applied.importedCount, prev.summary.toCreate + prev.summary.toRename)
  assert.equal(applied.sealedCount, prev.summary.sealedCount)
  assert.equal(applied.sealedCount, 1)

  // Verify nested _private doc is sealed in DB, excluded from agent reads, global search, and weekly digest
  const sealedItem = applied.imported.find((i) => i.sourcePath === 'projects/alpha/_private/vault-secret.md')!
  assert.ok(sealedItem.targetPath.startsWith('sealed/'))
  const devSealed = await env.http('GET', `/api/v1/docs/${sealedItem.targetPath}`, { token: deviceToken })
  assert.equal(devSealed.status, 403)

  const gSearch = await env.http('GET', '/api/v1/search/global', { query: { q: 'OMEGA_SEALED_LEAK_TOKEN' }, token: clientToken })
  assert.equal(gSearch.status, 200)
  assert.equal(gSearch.body.docs.length, 0, `expected 0 docs for sealed token, got: ${JSON.stringify(gSearch.body.docs)}`)
  assert.equal(gSearch.body.todos.length, 0, `expected 0 todos, got: ${JSON.stringify(gSearch.body.todos)}`)
  assert.equal(gSearch.body.events.length, 0, `expected 0 events, got: ${JSON.stringify(gSearch.body.events)}`)

  const digest = await env.http('GET', '/api/v1/digest/weekly', { query: { days: 7 } })
  assert.equal(digest.status, 200)
  for (const h of digest.body.recentHighlights) {
    assert.ok(!h.paths.some((p: string) => p.startsWith('sealed/')), `weekly digest leaked sealed path: ${JSON.stringify(h)}`)
  }

  // Atomic one-click undo removes ALL imported docs while preserving pre-existing user notes
  const rev = await env.http('POST', `/api/v1/docs/revert/${applied.undoId}`, { token: clientToken, body: { session: 'ui' } })
  assert.equal(rev.status, 200)
  assert.equal(rev.body.ok, true)

  assert.equal((await env.http('GET', '/api/v1/docs/knowledge/existing-doc-imported-2', { token: clientToken })).status, 404)
  assert.equal((await env.http('GET', '/api/v1/docs/knowledge/brand-new', { token: clientToken })).status, 404)
  assert.equal((await env.http('GET', `/api/v1/docs/${sealedItem.targetPath}`, { token: clientToken })).status, 404)
  // Pre-existing user docs untouched!
  const keep1 = await env.http('GET', '/api/v1/docs/knowledge/existing-doc', { token: clientToken })
  const keep2 = await env.http('GET', '/api/v1/docs/knowledge/existing-doc-imported', { token: clientToken })
  assert.equal(keep1.status, 200)
  assert.match(keep1.body.doc.body, /Original user note/)
  assert.equal(keep2.status, 200)
  assert.match(keep2.body.doc.body, /Second user note/)

  // Also test MAX_PATH_LEN collision with existing DB doc under rename strategy
  const longSlug = 'z'.repeat(MAX_PATH_LEN - 'knowledge/'.length)
  const longPath = `knowledge/${longSlug}`
  const longSeed = await commit({
    session: 'ui',
    lang: 'en',
    source: 'human',
    writes: [{ path: longPath, base_revision: 0, body: '---\ntype: note\ncreated: 2026-12-01\n---\n# Long Existing\n' }],
    deletes: [],
    docScope: [],
  }, { db: env.db })
  assert.equal(longSeed.ok, true)
  const longPrev = await previewObsidianImport(env.db, {
    files: [{ path: `Notes/${longSlug}.md`, content: '# Long Incoming\n' }],
    lang: 'en',
    collisionStrategy: 'rename',
  })
  assert.equal(longPrev.items.length, 1)
  assert.notEqual(longPrev.items[0]!.targetPath, longPath)
  assert.ok(longPrev.items[0]!.targetPath.length <= MAX_PATH_LEN)
})

test('4b/5 regression [BUG C4]: agent/device token cannot bypass agent_access=none via ?revision=1', async () => {
  const c = await commit({
    session: 'ui',
    lang: 'en',
    source: 'human',
    writes: [{ path: 'knowledge/locked-secret', base_revision: 0, body: '---\ntype: note\ncreated: 2026-12-01\n---\n# Locked\n\nTOP_SECRET_REV1_BODY\n' }],
    deletes: [],
    docScope: [],
  }, { db: env.db })
  assert.equal(c.ok, true)
  await env.db.query(`UPDATE documents SET agent_access = 'none' WHERE path = 'knowledge/locked-secret'`)

  const curRes = await env.http('GET', '/api/v1/docs/knowledge/locked-secret', { token: deviceToken })
  assert.equal(curRes.status, 403)

  const revRes = await env.http('GET', '/api/v1/docs/knowledge/locked-secret?revision=1', { token: deviceToken })
  assert.equal(revRes.status, 403, `device token bypassed agent_access=none via ?revision=1: ${JSON.stringify(revRes.body)}`)

  // Human client token CAN still read revision 1
  const humRev = await env.http('GET', '/api/v1/docs/knowledge/locked-secret?revision=1', { token: clientToken })
  assert.equal(humRev.status, 200)
  assert.match(humRev.body.doc.body, /TOP_SECRET_REV1_BODY/)

  // Case-insensitive Sealed/ revision fallback check (deleted/historical row in document_revisions)
  const mockRevDb: DocQ = {
    async query(sql: string) {
      assert.ok(sql.includes("LOWER(dr.path) = 'sealed'") && sql.includes("LOWER(dr.path) LIKE 'sealed/%'"), `expected case-insensitive sealed SQL, got: ${sql}`)
      return {
        rows: [{
          path: 'Sealed/MixedCase',
          session: 'ui',
          lang: 'en',
          revision: 1,
          body: '# Secret',
          body_hash: 'h',
          created_at: 1,
          updated_at: 1,
          agent_access: 'none',
        }],
        rowCount: 1,
      } as never
    },
  }
  const mixedRev = await getDoc(mockRevDb, 'Sealed/MixedCase', { revision: 1 })
  assert.equal(mixedRev?.agent_access, 'none')
})

test('5 regression [BUG C5 & C9]: nodejieba preserves ASCII words (no letter-shattering), CJK search without nodejieba honestly uses substring mode, plus LIKE escaping & nodejieba FTS', async () => {
  const jieba = loadJiebaTokenizer()
  assert.ok(jieba, 'nodejieba expected available in test environment')
  assert.deepEqual(getTokenizerStatus(jieba), { engine: 'nodejieba' })
  assert.deepEqual(getTokenizerStatus(createCjkBigramTokenizer()), { engine: 'custom' })
  assert.deepEqual(getTokenizerStatus(undefined), { engine: 'none' })

  // [BUG C9] nodejieba 3.5.8 cutForSearch() must NEVER shatter ASCII/snake_case words into single letters
  assert.equal(jieba('PostgreSQL Hybrid Search'), 'postgresql hybrid search')
  assert.equal(jieba('OMEGA_SEALED_LEAK_TOKEN'), 'omega_sealed_leak_token')
  const mixed = jieba('分布式数据库索引 PostgreSQL')
  assert.ok(mixed.includes('postgresql'), `expected whole word postgresql in "${mixed}"`)
  assert.ok(mixed.includes('数据库'), `expected CJK segment 数据库 in "${mixed}"`)
  assert.ok(!mixed.split(' ').includes('p'), `must not shatter PostgreSQL into single letter "p": "${mixed}"`)

  // Commit 2 docs WITHOUT tokenizer (simulating missing nodejieba): one has isolated word, one has continuous CJK
  const noTokCommit = await commit({
    session: 'ui',
    lang: 'zh',
    source: 'human',
    writes: [
      { path: 'knowledge/cjk-isolated', base_revision: 0, body: '---\ntype: note\ncreated: 2026-12-01\n---\n# 量子计算\n\n独立标题。\n' },
      { path: 'knowledge/cjk-continuous', base_revision: 0, body: '---\ntype: note\ncreated: 2026-12-01\n---\n# 实验笔记\n\n今天深入研究了量子计算在加密领域的应用。\n' },
      { path: 'knowledge/special-chars', base_revision: 0, body: '---\ntype: note\ncreated: 2026-12-01\n---\n# Escaping\n\nDiscount is 50% off, var_name = foo\\bar, punctuation ??? here.\n' },
    ],
    deletes: [],
    docScope: [],
  }, { db: env.db })
  assert.equal(noTokCommit.ok, true)

  // Without tokenizer: searching '量子计算' MUST use mode='substring' and return BOTH docs (not falsely 'fts' missing cjk-continuous!)
  const noTokRes = await searchDocs(env.db, '量子计算')
  assert.equal(noTokRes.mode, 'substring', 'CJK search without tokenizer must honestly report mode=substring')
  const foundPaths = noTokRes.hits.map((h) => h.path).sort()
  assert.deepEqual(foundPaths, ['knowledge/cjk-continuous', 'knowledge/cjk-isolated'])

  // Special SQL LIKE chars %, _, \, punctuation-only, SQL injection chars, empty/whitespace
  const pct = await searchDocs(env.db, '50%')
  assert.ok(pct.hits.some((h) => h.path === 'knowledge/special-chars'))
  const rawPct = await searchDocs(env.db, '%')
  assert.deepEqual(rawPct.hits.map((h) => h.path), ['knowledge/special-chars'], '% must be escaped, not match all docs')
  const rawUnder = await searchDocs(env.db, 'var_name')
  assert.ok(rawUnder.hits.some((h) => h.path === 'knowledge/special-chars'))
  const rawSlash = await searchDocs(env.db, 'foo\\bar')
  assert.deepEqual(rawSlash.hits.map((h) => h.path), ['knowledge/special-chars'])
  const punct = await searchDocs(env.db, '???')
  assert.deepEqual(punct.hits.map((h) => h.path), ['knowledge/special-chars'])
  const sqli = await searchDocs(env.db, "' OR 'zyx999'='zyx999'; DROP TABLE documents; --")
  assert.equal(sqli.hits.length, 0)
  // Verify documents table is intact after SQLi-like input
  assert.ok((await env.db.query<{ n: number }>('SELECT count(*)::int AS n FROM documents')).rows[0]!.n >= 3)
  const empty = await searchDocs(env.db, '   ')
  assert.equal(empty.hits.length, 0)
  const padded = await searchDocs(env.db, '  量子计算  ')
  assert.equal(padded.mode, 'substring')
  assert.deepEqual(padded.hits.map((h) => h.path).sort(), ['knowledge/cjk-continuous', 'knowledge/cjk-isolated'])

  // With nodejieba: commit compound phrase doc and match via mode='fts'
  const jiebaCommit = await commit({
    session: 'ui',
    lang: 'zh',
    source: 'human',
    writes: [
      { path: 'knowledge/jieba-compound', base_revision: 0, body: '---\ntype: note\ncreated: 2026-12-01\n---\n# 架构设计\n\n我们在分布式数据库索引中采用了倒排与向量混合检索方案。\n' },
    ],
    deletes: [],
    docScope: [],
  }, { db: env.db, tokenize: jieba })
  assert.equal(jiebaCommit.ok, true)

  const jiebaHit = await searchDocs(env.db, '分布式数据库索引', { tokenize: jieba })
  assert.equal(jiebaHit.mode, 'fts')
  assert.deepEqual(jiebaHit.hits.map((h) => h.path), ['knowledge/jieba-compound'])
})

test('5 regression [BUG C6]: backfillDocs & formatDocEmbeddingInput strip HTML tags/CSS/JS and handle concurrent drift + sealed skip', async () => {
  const htmlBody = '<!doctype html><html><head><title>Quantum HTML</title><style>.secret_css_tok{color:red}</style><script>const secret_js_tok=42</script></head><body><h1>Visible Quantum</h1><p>Real HTML content.</p></body></html>'
  const c = await commit({
    session: 'ui',
    lang: 'en',
    source: 'human',
    writes: [{ path: 'knowledge/backfill-demo.html', base_revision: 0, body: htmlBody }],
    deletes: [],
    docScope: [],
  }, { db: env.db })
  assert.equal(c.ok, true)

  // formatDocEmbeddingInput must strip style/script/tags for HTML docs
  const embInput = formatDocEmbeddingInput('knowledge/backfill-demo.html', htmlBody)
  assert.match(embInput, /Visible Quantum/)
  assert.doesNotMatch(embInput, /secret_css_tok|secret_js_tok|<style|<script/)

  // Clear fts_tokens and run backfillDocs with tokenizer
  await env.db.query(`UPDATE documents SET fts_tokens = '' WHERE path = 'knowledge/backfill-demo.html'`)
  const bf = await backfillDocs(env.db, {
    tokenize: (t) => t.toLowerCase().split(/\W+/).filter(Boolean).join(' '),
    batchSize: 2,
  })
  assert.ok(bf.ftsUpdated >= 1)
  const row = (await env.db.query<{ fts_tokens: string }>(`SELECT fts_tokens FROM documents WHERE path = 'knowledge/backfill-demo.html'`)).rows[0]!
  assert.match(row.fts_tokens, /visible/)
  assert.match(row.fts_tokens, /quantum/)
  assert.doesNotMatch(row.fts_tokens, /secret_css_tok|secret_js_tok|doctype/)

  // Also test backfillDocs with no tokenizer still populates plain text for HTML docs
  await env.db.query(`UPDATE documents SET fts_tokens = '' WHERE path = 'knowledge/backfill-demo.html'`)
  const bfNoTok = await backfillDocs(env.db, { batchSize: 2 })
  assert.ok(bfNoTok.ftsUpdated >= 1)
  const rowNoTok = (await env.db.query<{ fts_tokens: string }>(`SELECT fts_tokens FROM documents WHERE path = 'knowledge/backfill-demo.html'`)).rows[0]!
  assert.match(rowNoTok.fts_tokens, /Visible Quantum/)
  assert.doesNotMatch(rowNoTok.fts_tokens, /secret_css_tok|secret_js_tok/)

  // Mock pgvector DB for embeddings backfill: skips sealed/agent_access=none, handles rowCount=0 drift, handles embedder failure
  const updatedPaths: string[] = []
  let batchCall = 0
  const mockDb = {
    async query(sql: string, args?: unknown[]) {
      if (sql.includes('pg_extension') || sql.includes('information_schema.columns')) {
        return { rows: [{ '?column?': 1 }], rowCount: 1 }
      }
      if (sql.startsWith('SELECT path, body, body_hash')) {
        batchCall++
        if (batchCall > 1) return { rows: [], rowCount: 0 }
        return {
          rows: [
            { path: 'knowledge/a', body: '# A', body_hash: 'h1', fts_tokens: 'a', agent_access: 'open', embedding_model: null, embedding_hash: null },
            { path: 'knowledge/drifted', body: '# D', body_hash: 'h2', fts_tokens: 'd', agent_access: 'open', embedding_model: null, embedding_hash: null },
            { path: 'sealed/priv', body: '# P', body_hash: 'h3', fts_tokens: 'p', agent_access: 'none', embedding_model: null, embedding_hash: null },
            { path: 'Sealed/UpperPriv', body: '# UP', body_hash: 'h5', fts_tokens: 'up', agent_access: 'open', embedding_model: null, embedding_hash: null },
            { path: 'knowledge/cached', body: '# C', body_hash: 'h4', fts_tokens: 'c', agent_access: 'open', embedding_model: 'm1', embedding_hash: 'h4' },
          ],
          rowCount: 5,
        }
      }
      if (sql.startsWith('UPDATE documents SET embedding')) {
        const p = String(args?.[0] ?? '')
        if (p === 'knowledge/drifted') return { rows: [], rowCount: 0 } // concurrent edit changed body_hash
        updatedPaths.push(p)
        return { rows: [], rowCount: 1 }
      }
      return { rows: [], rowCount: 0 }
    },
  } as unknown as typeof env.db

  const mockEmbedder: EmbeddingClient = {
    configured: true,
    model: 'm1',
    async embed(texts) { return texts.map(() => [0.1, 0.2, 0.3]) },
  }
  const embRes = await backfillDocs(mockDb, { embeddings: true, pgvector: true, embedder: mockEmbedder, batchSize: 10 })
  assert.deepEqual(updatedPaths, ['knowledge/a'])
  assert.equal(embRes.embeddingsUpdated, 1, 'drifted rowCount=0 must not be counted as updated')
  assert.equal(embRes.embeddingsSkipped, 4, 'sealed + Sealed/ + cached + drifted = 4 skipped')
})

test('5: hybrid RRF math, deterministic tie-breaking, duplicate dedup, sealed SQL filter, and all degradation modes', async () => {
  const seenSql: string[] = []
  const mockEmbedder: EmbeddingClient = {
    configured: true,
    model: 'mock-m',
    async embed() { return [[1, 0, 0]] },
  }
  const mockDb: DocQ = {
    async query(sql: string) {
      seenSql.push(sql)
      if (sql.includes('pg_extension') || sql.includes('information_schema.columns')) {
        return { rows: [{ '?column?': 1 }], rowCount: 1 } as never
      }
      if (sql.includes('embedding <=>')) {
        return {
          rows: [
            { path: 'knowledge/tie-b', revision: 1, lang: 'en', body: 'B', vscore: 0.99 },
            { path: 'knowledge/tie-b', revision: 1, lang: 'en', body: 'B', vscore: 0.99 }, // duplicate row test
            { path: 'knowledge/both', revision: 2, lang: 'en', body: 'Both', vscore: 0.9 },
          ],
          rowCount: 3,
        } as never
      }
      if (sql.includes('plainto_tsquery')) {
        return {
          rows: [
            { path: 'knowledge/tie-a', revision: 1, lang: 'en', rank: 0.8, snippet: 'A' },
            { path: 'knowledge/both', revision: 2, lang: 'en', rank: 0.7, snippet: 'Both' },
          ],
          rowCount: 2,
        } as never
      }
      return { rows: [], rowCount: 0 } as never
    },
  }

  const res = await searchDocs(mockDb, 'fusion', { pgvectorEnabled: true, embedder: mockEmbedder, excludeSealed: true, limit: 10 })
  assert.equal(res.mode, 'hybrid')
  // both appears in FTS (#2: 0.5/62) + vector (#2 after dedup: 0.5/62) -> 1/62 > 0.5/61
  // tie-a (FTS #1: 0.5/61) vs tie-b (Vec #1: 0.5/61) -> exact tie broken alphabetically: tie-a before tie-b!
  assert.deepEqual(res.hits.map((h) => h.path), ['knowledge/both', 'knowledge/tie-a', 'knowledge/tie-b'])
  assert.ok(Math.abs((res.hits[0]!.score ?? 0) - (0.5 / 62 + 0.5 / 62)) < 1e-12)
  assert.ok(Math.abs((res.hits[1]!.score ?? 0) - 0.5 / 61) < 1e-12)
  assert.ok(Math.abs((res.hits[2]!.score ?? 0) - 0.5 / 61) < 1e-12)
  // Both vector and FTS SQL queries include sealed exclusion
  assert.ok(seenSql.some((s) => s.includes('embedding <=>') && s.includes("agent_access <> 'none'")))
  assert.ok(seenSql.some((s) => s.includes('plainto_tsquery') && s.includes("agent_access <> 'none'")))

  // Degradation: no_embeddings
  const noEmbDb: DocQ = {
    async query(sql: string) {
      if (sql.includes('pg_extension') || sql.includes('information_schema.columns')) return { rows: [{ '?column?': 1 }], rowCount: 1 } as never
      if (sql.includes('embedding <=>')) return { rows: [], rowCount: 0 } as never
      if (sql.includes('plainto_tsquery')) return { rows: [{ path: 'knowledge/only-fts', revision: 1, lang: 'en', rank: 0.5, snippet: 'x' }], rowCount: 1 } as never
      return { rows: [], rowCount: 0 } as never
    },
  }
  const noEmb = await searchDocs(noEmbDb, 'fusion', { pgvectorEnabled: true, embedder: mockEmbedder })
  assert.equal(noEmb.mode, 'fts')
  assert.equal(noEmb.degradedReason, 'no_embeddings')

  // Degradation: embedding_unconfigured
  const unconf = await searchDocs(noEmbDb, 'fusion', { pgvectorEnabled: true, embedder: { configured: false, model: '', async embed() { return [] } } })
  assert.equal(unconf.degradedReason, 'embedding_unconfigured')
})

test('5 regression [BUG C7]: /api/v1/search/global parses frontmatter strictly within --- fence and extracts HTML titles cleanly', async () => {
  const c = await commit({
    session: 'ui',
    lang: 'en',
    source: 'human',
    writes: [
      {
        path: 'knowledge/yaml-in-body',
        base_revision: 0,
        body: [
          '---',
          'type: note',
          'created: 2026-12-01',
          'title: Real Frontmatter Title',
          '---',
          '',
          '```bash',
          '# bash comment not title',
          '```',
          '',
          'Example config GlobalSearchAnchor77:',
          'zone: sealed',
          'type: project',
          '',
        ].join('\n'),
      },
      {
        path: 'knowledge/metrics-dash.html',
        base_revision: 0,
        body: '<!doctype html><html><head><title>Quarterly Metrics Dashboard</title></head><body><p>GlobalSearchAnchor77 chart.</p></body></html>',
      },
    ],
    deletes: [],
    docScope: [],
  }, { db: env.db })
  assert.equal(c.ok, true)

  const res = await env.http('GET', '/api/v1/search/global', { query: { q: 'GlobalSearchAnchor77' }, token: clientToken })
  assert.equal(res.status, 200)

  const yamlDoc = res.body.docs.find((d: { path: string }) => d.path === 'knowledge/yaml-in-body')
  assert.ok(yamlDoc)
  assert.equal(yamlDoc.zone, 'open', 'body line "zone: sealed" must NOT bleed into frontmatter zone')
  assert.equal(yamlDoc.type, 'note', 'body line "type: project" must NOT bleed into frontmatter type')
  assert.equal(yamlDoc.title, 'Real Frontmatter Title', 'fenced "# bash comment" must NOT be picked as document title')

  const htmlDoc = res.body.docs.find((d: { path: string }) => d.path === 'knowledge/metrics-dash.html')
  assert.ok(htmlDoc)
  assert.equal(htmlDoc.title, 'Quarterly Metrics Dashboard', 'HTML doc must use <title> in global search')
})
