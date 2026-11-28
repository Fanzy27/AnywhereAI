/**
 * File-like session explorer & lossless compression tests:
 *  - `session_outline` (full turn TOC from durable `session_events`, tool/error/subagent markers, paging)
 *  - `session_read` (verbatim >20k turn with `char_offset`/`char_limit` paging, `call_id` tool I/O + diff, secret scrubbing)
 *  - `session_grep` (keyword, safe regex, ReDoS rejection, tool/file/scope filters, privacy + worker exclusion, cursor paging)
 *  - Upgraded `agent_transcript` (no 400-char query chop, 32 KB drilldown cap)
 *  - 4-tier lossless `buildCompressedSessionsBriefing` (60 sessions × 40 turns => 100% session coverage) & `compressMarkdownDoc`
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, TestDevice, ev, type Env } from './helpers.ts'
import { buildCompressedSessionsBriefing, compressMarkdownDoc, type DigestSessionInput } from '../src/digest/compress.ts'
import { compressText } from '../src/digest/summarize.ts'

let env: Env
let dev: TestDevice
let seqCounter = 0

const e = (sid: string, kind: string, body: Record<string, unknown> = {}, agentPath: string[] = [], at = 1_760_000_000_000) =>
  ev(sid, kind, ++seqCounter, { ...body, agentPath, receivedAt: at }, 0, 'se')

before(async () => {
  env = await makeEnv()
  const p = await env.pairDevice('explorer-dev')
  dev = new TestDevice(env, p.token, 'explorer-dev')
  await dev.connect()
})

after(async () => {
  dev.close()
  await env.close()
})

async function openSes(opts: { title?: string; privacy?: 'normal' | 'private' | 'sensitive'; worker?: boolean; agentId?: string } = {}): Promise<string> {
  const sid = `ses_exp_${String(++seqCounter)}_${Math.random().toString(36).slice(2, 6)}`
  await dev.upsertSession(sid, {
    title: opts.title ?? 'Explorer Session',
    privacy: opts.privacy ?? 'normal',
    worker: opts.worker === true,
    ...(opts.agentId ? { agentId: opts.agentId } : {}),
  })
  return sid
}

test('session_outline, session_read (20k char_offset paging + call_id tool I/O), and upgraded agent_transcript', async () => {
  const sid = await openSes({ title: 'Long Refactor Session' })
  const longQuery = '请帮我系统性重构整个支付对账流水线：' + '背景细节说明。'.repeat(120) + '最后确认幂等性。'
  const headPart = 'HEAD-MARKER-' + 'x'.repeat(10_000)
  const midPart = '-MID-MARKER-' + 'y'.repeat(10_000)
  const tailPart = '-TAIL-MARKER-sk-secret1234567890abcdef-END'
  const fullReply = headPart + midPart + tailPart

  await dev.append(sid, [
    e(sid, 'user_message', { input: longQuery, evidence: 'acknowledged' }, [], 1_760_000_001_000),
    e(sid, 'turn_started', {}, [], 1_760_000_001_000),
    e(sid, 'reasoning', { content: { kind: 'text', text: 'First inspect ledger schema then patch reconciliation.' } }, [], 1_760_000_002_000),
    e(sid, 'tool_call_started', {
      callId: 'call_edit_1',
      tool: 'edit',
      toolName: 'edit',
      toolKind: 'edit',
      title: 'Edit src/reconcile.ts',
      input: JSON.stringify({ path: 'src/reconcile.ts', find: 'oldCheck', replace: 'newCheck' }),
      locations: [{ path: 'src/reconcile.ts', line: 42 }],
    }, [], 1_760_000_003_000),
    e(sid, 'tool_call_ended', {
      callId: 'call_edit_1',
      result: 'ok',
      exitCode: 0,
      content: [{ type: 'text', text: 'Patched src/reconcile.ts successfully. UNIQUE_TOOL_STDOUT_TOKEN_9981' }],
      diff: [{ path: 'src/reconcile.ts', oldText: 'oldCheck()', newText: 'newCheck()' }],
    }, [], 1_760_000_004_000),
    e(sid, 'turn_started', {}, ['sub_worker_1'], 1_760_000_004_500),
    e(sid, 'text_delta', { text: 'Subagent verified edge cases.', messageId: 'sm1' }, ['sub_worker_1'], 1_760_000_004_600),
    e(sid, 'turn_ended', { outcome: { kind: 'completed' } }, ['sub_worker_1'], 1_760_000_004_700),
    e(sid, 'text_delta', { text: fullReply, messageId: 'm1' }, [], 1_760_000_005_000),
    e(sid, 'turn_ended', { outcome: { kind: 'completed' }, turn: 0 }, [], 1_760_000_006_000),
  ])
  await env.core.chief.digest.idle()

  const admin = { kind: 'admin' as const }

  // 1) session_outline shows full metadata without clipping away counts/files/subagents
  const outline: any = await env.core.chief.router.call('session_outline', { session: sid }, admin)
  assert.equal(outline.ok, true, JSON.stringify(outline))
  assert.equal(outline.source, 'events')
  assert.equal(outline.total_turns, 1)
  assert.equal(outline.turns[0].turn, 0)
  assert.equal(outline.turns[0].query_chars, longQuery.length)
  assert.ok(outline.turns[0].reply_chars > 20_000)
  assert.equal(outline.turns[0].tool_call_count, 1)
  assert.ok(outline.turns[0].files_edited.includes('src/reconcile.ts'))
  assert.equal(outline.turns[0].has_subagents, true)
  assert.equal(outline.turns[0].subagent_count, 1)

  // 2) session_read single turn with char_offset paging traverses the ENTIRE >20k reply losslessly & scrubs secrets
  let offset = 0
  let collected = ''
  let pages = 0
  while (pages < 10) {
    const page: any = await env.core.chief.router.call('session_read', {
      session: sid,
      turn: 0,
      field: 'reply',
      char_offset: offset,
      char_limit: 9_000,
      include_tools: pages === 0,
      include_reasoning: pages === 0,
      include_subagents: pages === 0,
    }, admin)
    assert.equal(page.ok, true, JSON.stringify(page))
    collected += page.turn.reply
    if (pages === 0) {
      assert.equal(page.turn.tool_calls.length, 1)
      assert.equal(page.turn.tool_calls[0].call_id, 'call_edit_1')
      assert.match(page.turn.reasoning, /reconciliation/)
      assert.equal(page.turn.subagents.length, 1)
    }
    pages++
    if (page.turn.next_char_offset === null) break
    offset = page.turn.next_char_offset
  }
  assert.ok(pages >= 3, `expected multi-page read, got ${pages}`)
  assert.ok(collected.includes('HEAD-MARKER-'))
  assert.ok(collected.includes('-MID-MARKER-'))
  assert.ok(collected.includes('-TAIL-MARKER-'))
  assert.ok(!collected.includes('sk-secret1234567890abcdef'), 'secret must be scrubbed')
  assert.ok(collected.includes('[redacted]'))

  // 3) session_read by call_id returns full tool input/output/diff
  const callRes: any = await env.core.chief.router.call('session_read', { session: sid, call_id: 'call_edit_1' }, admin)
  assert.equal(callRes.ok, true, JSON.stringify(callRes))
  assert.equal(callRes.mode, 'tool_call')
  assert.equal(callRes.tool_call.tool, 'edit')
  assert.match(callRes.tool_call.output, /UNIQUE_TOOL_STDOUT_TOKEN_9981/)
  assert.deepEqual(callRes.tool_call.diff_paths, ['src/reconcile.ts'])

  // 4) upgraded agent_transcript preserves >400-char queries without the old 400-char cutoff
  const tr: any = await env.core.chief.router.call('agent_transcript', { session: sid, max_chars: 18_000 }, admin)
  assert.equal(tr.ok, true, JSON.stringify(tr))
  assert.ok(tr.turns[0].query.length > 600, `expected >600-char query, got ${tr.turns[0].query.length}`)
})

test('session_grep searches messages, tool outputs, files, safe regex, and excludes private & worker sessions', async () => {
  const publicSid = await openSes({ title: 'Public API Session' })
  const privateSid = await openSes({ title: 'Private Secret Session', privacy: 'private' })
  const workerSid = await openSes({ title: 'Worker Session', worker: true })

  await dev.append(publicSid, [
    e(publicSid, 'user_message', { input: 'Fix invoice-4209 timeout', evidence: 'acknowledged' }, [], 1_760_000_010_000),
    e(publicSid, 'turn_started', {}, [], 1_760_000_010_000),
    e(publicSid, 'tool_call_started', { callId: 'c_grep', tool: 'bash', locations: [{ path: 'services/billing/invoice.ts' }] }, [], 1_760_000_011_000),
    e(publicSid, 'tool_call_ended', { callId: 'c_grep', result: 'failed', exitCode: 1, content: [{ type: 'text', text: 'ERR_GATEWAY_504 on invoice-4209' }] }, [], 1_760_000_012_000),
    e(publicSid, 'text_delta', { text: 'Root cause found: retry backoff was too short for invoice-4209.', messageId: 'm_pub' }, [], 1_760_000_013_000),
    e(publicSid, 'turn_ended', { outcome: { kind: 'completed' }, turn: 0 }, [], 1_760_000_014_000),
  ])
  await dev.append(privateSid, [
    e(privateSid, 'user_message', { input: 'invoice-4209 private note', evidence: 'acknowledged' }, [], 1_760_000_015_000),
    e(privateSid, 'text_delta', { text: 'invoice-4209 private reply', messageId: 'm_priv' }, [], 1_760_000_016_000),
    e(privateSid, 'turn_ended', { outcome: { kind: 'completed' }, turn: 0 }, [], 1_760_000_017_000),
  ])
  await dev.append(workerSid, [
    e(workerSid, 'user_message', { input: 'invoice-4209 worker note', evidence: 'acknowledged' }, [], 1_760_000_018_000),
    e(workerSid, 'text_delta', { text: 'invoice-4209 worker reply', messageId: 'm_wrk' }, [], 1_760_000_019_000),
    e(workerSid, 'turn_ended', { outcome: { kind: 'completed' }, turn: 0 }, [], 1_760_000_020_000),
  ])

  const admin = { kind: 'admin' as const }

  // Cross-session regex search hits publicSid tool output + messages, NEVER privateSid or workerSid
  const res: any = await env.core.chief.router.call('session_grep', { pattern: 'ERR_GATEWAY_\\d+', regex: true, scope: 'tools' }, admin)
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(res.matches.length, 1)
  assert.equal(res.matches[0].session_id, publicSid)
  assert.equal(res.matches[0].call_id, 'c_grep')
  assert.equal(res.matches[0].where, 'tool_output')

  const crossMsg: any = await env.core.chief.router.call('session_grep', { pattern: 'invoice-4209', scope: 'messages' }, admin)
  assert.equal(crossMsg.ok, true)
  const hitSessions = new Set(crossMsg.matches.map((m: any) => m.session_id))
  assert.ok(hitSessions.has(publicSid))
  assert.ok(!hitSessions.has(privateSid), 'private session must never match cross-session grep')
  assert.ok(!hitSessions.has(workerSid), 'worker session must be excluded from cross-session grep')

  // File-only filter works without pattern
  const fileHit: any = await env.core.chief.router.call('session_grep', { file: 'billing/invoice.ts' }, admin)
  assert.equal(fileHit.ok, true)
  assert.ok(fileHit.matches.some((m: any) => m.session_id === publicSid))

  // Unsafe nested-quantifier ReDoS pattern is rejected cleanly
  const badRegex: any = await env.core.chief.router.call('session_grep', { pattern: '(a+)+$', regex: true }, admin)
  assert.equal(badRegex.ok, false)
  assert.equal(badRegex.code, 'E_VALIDATION')

  // Direct session_grep on private session returns E_PRIVATE
  const privDirect: any = await env.core.chief.router.call('session_grep', { session: privateSid, pattern: 'invoice' }, admin)
  assert.equal(privDirect.ok, false)
  assert.equal(privDirect.code, 'E_PRIVATE')
})

test('4-tier lossless compression covers 100% of 60 sessions × 40 turns within budget and folds Markdown preserving headings & latest notes', () => {
  const agents = ['chief', 'claude', 'codex', 'dsh']
  const sessions: DigestSessionInput[] = []
  for (let i = 0; i < 60; i++) {
    const agentId = agents[i % agents.length]!
    const turns = Array.from({ length: 40 }, (_, t) => ({
      turn: t,
      query: `Agent ${agentId} session ${i} turn ${t}: investigate feature module ${t}`,
      reply: `Completed step ${t} for session ${i} with benchmark latency ${t * 3}ms and updated tests.`,
      outcome: t === 15 ? 'failed' : 'done',
      files: t % 5 === 0 ? [`src/mod_${i}/file_${t}.ts`] : [],
      tools: { read: 2, edit: t % 5 === 0 ? 1 : 0 },
      endedAt: 1_760_000_000_000 + i * 60_000 + t * 1_000,
    }))
    sessions.push({
      sessionId: `ses_bulk_${String(i).padStart(2, '0')}`,
      agentId,
      title: `Task ${i}`,
      privacy: 'normal',
      turnCount: 40,
      rollingSummary: `Summary of session ${i}: refactored module ${i} and verified tests.`,
      createdAt: 1_760_000_000_000 + i * 60_000,
      lastAt: 1_760_000_040_000 + i * 60_000,
      entries: turns,
    })
  }

  const out = buildCompressedSessionsBriefing(sessions, {
    maxChars: 14_000,
    fmtTime: (ms) => (ms ? '12:00' : ''),
    periodLabel: '今日',
  })
  assert.equal(out.sessionsTotal, 60)
  assert.equal(out.sessionsIncluded, 60)
  assert.ok(out.chars <= 14_500, `chars=${out.chars}`)
  for (const s of sessions) {
    assert.ok(out.text.includes(s.sessionId), `missing session ${s.sessionId}`)
  }
  assert.ok(out.compressedSessionIds.length > 0)

  // Sentence-aware head+tail compressText preserves both opening and ending
  const c = compressText('开头关键背景句子。' + '中间过程补充。'.repeat(80) + '最终核心结论已完成。', 120)
  assert.ok(c.length <= 120)
  assert.ok(c.includes('开头关键'))
  assert.ok(c.includes('最终核心结论已完成'))

  // Section-aware Markdown folding preserves frontmatter, all headings, and newest bottom notes
  const md = [
    '---',
    'type: daily',
    'created: 2026-11-28',
    '---',
    '## 今日重点',
    '- 完成压缩改造',
    '## 记录',
    ...Array.from({ length: 80 }, (_, k) => `- 历史记录第 ${k} 条：一些较长的过程描述文本内容。`),
    '- 22:55 最新手记：绝对不能被截断丢失的结尾结论！',
    '## 收尾与明日',
    '- 明天回归验证',
  ].join('\n')
  const folded = compressMarkdownDoc(md, 1_400)
  assert.equal(folded.folded, true)
  assert.ok(folded.text.includes('type: daily'))
  assert.ok(folded.text.includes('## 今日重点'))
  assert.ok(folded.text.includes('## 记录'))
  assert.ok(folded.text.includes('## 收尾与明日'))
  assert.ok(folded.text.includes('22:55 最新手记：绝对不能被截断丢失的结尾结论'))
  assert.ok(folded.text.includes('本节中间已折叠'))
})
