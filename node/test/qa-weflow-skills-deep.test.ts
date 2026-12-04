/**
 * Deep QA & bug-regression tests for:
 * 1. DeviceNode WeFlow local source (`node/src/sources/weflow.ts`, `node/src/sources/manager.ts`)
 * 2. Per-device shared Markdown skills (`skills/` -> `$AA_SKILLS_DIR`)
 *
 * Uses ONLY local loopback mock servers and isolated temp dirs under:
 * - /tmp/aa-qa-sources/bridges
 * - /tmp/aa-qa-sources/skills
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type ServerResponse } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import type { CoreSourcePushParams } from '@anywhereai/protocol'
import {
  probeWeFlow,
  syncWeFlow,
  validateLoopbackBaseUrl,
  watchWeFlowSse,
} from '../src/sources/weflow.ts'
import { LocalSourceManager } from '../src/sources/manager.ts'
import {
  defaultDeviceSeedSkillDirs,
  discoverDeviceSkills,
  ensureSharedSkillsDir,
  resolveSharedSkillsDir,
} from '../src/skills.ts'

const QA_WEFLOW_TMP = '/tmp/aa-qa-sources/bridges'
const QA_SKILLS_TMP = '/tmp/aa-qa-sources/skills'
mkdirSync(QA_WEFLOW_TMP, { recursive: true })
mkdirSync(QA_SKILLS_TMP, { recursive: true })

// ═════════════════════════════════════════════════════════════════════════════
// 1. WeFlow loopback URL & security hardening
// ═════════════════════════════════════════════════════════════════════════════

test('WeFlow validateLoopbackBaseUrl enforces strict loopback + rejects creds/query/hash/non-http schemes', () => {
  assert.equal(validateLoopbackBaseUrl('http://127.0.0.1:5031/'), 'http://127.0.0.1:5031')
  assert.equal(validateLoopbackBaseUrl('http://localhost:5031///'), 'http://localhost:5031')
  assert.equal(validateLoopbackBaseUrl('http://[::1]:5031/'), 'http://[::1]:5031')
  assert.equal(validateLoopbackBaseUrl('https://127.0.0.1:5031'), 'https://127.0.0.1:5031')

  // Reject non-loopback hosts
  assert.throws(() => validateLoopbackBaseUrl('http://192.168.1.2:5031'), /loopback/i)
  assert.throws(() => validateLoopbackBaseUrl('http://10.0.0.1:5031'), /loopback/i)
  assert.throws(() => validateLoopbackBaseUrl('http://0.0.0.0:5031'), /loopback/i)
  assert.throws(() => validateLoopbackBaseUrl('https://weflow.example.invalid'), /loopback/i)

  // Reject non-http(s) schemes and URL credentials/query/hash
  assert.throws(() => validateLoopbackBaseUrl('file://localhost/etc/passwd'))
  assert.throws(() => validateLoopbackBaseUrl('ftp://127.0.0.1:5031'))
  assert.throws(() => validateLoopbackBaseUrl('http://user:pass@127.0.0.1:5031'))
  assert.throws(() => validateLoopbackBaseUrl('http://127.0.0.1:5031?token=leak'))
  assert.throws(() => validateLoopbackBaseUrl('http://127.0.0.1:5031#frag'))
})

test('WeFlow fetch calls enforce redirect:"error" so Bearer token never leaks off loopback', async () => {
  const seenRedirects: Array<{ url: string; redirect: string | undefined }> = []
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input)
    seenRedirects.push({ url, redirect: init?.redirect })
    if (url.endsWith('/api/v1/health')) return new Response(JSON.stringify({ status: 'ok', version: '5.1.0' }), { status: 200 })
    if (url.includes('/api/v1/sessions')) return new Response(JSON.stringify({ sessions: [] }), { status: 200 })
    return new Response('not found', { status: 404 })
  }

  const probe = await probeWeFlow({ baseUrl: 'http://127.0.0.1:5031' }, { apiToken: 'wf_secret' }, fakeFetch)
  assert.equal(probe.reachable, true)
  assert.ok(seenRedirects.length >= 2)
  for (const r of seenRedirects) {
    assert.equal(r.redirect, 'error', `expected redirect:'error' on ${r.url}`)
  }
})

// ═════════════════════════════════════════════════════════════════════════════
// 2. Placeholder serverId="0", quotes/XML refermsg, sender & self attribution
// ═════════════════════════════════════════════════════════════════════════════

test('syncWeFlow: serverId="0" distinct senders same second never collide; XML refermsg, quote.sender, long IDs & self attribution', async () => {
  const longTalker = 'room_' + 'a'.repeat(280) + '@chatroom'
  const fakeFetch: typeof fetch = async (input) => {
    const u = String(input)
    if (u.includes('/api/v1/sessions')) {
      return new Response(
        JSON.stringify({
          sessions: [
            { talker: longTalker, displayName: 'Long Group', sessionType: 'group' },
            { talker: 'wxid_friend1', remark: '好友备注名', nickName: '原始昵称', isGroup: false },
          ],
        }),
        { status: 200 },
      )
    }
    if (u.includes('/api/v1/messages')) {
      const parsed = new URL(u)
      const talker = parsed.searchParams.get('talker')
      if (talker === longTalker) {
        return new Response(
          JSON.stringify({
            messages: [
              // Two different senders saying identical text at the EXACT same second with placeholder serverId "0" & no senderUsername
              { serverId: '0', localId: '0', createTime: 1764300000, isSend: false, senderName: 'Alice', parsedContent: '好的' },
              { serverId: '0', localId: 0, createTime: 1764300000, isSend: false, senderName: 'Bob', parsedContent: '好的' },
              // Self-sent with numeric 1 & string '1'
              { serverId: '0000', createTime: 1764300000, isSend: '1', parsedContent: '好的' },
              // Quote using `quote.sender` (not `accountName`) + multiline quote content
              {
                serverId: '9007199254740995001',
                createTime: 1764300010,
                isSend: false,
                senderDisplayName: 'Carol Display',
                quote: { sender: 'Alice', content: 'First line\nSecond line' },
                parsedContent: 'Noted!',
              },
              // WeChat XML <refermsg> inside raw content
              {
                serverId: '9007199254740995002',
                createTime: 1764300020,
                isSend: false,
                accountName: 'Dave Account',
                content:
                  '<msg><appmsg appid="" sdkver="0"><title>下周三发版 &amp; 验收</title><type>57</type><refermsg><displayname>Bob</displayname><content><![CDATA[何时发版？]]></content></refermsg></appmsg></msg>',
              },
              // replyToSender + replyToContent
              {
                serverId: '9007199254740995003',
                createTime: 1764300030,
                isSend: false,
                senderName: 'Eve',
                replyToSender: 'Dave',
                replyToContent: '下周三发版',
                parsedContent: '收到！',
              },
            ],
            hasMore: false,
          }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ messages: [], hasMore: false }), { status: 200 })
    }
    return new Response('not found', { status: 404 })
  }

  const res = await syncWeFlow(
    {
      sourceId: 'src_wf_qa',
      provider: 'wechat_weflow',
      config: { baseUrl: 'http://127.0.0.1:5031' },
      secret: { apiToken: 'wf_tok' },
      monitoring: { mode: 'all', targets: [] },
      cursors: {},
      maxPerTarget: 100,
    },
    fakeFetch,
  )

  // Remark takes priority over nickName for session label
  const friend = res.subjects.find((s) => s.id === 'wechat:private:wxid_friend1')
  assert.equal(friend?.label, '好友备注名')
  assert.equal(friend?.kind, 'person')

  // All 6 messages preserved without collision, all externalIds <= 300 chars!
  assert.equal(res.events.length, 6, `expected 6 distinct messages, got ${res.events.length}`)
  const ids = new Set(res.events.map((e) => e.externalId))
  assert.equal(ids.size, 6)
  for (const ev of res.events) {
    assert.ok(ev.externalId.length <= 300, `externalId > 300 chars: ${ev.externalId.length}`)
  }

  // Actor attribution checks
  assert.equal(res.events[0]!.actor, 'Alice')
  assert.equal(res.events[1]!.actor, 'Bob')
  assert.equal(res.events[2]!.actor, '我')
  assert.equal(res.events[3]!.actor, 'Carol Display')
  assert.equal(res.events[4]!.actor, 'Dave Account')

  // Quote & XML <refermsg> extraction checks
  assert.equal(res.events[3]!.text, '> Alice: First line Second line\nNoted!')
  assert.equal(res.events[4]!.text, '> Bob: 何时发版？\n下周三发版 & 验收')
  assert.equal(res.events[5]!.text, '> Dave: 下周三发版\n收到！')
})

// ═════════════════════════════════════════════════════════════════════════════
// 3. Pagination error / 5-page cap / abort cursor safety
// ═════════════════════════════════════════════════════════════════════════════

test('syncWeFlow: cursor does NOT advance on page 2 HTTP 500 or 5-page truncation cap', async () => {
  // Case A: 5-page cap with limit=20 and hasMore=true -> total 100 events (<500), MUST NOT advance cursor!
  const capFetch: typeof fetch = async (input) => {
    const u = String(input)
    if (u.includes('/api/v1/sessions')) {
      return new Response(JSON.stringify({ sessions: [{ talker: 'g1@chatroom', displayName: 'Busy Group' }] }), { status: 200 })
    }
    if (u.includes('/api/v1/messages')) {
      const offset = Number(new URL(u).searchParams.get('offset') || 0)
      return new Response(
        JSON.stringify({
          messages: Array.from({ length: 20 }, (_, i) => ({
            serverId: String(10000 + offset + i),
            createTime: 1764400000 - (offset + i),
            isSend: false,
            senderName: 'Alice',
            parsedContent: `msg-${offset + i}`,
          })),
          hasMore: true,
        }),
        { status: 200 },
      )
    }
    return new Response('not found', { status: 404 })
  }

  const capRes = await syncWeFlow(
    {
      sourceId: 'src_cap',
      provider: 'wechat_weflow',
      config: { baseUrl: 'http://127.0.0.1:5031' },
      monitoring: { mode: 'all', targets: [] },
      cursors: { 'wechat:group:g1@chatroom': '1764390000' },
      maxPerTarget: 20,
    },
    capFetch,
  )
  assert.equal(capRes.events.length, 100)
  assert.equal(
    capRes.cursors['wechat:group:g1@chatroom'],
    '1764390000',
    'cursor must NOT advance when 5-page loop cap leaves hasMore=true unread',
  )

  // Case B: page 1 returns HTTP 500 -> cursor must NOT advance past unread page 1!
  const errFetch: typeof fetch = async (input) => {
    const u = String(input)
    if (u.includes('/api/v1/sessions')) {
      return new Response(JSON.stringify({ sessions: [{ talker: 'g1@chatroom', displayName: 'Busy Group' }] }), { status: 200 })
    }
    if (u.includes('/api/v1/messages')) {
      const offset = Number(new URL(u).searchParams.get('offset') || 0)
      if (offset === 0) {
        return new Response(
          JSON.stringify({
            messages: Array.from({ length: 20 }, (_, i) => ({
              serverId: String(20000 + i),
              createTime: 1764400500 - i,
              isSend: false,
              senderName: 'Alice',
              parsedContent: `p0-${i}`,
            })),
            hasMore: true,
          }),
          { status: 200 },
        )
      }
      return new Response('upstream error', { status: 500 })
    }
    return new Response('not found', { status: 404 })
  }

  const errRes = await syncWeFlow(
    {
      sourceId: 'src_err',
      provider: 'wechat_weflow',
      config: { baseUrl: 'http://127.0.0.1:5031' },
      monitoring: { mode: 'all', targets: [] },
      cursors: { 'wechat:group:g1@chatroom': '1764390000' },
      maxPerTarget: 20,
    },
    errFetch,
  )
  assert.equal(
    errRes.cursors['wechat:group:g1@chatroom'],
    '1764390000',
    'cursor must NOT advance when page 1 fails with HTTP 500',
  )
})

// ═════════════════════════════════════════════════════════════════════════════
// 4. LocalSourceManager offline catch-up, push-failure cursor rollback, SSE reconnect
// ═════════════════════════════════════════════════════════════════════════════

test('LocalSourceManager: cursor does NOT advance if core.source.push fails; SSE disconnect does not spin & catches up on reconnect', async (t) => {
  let sseAttempts = 0
  let sseShouldDropFirst = true
  const sseClients = new Set<ServerResponse>()
  const messages: Array<Record<string, unknown>> = [
    { serverId: '30001', createTime: 1764500010, isSend: false, senderName: 'Alice', parsedContent: 'Initial offline msg' },
  ]

  const server = createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    if (url.pathname === '/api/v1/sessions') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ sessions: [{ talker: 'team@chatroom', displayName: 'Team', isGroup: true }] }))
      return
    }
    if (url.pathname === '/api/v1/messages') {
      const start = Number(url.searchParams.get('start') || 0)
      const list = messages.filter((m) => Number(m.createTime) >= start)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ messages: list, hasMore: false }))
      return
    }
    if (url.pathname === '/api/v1/push/messages') {
      sseAttempts++
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      res.write(': hello\n\n')
      if (sseShouldDropFirst) {
        sseShouldDropFirst = false
        // Simulate server closing SSE cleanly right after connecting, plus a message arriving during the drop
        messages.push({
          serverId: '30002',
          createTime: 1764500020,
          isSend: false,
          senderName: 'Bob',
          parsedContent: 'Arrived during SSE disconnect',
        })
        res.end()
        return
      }
      sseClients.add(res)
      req.on('close', () => sseClients.delete(res))
      return
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  const baseUrl = `http://127.0.0.1:${port}`

  let failFirstPush = true
  const successfulPushes: CoreSourcePushParams[] = []
  const mgr = new LocalSourceManager({
    isOnline: () => true,
    push: async (params) => {
      if (params.events && params.events.length > 0 && failFirstPush) {
        failFirstPush = false
        throw new Error('transient websocket error')
      }
      if (params.events && params.events.length > 0) {
        successfulPushes.push(params)
      }
    },
  })

  t.after(async () => {
    mgr.stop()
    for (const c of sseClients) c.end()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  mgr.setWatches([
    {
      sourceId: 'src_mgr_qa',
      provider: 'wechat_weflow',
      config: { baseUrl, pollIntervalMs: 60_000 },
      monitoring: {
        mode: 'selected',
        targets: [{ id: 'wechat:group:team@chatroom', kind: 'group', label: 'Team', enabled: true, note: '' }],
      },
      cursors: { 'wechat:group:team@chatroom': '1764500000' },
      paused: false,
    },
  ])

  // Wait for SSE reconnect + catch-up sync after the initial failed push & SSE drop
  for (let i = 0; i < 60; i++) {
    const ids = new Set(successfulPushes.flatMap((p) => (p.events ?? []).map((e) => e.externalId)))
    if (ids.has('weflow:team@chatroom:30001') && ids.has('weflow:team@chatroom:30002')) break
    await new Promise((r) => setTimeout(r, 100))
  }

  const deliveredIds = new Set(successfulPushes.flatMap((p) => (p.events ?? []).map((e) => e.externalId)))
  assert.ok(
    deliveredIds.has('weflow:team@chatroom:30001'),
    'initial message whose push failed MUST be retried (cursor must not advance before push succeeds)',
  )
  assert.ok(
    deliveredIds.has('weflow:team@chatroom:30002'),
    'message arriving during SSE disconnect MUST be caught up on SSE reconnect without waiting 60s',
  )
  assert.ok(sseAttempts <= 5, `SSE loop must back off on EOF rather than spinning tightly (got ${sseAttempts} attempts)`)
})

test('watchWeFlowSse rejects non-SSE 200 HTML/JSON responses (returns false instead of spinning)', async (t) => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: false }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())))

  const ac = new AbortController()
  const ok = await watchWeFlowSse({ baseUrl: `http://127.0.0.1:${port}` }, undefined, ac.signal, () => {})
  assert.equal(ok, false, 'non-event-stream 200 response must return false')
})

// ═════════════════════════════════════════════════════════════════════════════
// 5. Shared skills distribution (`skills/` -> `$AA_SKILLS_DIR`)
// ═════════════════════════════════════════════════════════════════════════════

test('shared skills: non-destructive seeding into AA_SKILLS_DIR, preserves user edits, custom .md & subdirs, and parses frontmatter', (t) => {
  const runDir = mkdtempSync(join(QA_SKILLS_TMP, 'run-'))
  const skillsDir = join(runDir, 'public-skills')
  t.after(() => rmSync(runDir, { recursive: true, force: true }))

  // Env override AA_SKILLS_DIR takes precedence over AA_HOME/skills
  const resolved = resolveSharedSkillsDir(
    { home: { path: join(runDir, 'aa-home'), source: 'env' } },
    { AA_SKILLS_DIR: skillsDir },
  )
  assert.equal(resolved, skillsDir)

  // Seed from repo skills/ directory
  const seedDirs = defaultDeviceSeedSkillDirs()
  assert.ok(seedDirs.length >= 1, 'repo skills/ directory must be discovered')

  const first = ensureSharedSkillsDir({ skillsDir: resolved, seedDirs })
  assert.ok(first.seeded.includes('custom-source'), `expected custom-source in ${JSON.stringify(first.seeded)}`)
  assert.ok(first.seeded.includes('scheduled-wake'), `expected scheduled-wake in ${JSON.stringify(first.seeded)}`)
  assert.ok(existsSync(join(resolved, 'custom-source', 'SKILL.md')))
  assert.ok(existsSync(join(resolved, 'scheduled-wake', 'SKILL.md')))
  assert.equal(existsSync(join(resolved, 'README.md')), false, 'README.md must NOT be seeded as a skill')

  // Verify frontmatter of all seeded repo skills parses cleanly
  const initialDiscovered = discoverDeviceSkills(resolved)
  const customSkill = initialDiscovered.find((s) => s.name === 'custom-source')
  const wakeSkill = initialDiscovered.find((s) => s.name === 'scheduled-wake')
  assert.ok(customSkill && customSkill.description.length > 5 && customSkill.whenToUse.length > 10)
  assert.ok(wakeSkill && wakeSkill.description.length > 5 && wakeSkill.whenToUse.length > 10)

  // User modifies existing custom-source/SKILL.md + adds standalone .md + adds custom subdir skill + adds skill without frontmatter + hidden dir
  const customPath = join(resolved, 'custom-source', 'SKILL.md')
  const editedContent = '---\nname: custom-source\ndescription: "My Local Override"\nwhenToUse: \'Always check local rules\'\n---\n# Custom Override\n'
  writeFileSync(customPath, editedContent, 'utf8')
  writeFileSync(
    join(resolved, 'standalone-sop.md'),
    '---\nname: standalone-sop\nsummary: Standalone summary fallback\nwhen: On release day\n---\n# Release SOP\n',
    'utf8',
  )
  mkdirSync(join(resolved, 'team-subdir-skill'), { recursive: true })
  writeFileSync(join(resolved, 'team-subdir-skill', 'SKILL.md'), '# No Frontmatter Skill\nPlain markdown body.\n', 'utf8')
  mkdirSync(join(resolved, '.hidden-skill'), { recursive: true })
  writeFileSync(join(resolved, '.hidden-skill', 'SKILL.md'), '---\nname: hidden\n---\n', 'utf8')

  // Re-seeding MUST be strictly non-destructive
  const second = ensureSharedSkillsDir({ skillsDir: resolved, seedDirs })
  assert.deepEqual(second.seeded, [])
  assert.equal(readFileSync(customPath, 'utf8'), editedContent)

  // Delete one seeded skill -> re-seeding restores ONLY the missing skill while preserving everything else
  rmSync(join(resolved, 'scheduled-wake'), { recursive: true, force: true })
  const third = ensureSharedSkillsDir({ skillsDir: resolved, seedDirs })
  assert.deepEqual(third.seeded, ['scheduled-wake'])
  assert.equal(readFileSync(customPath, 'utf8'), editedContent)

  // Verify discovery across all layouts & frontmatter fallbacks
  const discovered = discoverDeviceSkills(resolved)
  assert.equal(discovered.find((s) => s.name === 'custom-source')?.description, 'My Local Override')
  assert.equal(discovered.find((s) => s.name === 'custom-source')?.whenToUse, 'Always check local rules')
  assert.equal(discovered.find((s) => s.name === 'standalone-sop')?.description, 'Standalone summary fallback')
  assert.equal(discovered.find((s) => s.name === 'standalone-sop')?.whenToUse, 'On release day')
  assert.equal(discovered.find((s) => s.name === 'team-subdir-skill')?.description, 'team-subdir-skill')
  assert.equal(discovered.some((s) => s.name === 'hidden'), false, 'hidden directories must be skipped')
})
