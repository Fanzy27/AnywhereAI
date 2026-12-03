import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  chunkDocumentText,
  extractMarkdownTitle,
  runFolderSyncCycle,
} from '../folder-bridge.mjs'

test('extractMarkdownTitle and chunkDocumentText preserve headings and split long meeting transcripts cleanly', () => {
  const md = [
    '---',
    'title: "Q4 Architecture Review"',
    'date: 2026-12-03',
    '---',
    '# Ignored Heading',
    '## Agenda',
    'A'.repeat(3500),
    '## Decisions',
    'B'.repeat(3500),
    '## Action Items',
    'C'.repeat(3500),
  ].join('\n\n')

  assert.equal(extractMarkdownTitle(md, '2026-12-03-review.md'), 'Q4 Architecture Review')
  const chunks = chunkDocumentText(md, 6000)
  assert.ok(chunks.length >= 2, `expected >=2 chunks, got ${chunks.length}`)
  for (const c of chunks) {
    assert.ok(c.length <= 6000, `chunk exceeded maxChars: ${c.length}`)
  }
  assert.ok(chunks.join('\n').includes('## Decisions'))
  assert.ok(chunks.join('\n').includes('## Action Items'))
})

test('folder-bridge scans .md/.txt/.json, auto-chunks long notes, skips unchanged files, and handles edits without conflict', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-folder-bridge-'))
  const pushedBatches = []
  const catalogs = []
  const heartbeats = []
  const seenExternalIds = new Map()

  const server = createServer((req, res) => {
    const auth = req.headers.authorization
    if (auth !== 'Bearer aai_folder_test') {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { code: 'E_UNAUTHENTICATED' } }))
      return
    }
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {}
      if (req.url === '/api/v1/ingest/config') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          protocolVersion: '1',
          paused: false,
          monitoring: { mode: 'all', targets: [] },
        }))
        return
      }
      if (req.url === '/api/v1/ingest/catalog') {
        catalogs.push(body.subjects)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ discovered: body.subjects.length }))
        return
      }
      if (req.url === '/api/v1/ingest/push') {
        let accepted = 0
        let duplicates = 0
        for (const ev of body.events) {
          if (seenExternalIds.has(ev.externalId)) {
            if (seenExternalIds.get(ev.externalId) !== ev.text) {
              res.writeHead(409, { 'content-type': 'application/json' })
              res.end(JSON.stringify({ error: { code: 'E_CONFLICT' } }))
              return
            }
            duplicates++
          } else {
            seenExternalIds.set(ev.externalId, ev.text)
            accepted++
          }
        }
        pushedBatches.push(body.events)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, accepted, duplicates, filtered: 0 }))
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
  })

  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const baseUrl = `http://127.0.0.1:${port}`

  try {
    const meetingFile = join(dir, '2026-12-03-weekly.md')
    writeFileSync(
      meetingFile,
      [
        '# 产品周会纪要',
        '## 议题一',
        '讨论通用信息源改造方案。'.repeat(280),
        '## 议题二',
        '确认周五前完成文档和设备公共 Markdown Skill 落地。'.repeat(220),
      ].join('\n\n'),
      'utf8',
    )
    mkdirSync(join(dir, 'exports'), { recursive: true })
    writeFileSync(
      join(dir, 'exports', 'dingtalk-chat.json'),
      JSON.stringify({
        events: [
          {
            externalId: 'dingtalk:g1:m1',
            occurredAt: '2026-12-03T10:00:00+08:00',
            kind: 'message',
            actor: '李四',
            conversation: '研发群',
            text: '请同步一下今天例会决议。',
            subject: { id: 'dingtalk:group:g1', kind: 'group', label: '研发群' },
          },
        ],
      }),
      'utf8',
    )

    const state = {}
    // 1st sync: long meeting note auto-chunks into >=2 events + 1 JSON chat event
    const r1 = await runFolderSyncCycle({
      baseUrl,
      sourceToken: 'aai_folder_test',
      targetPath: dir,
      kind: 'meeting',
      subjectKind: 'meeting',
      chunkChars: 4000,
      state,
    })
    assert.equal(r1.scanned, 2)
    assert.equal(r1.syncedFiles, 2)
    assert.ok(r1.accepted >= 3, `expected >=3 accepted events, got ${r1.accepted}`)
    const allEvents1 = pushedBatches.flat()
    const meetingChunks = allEvents1.filter((e) => e.kind === 'meeting')
    assert.ok(meetingChunks.length >= 2)
    assert.ok(meetingChunks[0].title.startsWith('产品周会纪要 (1/'))
    assert.equal(meetingChunks[0].subject.kind, 'meeting')
    assert.ok(allEvents1.some((e) => e.externalId === 'dingtalk:g1:m1'))
    assert.equal(heartbeats.length, 1)

    // 2nd sync without changes: 0 syncedFiles, 0 events pushed
    pushedBatches.length = 0
    const r2 = await runFolderSyncCycle({
      baseUrl,
      sourceToken: 'aai_folder_test',
      targetPath: dir,
      kind: 'meeting',
      subjectKind: 'meeting',
      chunkChars: 4000,
      state,
    })
    assert.equal(r2.syncedFiles, 0)
    assert.equal(r2.accepted, 0)
    assert.equal(pushedBatches.length, 0)

    // 3rd sync after editing the meeting note: versioned externalId avoids 409 E_CONFLICT
    writeFileSync(
      meetingFile,
      '# 产品周会纪要\n\n## 补充决议\n新增：下周一开启公测，负责人王五。\n',
      'utf8',
    )
    const r3 = await runFolderSyncCycle({
      baseUrl,
      sourceToken: 'aai_folder_test',
      targetPath: dir,
      kind: 'meeting',
      subjectKind: 'meeting',
      chunkChars: 4000,
      state,
    })
    assert.equal(r3.syncedFiles, 1)
    assert.equal(r3.accepted, 1)
    assert.equal(pushedBatches[0][0].title, '产品周会纪要')
    assert.ok(pushedBatches[0][0].text.includes('下周一开启公测'))
  } finally {
    await new Promise((r) => server.close(r))
    rmSync(dir, { recursive: true, force: true })
  }
})
