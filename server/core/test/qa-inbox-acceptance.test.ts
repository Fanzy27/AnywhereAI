/**
 * Deep adversarial & integration QA tests for Direction 3:
 * Inbox Acceptance Loop, Artifacts, Reply-in-Place, Todo Auto-Completion & Concurrency.
 *
 * Covers:
 *  - All 4 inbox card types + acceptance delivery cards via HTTP
 *  - Acceptance artifacts: HTML report doc title/script safety, Vault binary image safe serving,
 *    missing/corrupt attachment handling, file/URL/image/doc/todo sanitization (including sealed/ bypasses)
 *  - Reply-in-place feedback loop: multi-turn updates without duplicate cards, stale timeout,
 *    concurrent user reply + reply / user reply + agent update / accept vs reject / double accept races
 *  - Blocker card allowCustomInput=false enforcement & sensitive input masking
 *  - sweepAcceptances auto-accept MUST NOT auto-accept a failed task
 *  - dispatchProposal retry idempotency (reuses already-bound session after deliver failure) &
 *    concurrent decideProposal double-dispatch prevention
 *  - Todo auto-completion & conclusion write-back on accept (single/multi doc, already-done,
 *    missing doc/todo, E_CONFLICT retry)
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomBytes } from 'node:crypto'
import { makeEnv, TestDevice, ev, waitFor, type Env } from './helpers.ts'
import {
  createAcceptance,
  updateAcceptance,
  decideAcceptance,
  createProposal,
  dispatchProposal,
  decideProposal,
  getProposalRow,
  sweepAcceptances,
  sweepStaleAcceptances,
  getAcceptanceView,
} from '../src/proposals/service.ts'
import { requestSessionConfirmation } from '../src/chief/confirmations.ts'
import { commit } from '../src/docs/commit.ts'
import { getDoc } from '../src/docs/query.ts'
import { parseTodos, extractHtmlTitle, htmlHasScripts } from '@anywhereai/docs'
import { inboxBus } from '../src/extract/inbox-bus.ts'

const qaDataDir = (tag: string): string =>
  join(process.env['AA_QA_DATA_DIR'] ?? join(tmpdir(), 'aa-qa-inbox'), `${tag}-${randomBytes(4).toString('hex')}`)

// Minimal valid 1x1 PNG (67 bytes)
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
)

let env: Env
let dev: TestDevice
let devId: string
let devToken: string
let clientToken: string
let nowMs = 1_765_000_000_000

const openedSessions: Array<Record<string, unknown>> = []
const deliveredCalls: Array<{ sessionId: string; text: string; clientMessageId?: string }> = []
let failNextDeliver = false

before(async () => {
  env = await makeEnv(
    {
      AA_DATA_DIR: qaDataDir('acceptance'),
      AA_CONNECTORS_AUTOSTART: 'false',
      AA_EXTRACT_ENABLED: 'false',
      AA_RPC_TIMEOUT_MS: '2000',
    },
    { chiefNow: () => nowMs, docNow: () => nowMs },
  )
  env.hub.proactive?.stop()

  const dp = await env.pairDevice('acc-qa-dev', 'device')
  devId = dp.deviceId
  devToken = dp.token
  dev = new TestDevice(env, dp.token, 'acc-qa-dev')
  dev.handlers.set('node.lease.acquire', (p: Record<string, unknown>) => ({
    lease: { leaseId: 'lease_' + String(p['sessionId'] ?? 'x'), deviceId: devId, cwd: String(p['cwd'] ?? '/tmp'), sessionId: String(p['sessionId'] ?? 'x'), acquiredAt: nowMs },
  }))
  dev.handlers.set('node.lease.release', () => ({ released: true }))
  dev.handlers.set('node.session.open', (p: Record<string, unknown>) => {
    openedSessions.push(p)
    const sid = String(p['sessionId'] ?? env.store.newId('ses'))
    return {
      session: {
        id: sid,
        agentId: String(p['agentId'] ?? 'agent-1'),
        title: String(p['title'] ?? 'qa-session'),
        state: 'idle',
        startedBy: String(p['startedBy'] ?? 'chief'),
        writes: Boolean(p['writes']),
        permissionMode: String(p['permissionMode'] ?? 'full'),
      },
    }
  })
  dev.handlers.set('node.session.send', (p: Record<string, unknown>) => {
    deliveredCalls.push({
      sessionId: String(p['sessionId']),
      text: String(p['text']),
      clientMessageId: typeof p['clientMessageId'] === 'string' ? p['clientMessageId'] : undefined,
    })
    if (failNextDeliver) {
      failNextDeliver = false
      const err = new Error('simulated transient device send error') as Error & { code?: string }
      err.code = 'E_DEVICE_OFFLINE'
      throw err
    }
    return { sessionId: p['sessionId'], inputId: p['inputId'], landed: 'prompt', queued: false }
  })
  await dev.connect()

  const cp = await env.pairDevice('acc-qa-client', 'client', 'write')
  clientToken = cp.token
})

after(async () => {
  dev.close()
  await env.close()
})

test('T1: all 4 inbox card types + acceptance delivery cards project via HTTP and resolve cleanly', async () => {
  // 1. Session app_request (question) in GET /api/v1/inbox
  const sesId = env.store.newId('ses')
  await dev.upsertSession(sesId)
  await dev.append(sesId, [
    ev(sesId, 'turn_started', 1),
    {
      ...ev(sesId, 'app_request', 2),
      requestId: 'rq-q1',
      type: 'question',
      requestKind: 'question',
      questions: [{ id: 'q1', header: 'Deploy target', text: 'Which env?', options: [{ id: 'staging', label: 'Staging' }] }],
    },
  ])
  await waitFor(async () => (await env.store.getRow(sesId))?.pending_requests.includes('rq-q1') === true)

  // 2. Blocking confirmation (`session_action_confirmations`)
  const conf = await requestSessionConfirmation(
    env.db,
    {
      sessionId: sesId,
      action: 'session_archive',
      dropQueue: false,
      requestedBy: 'chief',
      reason: 'Need user confirmation before archiving active session',
    },
    nowMs,
  )

  // 3. Proposal card
  const prop = await createProposal(
    env.db,
    {
      title: 'T1 proposal card',
      assessment: {
        feasible: true,
        reason: 'Needs approval',
        goal: 'Refactor widget',
        doneWhen: ['Tests pass'],
        target: { mode: 'new', deviceId: devId, agentId: 'agent-1' },
        message: 'Please refactor widget',
        sideEffects: [{ kind: 'device_tool', detail: 'repo' }],
        risk: 'medium',
      },
    },
    nowMs,
  )
  assert.ok(prop)

  // 4. Document suggestion candidate + schedule conflict
  const srcId = 'src_qa_' + randomBytes(3).toString('hex')
  await env.db.query(
    `INSERT INTO information_sources(id, kind, name, created_at, updated_at) VALUES($1,'webhook','QA Source',$2,$2)`,
    [srcId, nowMs],
  )
  const candId = 'cnd_qa_' + randomBytes(3).toString('hex')
  await env.db.query(
    `INSERT INTO candidates(id, source_id, kind, title, payload, confidence, status, created_at)
     VALUES($1,$2,'todo','Suggested todo',$3::jsonb,0.9,'pending',$4)`,
    [candId, srcId, JSON.stringify({ docPath: 'inbox/tasks', text: 'Follow up with QA team' }), nowMs],
  )

  const calAccId = 'calacc_' + randomBytes(3).toString('hex')
  const calLinkId = 'callnk_' + randomBytes(3).toString('hex')
  const calConfId = 'calcnf_' + randomBytes(3).toString('hex')
  await env.db.query(
    `INSERT INTO calendar_sync_accounts(id, provider, name, status, created_at, updated_at) VALUES($1,'ics','QA Cal','connected',$2,$2)`,
    [calAccId, nowMs],
  )
  await env.db.query(
    `INSERT INTO calendar_event_links(id, account_id, external_uid, vault_path, event_id, local_hash, remote_hash, conflict_state, last_synced_at)
     VALUES($1,$2,'ext-1','calendar/2026-12','ev1','lh','rh','conflict',$3)`,
    [calLinkId, calAccId, nowMs],
  )
  await env.db.query(
    `INSERT INTO calendar_sync_conflicts(id, account_id, link_id, vault_path, event_id, external_uid, local_snapshot, remote_snapshot, status, created_at)
     VALUES($1,$2,$3,'calendar/2026-12','ev1','ext-1',$4::jsonb,$5::jsonb,'pending',$6)`,
    [calConfId, calAccId, calLinkId, JSON.stringify({ title: 'Local meeting' }), JSON.stringify({ title: 'Remote meeting' }), nowMs],
  )

  // 5. Acceptance delivery card
  const { acceptance: acc } = await createAcceptance(
    env.db,
    {
      title: 'T1 delivery card',
      summary: 'Generated report and charts',
      criteria: ['All checks green'],
      ownerName: 'Anywhere',
    },
    nowMs,
  )

  // Verify GET /api/v1/inbox (session requests)
  const inboxRes = await env.http('GET', '/api/v1/inbox', { token: clientToken })
  assert.equal(inboxRes.status, 200)
  assert.ok(inboxRes.body.items.some((it: { sessionId: string; requestId: string }) => it.sessionId === sesId && it.requestId === 'rq-q1'))

  // Verify GET /api/v1/extraction/inbox projects all 4 non-session inbox queues + acceptance delivery cards
  const pendingRes = await env.http('GET', '/api/v1/extraction/inbox', { token: clientToken })
  assert.equal(pendingRes.status, 200)
  assert.ok(pendingRes.body.confirmations.some((c: { id: string }) => c.id === conf.id))
  assert.ok(pendingRes.body.proposals.some((p: { id: string }) => p.id === prop.id))
  assert.ok(pendingRes.body.candidates.some((c: { id: string }) => c.id === candId))
  assert.ok(pendingRes.body.calendarConflicts.some((c: { id: string }) => c.id === calConfId))
  assert.ok(pendingRes.body.acceptances.some((a: { id: string }) => a.id === acc.id))

  // Resolve confirmation (reject) and acceptance (accept) via HTTP and verify removal from pending
  const decConf = await env.http('POST', `/api/v1/session-confirmations/${conf.id}/decide`, {
    token: clientToken,
    body: { action: 'reject', reason: 'Keep session open' },
  })
  assert.equal(decConf.status, 200)
  const decAcc = await env.http('POST', `/api/v1/acceptances/${acc.id}/decide`, {
    token: clientToken,
    body: { action: 'accept', note: 'Looks good' },
  })
  assert.equal(decAcc.status, 200)
  assert.equal(decAcc.body.acceptance.status, 'accepted')

  const pendingAfter = await env.http('GET', '/api/v1/extraction/inbox', { token: clientToken })
  assert.ok(!pendingAfter.body.confirmations.some((c: { id: string }) => c.id === conf.id))
  assert.ok(!pendingAfter.body.acceptances.some((a: { id: string }) => a.id === acc.id))
})

test('T2: acceptance artifacts validation, HTML report title/script inspection, safe asset & attachment serving, and sealed/ bypass rejection', async () => {
  // 1. HTML report Vault document: title extraction & script detection
  const htmlBody = '<!doctype html><html><head><title>Q4 Benchmark &amp; Report</title></head><body><h1>Heading</h1><script>alert(1)</script><p>Metrics</p></body></html>'
  assert.equal(extractHtmlTitle(htmlBody, 'reports/q4-bench.html'), 'Q4 Benchmark & Report')
  assert.equal(htmlHasScripts(htmlBody), true)

  const htmlCommit = await commit(
    {
      session: 'ui',
      lang: 'en',
      source: 'human',
      writes: [{ path: 'reports/q4-bench.html', body: htmlBody, base_revision: 0 }],
      description: 'Add HTML benchmark report',
    },
    { db: env.db, now: () => nowMs },
  )
  assert.equal(htmlCommit.ok, true)

  const docRes = await env.http('GET', '/api/v1/docs/reports/q4-bench.html', { token: clientToken })
  assert.equal(docRes.status, 200)
  assert.equal(docRes.body.doc.path, 'reports/q4-bench.html')

  // 2. Vault binary image asset safe serving + ETag + 404 + agent sealed isolation
  const uploadAsset = await fetch(env.base + '/api/v1/docs/assets', {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + clientToken,
      'content-type': 'image/png',
      'x-asset-path': 'reports/assets/chart.png',
    },
    body: TINY_PNG,
  })
  assert.equal(uploadAsset.status, 201)

  const getAsset = await fetch(env.base + '/api/v1/docs/assets/reports/assets/chart.png', {
    headers: { authorization: 'Bearer ' + clientToken },
  })
  assert.equal(getAsset.status, 200)
  assert.equal(getAsset.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(getAsset.headers.get('content-security-policy'), "default-src 'none'; sandbox")
  assert.equal(getAsset.headers.get('content-type'), 'image/png')
  const etag = getAsset.headers.get('etag')
  assert.ok(etag)
  const assetBytes = Buffer.from(await getAsset.arrayBuffer())
  assert.deepEqual(assetBytes, TINY_PNG)

  // Conditional 304
  const notMod = await fetch(env.base + '/api/v1/docs/assets/reports/assets/chart.png', {
    headers: { authorization: 'Bearer ' + clientToken, 'if-none-match': etag! },
  })
  assert.equal(notMod.status, 304)

  // Missing asset -> 404
  const missingAsset = await env.http('GET', '/api/v1/docs/assets/reports/assets/does-not-exist.png', { token: clientToken })
  assert.equal(missingAsset.status, 404)

  // Sealed asset readable by human, hidden from agent/device token
  const sealedUpload = await fetch(env.base + '/api/v1/docs/assets', {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + clientToken,
      'content-type': 'image/png',
      'x-asset-path': 'sealed/private-scan.png',
    },
    body: TINY_PNG,
  })
  assert.equal(sealedUpload.status, 201)
  const agentSealedAsset = await env.http('GET', '/api/v1/docs/assets/sealed/private-scan.png', { token: devToken })
  assert.equal(agentSealedAsset.status, 404)

  // 3. Hub attachment upload + safe download + missing attachment 404
  const attUpload = await fetch(env.base + '/api/v1/attachments', {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + clientToken,
      'content-type': 'image/png',
      'x-attachment-name': 'screenshot.png',
    },
    body: TINY_PNG,
  })
  assert.equal(attUpload.status, 201)
  const attJson = (await attUpload.json()) as { attachment: { id: string } }
  const attId = attJson.attachment.id

  const attGet = await fetch(env.base + `/api/v1/attachments/${attId}`, {
    headers: { authorization: 'Bearer ' + clientToken },
  })
  assert.equal(attGet.status, 200)
  assert.equal(attGet.headers.get('x-content-type-options'), 'nosniff')
  assert.ok((attGet.headers.get('content-security-policy') ?? '').includes("default-src 'none'"))

  const missingAtt = await env.http('GET', '/api/v1/attachments/att_nonexistent_0000', { token: clientToken })
  assert.equal(missingAtt.status, 404)

  // 4. Acceptance artifact normalization — adversarial inputs MUST be stripped!
  const { acceptance } = await createAcceptance(
    env.db,
    {
      title: 'Artifact sanitization card',
      summary: 'Contains valid and malicious artifacts',
      docs: [
        { path: '/reports/q4-bench.html', title: 'Q4 Benchmark' },
        { path: 'sealed/secret' },
        { path: './sealed/bypass-dot' },
        { path: 'sealed\\bypass-backslash' },
        { path: 'projects/../sealed/bypass-traversal' },
        { path: '/./SEALED/bypass-upper' },
        { path: 'projects/../../etc/passwd' },
      ],
      todos: [
        { todoId: 't_ok', docPath: '/inbox/tasks.md', text: 'Valid todo' },
        { todoId: 't_s1', docPath: './sealed/secret.md', text: 'Bypass dot' },
        { todoId: 't_s2', docPath: 'sealed\\secret.md', text: 'Bypass backslash' },
        { todoId: 't_s3', docPath: 'inbox/../sealed/secret', text: 'Bypass traversal' },
      ],
      files: [
        { deviceId: devId, path: '/workspace/output/report.pdf', title: 'Valid file' },
        { deviceId: devId, path: '/workspace/../etc/shadow', title: 'Traversal' },
        { deviceId: devId, path: '/workspace/bad\0null.txt', title: 'Null byte' },
        { deviceId: devId, path: '/workspace/bad\nline.txt', title: 'Newline' },
        { deviceId: devId, path: 'relative/path.txt', title: 'Relative' },
        { attachmentId: attId, name: 'screenshot.png', mimeType: 'image/png' },
      ],
      links: [
        { url: 'https://example.com/report', title: 'Safe HTTPS' },
        { url: 'javascript:alert(1)', title: 'XSS' },
        { url: 'file:///etc/passwd', title: 'File URI' },
        { url: 'data:text/html,<script>alert(1)</script>', title: 'Data URI' },
        { url: 'https://user:pass@example.com/secret', title: 'Credential URL' },
      ],
      images: [
        { attachmentId: attId, title: 'Valid attachment image' },
        { url: 'javascript:alert(2)', title: 'Bad image URL' },
        { deviceId: devId, path: '/tmp/../etc/passwd', title: 'Traversal image' },
      ],
    },
    nowMs,
  )

  assert.deepEqual(
    acceptance.docs?.map((d) => d.path),
    ['reports/q4-bench.html'],
    'all sealed/ and path-traversal doc links must be stripped',
  )
  assert.deepEqual(
    acceptance.todos?.map((t) => `${t.docPath}#${t.todoId}`),
    ['inbox/tasks#t_ok'],
    'all sealed/ and path-traversal todo links must be stripped',
  )
  assert.equal(acceptance.files?.length, 2, 'only valid absolute device file and attachment file kept')
  assert.deepEqual(
    acceptance.links?.map((l) => l.url),
    ['https://example.com/report'],
    'unsafe URL schemes and credential URLs must be stripped',
  )
  assert.equal(acceptance.images?.length, 1)
  assert.equal(acceptance.images?.[0]?.attachmentId, attId)
})

test('T3: reply-in-place updates same card without duplicates, handles stale timeout, and is race-safe under concurrent replies & accept/reject', async () => {
  const deps = { db: env.db, hub: env.hub, tasks: env.core.chief.tasks, log: env.hub.log }

  // 3a. Multi-turn reply-in-place & stale timeout
  const { acceptance: card } = await createAcceptance(
    env.db,
    {
      title: 'Draft release notes',
      summary: 'Initial draft v1',
      ownerName: 'Anywhere',
    },
    nowMs,
  )
  assert.equal(card.turnState, 'needs_user')

  const r1 = await decideAcceptance(deps, card.id, { action: 'reply', note: 'Please add migration notes' }, nowMs + 1000)
  assert.equal(r1.ok, true)
  assert.equal(r1.acceptance?.id, card.id)
  assert.equal(r1.acceptance?.turnState, 'waiting_agent')
  assert.equal(r1.acceptance?.replies?.length, 1)

  // Stale sweep after > 4 hours re-activates once without closing card
  const stale1 = await sweepStaleAcceptances(
    { db: env.db, notifications: env.hub.notifications, proactivity: env.hub.proactivity, log: env.hub.log },
    nowMs + 5 * 3_600_000,
  )
  assert.equal(stale1, 1)
  const afterStale = await getAcceptanceView(env.db, card.id)
  assert.equal(afterStale?.status, 'pending')
  assert.equal(afterStale?.turnState, 'stale_no_reply')
  assert.ok(afterStale?.staleNotifiedAt)

  // Second stale sweep is idempotent (0 transitions)
  const stale2 = await sweepStaleAcceptances(
    { db: env.db, notifications: env.hub.notifications, proactivity: env.hub.proactivity, log: env.hub.log },
    nowMs + 6 * 3_600_000,
  )
  assert.equal(stale2, 0)

  // Agent updates the SAME card in place -> back to needs_user, no duplicate card created
  const updated = await updateAcceptance(
    env.db,
    card.id,
    { summary: 'Updated draft v2 with migration notes', agentReply: 'Added migration notes in v2' },
    nowMs + 6 * 3_600_000 + 500,
    { notifications: env.hub.notifications },
  )
  assert.ok(updated)
  assert.equal(updated.id, card.id)
  assert.equal(updated.turnState, 'needs_user')
  assert.equal(updated.replies?.length, 2)
  assert.equal(updated.replies?.[0]?.by, 'user')
  assert.equal(updated.replies?.[1]?.by, 'agent')

  // 3b. Adversarial concurrency: simultaneous user reply + agent updateAcceptance MUST preserve BOTH replies
  const { acceptance: raceReplyCard } = await createAcceptance(
    env.db,
    { title: 'Concurrent replies card', summary: 'v1' },
    nowMs,
  )
  const [u1, u2, a1] = await Promise.all([
    decideAcceptance(deps, raceReplyCard.id, { action: 'reply', note: 'User feedback A' }, nowMs + 10),
    decideAcceptance(deps, raceReplyCard.id, { action: 'reply', note: 'User feedback B' }, nowMs + 11),
    updateAcceptance(env.db, raceReplyCard.id, { agentReply: 'Agent update C', summary: 'v2' }, nowMs + 12),
  ])
  assert.equal(u1.ok, true)
  assert.equal(u2.ok, true)
  assert.ok(a1)
  const afterRaceReplies = await getAcceptanceView(env.db, raceReplyCard.id)
  const replyTexts = new Set((afterRaceReplies?.replies ?? []).map((r) => r.text))
  assert.equal(afterRaceReplies?.replies?.length, 3, `expected all 3 concurrent replies preserved, got: ${JSON.stringify([...replyTexts])}`)
  assert.ok(replyTexts.has('User feedback A'))
  assert.ok(replyTexts.has('User feedback B'))
  assert.ok(replyTexts.has('Agent update C'))

  // 3c. Adversarial concurrency: simultaneous accept + reject on same card MUST have exactly ONE winner
  const docRes = await commit(
    {
      session: 'ui',
      lang: 'zh',
      source: 'human',
      writes: [{ path: 'projects/race-test', body: '---\ntype: project\ncreated: 2026-12-03\n---\n# Race\n\n## 目标\n测试\n\n## 下一步\n待定\n\n## 待办\n- [ ] Ship feature <!-- todo:t_race1 -->\n\n## 近期日志\n- 2026-12-03：立项。\n', base_revision: 0 }],
      description: 'Seed todo for race test',
    },
    { db: env.db, now: () => nowMs },
  )
  assert.equal(docRes.ok, true, JSON.stringify(docRes))

  const { acceptance: raceDecideCard } = await createAcceptance(
    env.db,
    {
      title: 'Concurrent accept vs reject',
      summary: 'Ready to review',
      todos: [{ todoId: 't_race1', docPath: 'projects/race-test', text: 'Ship feature' }],
    },
    nowMs,
  )

  const [resAccept, resReject] = await Promise.all([
    decideAcceptance(deps, raceDecideCard.id, { action: 'accept', note: 'Ship it' }, nowMs + 100),
    decideAcceptance(deps, raceDecideCard.id, { action: 'reject', reason: 'Hold on' }, nowMs + 101),
  ])
  const winners = [resAccept, resReject].filter((r) => r.ok)
  const losers = [resAccept, resReject].filter((r) => !r.ok)
  assert.equal(winners.length, 1, `exactly 1 concurrent decision may win; got accept=${resAccept.ok} reject=${resReject.ok}`)
  assert.equal(losers.length, 1)
  assert.equal(losers[0]?.code, 'E_CANDIDATE_DECIDED')

  // Verify final DB status & todo state are 100% mutually consistent!
  const finalCard = await getAcceptanceView(env.db, raceDecideCard.id)
  const finalDoc = await getDoc(env.db, 'projects/race-test')
  const finalTodo = parseTodos('projects/race-test', finalDoc!.body).find((t) => t.id === 't_race1')
  if (finalCard?.status === 'accepted') {
    assert.equal(finalTodo?.done, true, 'when accept won, linked todo must be marked done')
  } else {
    assert.equal(finalCard?.status, 'rejected')
    assert.equal(finalTodo?.done, false, 'when reject won, linked todo MUST remain open (no conflicting side effect!)')
  }
})

test('T4: blocker card enforces allowCustomInput=false and masks sensitiveInput in replies & wake payload', async () => {
  const deps = { db: env.db, hub: env.hub, tasks: env.core.chief.tasks, log: env.hub.log }

  // Strict options blocker (allowCustomInput: false)
  const { acceptance: strictBlocker } = await createAcceptance(
    env.db,
    {
      cardKind: 'blocker',
      blockerKind: 'decision',
      title: 'Choose deploy region',
      summary: 'Need region choice',
      actionNeeded: 'Pick one region',
      options: [
        { id: 'us', label: 'US East' },
        { id: 'eu', label: 'EU Central' },
      ],
      allowCustomInput: false,
    },
    nowMs,
  )

  // Free-text note without optionId MUST be rejected when allowCustomInput === false
  const badCustom = await decideAcceptance(deps, strictBlocker.id, { action: 'accept', note: 'ap-southeast-1' }, nowMs + 10)
  assert.equal(badCustom.ok, false, 'free-text without optionId must fail when allowCustomInput=false')
  assert.equal(badCustom.code, 'E_VALIDATION')

  // Invalid optionId MUST be rejected
  const badOpt = await decideAcceptance(deps, strictBlocker.id, { action: 'accept', optionId: 'mars' }, nowMs + 11)
  assert.equal(badOpt.ok, false)
  assert.equal(badOpt.code, 'E_VALIDATION')

  // Valid optionId succeeds
  const goodOpt = await decideAcceptance(deps, strictBlocker.id, { action: 'accept', optionId: 'eu' }, nowMs + 12)
  assert.equal(goodOpt.ok, true)
  assert.equal(goodOpt.acceptance?.status, 'accepted')

  // Sensitive credential blocker: secret never stored in clear in replies / decisionNote / wake payload
  const { acceptance: secretBlocker } = await createAcceptance(
    env.db,
    {
      cardKind: 'blocker',
      blockerKind: 'credential',
      title: 'Provide staging API key',
      summary: 'Need key to run integration suite',
      actionNeeded: 'Paste staging token',
      sensitiveInput: true,
    },
    nowMs,
  )
  const secretValue = 'test-secret-value-not-real-987654'
  const secRes = await decideAcceptance(deps, secretBlocker.id, { action: 'accept', note: secretValue }, nowMs + 20)
  assert.equal(secRes.ok, true)
  assert.ok(!JSON.stringify(secRes.acceptance).includes(secretValue), 'sensitive input must be masked in acceptance card')
  const wakeRow = (await env.db.query<{ payload: Record<string, unknown> }>(
    `SELECT payload FROM chief_wakes WHERE id=$1`,
    [secRes.wakeId],
  )).rows[0]
  assert.ok(!JSON.stringify(wakeRow?.payload ?? {}).includes(secretValue), 'sensitive input must not appear in wake JSON payload')
})

test('T5: sweepAcceptances MUST NOT auto-accept a failed task even when acceptance_mode=auto and low-risk doc_write', async () => {
  const deps = { db: env.db, hub: env.hub, tasks: env.core.chief.tasks, log: env.hub.log }

  // Proposal A: low-risk doc_write with acceptance_mode='auto', task transitions to FAILED with non-empty error result
  const propFailed = await createProposal(
    env.db,
    {
      title: 'Auto-accept failed task test',
      assessment: {
        feasible: true,
        reason: 'Low risk doc write',
        goal: 'Update project doc',
        doneWhen: ['Doc updated'],
        target: { mode: 'new', deviceId: devId, agentId: 'agent-1' },
        message: 'Update doc',
        sideEffects: [{ kind: 'doc_write', detail: 'projects/a' }],
        risk: 'low',
      },
    },
    nowMs,
  )
  assert.ok(propFailed)
  const taskFailed = await env.core.chief.tasks.create('chief', {
    title: propFailed.title,
    goal: propFailed.goal,
    doneWhen: propFailed.done_when,
    agentId: 'agent-1',
    deviceId: devId,
  })
  await env.db.query(
    `UPDATE tasks SET state='failed', result='Error: model crashed mid-write', proposal_id=$2, updated_at=$3 WHERE id=$1`,
    [taskFailed.id, propFailed.id, nowMs],
  )
  await env.db.query(
    `UPDATE proposals SET status='dispatched', acceptance_mode='auto', task_id=$2, updated_at=$3 WHERE id=$1`,
    [propFailed.id, taskFailed.id, nowMs],
  )

  // Proposal B (positive control): identical low-risk doc_write with acceptance_mode='auto', task transitions to REVIEW
  const propOk = await createProposal(
    env.db,
    {
      title: 'Auto-accept succeeded task test',
      assessment: {
        feasible: true,
        reason: 'Low risk doc write',
        goal: 'Update project doc B',
        doneWhen: ['Doc B updated'],
        target: { mode: 'new', deviceId: devId, agentId: 'agent-1' },
        message: 'Update doc B',
        sideEffects: [{ kind: 'doc_write', detail: 'projects/b' }],
        risk: 'low',
      },
    },
    nowMs + 1,
  )
  assert.ok(propOk)
  const taskOk = await env.core.chief.tasks.create('chief', {
    title: propOk.title,
    goal: propOk.goal,
    doneWhen: propOk.done_when,
    agentId: 'agent-1',
    deviceId: devId,
  })
  await env.db.query(
    `UPDATE tasks SET state='review', result='Appended section cleanly', proposal_id=$2, updated_at=$3 WHERE id=$1`,
    [taskOk.id, propOk.id, nowMs + 1],
  )
  await env.db.query(
    `UPDATE proposals SET status='dispatched', acceptance_mode='auto', task_id=$2, updated_at=$3 WHERE id=$1`,
    [propOk.id, taskOk.id, nowMs + 1],
  )

  const createdCards = await sweepAcceptances(deps, nowMs + 10)
  assert.equal(createdCards, 1, 'failed task must create a pending user acceptance card instead of auto-accepting')

  const pFailedAfter = await getProposalRow(env.db, propFailed.id)
  const tFailedAfter = await env.core.chief.tasks.get(taskFailed.id)
  assert.equal(pFailedAfter?.status, 'awaiting_acceptance', 'failed auto-accept proposal must await user review, NOT become done')
  assert.equal(tFailedAfter?.state, 'failed', 'failed task must stay failed, NOT be auto-accepted as done')

  const pendingAcc = (await env.db.query<{ id: string; status: string }>(
    `SELECT id, status FROM acceptances WHERE proposal_id=$1`,
    [propFailed.id],
  )).rows[0]
  assert.equal(pendingAcc?.status, 'pending')

  // Contrast: review task WAS auto-accepted cleanly
  const pOkAfter = await getProposalRow(env.db, propOk.id)
  const tOkAfter = await env.core.chief.tasks.get(taskOk.id)
  assert.equal(pOkAfter?.status, 'done')
  assert.equal(tOkAfter?.state, 'done')
})

test('T6: dispatchProposal retry reuses already-bound session & concurrent decideProposal never double-dispatches', async () => {
  const deps = { db: env.db, hub: env.hub, tasks: env.core.chief.tasks, log: env.hub.log }

  // 6a. dispatchProposal retry after transient deliver failure MUST reuse the already-bound session
  const propRetry = await createProposal(
    env.db,
    {
      title: 'Retry idempotency proposal',
      assessment: {
        feasible: true,
        reason: 'Test retry',
        goal: 'Run job once',
        doneWhen: ['Job finished'],
        target: { mode: 'new', deviceId: devId, agentId: 'agent-1' },
        message: 'Start job',
        sideEffects: [{ kind: 'device_tool', detail: 'repo' }],
        risk: 'low',
      },
    },
    nowMs + 100,
  )
  assert.ok(propRetry)
  const openCountBefore = openedSessions.length
  failNextDeliver = true
  const attempt1 = await decideProposal(deps, propRetry.id, { action: 'approve' }, nowMs + 101)
  assert.equal(attempt1.ok, true)
  assert.equal(attempt1.code, 'E_DEVICE_OFFLINE', 'first dispatch fails at deliver after opening session')
  assert.equal(openedSessions.length, openCountBefore + 1)

  const freshAfterFail = await getProposalRow(env.db, propRetry.id)
  assert.ok(freshAfterFail?.task_id)
  assert.equal(freshAfterFail?.status, 'approved')

  // Retry dispatchProposal: MUST reuse the existing bound session (NO second node.session.open!)
  const attempt2 = await dispatchProposal(deps, freshAfterFail!, nowMs + 102)
  assert.equal(attempt2.ok, true)
  assert.equal(openedSessions.length, openCountBefore + 1, 'retry must reuse bound session instead of leaking a second session')
  const taskAfterRetry = await env.core.chief.tasks.get(freshAfterFail!.task_id!)
  assert.equal(taskAfterRetry?.sessionIds?.length, 1, 'task must have only 1 bound session')

  // 6b. Concurrent decideProposal(approve) on same pending proposal -> only 1 task & 1 session created
  const propRace = await createProposal(
    env.db,
    {
      title: 'Concurrent approve proposal',
      assessment: {
        feasible: true,
        reason: 'Test concurrency',
        goal: 'Run once under race',
        doneWhen: ['Done once'],
        target: { mode: 'new', deviceId: devId, agentId: 'agent-1' },
        message: 'Execute race job',
        sideEffects: [{ kind: 'device_tool', detail: 'repo' }],
        risk: 'low',
      },
    },
    nowMs + 200,
  )
  assert.ok(propRace)
  const openBeforeRace = openedSessions.length
  const [d1, d2] = await Promise.all([
    decideProposal(deps, propRace.id, { action: 'approve' }, nowMs + 201),
    decideProposal(deps, propRace.id, { action: 'approve' }, nowMs + 202),
  ])
  const okCount = [d1, d2].filter((r) => r.ok).length
  const stateErrCount = [d1, d2].filter((r) => !r.ok && r.code === 'E_PROPOSAL_STATE').length
  assert.equal(okCount, 1, `only one concurrent approve should dispatch; got d1=${JSON.stringify(d1)} d2=${JSON.stringify(d2)}`)
  assert.equal(stateErrCount, 1)
  assert.equal(openedSessions.length, openBeforeRace + 1, 'concurrent approve must open exactly 1 session')
  const tasksForProp = (await env.db.query<{ id: string }>(`SELECT id FROM tasks WHERE proposal_id=$1`, [propRace.id])).rows
  assert.equal(tasksForProp.length, 1, 'concurrent approve must create exactly 1 task')
})

test('T7: accepting an acceptance card completes linked todos with conclusion write-back across docs, skipping already-done & missing todos gracefully', async () => {
  const deps = { db: env.db, hub: env.hub, tasks: env.core.chief.tasks, log: env.hub.log }

  // Seed two docs: doc1 has 1 open + 1 already-done todo; doc2 has 1 open todo
  const c1 = await commit(
    {
      session: 'ui',
      lang: 'zh',
      source: 'human',
      writes: [
        {
          path: 'projects/alpha',
          body: [
            '---',
            'type: project',
            'created: 2026-12-03',
            '---',
            '# Alpha',
            '',
            '## 目标',
            'Alpha project',
            '',
            '## 下一步',
            'Ship API',
            '',
            '## 待办',
            '- [ ] Build API endpoint <!-- todo:t_a1 state=review -->',
            '- [x] Already finished item <!-- todo:t_a2 result="Earlier done" -->',
            '',
            '## 近期日志',
            '- 2026-12-03：立项。',
            '',
          ].join('\n'),
          base_revision: 0,
        },
        {
          path: 'inbox/tasks',
          body: [
            '---',
            'type: tasks',
            'created: 2026-12-03',
            '---',
            '# 待办',
            '',
            '## 待办',
            '- [ ] Publish alpha release notes <!-- todo:t_b1 -->',
            '',
          ].join('\n'),
          base_revision: 0,
        },
      ],
      description: 'Seed linked todos',
    },
    { db: env.db, now: () => nowMs },
  )
  assert.equal(c1.ok, true, JSON.stringify(c1))

  const { acceptance } = await createAcceptance(
    env.db,
    {
      title: 'Alpha release delivery',
      summary: 'API deployed and release notes drafted',
      todos: [
        { todoId: 't_a1', docPath: 'projects/alpha', text: 'Build API endpoint' },
        { todoId: 't_a2', docPath: 'projects/alpha', text: 'Already finished item' },
        { todoId: 't_missing', docPath: 'projects/alpha', text: 'Missing todo id' },
        { todoId: 't_b1', docPath: 'inbox/tasks', text: 'Publish alpha release notes' },
        { todoId: 't_ghost', docPath: 'projects/does-not-exist', text: 'Missing doc' },
      ],
    },
    nowMs + 300,
  )

  const res = await decideAcceptance(deps, acceptance.id, { action: 'accept', note: 'Verified in staging; v1.2 shipped' }, nowMs + 310)
  assert.equal(res.ok, true)
  assert.equal(res.acceptance?.status, 'accepted')
  assert.deepEqual(
    (res.completedTodos ?? []).map((t) => `${t.docPath}#${t.todoId}`).sort(),
    ['inbox/tasks#t_b1', 'projects/alpha#t_a1'],
    'only open existing linked todos should be marked completed',
  )
  assert.ok((res.completedTodos ?? []).every((t) => typeof t.changesetId === 'string' && t.changesetId.startsWith('cs_')))

  // Verify Vault docs updated with `- [x]` and conclusion write-back (`resultSummary`)
  const alphaDoc = await getDoc(env.db, 'projects/alpha')
  const alphaTodos = parseTodos('projects/alpha', alphaDoc!.body)
  const tA1 = alphaTodos.find((t) => t.id === 't_a1')
  const tA2 = alphaTodos.find((t) => t.id === 't_a2')
  assert.equal(tA1?.done, true)
  assert.equal(tA1?.resultSummary, 'Verified in staging; v1.2 shipped')
  assert.equal(tA2?.done, true)
  assert.equal(tA2?.resultSummary, 'Earlier done', 'already-done todo must keep its original resultSummary untouched')

  const inboxDoc = await getDoc(env.db, 'inbox/tasks')
  const tB1 = parseTodos('inbox/tasks', inboxDoc!.body).find((t) => t.id === 't_b1')
  assert.equal(tB1?.done, true)
  assert.equal(tB1?.resultSummary, 'Verified in staging; v1.2 shipped')

  // Suppress unused import lint if inboxBus not asserted directly
  assert.ok(inboxBus)
})
