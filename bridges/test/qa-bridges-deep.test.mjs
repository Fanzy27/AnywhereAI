/**
 * Deep QA & bug-regression test suite for local bridges:
 * - bridges/folder-bridge.mjs
 * - bridges/source-feed.mjs
 * - bridges/source-protocol.mjs
 * - bridges/weflow-bridge.mjs
 *
 * Uses ONLY local loopback mock servers and isolated temp dirs under /tmp/aa-qa-sources/bridges.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn, spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
} from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  assertValidHubUrl as folderAssertHubUrl,
  buildEventsForFile,
  chunkDocumentText,
  extractMarkdownTitle,
  loadBridgeConfig as loadFolderConfig,
  parseFrontmatter,
  runFolderSyncCycle,
  scanDirectoryFiles,
} from '../folder-bridge.mjs'
import {
  assertValidHubUrl as weflowAssertHubUrl,
  loadBridgeConfig as loadWeFlowConfig,
  runWeFlowSyncCycle,
} from '../weflow-bridge.mjs'
import { chatlabSubject, prepareUpload } from '../source-protocol.mjs'

const QA_TMP_ROOT = '/tmp/aa-qa-sources/bridges'
mkdirSync(QA_TMP_ROOT, { recursive: true })

function makeTempDir(prefix) {
  return mkdtempSync(join(QA_TMP_ROOT, prefix))
}

async function startMockHub(handler) {
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const rawBuf = Buffer.concat(chunks)
      const raw = rawBuf.toString('utf8')
      let body = null
      try {
        body = raw ? JSON.parse(raw) : null
      } catch {
        body = null
      }
      handler(req, res, body, rawBuf)
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    server,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

const FOLDER_BRIDGE_PATH = fileURLToPath(new URL('../folder-bridge.mjs', import.meta.url))
const SOURCE_FEED_PATH = fileURLToPath(new URL('../source-feed.mjs', import.meta.url))
const WEFLOW_BRIDGE_PATH = fileURLToPath(new URL('../weflow-bridge.mjs', import.meta.url))

function runCliAsync(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => { stdout += d.toString() })
    child.stderr.on('data', (d) => { stderr += d.toString() })
    child.once('error', reject)
    child.once('exit', (status) => resolve({ status, stdout, stderr }))
  })
}

// ═════════════════════════════════════════════════════════════════════════════
// 1. bridges/folder-bridge.mjs
// ═════════════════════════════════════════════════════════════════════════════

test('folder-bridge: frontmatter title, H1 fallback, filename fallback, and UTF-8 BOM handling', () => {
  // Standard YAML frontmatter (double-quoted, single-quoted, unquoted, CRLF)
  const fmCrlf = '---\r\ntitle: "Q4 Planning: Part 1"\r\ndate: 2026-12-03\r\nauthor: Alice\r\n---\r\n# Ignored H1\r\nBody text.\r\n'
  assert.equal(extractMarkdownTitle(fmCrlf, 'fallback.md'), 'Q4 Planning: Part 1')
  assert.equal(parseFrontmatter(fmCrlf).meta.author, 'Alice')

  // UTF-8 BOM before frontmatter must still parse frontmatter cleanly (no leaked --- in body!)
  const bomFm = '\uFEFF---\ntitle: "BOM Meeting Note"\ndate: 2026-12-03\n---\n# Secondary Heading\nActual content.'
  const parsedBom = parseFrontmatter(bomFm)
  assert.equal(parsedBom.meta.title, 'BOM Meeting Note')
  assert.ok(!parsedBom.body.includes('title: "BOM Meeting Note"'), 'frontmatter must not leak into body')
  assert.equal(extractMarkdownTitle(bomFm, 'bom.md'), 'BOM Meeting Note')

  // UTF-8 BOM before H1 without frontmatter
  const bomH1 = '\uFEFF# 季度架构复盘\n\n详细内容。'
  assert.equal(extractMarkdownTitle(bomH1, 'fallback.md'), '季度架构复盘')

  // Plain text without H1 -> filename without extension
  assert.equal(extractMarkdownTitle('Just plain notes here.', '2026-12-03-standup.txt'), '2026-12-03-standup')
})

test('folder-bridge: chunkDocumentText splits along heading, paragraph, line boundaries, CJK, and preserves UTF-16 surrogate pairs', () => {
  // Multi-line paragraph (single newlines only, > maxChars) should split along line boundaries rather than mid-line
  const lines = Array.from({ length: 40 }, (_, i) => `Line ${String(i + 1).padStart(2, '0')}: 决策记录与行动项追踪内容 ${'X'.repeat(40)}`)
  const multiLinePara = lines.join('\n')
  const lineChunks = chunkDocumentText(multiLinePara, 600)
  assert.ok(lineChunks.length >= 4)
  for (const chunk of lineChunks) {
    assert.ok(chunk.length <= 600, `chunk exceeded 600 chars: ${chunk.length}`)
    // Every non-empty line in the chunk should be an intact original line (not split mid-line)
    for (const l of chunk.split('\n')) {
      assert.ok(/^Line \d{2}: /.test(l), `expected intact line boundary, got fragment: ${l.slice(0, 30)}`)
    }
  }

  // Single continuous line > 6000 chars containing emojis (UTF-16 surrogate pairs) must not produce lone surrogates
  // Put emoji right across the 6000-code-unit boundary (5999 'a' + '🚀' -> high surrogate at 5999, low at 6000)
  const boundaryLine = 'a'.repeat(5999) + '🚀'.repeat(50) + '中文尾段'
  const hardChunks = chunkDocumentText(boundaryLine, 6000)
  assert.ok(hardChunks.length >= 2)
  for (const c of hardChunks) {
    assert.ok(c.length <= 6000, `chunk exceeded 6000: ${c.length}`)
    assert.equal(c.isWellFormed(), true, 'chunk must not split UTF-16 surrogate pair')
  }
  assert.equal(hardChunks.join(''), boundaryLine)

  // Empty / whitespace-only returns []
  assert.deepEqual(chunkDocumentText('   \n\t\r\n  ', 6000), [])
})

test('folder-bridge: deeply nested long paths keep unique hash & chunk suffixes in externalId (<=300 chars, no 409 conflict)', () => {
  const longRel =
    'meetings/' +
    'very-long-quarter-department-architecture-sync-folder-segment/'.repeat(4) +
    '2026-12-03-quarterly-review-notes-final-v2.md'
  assert.ok(longRel.length > 290)

  const contentV1 = '# Long Path Meeting\n\n' + 'Section content A. '.repeat(200)
  const contentV2 = '# Long Path Meeting\n\n' + 'Section content B. '.repeat(200)
  const entry = { absPath: '/tmp/dummy', relPath: longRel, size: contentV1.length, mtimeMs: 1764720000000 }
  const opts = { targetPath: '/tmp', kind: 'meeting', subjectKind: 'meeting', groupBy: 'file', chunkChars: 600 }

  const r1 = buildEventsForFile(entry, contentV1, opts)
  const r2 = buildEventsForFile(entry, contentV2, opts)
  assert.ok(r1.events.length >= 2)
  assert.ok(r2.events.length >= 2)

  // Every externalId <= 300 chars, all chunks within v1 unique, and v1 vs v2 completely disjoint
  const idsV1 = new Set(r1.events.map((e) => e.externalId))
  const idsV2 = new Set(r2.events.map((e) => e.externalId))
  assert.equal(idsV1.size, r1.events.length, 'chunks of same long-path file must have distinct externalIds')
  for (const id of [...idsV1, ...idsV2]) {
    assert.ok(id.length <= 300, `externalId > 300 chars: ${id.length}`)
  }
  for (const id of idsV2) {
    assert.ok(!idsV1.has(id), `edited version externalId collided with v1: ${id}`)
  }

  // Same check for ChatLab JSON with long groupId/name
  const longChatLab = JSON.stringify({
    chatlab: { version: '0.0.2' },
    meta: { platform: 'wechat', type: 'group', name: 'G'.repeat(180), groupId: 'grp_' + 'x'.repeat(260) },
    messages: [
      { sender: 'a', timestamp: 1764720000, content: 'msg 1', platformMessageId: '10001' },
      { sender: 'b', timestamp: 1764720001, content: 'msg 2', platformMessageId: '10002' },
    ],
  })
  const chatRes = buildEventsForFile(
    { absPath: '/tmp/c.json', relPath: 'c.json', size: longChatLab.length, mtimeMs: 1764720000000 },
    longChatLab,
    opts,
  )
  assert.equal(chatRes.events.length, 2)
  assert.ok(chatRes.events[0].externalId.length <= 300)
  assert.ok(chatRes.events[1].externalId.length <= 300)
  assert.notEqual(chatRes.events[0].externalId, chatRes.events[1].externalId)
})

test('folder-bridge: group-by file|folder|single, .markdown/.txt/ChatLab/malformed JSON/empty/special chars, paused & whitelist filtering', async (t) => {
  const dir = makeTempDir('folder-modes-')
  const batches = []
  let paused = false
  let monitoring = { mode: 'all', targets: [] }

  const hub = await startMockHub((req, res, body) => {
    if (req.url === '/api/v1/ingest/config') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ protocolVersion: '1', paused, monitoring }))
      return
    }
    if (req.url === '/api/v1/ingest/catalog') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, discovered: body.subjects.length }))
      return
    }
    if (req.url === '/api/v1/ingest/push') {
      batches.push(body.events)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, accepted: body.events.length, duplicates: 0, filtered: 0 }))
      return
    }
    if (req.url === '/api/v1/ingest/heartbeat') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  t.after(async () => {
    await hub.close()
    rmSync(dir, { recursive: true, force: true })
  })

  mkdirSync(join(dir, '团队 A (2026)'), { recursive: true })
  writeFileSync(join(dir, '团队 A (2026)', 'note-1.markdown'), '# 周会 1\n\n内容一。', 'utf8')
  writeFileSync(join(dir, '团队 A (2026)', 'note-2.txt'), '纯文本纪要内容二。', 'utf8')
  writeFileSync(join(dir, 'empty.md'), '', 'utf8')
  writeFileSync(join(dir, 'whitespace.md'), '   \n\t  ', 'utf8')
  writeFileSync(join(dir, 'broken.json'), '{not valid json!!!', 'utf8')
  writeFileSync(
    join(dir, 'chatlab-export.json'),
    JSON.stringify({
      chatlab: { version: '0.0.2' },
      meta: { platform: 'wechat', type: 'group', name: '产品群', groupId: 'grp_01' },
      messages: [
        { sender: 'u1', accountName: '张三', timestamp: '2026-12-03T10:00:00Z', content: 'ISO时间消息', platformMessageId: 'm1' },
      ],
    }),
    'utf8',
  )

  // group-by=folder: both files in 团队 A (2026) share one folder subject
  const rFolder = await runFolderSyncCycle({
    baseUrl: hub.baseUrl,
    sourceToken: 'aai_tok',
    targetPath: dir,
    kind: 'meeting',
    subjectKind: 'meeting',
    groupBy: 'folder',
    state: {},
  })
  assert.equal(rFolder.paused, false)
  const folderEvents = batches.flat()
  const mdTxtEvents = folderEvents.filter((e) => e.kind === 'meeting')
  assert.equal(mdTxtEvents.length, 2)
  assert.equal(mdTxtEvents[0].subject.id, mdTxtEvents[1].subject.id)
  const chatEv = folderEvents.find((e) => e.kind === 'message')
  assert.equal(chatEv.occurredAt, '2026-12-03T10:00:00.000Z')
  assert.equal(chatEv.actor, '张三')

  // group-by=single: all markdown/txt files share single root subject
  batches.length = 0
  await runFolderSyncCycle({
    baseUrl: hub.baseUrl,
    sourceToken: 'aai_tok',
    targetPath: dir,
    kind: 'note',
    subjectKind: 'feed',
    groupBy: 'single',
    subjectLabel: 'All Meetings',
    state: {},
  })
  const singleEvents = batches.flat().filter((e) => e.kind === 'note')
  assert.equal(singleEvents.length, 2)
  assert.equal(singleEvents[0].subject.id, 'feed:All-Meetings')
  assert.equal(singleEvents[1].subject.id, 'feed:All-Meetings')

  // Paused source returns paused: true and pushes nothing
  batches.length = 0
  paused = true
  const rPaused = await runFolderSyncCycle({
    baseUrl: hub.baseUrl,
    sourceToken: 'aai_tok',
    targetPath: dir,
    state: {},
  })
  assert.equal(rPaused.paused, true)
  assert.equal(batches.length, 0)

  // Selected whitelist mode: only enabled target uploaded; enabling later triggers re-sync on unchanged file
  paused = false
  monitoring = {
    mode: 'selected',
    targets: [{ id: 'wechat:group:grp_01', kind: 'group', label: '产品群', enabled: true, note: '' }],
  }
  const sharedState = {}
  const rSel1 = await runFolderSyncCycle({
    baseUrl: hub.baseUrl,
    sourceToken: 'aai_tok',
    targetPath: dir,
    groupBy: 'single',
    subjectLabel: 'All Meetings',
    subjectKind: 'feed',
    state: sharedState,
  })
  assert.equal(rSel1.accepted, 1)
  assert.equal(batches.flat()[0].subject.id, 'wechat:group:grp_01')

  // Enable All Meetings target -> unchanged files now sync because monitoring scopeKey changed
  batches.length = 0
  monitoring = {
    mode: 'selected',
    targets: [
      { id: 'wechat:group:grp_01', kind: 'group', label: '产品群', enabled: true, note: '' },
      { id: 'feed:All-Meetings', kind: 'feed', label: 'All Meetings', enabled: true, note: '' },
    ],
  }
  const rSel2 = await runFolderSyncCycle({
    baseUrl: hub.baseUrl,
    sourceToken: 'aai_tok',
    targetPath: dir,
    kind: 'note',
    groupBy: 'single',
    subjectLabel: 'All Meetings',
    subjectKind: 'feed',
    state: sharedState,
  })
  assert.equal(rSel2.accepted, 3)
})

test('folder-bridge: single-file mode enforces MAX_FILE_BYTES and skips empty file; push batches stay under 2 MB byte limit for CJK', async (t) => {
  const dir = makeTempDir('folder-limits-')
  const batchByteSizes = []
  const hub = await startMockHub((req, res, body, rawBuf) => {
    if (req.url === '/api/v1/ingest/config') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ protocolVersion: '1', paused: false, monitoring: { mode: 'all', targets: [] } }))
      return
    }
    if (req.url === '/api/v1/ingest/catalog') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, discovered: body.subjects.length }))
      return
    }
    if (req.url === '/api/v1/ingest/push') {
      batchByteSizes.push(rawBuf.length)
      if (rawBuf.length > 2_097_152) {
        res.writeHead(413, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'E_PAYLOAD_TOO_LARGE' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, accepted: body.events.length, duplicates: 0, filtered: 0 }))
      return
    }
    if (req.url === '/api/v1/ingest/heartbeat') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  t.after(async () => {
    await hub.close()
    rmSync(dir, { recursive: true, force: true })
  })

  // Single-file empty & oversized checks
  const emptyFile = join(dir, 'empty.md')
  writeFileSync(emptyFile, '', 'utf8')
  assert.deepEqual(scanDirectoryFiles(emptyFile), [])

  const hugeFile = join(dir, 'huge.md')
  writeFileSync(hugeFile, 'x'.repeat(2 * 1024 * 1024 + 100), 'utf8')
  assert.throws(() => scanDirectoryFiles(hugeFile), /E_EXPORT_SIZE_LIMIT/)
  rmSync(hugeFile)

  // Many large CJK notes (> 2.2 MB UTF-8 total across 140 files, < 500 events) must split into multiple HTTP batches <= 2 MB
  const cjkDir = join(dir, 'cjk')
  mkdirSync(cjkDir, { recursive: true })
  const cjkText = '# 会议纪要\n\n' + '中文架构评审会议记录内容。'.repeat(450) // ~5850 chars (~17.5 KB UTF-8)
  for (let i = 0; i < 140; i++) {
    writeFileSync(join(cjkDir, `note-${String(i).padStart(3, '0')}.md`), cjkText, 'utf8')
  }
  const res = await runFolderSyncCycle({
    baseUrl: hub.baseUrl,
    sourceToken: 'aai_tok',
    targetPath: cjkDir,
    state: {},
  })
  assert.equal(res.accepted, 140)
  assert.ok(batchByteSizes.length >= 2, `expected >=2 byte-bounded HTTP batches, got ${batchByteSizes.length}`)
  for (const sz of batchByteSizes) {
    assert.ok(sz <= 2_097_152, `HTTP batch exceeded 2 MiB: ${sz} bytes`)
  }
})

test('folder-bridge: CLI --once state persistence across restarts, URL security, and token redaction', async (t) => {
  const dir = makeTempDir('folder-cli-')
  const secretToken = 'aai_super_secret_folder_token_999'
  const noteSecret = 'CONFIDENTIAL_MEETING_CONTENT_NEVER_LOG'
  let pushes = 0
  const hub = await startMockHub((req, res, body) => {
    if (req.headers.authorization !== `Bearer ${secretToken}`) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { code: 'E_UNAUTHENTICATED' } }))
      return
    }
    if (req.url === '/api/v1/ingest/config') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ protocolVersion: '1', paused: false, monitoring: { mode: 'all', targets: [] } }))
      return
    }
    if (req.url === '/api/v1/ingest/catalog') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, discovered: body.subjects.length }))
      return
    }
    if (req.url === '/api/v1/ingest/push') {
      pushes += body.events.length
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, accepted: body.events.length, duplicates: 0, filtered: 0 }))
      return
    }
    if (req.url === '/api/v1/ingest/heartbeat') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  t.after(async () => {
    await hub.close()
    rmSync(dir, { recursive: true, force: true })
  })

  // URL enforcement checks
  assert.throws(() => folderAssertHubUrl('http://remote.example.invalid'), /E_HTTPS_REQUIRED/)
  assert.throws(() => folderAssertHubUrl('https://user:pass@hub.example.invalid'), /E_HTTPS_REQUIRED/)
  assert.throws(() => folderAssertHubUrl('https://hub.example.invalid?token=x'), /E_HTTPS_REQUIRED/)
  assert.equal(folderAssertHubUrl('http://[::1]:8787///'), 'http://[::1]:8787')
  assert.equal(folderAssertHubUrl('https://hub.example.invalid/base/'), 'https://hub.example.invalid/base')

  // Real CLI run 1 & run 2 with persisted state file
  const notesDir = join(dir, 'notes')
  mkdirSync(notesDir, { recursive: true })
  writeFileSync(join(notesDir, 'weekly.md'), `# Weekly\n\n${noteSecret}`, 'utf8')
  const stateFile = join(dir, 'state.json')
  const cfgFile = join(dir, 'anywhereai-source.json')
  writeFileSync(cfgFile, JSON.stringify({ protocolVersion: '1', hubUrl: hub.baseUrl, token: secretToken }))

  const run1 = await runCliAsync(
    [FOLDER_BRIDGE_PATH, '--config', cfgFile, '--path', notesDir, '--state', stateFile, '--once'],
    { PATH: process.env.PATH, HOME: dir },
  )
  assert.equal(run1.status, 0, run1.stderr)
  assert.equal(JSON.parse(run1.stdout.trim()).accepted, 1)
  assert.ok(existsSync(stateFile))
  assert.ok(!run1.stdout.includes(secretToken) && !run1.stderr.includes(secretToken))
  assert.ok(!run1.stdout.includes(noteSecret) && !run1.stderr.includes(noteSecret))

  // Second process invocation with same state file skips unchanged file
  const run2 = await runCliAsync(
    [FOLDER_BRIDGE_PATH, '--config', cfgFile, '--path', notesDir, '--state', stateFile, '--once'],
    { PATH: process.env.PATH, HOME: dir },
  )
  assert.equal(run2.status, 0, run2.stderr)
  assert.equal(JSON.parse(run2.stdout.trim()).syncedFiles, 0)
  assert.equal(pushes, 1)

  // Invalid config fails cleanly without leaking token
  const badRun = await runCliAsync(
    [FOLDER_BRIDGE_PATH, '--path', notesDir, '--once'],
    { PATH: process.env.PATH, HOME: dir, AA_HUB_URL: 'http://evil.example.invalid', AA_SOURCE_TOKEN: secretToken },
  )
  assert.equal(badRun.status, 2)
  assert.equal(JSON.parse(badRun.stderr.trim()).code, 'E_HTTPS_REQUIRED')
  assert.ok(!badRun.stderr.includes(secretToken))

  // Continuous mode (--interval 30) MUST exit promptly (<3s) on SIGTERM instead of waiting 30s
  const daemon = spawn(
    process.execPath,
    [FOLDER_BRIDGE_PATH, '--config', cfgFile, '--path', notesDir, '--state', stateFile, '--interval', '30'],
    { env: { PATH: process.env.PATH, HOME: dir }, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  let daemonOut = ''
  daemon.stdout.on('data', (d) => { daemonOut += d.toString() })
  t.after(() => {
    if (daemon.exitCode === null && daemon.signalCode === null) daemon.kill('SIGKILL')
  })
  for (let i = 0; i < 40 && !daemonOut.includes('"ok":true'); i++) {
    await new Promise((r) => setTimeout(r, 50))
  }
  assert.ok(daemonOut.includes('"ok":true'), `expected first cycle output, got: ${daemonOut}`)
  const tStop = Date.now()
  daemon.kill('SIGTERM')
  const daemonExit = await Promise.race([
    new Promise((resolve) => daemon.once('exit', (code) => resolve({ code, timedOut: false }))),
    new Promise((resolve) => setTimeout(() => resolve({ code: -1, timedOut: true }), 2500)),
  ])
  if (daemonExit.timedOut) daemon.kill('SIGKILL')
  assert.equal(daemonExit.timedOut, false, `folder-bridge must exit promptly on SIGTERM (elapsed ${Date.now() - tStop}ms)`)
  assert.equal(daemonExit.code, 0)
})

// ═════════════════════════════════════════════════════════════════════════════
// 2. bridges/source-protocol.mjs & bridges/source-feed.mjs
// ═════════════════════════════════════════════════════════════════════════════

test('source-protocol: ChatLab empty groupId falls back to name; whitespace name rejected', () => {
  const subj = chatlabSubject({
    meta: { platform: 'wechat', type: 'private', name: 'Alice', groupId: '' },
  })
  assert.equal(subj.id, 'wechat:private:Alice')
  assert.equal(subj.kind, 'person')
  assert.equal(subj.label, 'Alice')

  assert.throws(
    () => chatlabSubject({ meta: { platform: 'wechat', type: 'private', name: '   ' } }),
    /E_EXPORT_JSON|E_SUBJECT_REQUIRED/,
  )
})

test('source-feed: trailing slashes on hubUrl never escape origin, >1.5MB rejected, watch recovers from malformed JSON & transient 500', async (t) => {
  const dir = makeTempDir('source-feed-')
  let failOnce = true
  let importCount = 0
  const heartbeats = []
  const hub = await startMockHub((req, res, body) => {
    if (req.url === '/api/v1/ingest/config') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        protocolVersion: '1',
        paused: false,
        monitoring: {
          mode: 'selected',
          targets: [{ id: 'wechat:private:Alice', kind: 'person', label: 'Alice', enabled: true, note: '' }],
        },
      }))
      return
    }
    if (req.url === '/api/v1/ingest/catalog') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    if (req.url === '/api/v1/ingest/import') {
      if (failOnce) {
        failOnce = false
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'E_INTERNAL' } }))
        return
      }
      importCount++
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ accepted: 1, duplicates: 0, filtered: 0 }))
      return
    }
    if (req.url === '/api/v1/ingest/heartbeat') {
      heartbeats.push(body)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  t.after(async () => {
    await hub.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const validExport = join(dir, 'export.json')
  writeFileSync(
    validExport,
    JSON.stringify({
      chatlab: { version: '0.0.2' },
      meta: { platform: 'wechat', type: 'private', name: 'Alice' },
      messages: [{ sender: 'a', timestamp: 1764720000, type: 0, content: 'hello', platformMessageId: '1' }],
    }),
  )

  // Multiple trailing slashes in AA_HUB_URL must NOT turn '//api/v1/ingest/config' into host 'api'!
  failOnce = false
  const slashRun = await runCliAsync([SOURCE_FEED_PATH, validExport], {
    PATH: process.env.PATH, HOME: dir, AA_HUB_URL: hub.baseUrl + '///', AA_SOURCE_TOKEN: 'aai_sf_tok',
  })
  assert.equal(slashRun.status, 0, `expected 0 with trailing slashes, got stderr=${slashRun.stderr}`)
  assert.equal(importCount, 1)

  // Oversized (>1.5MB) export rejected cleanly with E_EXPORT_SIZE_LIMIT
  const bigFile = join(dir, 'big.json')
  writeFileSync(bigFile, JSON.stringify({ pad: 'a'.repeat(1_600_000) }))
  const bigRun = await runCliAsync([SOURCE_FEED_PATH, bigFile], {
    PATH: process.env.PATH, HOME: dir, AA_HUB_URL: hub.baseUrl, AA_SOURCE_TOKEN: 'aai_sf_tok',
  })
  assert.equal(bigRun.status, 1)
  assert.equal(JSON.parse(bigRun.stderr.trim()).code, 'E_EXPORT_SIZE_LIMIT')

  // Partial failure (HTTP 500) in one-shot exits 1 with server error code E_INTERNAL
  failOnce = true
  const failRun = await runCliAsync([SOURCE_FEED_PATH, validExport], {
    PATH: process.env.PATH, HOME: dir, AA_HUB_URL: hub.baseUrl, AA_SOURCE_TOKEN: 'aai_sf_tok',
  })
  assert.equal(failRun.status, 1)
  assert.equal(JSON.parse(failRun.stderr.trim()).code, 'E_INTERNAL')

  // Normalized format via config file with local scope pre-filtering (unselected body never sent over HTTP)
  const normFile = join(dir, 'normalized.json')
  const unselectedSecret = 'UNSELECTED_SECRET_MUST_NOT_CROSS_WIRE'
  writeFileSync(
    normFile,
    JSON.stringify({
      events: [
        {
          externalId: 'n-1',
          occurredAt: '2026-12-03T10:00:00Z',
          kind: 'message',
          text: 'Allowed normalized event',
          subject: { id: 'wechat:private:Alice', kind: 'person', label: 'Alice' },
        },
        {
          externalId: 'n-2',
          occurredAt: '2026-12-03T10:01:00Z',
          kind: 'message',
          text: unselectedSecret,
          subject: { id: 'wechat:private:Bob', kind: 'person', label: 'Bob' },
        },
      ],
    }),
  )
  const sfCfg = join(dir, 'sf-config.json')
  writeFileSync(
    sfCfg,
    JSON.stringify({ protocolVersion: '1', hubUrl: hub.baseUrl, token: 'aai_sf_tok', format: 'normalized', file: 'normalized.json' }),
  )
  let rawImportPayload = ''
  const origListeners = hub.server.listeners('request')
  const sniff = (req) => {
    if (req.url === '/api/v1/ingest/import') {
      req.on('data', (c) => { rawImportPayload += c.toString() })
    }
  }
  hub.server.prependListener('request', sniff)
  try {
    failOnce = false
    const normRun = await runCliAsync([SOURCE_FEED_PATH], {
      PATH: process.env.PATH, HOME: dir, AA_SOURCE_CONFIG_FILE: sfCfg,
    })
    assert.equal(normRun.status, 0, normRun.stderr)
    const parsedOut = JSON.parse(normRun.stdout.trim())
    assert.equal(parsedOut.accepted, 1)
    assert.equal(parsedOut.filtered, 1)
    assert.ok(!rawImportPayload.includes(unselectedSecret), 'unselected body must never cross the wire')
  } finally {
    hub.server.removeListener('request', sniff)
    void origListeners
  }

  // Watch mode: starts on malformed JSON -> reports error heartbeat without crashing, stops cleanly on SIGTERM
  const brokenFile = join(dir, 'broken.json')
  writeFileSync(brokenFile, '{corrupted')
  const child = spawn(process.execPath, [SOURCE_FEED_PATH, brokenFile, '--watch'], {
    env: { PATH: process.env.PATH, HOME: dir, AA_HUB_URL: hub.baseUrl, AA_SOURCE_TOKEN: 'aai_sf_tok' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', (d) => { stderr += d.toString() })
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  })
  for (let i = 0; i < 40 && !stderr.includes('E_EXPORT_JSON'); i++) {
    await new Promise((r) => setTimeout(r, 50))
  }
  assert.ok(stderr.includes('E_EXPORT_JSON'), `expected E_EXPORT_JSON in watch stderr, got ${stderr}`)
  assert.ok(heartbeats.some((h) => h.status === 'error' && h.errorCode === 'E_EXPORT_JSON'))
  child.kill('SIGTERM')
  const exitCode = await new Promise((resolve) => child.once('exit', (code) => resolve(code)))
  assert.equal(exitCode, 0)
})

// ═════════════════════════════════════════════════════════════════════════════
// 3. bridges/weflow-bridge.mjs
// ═════════════════════════════════════════════════════════════════════════════

test('weflow-bridge: strict loopback URL enforcement (reject non-loopback, non-http(s) schemes, creds/query)', () => {
  const baseEnv = { AA_HUB_URL: 'https://hub.example.invalid', AA_SOURCE_TOKEN: 'aai_tok' }
  assert.equal(loadWeFlowConfig(['--weflow-url', 'http://127.0.0.1:5031/'], baseEnv).weflowUrl, 'http://127.0.0.1:5031')
  assert.equal(loadWeFlowConfig(['--weflow-url', 'http://localhost:5031'], baseEnv).weflowUrl, 'http://localhost:5031')
  assert.equal(loadWeFlowConfig(['--weflow-url', 'http://[::1]:5031'], baseEnv).weflowUrl, 'http://[::1]:5031')

  // Reject non-loopback IPs/domains
  assert.throws(() => loadWeFlowConfig(['--weflow-url', 'http://192.168.1.5:5031'], baseEnv), /loopback/i)
  assert.throws(() => loadWeFlowConfig(['--weflow-url', 'https://weflow.example.invalid'], baseEnv), /loopback/i)
  assert.throws(() => loadWeFlowConfig(['--weflow-url', 'http://0.0.0.0:5031'], baseEnv), /loopback/i)

  // Reject non-http(s) schemes & URL credentials/query/hash
  assert.throws(() => loadWeFlowConfig(['--weflow-url', 'file://localhost/etc/passwd'], baseEnv))
  assert.throws(() => loadWeFlowConfig(['--weflow-url', 'ftp://127.0.0.1:5031'], baseEnv))
  assert.throws(() => loadWeFlowConfig(['--weflow-url', 'http://user:pass@127.0.0.1:5031'], baseEnv))
  assert.throws(() => loadWeFlowConfig(['--weflow-url', 'http://127.0.0.1:5031?token=leak'], baseEnv))

  // Hub URL also enforced
  assert.throws(() => weflowAssertHubUrl('http://remote.example.invalid'), /E_HTTPS_REQUIRED/)
})

test('weflow-bridge: cursor does NOT advance if /ingest/events fails or WeFlow page returns HTTP 500', async () => {
  let failPush = true
  let failPage2 = false
  const pushedEvents = []

  const fakeFetch = async (url, opts = {}) => {
    const u = String(url)
    if (u.endsWith('/api/v1/ingest/config')) {
      return new Response(JSON.stringify({ paused: false, monitoring: { mode: 'all', targets: [] } }), { status: 200 })
    }
    if (u.endsWith('/api/v1/sessions?limit=500')) {
      return new Response(JSON.stringify({
        sessions: [{ talker: 'grp@chatroom', displayName: 'Ops Group' }],
      }), { status: 200 })
    }
    if (u.endsWith('/api/v1/ingest/catalog')) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }
    if (u.includes('/api/v1/messages?')) {
      const parsed = new URL(u)
      const offset = Number(parsed.searchParams.get('offset') || 0)
      if (offset === 0) {
        return new Response(JSON.stringify({
          messages: Array.from({ length: failPage2 ? 100 : 1 }, (_, i) => ({
            serverId: String(9000 + i),
            createTime: 1764200000 + i,
            isSend: false,
            senderName: 'Alice',
            parsedContent: `Msg ${i}`,
          })),
          hasMore: failPage2,
        }), { status: 200 })
      }
      // Page 2 fails with 500
      return new Response('server error', { status: 500 })
    }
    if (u.endsWith('/api/v1/ingest/events')) {
      if (failPush) return new Response(JSON.stringify({ error: { code: 'E_INTERNAL' } }), { status: 500 })
      const body = JSON.parse(opts.body)
      pushedEvents.push(...body.events)
      return new Response(JSON.stringify({ accepted: body.events.length }), { status: 200 })
    }
    if (u.endsWith('/api/v1/ingest/heartbeat')) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }
    return new Response('not found', { status: 404 })
  }

  // Case A: /ingest/events fails with 500 -> cursors MUST stay untouched so next cycle retries!
  const cursorsA = { 'wechat:group:grp@chatroom': '1764199000' }
  await assert.rejects(() => runWeFlowSyncCycle({
    baseUrl: 'https://hub.example.invalid',
    sourceToken: 'aai_tok',
    weflowUrl: 'http://127.0.0.1:5031',
    weflowToken: 'wf_tok',
    cursors: cursorsA,
    fetchFn: fakeFetch,
  }))
  assert.equal(cursorsA['wechat:group:grp@chatroom'], '1764199000', 'cursor must NOT advance when /ingest/events fails')

  // Retry succeeds and advances cursor
  failPush = false
  const ok = await runWeFlowSyncCycle({
    baseUrl: 'https://hub.example.invalid',
    sourceToken: 'aai_tok',
    weflowUrl: 'http://127.0.0.1:5031',
    weflowToken: 'wf_tok',
    cursors: cursorsA,
    fetchFn: fakeFetch,
  })
  assert.equal(ok.accepted, 1)
  assert.equal(cursorsA['wechat:group:grp@chatroom'], '1764200000')

  // Case B: Page 2 of WeFlow messages fails with HTTP 500 -> cursor MUST NOT advance past unread page 2!
  failPage2 = true
  const cursorsB = { 'wechat:group:grp@chatroom': '1764199000' }
  await runWeFlowSyncCycle({
    baseUrl: 'https://hub.example.invalid',
    sourceToken: 'aai_tok',
    weflowUrl: 'http://127.0.0.1:5031',
    weflowToken: 'wf_tok',
    cursors: cursorsB,
    fetchFn: fakeFetch,
  })
  assert.equal(cursorsB['wechat:group:grp@chatroom'], '1764199000', 'cursor must NOT advance when page 2 fails with HTTP 500')
})

test('weflow-bridge: serverId="0" distinct senders same second do not collide; XML refermsg + quote attribution + self-sent attribution', async () => {
  const pushed = []
  const fakeFetch = async (url, opts = {}) => {
    const u = String(url)
    if (u.endsWith('/api/v1/ingest/config')) {
      return new Response(JSON.stringify({ paused: false, monitoring: { mode: 'all', targets: [] } }), { status: 200 })
    }
    if (u.endsWith('/api/v1/sessions?limit=500')) {
      return new Response(JSON.stringify({
        sessions: [{ talker: 'room_99@chatroom', displayName: 'Core Team' }],
      }), { status: 200 })
    }
    if (u.endsWith('/api/v1/ingest/catalog') || u.endsWith('/api/v1/ingest/heartbeat')) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }
    if (u.includes('/api/v1/messages?')) {
      return new Response(JSON.stringify({
        messages: [
          // Same second, same text, serverId="0", NO senderUsername, DIFFERENT senderName -> must NOT collide!
          { serverId: '0', createTime: 1764201000, isSend: false, senderName: 'Alice', parsedContent: '收到' },
          { serverId: '0', createTime: 1764201000, isSend: false, senderName: 'Bob', parsedContent: '收到' },
          // Self-sent with string isSend: "1"
          { serverId: '0', createTime: 1764201000, isSend: '1', parsedContent: '收到' },
          // Quote object with accountName + multiline quote content
          {
            serverId: '5001',
            createTime: 1764201010,
            isSend: false,
            senderName: 'Carol',
            quote: { accountName: 'Alice', content: 'Line 1\nLine 2' },
            parsedContent: 'Agreed!',
          },
          // Raw WeChat XML <refermsg> inside content
          {
            serverId: '5002',
            createTime: 1764201020,
            isSend: false,
            senderName: 'Dave',
            content: '<msg><appmsg appid="" sdkver="0"><title>明天上午10点评审</title><type>57</type><refermsg><displayname>Bob</displayname><content>方案什么时候过？</content></refermsg></appmsg></msg>',
          },
        ],
        hasMore: false,
      }), { status: 200 })
    }
    if (u.endsWith('/api/v1/ingest/events')) {
      const body = JSON.parse(opts.body)
      pushed.push(...body.events)
      return new Response(JSON.stringify({ accepted: body.events.length }), { status: 200 })
    }
    return new Response('not found', { status: 404 })
  }

  const cursors = {}
  const res = await runWeFlowSyncCycle({
    baseUrl: 'https://hub.example.invalid',
    sourceToken: 'aai_tok',
    weflowUrl: 'http://127.0.0.1:5031',
    weflowToken: 'wf_tok',
    cursors,
    fetchFn: fakeFetch,
  })
  assert.equal(res.accepted, 5, `expected all 5 distinct messages (no serverId="0" collision), got ${res.accepted}`)
  const ids = new Set(pushed.map((e) => e.externalId))
  assert.equal(ids.size, 5)
  assert.equal(pushed[0].actor, 'Alice')
  assert.equal(pushed[1].actor, 'Bob')
  assert.equal(pushed[2].actor, '我')
  assert.equal(pushed[3].text, '> Alice: Line 1 Line 2\nAgreed!')
  assert.equal(pushed[4].text, '> Bob: 方案什么时候过？\n明天上午10点评审')
})

test('weflow-bridge: passes redirect:"error" on all HTTP fetches (no off-loopback token leak)', async () => {
  const redirects = []
  const fakeFetch = async (url, opts = {}) => {
    redirects.push({ url: String(url), redirect: opts.redirect })
    const u = String(url)
    if (u.endsWith('/api/v1/ingest/config')) {
      return new Response(JSON.stringify({ paused: false, monitoring: { mode: 'all', targets: [] } }), { status: 200 })
    }
    if (u.endsWith('/api/v1/sessions?limit=500')) {
      return new Response(JSON.stringify({ sessions: [] }), { status: 200 })
    }
    if (u.endsWith('/api/v1/ingest/heartbeat')) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }
    return new Response('not found', { status: 404 })
  }

  await runWeFlowSyncCycle({
    baseUrl: 'https://hub.example.invalid',
    sourceToken: 'aai_tok',
    weflowUrl: 'http://127.0.0.1:5031',
    weflowToken: 'wf_tok',
    cursors: {},
    fetchFn: fakeFetch,
  })
  assert.ok(redirects.length >= 3)
  for (const r of redirects) {
    assert.equal(r.redirect, 'error', `expected redirect:'error' for ${r.url}`)
  }
})

test('weflow-bridge: continuous daemon mode exits promptly (<2.5s) on SIGTERM instead of hanging for full interval', async (t) => {
  const dir = makeTempDir('weflow-sigterm-')
  const wf = await startMockHub((req, res) => {
    if (req.url?.startsWith('/api/v1/sessions')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ sessions: [] }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  const hub = await startMockHub((req, res) => {
    if (req.url === '/api/v1/ingest/config') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ protocolVersion: '1', paused: false, monitoring: { mode: 'all', targets: [] } }))
      return
    }
    if (req.url === '/api/v1/ingest/heartbeat') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  t.after(async () => {
    await wf.close()
    await hub.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const child = spawn(
    process.execPath,
    [WEFLOW_BRIDGE_PATH, '--weflow-url', wf.baseUrl, '--interval', '30'],
    {
      env: { PATH: process.env.PATH, HOME: dir, AA_HUB_URL: hub.baseUrl, AA_SOURCE_TOKEN: 'aai_wf_tok' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  let out = ''
  child.stdout.on('data', (d) => { out += d.toString() })
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  })
  for (let i = 0; i < 40 && !out.includes('"ok":true'); i++) {
    await new Promise((r) => setTimeout(r, 50))
  }
  assert.ok(out.includes('"ok":true'), `expected first cycle output, got ${out}`)
  child.kill('SIGTERM')
  const res = await Promise.race([
    new Promise((resolve) => child.once('exit', (code) => resolve({ code, timedOut: false }))),
    new Promise((resolve) => setTimeout(() => resolve({ code: -1, timedOut: true }), 2500)),
  ])
  if (res.timedOut) child.kill('SIGKILL')
  assert.equal(res.timedOut, false, 'weflow-bridge must exit promptly on SIGTERM')
  assert.equal(res.code, 0)
})
