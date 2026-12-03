import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as zlib from 'node:zlib'
import {
  DiscoveryBaselineStore,
  findCodexRolloutFile,
  importAntigravityTranscript,
  importClaudeTranscript,
  importCodexRollout,
  importGeminiTranscript,
  importOpenCodeStoreTranscript,
  importSimpleRoleJsonlTranscript,
  listCodexStoreSessions,
  mirrorCodexThread,
  sanitizeImportedBatch,
  scanClaudeSessions,
  scanCodexSessions,
  scanNativeAcpStores,
  updateCodexStoreTitle,
  writeClaudeCustomTitle,
} from '../src/discovery/index.ts'
import { resolveAntigravityAppDataDir, getAcpAgentSpec } from '../src/adapters/acp-dialects.ts'
import { createAcpAdapter } from '../src/adapters/acp.ts'
import type { AgentAdapter, AdapterSession } from '../src/adapters/types.ts'
import { DeviceNode, isRelevantLocalStoreWatchFile } from '../src/node.ts'
import { createDeviceManager } from '../src/manager.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { LIMITS, parseResult, SessionEventDraftSchema, SessionImportHistoryResultSchema, utf8ByteLength } from '@anywhereai/protocol'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'

async function initFakeCodexStateDb(codexHome: string) {
  const { DatabaseSync } = (await import('node:sqlite')) as {
    DatabaseSync: new (path: string) => { exec(sql: string): void; prepare(sql: string): { all(...a: unknown[]): Record<string, unknown>[]; get(...a: unknown[]): Record<string, unknown> | undefined; run(...a: unknown[]): unknown }; close(): void }
  }
  const dbPath = join(codexHome, 'state_5.sqlite')
  const db = new DatabaseSync(dbPath)
  db.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      rollout_path TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      source TEXT NOT NULL,
      model_provider TEXT NOT NULL,
      cwd TEXT NOT NULL,
      title TEXT NOT NULL,
      sandbox_policy TEXT NOT NULL,
      approval_mode TEXT NOT NULL,
      tokens_used INTEGER NOT NULL DEFAULT 0,
      has_user_event INTEGER NOT NULL DEFAULT 0,
      archived INTEGER NOT NULL DEFAULT 0,
      cli_version TEXT NOT NULL DEFAULT '0.167.0',
      first_user_message TEXT NOT NULL DEFAULT '',
      model TEXT,
      created_at_ms INTEGER,
      updated_at_ms INTEGER,
      thread_source TEXT,
      preview TEXT,
      recency_at INTEGER,
      recency_at_ms INTEGER,
      name TEXT,
      originator TEXT
    );
  `)
  return { db, dbPath }
}

test('importClaudeTranscript converts full conversation, skips noise, supports incremental catch-up, and writeClaudeCustomTitle appends cleanly', () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-claude-interop-'))
  try {
    const projDir = join(root, 'projects', '-tmp-demo')
    mkdirSync(projDir, { recursive: true })
    const engineRef = '11111111-2222-3333-4444-555555555555'
    const file = join(projDir, `${engineRef}.jsonl`)
    const lines = [
      JSON.stringify({ type: 'user', sessionId: engineRef, cwd: '/tmp/demo', timestamp: '2026-11-28T10:00:00Z', message: { role: 'user', content: '<system-reminder>ignore me</system-reminder>' } }),
      JSON.stringify({ type: 'user', sessionId: engineRef, cwd: '/tmp/demo', timestamp: '2026-11-28T10:00:01Z', message: { role: 'user', content: 'Fix the login bug' } }),
      JSON.stringify({
        type: 'assistant', sessionId: engineRef, cwd: '/tmp/demo', timestamp: '2026-11-28T10:00:02Z',
        message: {
          role: 'assistant', model: 'claude-sonnet-4-5',
          content: [
            { type: 'thinking', thinking: 'Checking auth.ts' },
            { type: 'tool_use', id: 'tu_1', name: 'Read', input: { file_path: '/tmp/demo/auth.ts' } },
          ],
        },
      }),
      JSON.stringify({
        type: 'user', sessionId: engineRef, cwd: '/tmp/demo', timestamp: '2026-11-28T10:00:03Z',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'export const auth = true' }] },
      }),
      JSON.stringify({
        type: 'assistant', sessionId: engineRef, cwd: '/tmp/demo', timestamp: '2026-11-28T10:00:04Z',
        message: { role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'Done, login bug is fixed.' }] },
      }),
    ]
    writeFileSync(file, lines.join('\n') + '\n', 'utf8')

    const first = importClaudeTranscript(file, { sessionId: 'ses_c1', engineRef })
    assert.equal(first.cwd, '/tmp/demo')
    assert.equal(first.model, 'claude-sonnet-4-5')
    assert.equal(first.title, 'Fix the login bug')
    assert.equal(first.hasMore, false)
    assert.ok(first.events.some((e) => e.kind === 'user_message' && e.input === 'Fix the login bug'))
    assert.ok(!first.events.some((e) => e.kind === 'user_message' && e.input.includes('system-reminder')))
    assert.ok(first.events.some((e) => e.kind === 'reasoning'))
    assert.ok(first.events.some((e) => e.kind === 'tool_call_started' && e.callId === 'tu_1'))
    assert.ok(first.events.some((e) => e.kind === 'tool_call_ended' && e.callId === 'tu_1'))
    assert.ok(first.events.some((e) => e.kind === 'text_delta' && e.text === 'Done, login bug is fixed.'))
    assert.equal(first.events[0]!.source?.streamId, `import:${engineRef}`)

    // Append custom title (simulating AnywhereAI rename -> Claude Desktop visibility)
    assert.equal(writeClaudeCustomTitle(root, engineRef, 'Auth Login Fix'), true)

    // Append a new external turn (simulating user continuing in Claude Desktop)
    const extra = [
      JSON.stringify({ type: 'user', sessionId: engineRef, cwd: '/tmp/demo', timestamp: '2026-11-28T10:05:00Z', message: { role: 'user', content: 'Add unit tests too' } }),
      JSON.stringify({ type: 'assistant', sessionId: engineRef, cwd: '/tmp/demo', timestamp: '2026-11-28T10:05:02Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Added tests.' }] } }),
    ]
    writeFileSync(file, readFileSync(file, 'utf8') + extra.join('\n') + '\n', 'utf8')

    // Incremental catch-up only emits new events after `first.nextSourceSeq`
    const delta = importClaudeTranscript(file, { sessionId: 'ses_c1', engineRef, afterSourceSeq: first.nextSourceSeq })
    assert.equal(delta.title, 'Auth Login Fix')
    assert.ok(delta.events.some((e) => e.kind === 'user_message' && e.input === 'Add unit tests too'))
    assert.ok(delta.events.some((e) => e.kind === 'text_delta' && e.text === 'Added tests.'))
    assert.ok(!delta.events.some((e) => e.kind === 'user_message' && e.input === 'Fix the login bug'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('importCodexRollout parses v2 envelope rollouts with tools and deduplicates user/agent messages', () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-codex-import-'))
  try {
    const file = join(root, 'rollout-2026-11-28-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl')
    const engineRef = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    const lines = [
      JSON.stringify({ type: 'session_meta', timestamp: '2026-11-28T11:00:00Z', payload: { id: engineRef, cwd: '/repo/app', model: 'gpt-5.2' } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-11-28T11:00:01Z', payload: { type: 'user_message', message: 'Check git status' } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-11-28T11:00:01Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Check git status' }] } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-11-28T11:00:02Z', payload: { type: 'function_call', call_id: 'fc_1', name: 'exec_command', arguments: JSON.stringify({ cmd: 'git status' }) } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-11-28T11:00:03Z', payload: { type: 'function_call_output', call_id: 'fc_1', output: 'nothing to commit' } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-11-28T11:00:04Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Working tree is clean.' }] } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-11-28T11:00:04Z', payload: { type: 'agent_message', message: 'Working tree is clean.' } }),
    ]
    writeFileSync(file, lines.join('\n') + '\n', 'utf8')

    const res = importCodexRollout(file, { sessionId: 'ses_x1', engineRef })
    assert.equal(res.cwd, '/repo/app')
    assert.equal(res.model, 'gpt-5.2')
    assert.equal(res.events.filter((e) => e.kind === 'user_message').length, 1)
    assert.equal(res.events.filter((e) => e.kind === 'text_delta').length, 1)
    assert.ok(res.events.some((e) => e.kind === 'tool_call_started' && e.callId === 'fc_1'))
    assert.ok(res.events.some((e) => e.kind === 'tool_call_ended' && e.callId === 'fc_1'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('CodexDesktopMirror mirrors rollouts & SQLite threads bidirectionally without touching config.toml or auth.json', async () => {
  const base = mkdtempSync(join(tmpdir(), 'aa-codex-mirror-'))
  const gwHome = join(base, 'codex-gw')
  const desktopHome = join(base, 'codex-desktop')
  mkdirSync(join(gwHome, 'sessions', '2026', '11', '28'), { recursive: true })
  mkdirSync(join(desktopHome, 'sessions', '2026', '11', '28'), { recursive: true })

  // Place sentinel config.toml & auth.json in Codex Desktop home that MUST NEVER be touched
  const desktopConfig = 'model = "chatgpt-desktop-untouched"\n'
  const desktopAuth = '{"token":"do-not-touch"}\n'
  writeFileSync(join(desktopHome, 'config.toml'), desktopConfig, 'utf8')
  writeFileSync(join(desktopHome, 'auth.json'), desktopAuth, 'utf8')

  const { db: gwDb } = await initFakeCodexStateDb(gwHome)
  const { db: deskDb } = await initFakeCodexStateDb(desktopHome)

  try {
    const threadId = '019abcde-0000-7000-8000-000000000001'
    const gwRollout = join(gwHome, 'sessions', '2026', '11', '28', `rollout-2026-11-28-${threadId}.jsonl`)
    writeFileSync(
      gwRollout,
      [
        JSON.stringify({ type: 'session_meta', timestamp: '2026-11-28T12:00:00Z', payload: { id: threadId, cwd: '/Users/dev/app' } }),
        JSON.stringify({ type: 'event_msg', timestamp: '2026-11-28T12:00:01Z', payload: { type: 'user_message', message: 'Build interop' } }),
      ].join('\n') + '\n',
      'utf8',
    )
    gwDb.prepare(
      `INSERT INTO threads (id, rollout_path, created_at, updated_at, source, model_provider, cwd, title, sandbox_policy, approval_mode, first_user_message, model, thread_source, originator)
       VALUES (?, ?, 1795800000, 1795800010, 'vscode', 'custom_gw', '/Users/dev/app', 'Build interop', '{"type":"workspace-write"}', 'on-request', 'Build interop', 'gpt-5.2', 'user', 'anywhereai-node')`,
    ).run(threadId, gwRollout)
    gwDb.close()
    deskDb.close()

    // 1. Mirror AnywhereAI (codex-gw) -> Codex Desktop (~/.codex)
    const mirrored = await mirrorCodexThread({
      sourceHome: gwHome,
      targetHome: desktopHome,
      threadId,
      title: 'AnywhereAI Interop Session',
    })
    assert.equal(mirrored.mirrored, true)
    assert.equal(mirrored.indexedInSqlite, true)
    assert.ok(mirrored.targetRolloutPath?.startsWith(desktopHome))

    // 2. Verify Codex Desktop lists the mirrored thread with exact title & user source
    const listed = await listCodexStoreSessions({
      root: desktopHome,
      sourceStore: 'codex-desktop',
      sourceLabel: 'Codex Desktop (~/.codex)',
    })
    assert.equal(listed.length, 1)
    assert.equal(listed[0]!.engineRef, threadId)
    assert.equal(listed[0]!.title, 'AnywhereAI Interop Session')

    // 3. Rename sync updates SQLite title
    const renamed = await updateCodexStoreTitle(desktopHome, threadId, 'Renamed In Platform')
    assert.equal(renamed, true)
    const afterRename = await listCodexStoreSessions({
      root: desktopHome,
      sourceStore: 'codex-desktop',
      sourceLabel: 'Codex Desktop (~/.codex)',
    })
    assert.equal(afterRename[0]!.title, 'Renamed In Platform')

    // 4. Verify Codex Desktop config.toml and auth.json are 100% untouched!
    assert.equal(readFileSync(join(desktopHome, 'config.toml'), 'utf8'), desktopConfig)
    assert.equal(readFileSync(join(desktopHome, 'auth.json'), 'utf8'), desktopAuth)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('scanNativeAcpStores discovers Antigravity Desktop/CLI, OpenCode v2 SQLite, Gemini CLI, Cursor, and skips subagents/phantoms', async () => {
  const { DatabaseSync } = (await import('node:sqlite')) as {
    DatabaseSync: new (path: string) => { exec(sql: string): void; prepare(sql: string): { run(...a: unknown[]): unknown }; close(): void }
  }
  const home = mkdtempSync(join(tmpdir(), 'aa-native-stores-'))
  try {
    // 1. Antigravity Desktop (`~/.gemini/antigravity`) + CLI (`~/.gemini/antigravity-cli`)
    const agyDesktop = join(home, '.gemini', 'antigravity')
    const agyCli = join(home, '.gemini', 'antigravity-cli')
    mkdirSync(join(agyDesktop, 'conversations'), { recursive: true })
    mkdirSync(join(agyDesktop, 'brain', '11111111-1111-4111-8111-111111111111', '.system_generated', 'logs'), { recursive: true })
    mkdirSync(join(agyCli, 'conversations'), { recursive: true })
    writeFileSync(join(agyDesktop, 'conversations', '11111111-1111-4111-8111-111111111111.db'), 'sqlite-stub')
    const agyTranscriptPath = join(agyDesktop, 'brain', '11111111-1111-4111-8111-111111111111', '.system_generated', 'logs', 'transcript.jsonl')
    writeFileSync(
      agyTranscriptPath,
      [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-11-30T01:00:00Z', content: '<USER_REQUEST>\nFix cross-platform sync\n</USER_REQUEST>' }),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-30T01:00:05Z', model: 'gemini-4-hydrogen-tiered-high', thinking: 'Inspecting stores', tool_calls: [{ name: 'read_file', args: { Path: '/repo/node.ts' } }] }),
        JSON.stringify({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-11-30T01:00:06Z', content: 'file contents' }),
        JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-11-30T01:00:09Z', model: 'gemini-4-hydrogen-tiered-high', content: 'All synced cleanly!' }),
      ].join('\n') + '\n',
      'utf8',
    )
    const createAgySummaries = (dir: string) => {
      const db = new DatabaseSync(join(dir, 'conversation_summaries.db'))
      db.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          title TEXT,
          preview TEXT,
          step_count INTEGER,
          last_modified_time TEXT,
          workspace_uris TEXT,
          parent_conversation_id TEXT,
          nesting_depth INTEGER
        );
      `)
      db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
        '11111111-1111-4111-8111-111111111111', 'Sync Everything', '', 12, '2026-11-30 05:00:00+00:00', '["file:///Users/dev/AnywhereAI"]', '', 0,
      )
      // Subagent row — MUST be skipped
      db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
        '22222222-2222-4222-8222-222222222222', 'Child Subagent', '', 5, '2026-11-30 05:01:00+00:00', '["file:///Users/dev/AnywhereAI"]', '11111111-1111-4111-8111-111111111111', 1,
      )
      // Empty 0-step probe row — MUST be skipped
      db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
        '33333333-3333-4333-8333-333333333333', 'Empty Probe', '', 0, '2026-11-30 05:02:00+00:00', '[]', '', 0,
      )
      db.close()
    }
    createAgySummaries(agyDesktop)
    // CLI has synced summary row for 1111... but NO local .db or transcript -> MUST NOT duplicate Desktop!
    createAgySummaries(agyCli)

    // 2. OpenCode v2 SQLite (`~/.local/share/opencode/opencode.db`)
    const ocDir = join(home, '.local', 'share', 'opencode')
    mkdirSync(ocDir, { recursive: true })
    const ocDb = new DatabaseSync(join(ocDir, 'opencode.db'))
    ocDb.exec(`
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER, parent_id TEXT, time_archived INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, time_created INTEGER, data TEXT);
    `)
    ocDb.prepare(`INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, NULL, NULL)`).run('ses_oc2_1', 'OpenCode V2 Thread', '/repo/oc', 1795900000000, 1795900010000)
    ocDb.prepare(`INSERT INTO message VALUES (?, ?, ?, ?)`).run('m1', 'ses_oc2_1', 1795900001000, JSON.stringify({ role: 'user' }))
    ocDb.prepare(`INSERT INTO part VALUES (?, ?, ?, ?)`).run('p1', 'm1', 1795900001000, JSON.stringify({ type: 'text', text: 'Hello OpenCode 2' }))
    ocDb.prepare(`INSERT INTO message VALUES (?, ?, ?, ?)`).run('m2', 'ses_oc2_1', 1795900002000, JSON.stringify({ role: 'assistant', modelID: 'claude-sonnet-4' }))
    ocDb.prepare(`INSERT INTO part VALUES (?, ?, ?, ?)`).run('p2', 'm2', 1795900002000, JSON.stringify({ type: 'text', text: 'Hi from SQLite!' }))
    ocDb.close()

    // 3. Gemini CLI (`~/.gemini/tmp/<hash>/chats/session-*.json`)
    const gemProj = join(home, '.gemini', 'tmp', 'projhash1')
    mkdirSync(join(gemProj, 'chats'), { recursive: true })
    writeFileSync(join(gemProj, '.project_root'), '/repo/gemini-app\n', 'utf8')
    const gemFile = join(gemProj, 'chats', 'session-gem-1.json')
    writeFileSync(
      gemFile,
      JSON.stringify({
        sessionId: 'gem-ses-1',
        startTime: '2026-11-30T02:00:00Z',
        lastUpdated: '2026-11-30T02:05:00Z',
        messages: [
          { type: 'user', timestamp: '2026-11-30T02:00:00Z', content: 'Refactor API routes' },
          { type: 'gemini', timestamp: '2026-11-30T02:01:00Z', model: 'gemini-2.5-pro', thoughts: [{ subject: 'Plan', description: 'Check router' }], content: 'Done refactoring routes.' },
        ],
      }),
      'utf8',
    )

    // 4. Cursor Agent (`~/.cursor/projects/<proj>/agent-transcripts/<id>.jsonl`)
    const cursorDir = join(home, '.cursor', 'projects', 'demo', 'agent-transcripts')
    mkdirSync(cursorDir, { recursive: true })
    const cursorFile = join(cursorDir, 'cur-ses-1.jsonl')
    writeFileSync(
      cursorFile,
      [
        JSON.stringify({ role: 'user', cwd: '/repo/cursor', timestamp: '2026-11-30T03:00:00Z', content: 'Fix cursor bug' }),
        JSON.stringify({ role: 'assistant', timestamp: '2026-11-30T03:00:04Z', content: 'Fixed it.' }),
      ].join('\n') + '\n',
      'utf8',
    )

    const discovered = scanNativeAcpStores(home)

    const agyHits = discovered.filter((d) => d.engine === 'antigravity')
    assert.equal(agyHits.length, 1, 'should find exactly the 1 top-level Desktop session without subagents, 0-step probes, or CLI phantom duplicates')
    assert.equal(agyHits[0]!.engineRef, '11111111-1111-4111-8111-111111111111')
    assert.equal(agyHits[0]!.title, 'Sync Everything')
    assert.equal(agyHits[0]!.cwd, '/Users/dev/AnywhereAI')
    assert.equal(agyHits[0]!.sourceStore, 'antigravity-desktop')

    const ocHit = discovered.find((d) => d.engine === 'opencode' && d.engineRef === 'ses_oc2_1')
    assert.ok(ocHit)
    assert.equal(ocHit!.title, 'OpenCode V2 Thread')
    assert.equal(ocHit!.cwd, '/repo/oc')

    const gemHit = discovered.find((d) => d.engine === 'gemini' && d.engineRef === 'gem-ses-1')
    assert.ok(gemHit)
    assert.equal(gemHit!.title, 'Refactor API routes')
    assert.equal(gemHit!.cwd, '/repo/gemini-app')

    const curHit = discovered.find((d) => d.engine === 'cursor')
    assert.ok(curHit)
    assert.equal(curHit!.title, 'Fix cursor bug')

    // Verify lossless transcript importers
    const agyBatch = importAntigravityTranscript(agyTranscriptPath, { sessionId: 'ses_agy', engineRef: '11111111-1111-4111-8111-111111111111' })
    assert.ok(agyBatch.events.some((e) => e.kind === 'user_message' && e.input === 'Fix cross-platform sync'))
    assert.ok(agyBatch.events.some((e) => e.kind === 'reasoning'))
    assert.ok(agyBatch.events.some((e) => e.kind === 'tool_call_started' && e.tool === 'read_file'))
    assert.ok(agyBatch.events.some((e) => e.kind === 'tool_call_ended'))
    assert.ok(agyBatch.events.some((e) => e.kind === 'text_delta' && e.text === 'All synced cleanly!'))

    const ocBatch = importOpenCodeStoreTranscript(ocDir, 'ses_oc2_1', { sessionId: 'ses_oc', engineRef: 'ses_oc2_1' })
    assert.ok(ocBatch)
    assert.ok(ocBatch!.events.some((e) => e.kind === 'user_message' && e.input === 'Hello OpenCode 2'))
    assert.ok(ocBatch!.events.some((e) => e.kind === 'text_delta' && e.text === 'Hi from SQLite!'))

    const gemBatch = importGeminiTranscript(gemFile, { sessionId: 'ses_gem', engineRef: 'gem-ses-1' })
    assert.equal(gemBatch.cwd, '/repo/gemini-app')
    assert.ok(gemBatch.events.some((e) => e.kind === 'user_message' && e.input === 'Refactor API routes'))
    assert.ok(gemBatch.events.some((e) => e.kind === 'reasoning'))
    assert.ok(gemBatch.events.some((e) => e.kind === 'text_delta' && e.text === 'Done refactoring routes.'))

    const curBatch = importSimpleRoleJsonlTranscript(cursorFile, { sessionId: 'ses_cur', engineRef: 'cur-ses-1' })
    assert.ok(curBatch.events.some((e) => e.kind === 'user_message' && e.input === 'Fix cursor bug'))
    assert.ok(curBatch.events.some((e) => e.kind === 'text_delta' && e.text === 'Fixed it.'))

    // Verify Antigravity app-data-dir resolution & zero-pollution probe args
    assert.equal(resolveAntigravityAppDataDir({ homeDir: home }), 'antigravity')
    assert.equal(resolveAntigravityAppDataDir({ homeDir: home, remote: true }), undefined)
    assert.equal(resolveAntigravityAppDataDir({ homeDir: home, remote: true, env: { AGY_APP_DATA_DIR: 'antigravity' } }), 'antigravity')
    const agySpec = getAcpAgentSpec('antigravity')!
    assert.deepEqual(agySpec.probeSessionArgs?.('/tmp/unused'), ['--app-data-dir', 'antigravity-cli'])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('Codex discovery and import transparently handle archived .jsonl.zst rollouts', () => {
  const zstdCompress = (zlib as unknown as { zstdCompressSync?: (buf: Buffer) => Buffer }).zstdCompressSync
  if (typeof zstdCompress !== 'function') return
  const root = mkdtempSync(join(tmpdir(), 'aa-codex-zst-'))
  try {
    const dir = join(root, 'sessions', '2026', '10', '28')
    mkdirSync(dir, { recursive: true })
    const threadId = '019a293a-c645-7be3-9d74-d02a1790b305'
    const zstPath = join(dir, `rollout-2026-10-28T10-00-00-${threadId}.jsonl.zst`)
    const payload = [
      JSON.stringify({ type: 'session_meta', timestamp: '2026-10-28T10:00:00Z', payload: { id: threadId, cwd: '/root/project' } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-10-28T10:00:02Z', payload: { type: 'user_message', message: 'Check archived rollout' } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-10-28T10:00:05Z', payload: { type: 'agent_message', message: 'Decompressed cleanly!' } }),
    ].join('\n') + '\n'
    writeFileSync(zstPath, zstdCompress(Buffer.from(payload, 'utf8')))

    const scanned = scanCodexSessions({ root })
    assert.equal(scanned.length, 1)
    assert.equal(scanned[0]!.engineRef, threadId)
    assert.equal(scanned[0]!.title, 'Check archived rollout')
    assert.equal(scanned[0]!.cwd, '/root/project')

    const found = findCodexRolloutFile(root, threadId)
    assert.equal(found, zstPath)

    const imported = importCodexRollout(zstPath, { sessionId: 'ses_zst', engineRef: threadId })
    assert.ok(imported.events.some((e) => e.kind === 'user_message' && e.input === 'Check archived rollout'))
    assert.ok(imported.events.some((e) => e.kind === 'text_delta' && e.text === 'Decompressed cleanly!'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('sanitizeImportedBatch clamps oversized ACP/transcript fields to satisfy protocol schema bounds', () => {
  const oversizedTool = 'zsh -lc "' + 'echo hello && '.repeat(40) + '"'
  assert.ok(oversizedTool.length > 200)
  const rawBatch = {
    title: 'T'.repeat(800),
    cwd: '/' + 'a'.repeat(5_000),
    model: 'm'.repeat(300),
    events: [
      {
        kind: 'tool_call_started',
        callId: '',
        tool: oversizedTool,
        toolKind: 'run',
        title: 'X'.repeat(3_000),
        server: 's'.repeat(250),
        toolName: 'n'.repeat(250),
        locations: Array.from({ length: 120 }, (_, i) => ({ path: `/tmp/${'p'.repeat(5_000)}-${i}` })),
        sessionId: 'dev:antigravity:test-1',
        agentPath: [],
        receivedAt: Date.now(),
        source: { streamId: 'import:test-1', seq: 0, index: 0 },
      },
      {
        kind: 'tool_call_ended',
        callId: 'c'.repeat(300),
        result: 'ok',
        diff: Array.from({ length: 220 }, (_, i) => ({ path: `/tmp/${'d'.repeat(5_000)}-${i}`, oldText: null, newText: 'ok' })),
        sessionId: 'dev:antigravity:test-1',
        agentPath: [],
        receivedAt: Date.now(),
        source: { streamId: 'import:test-1', seq: 1, index: 0 },
      },
      {
        kind: 'plan',
        entries: Array.from({ length: 220 }, (_, i) => ({ text: 'step-' + String(i) + ' ' + 'z'.repeat(2_500), status: 'done' })),
        sessionId: 'dev:antigravity:test-1',
        agentPath: [],
        receivedAt: Date.now(),
        source: { streamId: 'import:test-1', seq: 2, index: 0 },
      },
    ],
    nextSourceSeq: 2,
    hasMore: false,
    truncated: false,
  }
  const clean = sanitizeImportedBatch(rawBatch as never)
  const decoded = parseResult('node.session.import_history', clean)
  assert.equal(decoded.ok, true, JSON.stringify(decoded))
  if (!decoded.ok) return
  const validated = decoded.value
  assert.equal(validated.events.length, 3)
  assert.ok((validated.title?.length ?? 0) <= 500)
  assert.ok((validated.cwd?.length ?? 0) <= 4_096)
  assert.ok((validated.model?.length ?? 0) <= 200)
  const tcStart = validated.events[0] as Record<string, unknown>
  assert.ok(typeof tcStart['callId'] === 'string' && (tcStart['callId'] as string).length >= 1 && (tcStart['callId'] as string).length <= 200)
  assert.ok(typeof tcStart['tool'] === 'string' && (tcStart['tool'] as string).length <= 200)
  assert.equal((tcStart['locations'] as unknown[]).length, 100)
  const tcEnd = validated.events[1] as Record<string, unknown>
  assert.equal((tcEnd['diff'] as unknown[]).length, 200)
  const plan = validated.events[2] as Record<string, unknown>
  assert.equal((plan['entries'] as unknown[]).length, 200)
})

test('ACP loadHistory clamps >200-char tool names, emits paired tool_call_ended for completed tool_call, coalesces user chunks, and caches pagination', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-hist-'))
  const countFile = join(dir, 'load-count.txt')
  const script = join(dir, 'fake-acp.mjs')
  writeFileSync(script, `
import readline from 'node:readline'
import fs from 'node:fs'
const rl = readline.createInterface({ input: process.stdin })
const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
let loads = 0
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    write({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, resume: {}, close: {} } } } })
    return
  }
  if (msg.method === 'session/load') {
    loads++
    fs.writeFileSync(${JSON.stringify(countFile)}, String(loads))
    const sid = msg.params.sessionId
    const notify = (update) => write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update } })
    notify({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Part 1 ' } })
    notify({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Part 2' } })
    notify({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-long-1',
      title: 'Run shell: ' + 'echo_very_long_command_'.repeat(20),
      kind: 'execute',
      status: 'completed',
      rawInput: { command: 'echo ok' },
    })
    notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done!' } })
    write({ jsonrpc: '2.0', id: msg.id, result: {} })
    return
  }
  if (msg.method === 'session/close') {
    write({ jsonrpc: '2.0', id: msg.id, result: {} })
    return
  }
  write({ jsonrpc: '2.0', id: msg.id, result: {} })
})
`)
  const adapter = createAcpAdapter({ command: process.execPath, args: [script] }, { dialectId: 'antigravity', directSpawn: true })
  try {
    const p1 = await adapter.loadHistory!('ext-agy-1', { sessionId: 'dev:antigravity:ext-agy-1', cwd: dir, maxEvents: 2 })
    assert.ok(p1)
    assert.equal(p1!.hasMore, true)
    const p2 = await adapter.loadHistory!('ext-agy-1', { sessionId: 'dev:antigravity:ext-agy-1', cwd: dir, afterSourceSeq: p1!.nextSourceSeq, maxEvents: 50 })
    assert.ok(p2)
    assert.equal(p2!.hasMore, false)

    // session/load must only be invoked ONCE across both pages (page 2 served from historyCache)
    assert.equal(readFileSync(countFile, 'utf8'), '1')

    const all = [...p1!.events, ...p2!.events]
    // Every event must satisfy the wire protocol schema
    const wireCheck = parseResult('node.session.import_history', { ...p1!, events: all })
    assert.equal(wireCheck.ok, true, JSON.stringify(wireCheck))
    const userMsgs = all.filter((e) => e.kind === 'user_message')
    assert.equal(userMsgs.length, 1)
    assert.equal((userMsgs[0] as { input?: string }).input, 'Part 1 Part 2')
    const starts = all.filter((e) => e.kind === 'tool_call_started')
    const ends = all.filter((e) => e.kind === 'tool_call_ended')
    assert.equal(starts.length, 1)
    assert.equal(ends.length, 1, 'inline completed tool_call must emit paired tool_call_ended')
    assert.ok(((starts[0] as { tool: string }).tool).length <= 200)
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('manual-import-only discovery baseline never auto-imports pre-existing or brand-new desktop sessions, syncs only manually imported sessions, and auto-adopts dev: sessions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-baseline-node-'))
  const hub = await FakeHub.start()
  hub.pairCodes.add('pair-code-1234')
  const baseTime = Date.now() - 60_000
  let remoteSessions: Array<{
    agentId: string; engine: string; engineRef: string; title: string; cwd?: string; lastAt?: number; createdAt?: number; canImportHistory: boolean
  }> = [
    { agentId: 'antigravity', engine: 'antigravity', engineRef: 'old-untouched', title: 'Old untouched chat', cwd: dir, lastAt: baseTime - 30_000, createdAt: baseTime - 60_000, canImportHistory: true },
    { agentId: 'antigravity', engine: 'antigravity', engineRef: 'old-awakened', title: 'Old awakened chat', cwd: dir, lastAt: baseTime - 10_000, createdAt: baseTime - 50_000, canImportHistory: true },
  ]
  const stateDir = join(dir, 'state')
  const homeDir = join(dir, 'home')
  const workDir = join(dir, 'work')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(homeDir, { recursive: true })
  mkdirSync(workDir, { recursive: true })
  const store = fileTokenStore(join(stateDir, 'token.json'))
  const stubAdapter: AgentAdapter = {
    kind: 'acp:antigravity',
    detect: async () => ({ found: true, path: '/usr/bin/agy', signedIn: 'yes' }),
    listModels: async () => [],
    defaultModel: () => undefined,
    capabilities: () => ({ fork: 'none', ask: [], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: true, resume: true, transport: 'acp', commands: true }),
    listCommands: async () => ({ commands: [{ name: 'plan', description: 'Plan mode', source: 'native' }], source: 'runtime' }),
    open: async (opts) => {
      const s: AdapterSession = {
        sessionId: opts.sessionId,
        engineRef: () => opts.engineRef ?? 'ref-1',
        whenEngineRef: async () => opts.engineRef ?? 'ref-1',
        state: () => 'idle',
        canSteer: () => false,
        activeTasks: () => 0,
        pendingRequests: () => 0,
        onEvent: () => () => undefined,
        prompt: async () => undefined,
        cancel: async () => undefined,
        answer: async () => false,
        close: async () => undefined,
      }
      return s
    },
    dispose: async () => undefined,
  }
  const node = new DeviceNode({
    hubUrl: hub.url,
    stateDir,
    homeDir,
    locations: {
      home: { path: homeDir, source: 'default' },
      vault: { path: join(homeDir, 'vault'), source: 'default' },
      workspace: { path: workDir, source: 'default' },
      shellData: { path: join(homeDir, 'shell'), source: 'default' },
    },
    store,
    device: { name: 'baseline-box', platform: 'macos', os: { name: 'darwin' }, app: { name: 'test', version: '0.1.0' } },
    agents: [{ id: 'antigravity', name: 'Antigravity', adapter: stubAdapter }],
    discovery: { homeDir, autoSync: true },
    discoveryIntervalMs: 0,
    remoteDiscovery: {
      discover: async () => remoteSessions,
      importHistory: async () => ({ events: [], nextSourceSeq: 0, hasMore: false, truncated: false }),
    },
  })

  try {
    await node.link.pair('pair-code-1234')
    await node.start()
    await waitFor(() => hub.hellos.length === 1, 4_000, 'hello')
    // Wait a brief moment for onLinkState('online') initial syncDiscovered() to settle
    await new Promise((r) => setTimeout(r, 150))

    // 1. First install: ZERO pre-existing sessions auto-synced!
    assert.equal(hub.synced.length, 0, 'first install must not auto-sync pre-existing sessions')

    // 2. Subsequent scan with no imported sessions: still ZERO auto-synced!
    assert.equal(await node.syncDiscovered(), 0)
    assert.equal(hub.synced.length, 0)

    // 3. Brand-new post-install desktop session MUST NOT auto-import either (manual-import-only policy)!
    const afterInstall = Date.now() + 5_000
    remoteSessions = [
      remoteSessions[0]!, // untouched pre-existing
      { ...remoteSessions[1]!, lastAt: afterInstall }, // pre-existing unselected session got a new turn -> MUST NOT auto-import!
      { agentId: 'antigravity', engine: 'antigravity', engineRef: 'brand-new-1', title: 'Brand new session', cwd: workDir, lastAt: afterInstall + 1_000, createdAt: afterInstall + 1_000, canImportHistory: true },
    ]
    assert.equal(await node.syncDiscovered(), 0, 'brand-new external sessions must never auto-import')
    assert.equal(hub.synced.length, 0)

    // Stale `discoveryBaseline.markImported` WITHOUT a real imported session (`node.session.open`) must ALSO never fabricate `dev:` sessions!
    node.discoveryBaseline.markImported('antigravity', 'old-awakened', afterInstall - 1_000)
    assert.equal(await node.syncDiscovered(), 0, 'stale baseline.synced entry without active imported session must NOT push dev: session')
    assert.equal(hub.synced.length, 0)

    // Brand-new session IS still discoverable on demand for manual import UI
    const disc = await node.discoverExternalSessions({ limit: 50 })
    assert.ok(disc.sessions.some((s) => s.engineRef === 'brand-new-1'), 'manual discovery must still list brand-new desktop sessions')

    // 4. Once user manually imports `old-awakened` via `node.session.open(mode: 'attach')`, subsequent external turns DO sync incrementally (while `brand-new-1` stays excluded!)
    await hub.call('node.session.open', {
      agentId: 'antigravity',
      mode: 'attach',
      startedBy: 'device',
      engineRef: 'old-awakened',
      sessionId: 'ses_manual_old_awakened',
      cwd: workDir,
      writes: true,
      title: 'Old awakened',
    })
    remoteSessions = [
      remoteSessions[0]!,
      { ...remoteSessions[1]!, lastAt: afterInstall + 5_000 },
      { ...remoteSessions[2]!, lastAt: afterInstall + 6_000 },
    ]
    assert.equal(await node.syncDiscovered(), 1)
    assert.equal(hub.synced.length, 1)
    const syncedSessions = (hub.synced[0] as { sessions: Array<{ id: string; engineRef: string }> }).sessions
    assert.deepEqual(syncedSessions.map((s) => ({ id: s.id, engineRef: s.engineRef })), [{ id: 'ses_manual_old_awakened', engineRef: 'old-awakened' }])

    // 5. Subsequent scan with no further changes: 0 redundant syncs
    assert.equal(await node.syncDiscovered(), 0)

    // 6. Auto-adopting a `dev:antigravity:...` session on send/configure/commands must NEVER throw E_SESSION_NOT_FOUND
    const devSid = 'dev:antigravity:old-awakened'
    const cmds = await hub.call('node.session.commands', { sessionId: devSid })
    assert.equal(cmds.sessionId, devSid)
    const cfg = await hub.call('node.session.configure', { sessionId: devSid, title: 'Renamed external' })
    assert.equal(cfg.session.id, devSid)
    const sent = await hub.call('node.session.send', { sessionId: devSid, inputId: '00000000-0000-4000-8000-000000000001', text: 'Continue this chat', when: 'now' })
    assert.equal(sent.landed, 'prompt')
    assert.ok(node.sessionMeta(devSid), 'dev session must be adopted into recs')
  } finally {
    await node.stop()
    await hub.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('DiscoveryBaselineStore handles remote clock skew and manual import promotion cleanly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-baseline-unit-'))
  try {
    const store = new DiscoveryBaselineStore(join(dir, 'baseline.json'))
    const now = 1_700_000_000_000
    const skewedRemoteTs = now + 300_000 // remote host 5 min ahead of local clock
    const init = store.evaluate([{ agentId: 'claude', engineRef: 'r1', lastAt: skewedRemoteTs }], new Set(), now)
    assert.equal(init.initialized, true)
    assert.deepEqual(init.toSync, [])
    assert.equal(store.installedAt(), skewedRemoteTs)

    // Untouched old session with skewed timestamp must stay ignored
    const tick1 = store.evaluate([{ agentId: 'claude', engineRef: 'r1', lastAt: skewedRemoteTs }], new Set(), now + 10_000)
    assert.deepEqual(tick1.toSync, [])

    // Manual import promotes it out of ignored
    store.markImported('claude', 'r1', skewedRemoteTs)
    const tick2 = store.evaluate([{ agentId: 'claude', engineRef: 'r1', lastAt: skewedRemoteTs + 5_000 }], new Set(), now + 20_000)
    assert.equal(tick2.toSync.length, 1)
    assert.equal(tick2.toSync[0]!.engineRef, 'r1')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('importAntigravityTranscript extracts cwd from conversation_summaries.db (skipping file:///), supports PascalCase tool args, bounds huge diffs, and closes dangling tools/turns', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aa-agy-cwd-bounds-'))
  try {
    const storeDir = join(home, '.gemini', 'antigravity')
    const convId = '22222222-2222-4222-8222-222222222222'
    const logsDir = join(storeDir, 'brain', convId, '.system_generated', 'logs')
    mkdirSync(logsDir, { recursive: true })

    const { DatabaseSync } = (await import('node:sqlite')) as {
      DatabaseSync: new (path: string) => { exec(sql: string): void; prepare(sql: string): { run(...a: unknown[]): unknown }; close(): void }
    }
    const db = new DatabaseSync(join(storeDir, 'conversation_summaries.db'))
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        preview TEXT,
        step_count INTEGER,
        last_modified_time TEXT,
        workspace_uris TEXT,
        parent_conversation_id TEXT,
        nesting_depth INTEGER
      );
    `)
    db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, '', 0)`).run(
      convId,
      'Refactor chat CSS',
      'Refactor chat CSS',
      12,
      '2026-11-30 07:47:31+00:00',
      JSON.stringify(['file:///', 'file:///Users/dev/my-app']),
    )
    db.close()

    const hugeFileBody = '/* css line */\n'.repeat(30_000) // ~450 KB
    const transcriptFile = join(logsDir, 'transcript_full.jsonl')
    writeFileSync(
      transcriptFile,
      [
        JSON.stringify({
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          created_at: '2026-11-29T17:28:32Z',
          content: '<USER_REQUEST>Update chat stylesheet</USER_REQUEST>',
        }),
        JSON.stringify({
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          created_at: '2026-11-29T17:28:40Z',
          model: 'gemini-4-neon',
          tool_calls: [
            {
              id: 'agy-edit-1',
              name: 'edit_file',
              args: {
                Path: '/Users/dev/my-app/src/chat.css',
                Target: '.old { color: red; }',
                Replacement: '.new { color: green; }',
              },
            },
            {
              id: 'agy-dangling-turn1',
              name: 'run_command',
              args: { CommandLine: 'npm test' },
            },
          ],
        }),
        // Only one GENERIC result returns before next user turn — agy-dangling-turn1 stays open!
        JSON.stringify({
          source: 'MODEL',
          type: 'GENERIC',
          created_at: '2026-11-29T17:28:45Z',
          content: 'Made 1 replacement in /Users/dev/my-app/src/chat.css',
        }),
        JSON.stringify({
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          created_at: '2026-11-29T17:30:00Z',
          content: '<USER_REQUEST>Write generated bundle</USER_REQUEST>',
        }),
        JSON.stringify({
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          created_at: '2026-11-29T17:30:10Z',
          tool_calls: [
            {
              id: 'agy-write-huge',
              name: 'write_file',
              args: {
                Path: '/Users/dev/my-app/dist/bundle.css',
                Content: hugeFileBody,
              },
            },
          ],
        }),
        // EOF without GENERIC response or explicit turn_ended!
      ].join('\n'),
    )

    const batch = importAntigravityTranscript(transcriptFile, { sessionId: 'ses_agy_test', engineRef: convId })
    assert.equal(batch.cwd, '/Users/dev/my-app', 'must extract concrete workspace cwd and skip file:///')
    assert.equal(batch.title, 'Refactor chat CSS')
    assert.equal(batch.hasMore, false)

    const wireCheck = parseResult('node.session.import_history', batch)
    assert.equal(wireCheck.ok, true, JSON.stringify(wireCheck))

    const starts = batch.events.filter((e) => e.kind === 'tool_call_started')
    const ends = batch.events.filter((e) => e.kind === 'tool_call_ended')
    assert.equal(starts.length, 3)
    assert.equal(ends.length, 3, 'every dangling tool_call_started must get a paired tool_call_ended')

    const editStart = starts.find((e) => (e as { callId: string }).callId === 'agy-edit-1') as { locations?: Array<{ path: string }> }
    assert.deepEqual(editStart.locations, [{ path: '/Users/dev/my-app/src/chat.css' }])
    const editEnd = ends.find((e) => (e as { callId: string }).callId === 'agy-edit-1') as { diff?: Array<{ path: string; oldText: string | null; newText: string }> }
    assert.equal(editEnd.diff?.[0]?.path, '/Users/dev/my-app/src/chat.css')
    assert.equal(editEnd.diff?.[0]?.oldText, '.old { color: red; }')
    assert.equal(editEnd.diff?.[0]?.newText, '.new { color: green; }')

    const hugeEnd = ends.find((e) => (e as { callId: string }).callId === 'agy-write-huge')!
    assert.ok(utf8ByteLength(JSON.stringify(hugeEnd)) < 350_000, 'huge write_file diff must stay well below 1 MiB WebSocket frame limit')

    const turnStarts = batch.events.filter((e) => e.kind === 'turn_started')
    const turnEnds = batch.events.filter((e) => e.kind === 'turn_ended')
    assert.equal(turnStarts.length, 2)
    assert.equal(turnEnds.length, 2, 'all turns including EOF open turn must be closed')
    assert.equal(turnEnds[1]!.receivedAt, Date.parse('2026-11-29T17:30:10Z'), 'EOF closing turn_ended must keep historical timestamp')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('discoverExternalSessions keeps authoritative on-disk cwd over generic acp-rpc cwd, and ACP loadHistory bounds >1 MiB diffs and closes unclosed tools', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-cwd-diff-'))
  const home = join(dir, 'home')
  const stateDir = join(dir, 'state')
  const workDir = join(dir, 'work')
  const storeDir = join(home, '.gemini', 'antigravity')
  const convId = '33333333-3333-4333-8333-333333333333'
  mkdirSync(join(storeDir, 'conversations'), { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(workDir, { recursive: true })
  writeFileSync(join(storeDir, 'conversations', `${convId}.db`), '')

  const { DatabaseSync } = (await import('node:sqlite')) as {
    DatabaseSync: new (path: string) => { exec(sql: string): void; prepare(sql: string): { run(...a: unknown[]): unknown }; close(): void }
  }
  const db = new DatabaseSync(join(storeDir, 'conversation_summaries.db'))
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      preview TEXT,
      step_count INTEGER,
      last_modified_time TEXT,
      workspace_uris TEXT,
      parent_conversation_id TEXT,
      nesting_depth INTEGER
    );
  `)
  db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, '', 0)`).run(
    convId,
    'Antigravity DB-only Chat',
    'Antigravity DB-only Chat',
    5,
    '2026-11-30 07:00:00+00:00',
    JSON.stringify(['file:///Users/dev/project-alpha']),
  )
  db.close()

  const script = join(dir, 'fake-acp-huge.mjs')
  writeFileSync(script, `
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    write({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, resume: {}, close: {} } } } })
    return
  }
  if (msg.method === 'session/list') {
    write({ jsonrpc: '2.0', id: msg.id, result: { sessions: [{ sessionId: ${JSON.stringify(convId)}, title: 'Antigravity DB-only Chat', cwd: '/' }] } })
    return
  }
  if (msg.method === 'session/load') {
    const sid = msg.params.sessionId
    const notify = (update) => write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update } })
    notify({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Apply huge refactor' } })
    notify({
      sessionUpdate: 'tool_call',
      toolCallId: 'huge-diff-call',
      title: 'edit_file',
      kind: 'edit',
      status: 'completed',
      content: [{ type: 'diff', path: '/Users/dev/project-alpha/big.ts', oldText: 'a\\n'.repeat(400000), newText: 'b\\n'.repeat(400000) }],
    })
    notify({
      sessionUpdate: 'tool_call',
      toolCallId: 'cancelled-call',
      title: 'run_command',
      kind: 'execute',
      status: 'cancelled',
      rawInput: { command: 'sleep 99' },
    })
    notify({
      sessionUpdate: 'tool_call',
      toolCallId: 'never-finished-call',
      title: 'write_file',
      kind: 'edit',
      status: 'in_progress',
      rawInput: { path: '/Users/dev/project-alpha/out.ts' },
    })
    write({ jsonrpc: '2.0', id: msg.id, result: {} })
    return
  }
  write({ jsonrpc: '2.0', id: msg.id, result: {} })
})
`)

  const adapter = createAcpAdapter({ command: process.execPath, args: [script] }, { dialectId: 'antigravity', directSpawn: true })
  const hub = await FakeHub.start()
  const node = new DeviceNode({
    hubUrl: hub.url,
    stateDir,
    homeDir: home,
    locations: {
      home: { path: home, source: 'default' },
      vault: { path: join(home, 'vault'), source: 'default' },
      workspace: { path: workDir, source: 'default' },
      shellData: { path: join(home, 'shell'), source: 'default' },
    },
    store: fileTokenStore(join(stateDir, 'token.json')),
    device: { name: 'agy-box', platform: 'macos', os: { name: 'darwin' }, app: { name: 'test', version: '0.1.0' } },
    agents: [{ id: 'antigravity', name: 'Antigravity', adapter }],
    discovery: { homeDir: home, autoSync: false },
    discoveryIntervalMs: 0,
  })

  try {
    const disc = await node.discoverExternalSessions({ limit: 50 })
    const item = disc.sessions.find((s) => s.engineRef === convId)
    assert.ok(item, 'session must be discovered')
    assert.equal(item!.cwd, '/Users/dev/project-alpha', 'generic acp-rpc "/" cwd must never overwrite on-disk workspace_uris cwd')
    assert.equal(item!.sourceStore, 'antigravity-desktop')

    const batch = await node.importSessionHistory({
      agentId: 'antigravity',
      engineRef: convId,
      sessionId: 'ses_acp_huge',
      maxEvents: 300,
      maxBytes: 550_000,
    })
    assert.equal(batch.cwd, '/Users/dev/project-alpha', 'importSessionHistory must enrich ACP loadHistory batch with authoritative on-disk cwd')
    assert.ok(utf8ByteLength(JSON.stringify(batch)) < LIMITS.maxFrameBytes, 'serialized batch with 1.6 MiB source diff must stay well below maxFrameBytes')
    const wireCheck = parseResult('node.session.import_history', batch)
    assert.equal(wireCheck.ok, true, JSON.stringify(wireCheck))

    const starts = batch.events.filter((e) => e.kind === 'tool_call_started')
    const ends = batch.events.filter((e) => e.kind === 'tool_call_ended')
    assert.equal(starts.length, 3)
    assert.equal(ends.length, 3, 'completed, cancelled, and never-finished in_progress tool calls must all be closed')
    const cancelledEnd = ends.find((e) => (e as { callId: string }).callId === 'cancelled-call') as { result?: string }
    assert.equal(cancelledEnd.result, 'failed')
    assert.equal(batch.events[batch.events.length - 1]!.kind, 'turn_ended')
  } finally {
    await node.stop()
    await hub.close()
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('live external session detection: Antigravity DB status, Claude stop_reason, Codex task_started/task_complete, stale guard, and (seq, index) invariance', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const root = mkdtempSync(join(tmpdir(), 'aa-live-ext-'))
  try {
    const now = Date.now()
    const iso = (deltaMs: number) => new Date(now + deltaMs).toISOString()

    // ── 1. Antigravity Desktop: CASCADE_RUN_STATUS_RUNNING -> incremental step -> IDLE (0 new lines) -> Turn 2 ──
    const agyStore = join(root, '.gemini', 'antigravity')
    const convId = 'live-agy-1111'
    const logsDir = join(agyStore, 'brain', convId, '.system_generated', 'logs')
    mkdirSync(logsDir, { recursive: true })
    const dbPath = join(agyStore, 'conversation_summaries.db')
    const db = new DatabaseSync(dbPath)
    db.exec(`CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      workspace_uris TEXT,
      step_count INTEGER,
      status TEXT,
      not_fully_idle INTEGER,
      killed INTEGER,
      last_modified_time TEXT
    )`)
    db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(convId, 'Live App Session', JSON.stringify(['file:///Users/dev/app']), 3, 'CASCADE_RUN_STATUS_RUNNING', 1, 0, iso(-2_000))

    const tf = join(logsDir, 'transcript_full.jsonl')
    const turn1Lines = [
      JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(-5_000), content: '<USER_REQUEST>Build feature X</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(-3_000), model: 'gemini-3-pro', content: 'Inspecting files...', tool_calls: [{ id: 'tc-1', name: 'view_file', args: { AbsolutePath: '/Users/dev/app/index.ts' } }] }),
    ]
    writeFileSync(tf, turn1Lines.join('\n') + '\n')

    // Discovery must report running state
    const scanned1 = scanNativeAcpStores(root).filter((s) => s.engineRef === convId)
    assert.equal(scanned1.length, 1)
    assert.equal(scanned1[0]!.externalState, 'running')

    // Import page 1 while running: MUST keep turn_started and tc-1 open (inProgress: true)
    const snap1 = importAntigravityTranscript(tf, { sessionId: 'ses_live_agy', engineRef: convId, now })
    assert.equal(snap1.inProgress, true)
    assert.equal(snap1.externalState, 'running')
    assert.equal(snap1.events.some((e) => e.kind === 'turn_ended'), false, 'running Antigravity turn must NOT be closed at EOF')
    assert.equal(snap1.events.some((e) => e.kind === 'tool_call_ended'), false, 'in-flight tool call must stay open')
    const seqAfterSnap1 = snap1.nextSourceSeq

    // Step 2 arrives while still running
    const step2Line = JSON.stringify({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: iso(-1_000), content: 'file contents' })
    writeFileSync(tf, [...turn1Lines, step2Line].join('\n') + '\n')
    const snap2 = importAntigravityTranscript(tf, { sessionId: 'ses_live_agy', engineRef: convId, afterSourceSeq: seqAfterSnap1, now })
    assert.equal(snap2.inProgress, true)
    assert.equal(snap2.events.length, 1)
    assert.equal(snap2.events[0]!.kind, 'tool_call_ended')
    assert.equal(snap2.events[0]!.source?.seq, seqAfterSnap1 + 1)
    assert.equal(snap2.events[0]!.source?.index, 0)
    const seqAfterSnap2 = snap2.nextSourceSeq

    // Antigravity finishes (DB flips to CASCADE_RUN_STATUS_IDLE) with ZERO new JSONL lines!
    db.prepare(`UPDATE conversation_summaries SET status=?, not_fully_idle=? WHERE conversation_id=?`)
      .run('CASCADE_RUN_STATUS_IDLE', 0, convId)
    const snap3 = importAntigravityTranscript(tf, { sessionId: 'ses_live_agy', engineRef: convId, afterSourceSeq: seqAfterSnap2, now })
    assert.equal(snap3.inProgress, false)
    assert.equal(snap3.externalState, 'idle')
    assert.equal(snap3.events.length, 1, 'transition to IDLE with 0 new lines must emit synthetic closing turn_ended at (seq, index=1)')
    assert.equal(snap3.events[0]!.kind, 'turn_ended')
    assert.equal(snap3.events[0]!.source?.seq, seqAfterSnap2)
    assert.equal(snap3.events[0]!.source?.index, 1)

    // Turn 2 starts in Antigravity Desktop: MUST emit exact same (seqAfterSnap2, index=1) closing Turn 1 + Turn 2 at seqAfterSnap2 + 1!
    db.prepare(`UPDATE conversation_summaries SET status=?, not_fully_idle=?, last_modified_time=? WHERE conversation_id=?`)
      .run('CASCADE_RUN_STATUS_RUNNING', 1, iso(0), convId)
    const turn2Line = JSON.stringify({ step_index: 3, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(0), content: '<USER_REQUEST>Now add tests</USER_REQUEST>' })
    writeFileSync(tf, [...turn1Lines, step2Line, turn2Line].join('\n') + '\n')
    const snap4 = importAntigravityTranscript(tf, { sessionId: 'ses_live_agy', engineRef: convId, afterSourceSeq: seqAfterSnap2, now })
    assert.equal(snap4.inProgress, true)
    assert.equal(snap4.events.map((e) => `${e.kind}@${e.source?.seq}:${e.source?.index}`).join(','),
      `turn_ended@${seqAfterSnap2}:1,user_message@${seqAfterSnap2 + 1}:0,turn_started@${seqAfterSnap2 + 2}:0`)

    // Stale crash guard: CASCADE_RUN_STATUS_RUNNING older than 15 minutes MUST close cleanly to idle
    const staleNow = now + 20 * 60_000
    const staleSnap = importAntigravityTranscript(tf, { sessionId: 'ses_live_agy', engineRef: convId, now: staleNow })
    assert.equal(staleSnap.inProgress, false)
    assert.equal(staleSnap.externalState, 'idle')
    assert.equal(staleSnap.events[staleSnap.events.length - 1]!.kind, 'turn_ended')

    // Killed guard: killed=1 MUST immediately report idle even if timestamp is fresh
    db.prepare(`UPDATE conversation_summaries SET killed=1 WHERE conversation_id=?`).run(convId)
    const killedSnap = importAntigravityTranscript(tf, { sessionId: 'ses_live_agy', engineRef: convId, now })
    assert.equal(killedSnap.inProgress, false)
    assert.equal(killedSnap.externalState, 'idle')
    db.close()

    // ── 2. Claude Code: Orca turn lifecycle (working during user/tool_use, completed on end_turn, stale guard >5m) ──
    const claudeFile = join(root, 'claude-live.jsonl')
    const claudeWorking = [
      JSON.stringify({ type: 'user', cwd: '/Users/dev/app', timestamp: iso(-4_000), message: { role: 'user', content: 'Fix bug' } }),
      JSON.stringify({ type: 'assistant', timestamp: iso(-2_000), message: { role: 'assistant', model: 'claude-sonnet', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu-1', name: 'Read', input: { file_path: '/Users/dev/app/a.ts' } }] } }),
    ]
    writeFileSync(claudeFile, claudeWorking.join('\n') + '\n')
    const claudeLive = importClaudeTranscript(claudeFile, { sessionId: 'ses_cl', engineRef: 'cl-1', now, fileMtimeMs: now - 1_000 })
    assert.equal(claudeLive.inProgress, true)
    assert.equal(claudeLive.externalState, 'running')
    assert.equal(claudeLive.events.some((e) => e.kind === 'turn_ended'), false)

    // Stale >5m Claude transcript MUST NOT stay running
    const claudeStale = importClaudeTranscript(claudeFile, { sessionId: 'ses_cl', engineRef: 'cl-1', now: now + 6 * 60_000, fileMtimeMs: now - 1_000 })
    assert.equal(claudeStale.inProgress, false)
    assert.equal(claudeStale.events[claudeStale.events.length - 1]!.kind, 'turn_ended')

    // Claude finishes with stop_reason: end_turn (including sibling thinking + text lines)
    const claudeDoneLines = [
      ...claudeWorking,
      JSON.stringify({ type: 'user', timestamp: iso(-1_500), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'ok' }] } }),
      JSON.stringify({ type: 'assistant', timestamp: iso(-1_000), message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: 'all good' }] } }),
      JSON.stringify({ type: 'assistant', timestamp: iso(-900), message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Fixed!' }] } }),
    ]
    writeFileSync(claudeFile, claudeDoneLines.join('\n') + '\n')
    const claudeDone = importClaudeTranscript(claudeFile, { sessionId: 'ses_cl', engineRef: 'cl-1', now, fileMtimeMs: now - 500 })
    assert.equal(claudeDone.inProgress, false)
    assert.equal(claudeDone.externalState, 'idle')
    assert.equal(claudeDone.events.filter((e) => e.kind === 'turn_started').length, 1, 'thinking + text end_turn lines must stay inside ONE turn')
    assert.equal(claudeDone.events.filter((e) => e.kind === 'turn_ended').length, 1)

    // ── 3. Codex: Orca task_started / task_complete / turn_aborted lifecycle ──
    const codexFile = join(root, 'rollout-live.jsonl')
    const codexWorking = [
      JSON.stringify({ type: 'session_meta', timestamp: iso(-5_000), payload: { id: 'cx-live', cwd: '/Users/dev/app' } }),
      JSON.stringify({ type: 'event_msg', timestamp: iso(-4_000), payload: { type: 'task_started', turn_id: 't1' } }),
      JSON.stringify({ type: 'response_item', timestamp: iso(-3_000), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Run tests' }] } }),
      JSON.stringify({ type: 'response_item', timestamp: iso(-2_000), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Running tests now...' }] } }),
    ]
    writeFileSync(codexFile, codexWorking.join('\n') + '\n')
    const codexLive = importCodexRollout(codexFile, { sessionId: 'ses_cx', engineRef: 'cx-live', now, fileMtimeMs: now - 1_000 })
    assert.equal(codexLive.inProgress, true, 'Codex commentary before task_complete must stay running')
    assert.equal(codexLive.externalState, 'running')
    assert.equal(codexLive.events.some((e) => e.kind === 'turn_ended'), false)

    // Codex writes task_complete -> immediately idle
    writeFileSync(codexFile, [...codexWorking, JSON.stringify({ type: 'event_msg', timestamp: iso(-500), payload: { type: 'task_complete', turn_id: 't1' } })].join('\n') + '\n')
    const codexDone = importCodexRollout(codexFile, { sessionId: 'ses_cx', engineRef: 'cx-live', now, fileMtimeMs: now - 500 })
    assert.equal(codexDone.inProgress, false)
    assert.equal(codexDone.externalState, 'idle')
    assert.equal(codexDone.events[codexDone.events.length - 1]!.kind, 'turn_ended')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('DeviceNode.syncDiscovered tracks live running external sessions and pushes immediate running->idle transition', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const dir = mkdtempSync(join(tmpdir(), 'aa-node-live-sync-'))
  const homeDir = join(dir, 'home')
  const agyStore = join(homeDir, '.gemini', 'antigravity')
  const convId = 'live-sync-agy-1'
  const logsDir = join(agyStore, 'brain', convId, '.system_generated', 'logs')
  mkdirSync(logsDir, { recursive: true })
  mkdirSync(join(dir, 'work'), { recursive: true })

  const dbPath = join(agyStore, 'conversation_summaries.db')
  const db = new DatabaseSync(dbPath)
  db.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY,
    title TEXT,
    workspace_uris TEXT,
    step_count INTEGER,
    status TEXT,
    not_fully_idle INTEGER,
    killed INTEGER,
    last_modified_time TEXT
  )`)

  const hub = await FakeHub.start()
  hub.pairCodes.add('pair-code-live-1')

  const fakeAgy: AgentAdapter = {
    kind: 'acp:antigravity',
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [],
    capabilities: () => ({ fork: 'none', ask: [], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: true, resume: true, transport: 'acp', commands: true }),
    open: async () => { throw new Error('unused') },
    dispose: async () => {},
  }

  const node = new DeviceNode({
    hubUrl: hub.url,
    stateDir: join(dir, 'state'),
    homeDir,
    locations: {
      home: { path: homeDir, source: 'default' },
      vault: { path: join(dir, 'vault'), source: 'default' },
      workspace: { path: join(dir, 'work'), source: 'default' },
      shellData: { path: join(dir, 'shell'), source: 'default' },
    },
    store: fileTokenStore(join(dir, 'state', 'token.json')),
    device: { name: 'LiveSyncMac', platform: 'macos', os: { name: 'macOS' }, app: { name: 'test', version: '0.1.0' } },
    agents: [{ id: 'antigravity', name: 'Antigravity', adapter: fakeAgy }],
    discovery: { homeDir, autoSync: true },
    discoveryIntervalMs: 0,
  })

  try {
    await node.link.pair('pair-code-live-1')
    await node.start()
    await waitFor(() => hub.hellos.length === 1, 4_000, 'hello')
    // Wait for initial empty baseline init
    await new Promise((r) => setTimeout(r, 80))
    hub.synced.length = 0

    // 1. User creates a new running session in Antigravity Desktop -> MUST NOT auto-import until manually imported!
    const t0 = Date.now() + 2_000
    const tf = join(logsDir, 'transcript_full.jsonl')
    writeFileSync(tf, JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: new Date(t0).toISOString(), content: '<USER_REQUEST>Live task</USER_REQUEST>' }) + '\n')
    db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(convId, 'Live task', JSON.stringify([`file://${join(dir, 'work')}`]), 1, 'CASCADE_RUN_STATUS_RUNNING', 1, 0, new Date(t0).toISOString())

    assert.equal(await node.syncDiscovered(), 0, 'unimported new Antigravity Desktop session must NOT auto-import')
    assert.equal(hub.synced.length, 0)

    // Now the user manually imports this live session -> live tracking & running->idle settlement activates!
    const liveSid = 'ses_live_agy_1'
    await hub.call('node.session.open', {
      agentId: 'antigravity',
      mode: 'attach',
      startedBy: 'device',
      engineRef: convId,
      sessionId: liveSid,
      cwd: join(dir, 'work'),
      writes: true,
      title: 'Live task',
    })

    assert.equal(await node.syncDiscovered(), 1)
    assert.equal(hub.synced.length, 1)
    assert.equal((hub.synced[0] as { sessions: Array<{ id: string; state: string }> }).sessions[0]!.id, liveSid)
    assert.equal((hub.synced[0] as { sessions: Array<{ state: string }> }).sessions[0]!.state, 'running')

    // 2. Unchanged tick while still running: must NOT spam Hub
    assert.equal(await node.syncDiscovered(), 0)

    // 3. New step appended while still running (even within the same second!) -> file size change triggers sync!
    writeFileSync(tf, [
      JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: new Date(t0).toISOString(), content: '<USER_REQUEST>Live task</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: new Date(t0).toISOString(), content: 'Working on it...', tool_calls: [{ id: 't1', name: 'run_command', args: { CommandLine: 'ls' } }] }),
    ].join('\n') + '\n')
    assert.equal(await node.syncDiscovered(), 1)
    assert.equal((hub.synced[1] as { sessions: Array<{ state: string }> }).sessions[0]!.state, 'running')

    // 4. Antigravity finishes (DB flips to IDLE) with ZERO new file writes -> MUST push immediate state: 'idle' sync!
    db.prepare(`UPDATE conversation_summaries SET status=?, not_fully_idle=? WHERE conversation_id=?`)
      .run('CASCADE_RUN_STATUS_IDLE', 0, convId)
    assert.equal(await node.syncDiscovered(), 1)
    assert.equal((hub.synced[2] as { sessions: Array<{ state: string }> }).sessions[0]!.state, 'idle')

    // 5. Subsequent idle tick: quiet (0 synced)
    assert.equal(await node.syncDiscovered(), 0)

    // 6. Simulate Hub calling import_history for the manually imported session
    const imp1 = await node.importSessionHistory({
      agentId: 'antigravity',
      engineRef: convId,
      sessionId: liveSid,
      maxEvents: 300,
      maxBytes: 550_000,
    })
    assert.equal(imp1.inProgress, false)

    // 7. Turn 2 arrives in Antigravity Desktop (even while DB lags with stale IDLE status!):
    //    `lineage.isKnown` must NOT block `dev:` Turn 2 re-sync, and lagging DB must not mask active Turn 2!
    const t2 = t0 + 10_000
    writeFileSync(tf, [
      JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: new Date(t0).toISOString(), content: '<USER_REQUEST>Live task</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: new Date(t0).toISOString(), content: 'Turn 1 done.' }),
      JSON.stringify({ step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: new Date(t2).toISOString(), content: '<USER_REQUEST>Turn 2 follow-up</USER_REQUEST>' }),
      JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: new Date(t2 + 500).toISOString(), tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }] }),
    ].join('\n') + '\n')
    assert.equal(await node.syncDiscovered(), 1, 'Turn 2 after lineage recording must still re-sync')
    assert.equal((hub.synced[3] as { sessions: Array<{ state: string }> }).sessions[0]!.state, 'running', 'Turn 2 must report running even while SQLite DB lags behind transcript_full.jsonl')
  } finally {
    db.close()
    await node.stop()
    await hub.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Antigravity background-task wait: authoritative DB not_fully_idle=1 keeps running without scraping task_started/task_ended from step text', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const dir = mkdtempSync(join(tmpdir(), 'aa-agy-bgtask-'))
  const agyStore = join(dir, '.gemini', 'antigravity')
  const convId = 'bgtask-wait-conv-1'
  const logsDir = join(agyStore, 'brain', convId, '.system_generated', 'logs')
  mkdirSync(logsDir, { recursive: true })
  const dbPath = join(agyStore, 'conversation_summaries.db')
  const db = new DatabaseSync(dbPath)
  db.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY,
    title TEXT,
    workspace_uris TEXT,
    step_count INTEGER,
    status TEXT,
    not_fully_idle INTEGER,
    killed INTEGER,
    last_modified_time TEXT
  )`)

  try {
    const now = Date.now()
    const tf = join(logsDir, 'transcript_full.jsonl')
    const taskId = `${convId}/task-2`

    // Phase 1: Agent launches background `run_command`, emits status text `"Waiting for task-2..."`,
    // and Antigravity sets `status = 'CASCADE_RUN_STATUS_IDLE'` with `not_fully_idle = 1`!
    const linesWait = [
      JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: new Date(now - 20_000).toISOString(), content: '<USER_REQUEST>Fix scroll jump</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: new Date(now - 18_000).toISOString(), tool_calls: [{ name: 'run_command', args: { CommandLine: 'node probe.mjs' } }] }),
      JSON.stringify({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', created_at: new Date(now - 15_000).toISOString(), content: `Tool is running as a background task with task id: ${taskId}\nLog output: running...` }),
      JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: new Date(now - 10_000).toISOString(), content: 'Waiting for `probe.mjs` to finish.' }),
    ]
    writeFileSync(tf, linesWait.join('\n') + '\n')
    db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(convId, 'Session Loading Scroll Jump Fix', JSON.stringify(['file:///tmp/proj']), 4, 'CASCADE_RUN_STATUS_IDLE', 1, 0, new Date(now - 10_000).toISOString())

    // Scanner MUST see `running` (NOT `idle`!) from Antigravity's authoritative DB `not_fully_idle = 1`
    const scanned1 = scanNativeAcpStores(dir)
    assert.equal(scanned1[0]?.externalState, 'running')

    // Importer keeps turn open via authoritative DB `not_fully_idle = 1`, WITHOUT scraping phantom task_started from step text!
    const b1 = importAntigravityTranscript(tf, { sessionId: `dev:antigravity:${convId}`, engineRef: convId, now })
    assert.equal(b1.inProgress, true)
    assert.equal(b1.externalState, 'running')
    assert.equal(b1.events.some((e) => e.kind === 'turn_ended'), false, 'must NOT emit premature turn_ended while authoritative DB has not_fully_idle=1')
    assert.equal(b1.events.some((e) => e.kind === 'task_started'), false, 'must NOT scrape task_started from step text')
    const waitLastSeq = b1.nextSourceSeq

    // Phase 2: Once authoritative DB transitions to `IDLE` + `not_fully_idle = 0`, step text MUST NOT override DB and wedge the session running!
    db.prepare(`UPDATE conversation_summaries SET not_fully_idle=0 WHERE conversation_id=?`).run(convId)
    const b1Settled = importAntigravityTranscript(tf, { sessionId: `dev:antigravity:${convId}`, engineRef: convId, now })
    assert.equal(b1Settled.inProgress, false)
    assert.equal(b1Settled.externalState, 'idle')

    // Phase 3: Final reply arrives with DB `IDLE`/`not_fully_idle=0`: incremental fetch delivers final text + turn_ended cleanly (no fabricated task_ended).
    const linesDone = [
      ...linesWait,
      JSON.stringify({ step_index: 4, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: new Date(now - 5_000).toISOString(), content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-30T15:00:00Z sender=${taskId} content=Task id "${taskId}" finished with result:\nCommand exited with code 0.\nAll green\n</SYSTEM_MESSAGE>` }),
      JSON.stringify({ step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: new Date(now - 2_000).toISOString(), content: 'Fixed and verified!' }),
    ]
    writeFileSync(tf, linesDone.join('\n') + '\n')
    db.prepare(`UPDATE conversation_summaries SET status='CASCADE_RUN_STATUS_IDLE', not_fully_idle=0, step_count=6, last_modified_time=? WHERE conversation_id=?`)
      .run(new Date(now - 2_000).toISOString(), convId)

    const b2 = importAntigravityTranscript(tf, { sessionId: `dev:antigravity:${convId}`, engineRef: convId, afterSourceSeq: waitLastSeq, now })
    assert.equal(b2.inProgress, false)
    assert.equal(b2.externalState, 'idle')
    assert.deepEqual(
      b2.events.map((e) => [e.kind, e.source?.seq, e.source?.index]),
      [
        ['text_delta', waitLastSeq + 1, 0],
        ['turn_ended', waitLastSeq + 1, 1],
      ],
    )
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('DiscoveryBaselineStore: manual-import-only suppresses historical and brand-new sessions, prevents markImported race, and handles archive + disconnect reset', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-per-agent-baseline-'))
  try {
    const file = join(dir, 'baseline.json')
    const store = new DiscoveryBaselineStore(file)
    const t0 = 1_700_000_000_000

    // Step 1: Device installed at T0 with only `dsh` enabled (0 external sessions)
    const init = store.evaluate([], new Set(), t0, ['dsh'])
    assert.equal(init.initialized, true)
    assert.deepEqual(init.toSync, [])
    assert.equal(store.isAgentInitialized('dsh'), true)
    assert.equal(store.isAgentInitialized('codex'), false)

    // Step 2: Days later at T1, user connects `codex` for the FIRST time; codex has 3 historical sessions created AFTER T0!
    const t1 = t0 + 86_400_000 + 600 // intentionally mid-second (600ms) to test SQLite second-precision createdAt
    assert.equal(store.hasUninitializedAgents(['dsh', 'codex']), true)
    const codexHistory = [
      { agentId: 'codex', engineRef: 'hist-1', createdAt: t0 + 10_000, lastAt: t0 + 20_000 },
      { agentId: 'codex', engineRef: 'hist-2', createdAt: t0 + 50_000, lastAt: t1 - 60_000 },
      { agentId: 'codex', engineRef: 'hist-3', createdAt: t1 - 5_000, lastAt: t1 - 1_000 },
    ]
    const firstCodexPass = store.evaluate(codexHistory, new Set(), t1, ['dsh', 'codex'])
    assert.equal(firstCodexPass.initialized, false)
    assert.deepEqual(firstCodexPass.initializedAgents, ['codex'])
    assert.deepEqual(firstCodexPass.toSync, [], 'first-time agent import must NOT auto-sync any historical sessions')
    assert.equal(store.hasUninitializedAgents(['dsh', 'codex']), false)

    // Step 3: User manually selects ONLY `hist-2` to import (via selective checklist)
    store.markImported('codex', 'hist-2', t1 - 60_000)

    // Next scan with no new activity: 0 auto-syncs (`hist-1` and `hist-3` remain excluded!)
    const quiet = store.evaluate(codexHistory, new Set(), t1 + 5_000, ['dsh', 'codex'])
    assert.deepEqual(quiet.toSync, [])

    // Step 4: After T1 (manual-import-only):
    //  - `hist-1` (unselected historical) gets a new external turn -> MUST stay excluded!
    //  - `hist-2` (manually imported) gets a new turn -> MUST sync!
    //  - `hist-capped` (unseen old session beyond earlier scan cap) -> MUST stay excluded!
    //  - `new-after-import` (brand-new session created after T1) -> MUST NOT auto-import!
    //  - `new-same-sec` (brand-new Codex SQLite session) -> MUST NOT auto-import!
    const t2 = t1 + 30_000
    const t1SecFloor = Math.floor(t1 / 1_000) * 1_000
    const nextPass = store.evaluate(
      [
        { ...codexHistory[0]!, lastAt: t2 },
        { ...codexHistory[1]!, lastAt: t2 },
        codexHistory[2]!,
        { agentId: 'codex', engineRef: 'hist-capped', createdAt: t0 + 1_000, lastAt: t2 },
        { agentId: 'codex', engineRef: 'new-after-import', createdAt: t2, lastAt: t2 },
        { agentId: 'codex', engineRef: 'new-same-sec', createdAt: t1SecFloor, lastAt: t1 + 2_000 },
      ],
      new Set(),
      t2 + 1_000,
      ['dsh', 'codex'],
    )
    assert.deepEqual(nextPass.toSync.map((x) => x.engineRef), ['hist-2'])
    store.commitSynced(nextPass.toSync, t2 + 1_000)

    // Step 5: User archives `hist-2` -> markArchived moves it back to ignored so it NEVER resurrects (even on newer turns)
    store.markArchived('codex', 'hist-2', t2, t2 + 2_000)
    // User manually imports `new-after-import`
    store.markImported('codex', 'new-after-import', t2)
    const afterArchive = store.evaluate(
      [
        { ...codexHistory[0]!, lastAt: t2 + 5_000 },
        { ...codexHistory[1]!, lastAt: t2 + 5_000 },
        codexHistory[2]!,
        { agentId: 'codex', engineRef: 'new-after-import', createdAt: t2, lastAt: t2 },
      ],
      new Set(),
      t2 + 10_000,
      ['dsh', 'codex'],
    )
    assert.deepEqual(afterArchive.toSync, [])

    // Step 6: Race condition check — user connects `claude` and manually imports ONE session BEFORE `claude`'s first evaluate() completes!
    // `markImported` MUST NOT prematurely initialize `agents['claude']`; clock-skewed historical sessions must still be ignored!
    const t3 = t2 + 20_000
    const skewedRemoteTs = t3 + 300_000
    store.markImported('claude', 'c-hist-selected', t3 - 10_000)
    assert.equal(store.isAgentInitialized('claude'), false, 'markImported must not prematurely initialize an uninitialized agent')
    assert.equal(store.hasUninitializedAgents(['dsh', 'codex', 'claude']), true)
    const firstClaudePass = store.evaluate(
      [
        { agentId: 'claude', engineRef: 'c-hist-selected', createdAt: t0, lastAt: t3 - 10_000 },
        { agentId: 'claude', engineRef: 'c-hist-skewed', createdAt: t0, lastAt: skewedRemoteTs },
      ],
      new Set(),
      t3,
      ['dsh', 'codex', 'claude'],
    )
    assert.deepEqual(firstClaudePass.initializedAgents, ['claude'])
    assert.deepEqual(firstClaudePass.toSync, [])
    assert.equal(store.isAgentInitialized('claude'), true)
    // Subsequent turn on manually selected `c-hist-selected` syncs; `c-hist-skewed` stays excluded even if updated
    const claudeFollowup = store.evaluate(
      [
        { agentId: 'claude', engineRef: 'c-hist-selected', createdAt: t0, lastAt: t3 + 5_000 },
        { agentId: 'claude', engineRef: 'c-hist-skewed', createdAt: t0, lastAt: skewedRemoteTs + 5_000 },
      ],
      new Set(),
      t3 + 10_000,
      ['dsh', 'codex', 'claude'],
    )
    assert.deepEqual(claudeFollowup.toSync.map((x) => x.engineRef), ['c-hist-selected'])

    // Step 7: User disconnects `codex`, creates `while-disconnected` externally, then reconnects `codex`
    assert.equal(store.resetAgent('codex'), true)
    assert.equal(store.isAgentInitialized('codex'), false)
    assert.equal(store.hasUninitializedAgents(['dsh', 'codex', 'claude']), true)
    const t4 = t3 + 60_000
    const reconnectPass = store.evaluate(
      [
        { agentId: 'codex', engineRef: 'while-disconnected', createdAt: t3 + 30_000, lastAt: t3 + 40_000 },
        { agentId: 'codex', engineRef: 'new-after-import', createdAt: t2, lastAt: t4 - 1_000 }, // already manually imported before disconnect!
      ],
      new Set(),
      t4,
      ['dsh', 'codex', 'claude'],
    )
    assert.deepEqual(reconnectPass.initializedAgents, ['codex'])
    assert.deepEqual(reconnectPass.toSync, [], 'reconnecting codex must NOT auto-import sessions created while disconnected')
    // Next scan after reconnect: ONLY previously manually imported `new-after-import` resumes incremental sync; `while-disconnected` and `brand-new-after-reconnect` stay excluded!
    const t5 = t4 + 10_000
    const postReconnect = store.evaluate(
      [
        { agentId: 'codex', engineRef: 'while-disconnected', createdAt: t3 + 30_000, lastAt: t5 },
        { agentId: 'codex', engineRef: 'new-after-import', createdAt: t2, lastAt: t4 - 1_000 },
        { agentId: 'codex', engineRef: 'brand-new-after-reconnect', createdAt: t5, lastAt: t5 },
      ],
      new Set(),
      t5 + 1_000,
      ['dsh', 'codex', 'claude'],
    )
    assert.deepEqual(
      postReconnect.toSync.map((x) => x.engineRef),
      ['new-after-import'],
    )

    // Step 8: Reload from disk -> per-agent watermarks survive restart
    const reloaded = new DiscoveryBaselineStore(file)
    assert.equal(reloaded.isAgentInitialized('codex'), true)
    assert.equal(reloaded.isAgentInitialized('claude'), true)
    assert.equal(reloaded.isAgentInitialized('gemini'), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('DeviceNode maps claude-acp discovery sessions to agentId claude-acp (not claude), never auto-imports new sessions, and syncs manually imported sessions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-claude-acp-sync-'))
  const homeDir = join(dir, 'home')
  const claudeRoot = join(homeDir, '.claude')
  const projDir = join(claudeRoot, 'projects', '-Users-dev-proj')
  const stateDir = join(dir, 'state')
  const workDir = join(dir, 'work')
  mkdirSync(projDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(workDir, { recursive: true })
  const hub = await FakeHub.start()
  hub.pairCodes.add('pair-code-cacp-1')

  const oldTs = new Date(Date.now() - 120_000).toISOString()
  const oldFile = join(projDir, 'old-cacp-1.jsonl')
  writeFileSync(
    oldFile,
    [
      JSON.stringify({ type: 'user', sessionId: 'old-cacp-1', cwd: workDir, timestamp: oldTs, message: { role: 'user', content: 'Old pre-existing prompt' } }),
      JSON.stringify({ type: 'assistant', sessionId: 'old-cacp-1', cwd: workDir, timestamp: oldTs, message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Old reply' }] } }),
    ].join('\n') + '\n',
  )

  const fakeClaudeAcp: AgentAdapter = {
    kind: 'acp:claude-acp',
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [],
    capabilities: () => ({ fork: 'none', ask: [], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: true, resume: true, transport: 'acp', commands: true }),
    open: async () => { throw new Error('unused') },
    dispose: async () => {},
  }

  const node = new DeviceNode({
    hubUrl: hub.url,
    stateDir,
    homeDir,
    locations: {
      home: { path: homeDir, source: 'default' },
      vault: { path: join(dir, 'vault'), source: 'default' },
      workspace: { path: workDir, source: 'default' },
      shellData: { path: join(dir, 'shell'), source: 'default' },
    },
    store: fileTokenStore(join(stateDir, 'token.json')),
    device: { name: 'ClaudeAcpMac', platform: 'macos', os: { name: 'macOS' }, app: { name: 'test', version: '0.1.0' } },
    agents: [{ id: 'claude-acp', name: 'Claude Code (ACP)', adapter: fakeClaudeAcp }],
    discovery: { claude: claudeRoot, homeDir, autoSync: true },
    discoveryIntervalMs: 0,
  })

  try {
    await node.link.pair('pair-code-cacp-1')
    await node.start()
    await waitFor(() => hub.hellos.length === 1, 4_000, 'hello')
    await new Promise((r) => setTimeout(r, 150))

    assert.equal(hub.synced.length, 0, 'pre-existing claude-acp session must not auto-import')

    // Pre-existing unselected session receives a new turn -> MUST STILL NOT auto-import!
    const afterTs = new Date(Date.now() + 5_000).toISOString()
    writeFileSync(
      oldFile,
      [
        JSON.stringify({ type: 'user', sessionId: 'old-cacp-1', cwd: workDir, timestamp: oldTs, message: { role: 'user', content: 'Old pre-existing prompt' } }),
        JSON.stringify({ type: 'assistant', sessionId: 'old-cacp-1', cwd: workDir, timestamp: oldTs, message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Old reply' }] } }),
        JSON.stringify({ type: 'user', sessionId: 'old-cacp-1', cwd: workDir, timestamp: afterTs, message: { role: 'user', content: 'Follow-up in old session' } }),
      ].join('\n') + '\n',
    )
    assert.equal(await node.syncDiscovered(), 0)
    assert.equal(hub.synced.length, 0)

    // Brand-new session created after import -> MUST NOT auto-import!
    const newTsMs = Date.now() + 10_000
    const newTs = new Date(newTsMs).toISOString()
    const newFile = join(projDir, 'new-cacp-2.jsonl')
    writeFileSync(
      newFile,
      [
        JSON.stringify({ type: 'user', sessionId: 'new-cacp-2', cwd: workDir, timestamp: newTs, message: { role: 'user', content: 'Brand new prompt' } }),
        JSON.stringify({ type: 'assistant', sessionId: 'new-cacp-2', cwd: workDir, timestamp: newTs, message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'New reply' }] } }),
      ].join('\n') + '\n',
    )
    assert.equal(await node.syncDiscovered(), 0, 'brand-new external claude-acp session must NOT auto-import')
    assert.equal(hub.synced.length, 0)

    // Manual discovery maps it under `agentId: 'claude-acp'` (not `claude`)
    const disc = await node.discoverExternalSessions({ limit: 50 })
    const foundNew = disc.sessions.find((s) => s.engineRef === 'new-cacp-2')
    assert.ok(foundNew)
    assert.equal(foundNew!.agentId, 'claude-acp')

    // Once manually imported via `node.session.open(mode: 'attach')`, subsequent external turns sync incrementally under `agentId: 'claude-acp'`!
    await hub.call('node.session.open', {
      agentId: 'claude-acp',
      mode: 'attach',
      startedBy: 'device',
      engineRef: 'new-cacp-2',
      sessionId: 'ses_manual_cacp_2',
      cwd: workDir,
      writes: true,
      title: 'Brand new prompt',
    })
    const followTs = new Date(newTsMs + 5_000).toISOString()
    writeFileSync(
      newFile,
      [
        JSON.stringify({ type: 'user', sessionId: 'new-cacp-2', cwd: workDir, timestamp: newTs, message: { role: 'user', content: 'Brand new prompt' } }),
        JSON.stringify({ type: 'assistant', sessionId: 'new-cacp-2', cwd: workDir, timestamp: newTs, message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'New reply' }] } }),
        JSON.stringify({ type: 'user', sessionId: 'new-cacp-2', cwd: workDir, timestamp: followTs, message: { role: 'user', content: 'Follow-up turn' } }),
        JSON.stringify({ type: 'assistant', sessionId: 'new-cacp-2', cwd: workDir, timestamp: followTs, message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Follow-up reply' }] } }),
      ].join('\n') + '\n',
    )
    assert.equal(await node.syncDiscovered(), 1)
    assert.equal(hub.synced.length, 1)
    const synced = hub.synced[0] as { agentId: string; sessions: Array<{ id: string; agentId: string; engineRef: string }> }
    assert.equal(synced.agentId, 'claude-acp')
    assert.equal(synced.sessions.length, 1)
    assert.equal(synced.sessions[0]!.id, 'ses_manual_cacp_2')
    assert.equal(synced.sessions[0]!.agentId, 'claude-acp')
    assert.equal(synced.sessions[0]!.engineRef, 'new-cacp-2')
  } finally {
    await node.stop()
    await hub.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('createDeviceManager.resetDiscoveryAgent clears only the target agent watermark on disk while preserving synced sessions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-mgr-reset-baseline-'))
  try {
    const userDataDir = join(dir, 'userData')
    const homeDir = join(dir, 'home')
    mkdirSync(userDataDir, { recursive: true })
    mkdirSync(homeDir, { recursive: true })

    const mgr = createDeviceManager({
      userDataDir,
      homeDir,
      appVersion: '0.1.0',
      platform: process.platform,
      agents: [],
    })
    const nodeStateDir = join(mgr.storage.resolve().home.path, 'node')
    mkdirSync(nodeStateDir, { recursive: true })
    const baselinePath = join(nodeStateDir, 'discovery-baseline.json')
    const store = new DiscoveryBaselineStore(baselinePath)
    const t0 = 1_700_000_000_000
    store.evaluate(
      [
        { agentId: 'claude', engineRef: 'c-old', createdAt: t0 - 10_000, lastAt: t0 - 5_000 },
        { agentId: 'codex', engineRef: 'x-old', createdAt: t0 - 10_000, lastAt: t0 - 5_000 },
      ],
      new Set(),
      t0,
      ['claude', 'codex'],
    )
    store.markImported('claude', 'c-old', t0 - 5_000)

    assert.equal(mgr.resetDiscoveryAgent('claude'), true)
    assert.equal(mgr.resetDiscoveryAgent('claude'), false)

    const after = new DiscoveryBaselineStore(baselinePath)
    assert.equal(after.isAgentInitialized('claude'), false)
    assert.equal(after.isAgentInitialized('codex'), true)
    assert.equal(after.syncedLastAt('claude', 'c-old'), t0 - 5_000)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('isRelevantLocalStoreWatchFile ignores SQLite WAL -shm and .lock files while keeping db, wal, and jsonl', () => {
  assert.equal(isRelevantLocalStoreWatchFile('state_5.sqlite-shm'), false)
  assert.equal(isRelevantLocalStoreWatchFile('conversation_summaries.db-shm'), false)
  assert.equal(isRelevantLocalStoreWatchFile('session_index.jsonl.lock'), false)
  assert.equal(isRelevantLocalStoreWatchFile('unrelated.txt'), false)

  assert.equal(isRelevantLocalStoreWatchFile('state_5.sqlite'), true)
  assert.equal(isRelevantLocalStoreWatchFile('state_5.sqlite-wal'), true)
  assert.equal(isRelevantLocalStoreWatchFile('conversation_summaries.db'), true)
  assert.equal(isRelevantLocalStoreWatchFile('conversation_summaries.db-wal'), true)
  assert.equal(isRelevantLocalStoreWatchFile('session_index.jsonl'), true)
  assert.equal(isRelevantLocalStoreWatchFile(''), true)
  assert.equal(isRelevantLocalStoreWatchFile(undefined), true)
})

test('DeviceNode.syncDiscovered avoids redundant cwd re-sync when session cwd equals default workspace and persists real cwd upgrades once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-better-cwd-loop-'))
  const homeDir = join(dir, 'home')
  const codexRoot = join(homeDir, '.codex')
  const rolloutDir = join(codexRoot, 'sessions', '2026', '11', '24')
  const stateDir = join(dir, 'state')
  const workDir = join(dir, 'AnywhereAI Workspace')
  const realProj = join(dir, 'real-proj')
  mkdirSync(rolloutDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(workDir, { recursive: true })
  mkdirSync(realProj, { recursive: true })

  const engineRef = '01a20d80-57e3-7841-9c8c-2bb6bdd06c86'
  const sid = `dev:codex:${engineRef}`
  const t0 = Date.now() - 60_000
  const rolloutFile = join(rolloutDir, `rollout-2026-11-24T20-20-44-${engineRef}.jsonl`)
  writeFileSync(
    rolloutFile,
    [
      JSON.stringify({ type: 'session_meta', timestamp: new Date(t0).toISOString(), payload: { id: engineRef, cwd: workDir, timestamp: new Date(t0).toISOString() } }),
      JSON.stringify({ type: 'event_msg', timestamp: new Date(t0 + 100).toISOString(), payload: { type: 'task_started' } }),
      JSON.stringify({ type: 'response_item', timestamp: new Date(t0 + 200).toISOString(), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Use the spawnAgent tool' }] } }),
      JSON.stringify({ type: 'event_msg', timestamp: new Date(t0 + 300).toISOString(), payload: { type: 'task_complete' } }),
    ].join('\n') + '\n',
  )

  const { db } = await initFakeCodexStateDb(codexRoot)
  try {
    db.prepare(
      `INSERT INTO threads (id, rollout_path, created_at, updated_at, source, model_provider, cwd, title, sandbox_policy, approval_mode, first_user_message, created_at_ms, updated_at_ms)
       VALUES (?, ?, ?, ?, 'exec', 'custom', ?, 'Use the spawnAgent tool', 'danger-full-access', 'never', 'Use the spawnAgent tool', ?, ?)`,
    ).run(engineRef, rolloutFile, Math.floor(t0 / 1000), Math.floor((t0 + 300) / 1000), workDir, t0, t0 + 300)
  } finally {
    db.close()
  }

  writeFileSync(
    join(stateDir, 'sessions.json'),
    JSON.stringify({
      version: 1,
      sessions: [{
        id: sid,
        agentId: 'codex',
        cwd: workDir,
        noProject: false,
        engineRef,
        title: 'Use the spawnAgent tool',
        titleSource: 'engine',
        writes: false,
        permissionMode: 'full',
        state: 'idle',
        startedBy: 'device',
        lastAt: t0 + 300,
      }],
    }),
  )
  writeFileSync(
    join(stateDir, 'discovery-baseline.json'),
    JSON.stringify({
      version: 1,
      installedAt: t0 - 100_000,
      agents: { codex: { addedAt: t0 - 100_000 } },
      ignored: {},
      synced: { [`codex\u0000${engineRef}`]: { lastAt: t0 + 300 } },
    }),
  )

  const hub = await FakeHub.start()
  hub.pairCodes.add('pair-code-better-cwd-1')
  const fakeCodex: AgentAdapter = {
    kind: 'codex',
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [],
    capabilities: () => ({ fork: 'none', ask: [], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: true }),
    open: async () => { throw new Error('unused') },
    dispose: async () => {},
  }
  const node = new DeviceNode({
    hubUrl: hub.url,
    stateDir,
    homeDir,
    locations: {
      home: { path: homeDir, source: 'default' },
      vault: { path: join(dir, 'vault'), source: 'default' },
      workspace: { path: workDir, source: 'default' },
      shellData: { path: join(dir, 'shell'), source: 'default' },
    },
    store: fileTokenStore(join(stateDir, 'token.json')),
    device: { name: 'CodexMac', platform: 'macos', os: { name: 'macOS' }, app: { name: 'test', version: '0.1.0' } },
    agents: [{ id: 'codex', name: 'Codex', adapter: fakeCodex }],
    discovery: { codex: codexRoot, homeDir, autoSync: true },
    discoveryIntervalMs: 0,
  })

  try {
    await node.link.pair('pair-code-better-cwd-1')
    await node.start()
    await waitFor(() => hub.hellos.length === 1, 4_000, 'hello')
    await new Promise((r) => setTimeout(r, 150))

    // 1. Session's genuine cwd equals default workspace (`workDir`): must NOT re-sync repeatedly.
    assert.equal(await node.syncDiscovered(), 0)
    assert.equal(await node.syncDiscovered(), 0)
    assert.equal(hub.synced.length, 0)

    // 2. When SQLite later points to a genuinely more specific directory (`realProj`), sync ONCE and persist it.
    const { DatabaseSync } = (await import('node:sqlite')) as {
      DatabaseSync: new (path: string) => { prepare(sql: string): { run(...a: unknown[]): unknown }; close(): void }
    }
    const db2 = new DatabaseSync(join(codexRoot, 'state_5.sqlite'))
    try {
      db2.prepare(`UPDATE threads SET cwd = ? WHERE id = ?`).run(realProj, engineRef)
    } finally {
      db2.close()
    }

    assert.equal(await node.syncDiscovered(), 1)
    assert.equal(hub.synced.length, 1)
    const synced = hub.synced[0] as { sessions: Array<{ id: string; cwd?: string }> }
    assert.equal(synced.sessions[0]?.id, sid)
    assert.equal(synced.sessions[0]?.cwd, realProj)

    const saved = JSON.parse(readFileSync(join(stateDir, 'sessions.json'), 'utf8')) as {
      sessions: Array<{ id: string; cwd?: string }>
    }
    assert.equal(saved.sessions.find((s) => s.id === sid)?.cwd, realProj)

    // 3. Subsequent pass with unchanged `realProj` emits 0 RPCs.
    assert.equal(await node.syncDiscovered(), 0)
    assert.equal(hub.synced.length, 1)
  } finally {
    await node.stop()
    await hub.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('DiscoveryBaselineStore.markImported before first evaluate persists manual import without initializing agents or auto-importing brand-new sessions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-mark-before-init-'))
  try {
    const file = join(dir, 'baseline.json')
    const store = new DiscoveryBaselineStore(file)
    const t0 = 1_700_000_000_000

    assert.equal(store.hasSyncedSessions(), false)
    store.markImported('antigravity', 'manual-1', t0)
    assert.equal(store.hasSyncedSessions(), true)
    assert.equal(store.syncedLastAt('antigravity', 'manual-1'), t0)
    assert.equal(store.isAgentInitialized('antigravity'), false)

    // First evaluate initializes the agent and ignores unselected pre-existing sessions
    const pass1 = store.evaluate(
      [
        { agentId: 'antigravity', engineRef: 'manual-1', createdAt: t0 - 10_000, lastAt: t0 },
        { agentId: 'antigravity', engineRef: 'unselected-old', createdAt: t0 - 10_000, lastAt: t0 },
      ],
      new Set(),
      t0 + 1_000,
      ['antigravity'],
    )
    assert.deepEqual(pass1.initializedAgents, ['antigravity'])
    assert.deepEqual(pass1.toSync, [])

    // Next pass: manual-1 advances -> syncs; unselected-old & brand-new-2 -> NEVER sync
    const pass2 = store.evaluate(
      [
        { agentId: 'antigravity', engineRef: 'manual-1', createdAt: t0 - 10_000, lastAt: t0 + 10_000 },
        { agentId: 'antigravity', engineRef: 'unselected-old', createdAt: t0 - 10_000, lastAt: t0 + 10_000 },
        { agentId: 'antigravity', engineRef: 'brand-new-2', createdAt: t0 + 5_000, lastAt: t0 + 10_000 },
      ],
      new Set(),
      t0 + 11_000,
      ['antigravity'],
    )
    assert.deepEqual(pass2.toSync.map((x) => x.engineRef), ['manual-1'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Dual CODEX_HOME: DeviceNode refreshes stale CLI rollout from newer Codex Desktop rollout before resume and during importSessionHistory', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-codex-dual-fresh-'))
  const homeDir = join(dir, 'home')
  const codexCli = join(homeDir, '.codex-gw')
  const codexDesktop = join(homeDir, '.codex')
  const stateDir = join(dir, 'state')
  const workDir = join(dir, 'work')
  const relDir = join('sessions', '2026', '12', '02')
  mkdirSync(join(codexCli, relDir), { recursive: true })
  mkdirSync(join(codexDesktop, relDir), { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(workDir, { recursive: true })

  const threadId = '019a0000-1111-7222-8333-444444444444'
  const rolloutName = `rollout-2026-12-02T10-00-00-${threadId}.jsonl`
  const cliFile = join(codexCli, relDir, rolloutName)
  const desktopFile = join(codexDesktop, relDir, rolloutName)
  const t0 = Date.now() - 60_000

  const turn1Lines = [
    JSON.stringify({ type: 'session_meta', timestamp: new Date(t0).toISOString(), payload: { id: threadId, cwd: workDir } }),
    JSON.stringify({ type: 'event_msg', timestamp: new Date(t0 + 100).toISOString(), payload: { type: 'task_started' } }),
    JSON.stringify({ type: 'response_item', timestamp: new Date(t0 + 200).toISOString(), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Turn 1' }] } }),
    JSON.stringify({ type: 'response_item', timestamp: new Date(t0 + 300).toISOString(), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Reply 1' }] } }),
    JSON.stringify({ type: 'event_msg', timestamp: new Date(t0 + 400).toISOString(), payload: { type: 'task_complete' } }),
  ]
  const turn2Lines = [
    ...turn1Lines,
    JSON.stringify({ type: 'event_msg', timestamp: new Date(t0 + 10_000).toISOString(), payload: { type: 'task_started' } }),
    JSON.stringify({ type: 'response_item', timestamp: new Date(t0 + 10_100).toISOString(), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Turn 2 added in Codex Desktop' }] } }),
    JSON.stringify({ type: 'response_item', timestamp: new Date(t0 + 10_200).toISOString(), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Reply 2 from Codex Desktop' }] } }),
    JSON.stringify({ type: 'event_msg', timestamp: new Date(t0 + 10_300).toISOString(), payload: { type: 'task_complete' } }),
  ]

  // CLI home has stale Turn 1 only; Codex Desktop has Turn 1 + Turn 2.
  writeFileSync(cliFile, turn1Lines.join('\n') + '\n')
  writeFileSync(desktopFile, turn2Lines.join('\n') + '\n')

  const { db: cliDb } = await initFakeCodexStateDb(codexCli)
  cliDb.prepare(
    `INSERT INTO threads (id, rollout_path, created_at, updated_at, source, model_provider, cwd, title, sandbox_policy, approval_mode, first_user_message, created_at_ms, updated_at_ms)
     VALUES (?, ?, ?, ?, 'vscode', 'openai', ?, 'Turn 1', 'workspace-write', 'on-request', 'Turn 1', ?, ?)`,
  ).run(threadId, cliFile, Math.floor(t0 / 1000), Math.floor((t0 + 400) / 1000), workDir, t0, t0 + 400)
  cliDb.close()

  const { db: deskDb } = await initFakeCodexStateDb(codexDesktop)
  deskDb.prepare(
    `INSERT INTO threads (id, rollout_path, created_at, updated_at, source, model_provider, cwd, title, sandbox_policy, approval_mode, first_user_message, created_at_ms, updated_at_ms)
     VALUES (?, ?, ?, ?, 'vscode', 'openai', ?, 'Turn 1', 'workspace-write', 'on-request', 'Turn 1', ?, ?)`,
  ).run(threadId, desktopFile, Math.floor(t0 / 1000), Math.floor((t0 + 10_300) / 1000), workDir, t0, t0 + 10_300)
  deskDb.close()

  let cliContentAtOpen = ''
  const fakeCodex: AgentAdapter = {
    kind: 'codex',
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [],
    capabilities: () => ({ fork: 'none', ask: [], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: true }),
    open: async (opts) => {
      cliContentAtOpen = readFileSync(cliFile, 'utf8')
      return {
        sessionId: opts.sessionId,
        engineRef: () => opts.engineRef,
        whenEngineRef: async () => opts.engineRef,
        state: () => 'idle',
        canSteer: () => true,
        activeTasks: () => 0,
        pendingRequests: () => 0,
        onEvent: () => () => undefined,
        prompt: async () => undefined,
        cancel: async () => undefined,
        answer: async () => false,
        close: async () => undefined,
      }
    },
    dispose: async () => {},
  }

  const hub = await FakeHub.start()
  hub.pairCodes.add('pair-codex-dual-1')
  const node = new DeviceNode({
    hubUrl: hub.url,
    stateDir,
    homeDir,
    locations: {
      home: { path: homeDir, source: 'default' },
      vault: { path: join(dir, 'vault'), source: 'default' },
      workspace: { path: workDir, source: 'default' },
      shellData: { path: join(dir, 'shell'), source: 'default' },
    },
    store: fileTokenStore(join(stateDir, 'token.json')),
    device: { name: 'DualCodexMac', platform: 'macos', os: { name: 'macOS' }, app: { name: 'test', version: '0.1.0' } },
    agents: [{ id: 'codex', name: 'Codex', adapter: fakeCodex }],
    discovery: { codex: codexCli, codexDesktop, homeDir, autoSync: false, mirrorCodexToDesktop: true },
    discoveryIntervalMs: 0,
  })

  try {
    await node.link.pair('pair-codex-dual-1')
    await node.start()
    await waitFor(() => hub.hellos.length === 1, 4_000, 'hello')

    // 1. Resuming via `node.session.open` MUST pull newer Turn 2 from Codex Desktop into CLI home BEFORE `adapter.open()`!
    await hub.call('node.session.open', {
      agentId: 'codex',
      mode: 'resume',
      engineRef: threadId,
      sessionId: 'ses_codex_dual',
      cwd: workDir,
      writes: true,
      permissionMode: 'full',
      startedBy: 'device',
    })
    assert.match(cliContentAtOpen, /Turn 2 added in Codex Desktop/, 'doEnsureOpen must refresh stale CLI rollout from newer Desktop rollout before thread/resume')

    // 2. If Desktop later adds Turn 3, `importSessionHistory` (even without sourceStore) MUST prefer the fresher Desktop rollout!
    const turn3Lines = [
      ...turn2Lines,
      JSON.stringify({ type: 'event_msg', timestamp: new Date(t0 + 20_000).toISOString(), payload: { type: 'task_started' } }),
      JSON.stringify({ type: 'response_item', timestamp: new Date(t0 + 20_100).toISOString(), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Turn 3 added in Codex Desktop' }] } }),
      JSON.stringify({ type: 'response_item', timestamp: new Date(t0 + 20_200).toISOString(), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Reply 3 from Codex Desktop' }] } }),
      JSON.stringify({ type: 'event_msg', timestamp: new Date(t0 + 20_300).toISOString(), payload: { type: 'task_complete' } }),
    ]
    writeFileSync(desktopFile, turn3Lines.join('\n') + '\n')

    const batch = await node.importSessionHistory({
      agentId: 'codex',
      engineRef: threadId,
      sessionId: 'ses_codex_dual',
      maxEvents: 200,
      maxBytes: 500_000,
    })
    const userInputs = batch.events.filter((e) => e.kind === 'user_message').map((e) => (e as { input?: string }).input)
    assert.ok(userInputs.includes('Turn 3 added in Codex Desktop'), 'importSessionHistory without sourceStore must pick fresher Codex Desktop rollout')
    assert.match(readFileSync(cliFile, 'utf8'), /Turn 3 added in Codex Desktop/)
  } finally {
    await node.stop()
    await hub.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('importCodexRollout emits Zod-valid aborted/failed outcomes, cacheRead usage, and apply_patch diffs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-codex-zod-'))
  try {
    const f = join(dir, 'rollout-2026-12-03-aaaa1111-1111-4111-8111-111111111111.jsonl')
    const patchText = [
      '*** Begin Patch',
      '*** Update File: /work/app/src/foo.ts',
      '@@',
      '-export const x = 1',
      '+export const x = 2',
      '*** End Patch',
    ].join('\n')
    const lines = [
      JSON.stringify({ type: 'session_meta', timestamp: '2026-12-03T10:00:00Z', payload: { id: 'aaaa1111-1111-4111-8111-111111111111', cwd: '/work/app' } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-12-03T10:00:01Z', payload: { type: 'task_started' } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-12-03T10:00:02Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Update x to 2' }] } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-12-03T10:00:03Z', payload: { type: 'custom_tool_call', call_id: 'call_patch_1', name: 'apply_patch', input: patchText } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-12-03T10:00:04Z', payload: { type: 'custom_tool_call_output', call_id: 'call_patch_1', output: 'Success. Updated the following files:\nM /work/app/src/foo.ts' } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-12-03T10:00:05Z', payload: { type: 'token_count', info: { model_context_window: 200_000, last_token_usage: { input_tokens: 1000, output_tokens: 200, cached_input_tokens: 400, reasoning_output_tokens: 50, total_tokens: 1200 } } } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-12-03T10:00:06Z', payload: { type: 'turn_aborted' } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-12-03T10:01:00Z', payload: { type: 'task_started' } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-12-03T10:01:01Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Retry request' }] } }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-12-03T10:01:02Z', payload: { type: 'task_complete', error: '429 rate limit exceeded' } }),
    ]
    writeFileSync(f, lines.join('\n') + '\n')
    const batch = sanitizeImportedBatch(importCodexRollout(f, { sessionId: 'ses_cx_zod', engineRef: 'aaaa1111-1111-4111-8111-111111111111' }))

    // Entire batch and every event must pass protocol Zod schemas strictly!
    SessionImportHistoryResultSchema.parse(batch)
    for (const ev of batch.events) SessionEventDraftSchema.parse(ev)

    const turnEnds = batch.events.filter((e) => e.kind === 'turn_ended') as Array<{ outcome: { kind: string; failure?: string; reason?: string } }>
    assert.equal(turnEnds.length, 2)
    assert.equal(turnEnds[0]!.outcome.kind, 'aborted')
    assert.equal(turnEnds[1]!.outcome.kind, 'failed')
    assert.equal(turnEnds[1]!.outcome.failure, 'rate_limited')
    assert.match(turnEnds[1]!.outcome.reason ?? '', /429/)

    const usageEv = batch.events.find((e) => e.kind === 'usage') as { usage?: { tokens?: { cacheRead?: number; reasoning?: number } } } | undefined
    assert.equal(usageEv?.usage?.tokens?.cacheRead, 400)
    assert.equal(usageEv?.usage?.tokens?.reasoning, 50)

    const toolEnd = batch.events.find((e) => e.kind === 'tool_call_ended') as { diff?: Array<{ path: string; oldText: string | null; newText: string }> } | undefined
    assert.ok(toolEnd?.diff && toolEnd.diff.length === 1, 'apply_patch tool_call_ended must carry derived diff')
    assert.equal(toolEnd!.diff![0]!.path, '/work/app/src/foo.ts')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('scanners sort newest-first before capping, distinguish Codex user forks from subagents, respect archived SQLite rows, and exclude Cursor/Antigravity subagents', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-scan-coverage-'))
  try {
    // 1. Codex: old 2023 file vs new 2026 file, user fork (`source: 'vscode'`), subagent (`source: { subagent: ... }`), and SQLite archived row
    const codexRoot = join(dir, 'codex')
    const oldDir = join(codexRoot, 'sessions', '2023', '01', '01')
    const newDir = join(codexRoot, 'sessions', '2026', '12', '01')
    mkdirSync(oldDir, { recursive: true })
    mkdirSync(newDir, { recursive: true })

    const oldFile = join(oldDir, 'rollout-1-11111111-1111-4111-8111-111111111111.jsonl')
    const newFile = join(newDir, 'rollout-2-22222222-2222-4222-8222-222222222222.jsonl')
    const forkFile = join(newDir, 'rollout-3-33333333-3333-4333-8333-333333333333.jsonl')
    const subFile = join(newDir, 'rollout-4-44444444-4444-4444-8444-444444444444.jsonl')
    const archFile = join(newDir, 'rollout-5-55555555-5555-4555-8555-555555555555.jsonl')

    writeFileSync(oldFile, [
      JSON.stringify({ type: 'session_meta', timestamp: '2023-01-01T00:00:00Z', payload: { id: '11111111-1111-4111-8111-111111111111', cwd: '/old', source: 'cli' } }),
      JSON.stringify({ type: 'response_item', timestamp: '2023-01-01T00:00:01Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Very old thread' }] } }),
    ].join('\n') + '\n')
    writeFileSync(newFile, [
      JSON.stringify({ type: 'session_meta', timestamp: '2026-12-01T00:00:00Z', payload: { id: '22222222-2222-4222-8222-222222222222', cwd: '/new', source: 'vscode' } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-12-01T00:00:01Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Newest main thread' }] } }),
    ].join('\n') + '\n')
    writeFileSync(forkFile, [
      JSON.stringify({ type: 'session_meta', timestamp: '2026-12-01T01:00:00Z', payload: { id: '33333333-3333-4333-8333-333333333333', cwd: '/new', forked_from_id: '22222222-2222-4222-8222-222222222222', source: 'vscode' } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-12-01T01:00:01Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'User forked thread' }] } }),
    ].join('\n') + '\n')
    writeFileSync(subFile, [
      JSON.stringify({ type: 'session_meta', timestamp: '2026-12-01T02:00:00Z', payload: { id: '44444444-4444-4444-8444-444444444444', cwd: '/new', source: { subagent: { thread_spawn: { parent_thread_id: '22222222-2222-4222-8222-222222222222', depth: 1 } } } } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-12-01T02:00:01Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Internal subagent' }] } }),
    ].join('\n') + '\n')
    writeFileSync(archFile, [
      JSON.stringify({ type: 'session_meta', timestamp: '2026-12-01T03:00:00Z', payload: { id: '55555555-5555-4555-8555-555555555555', cwd: '/new', source: 'cli' } }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-12-01T03:00:01Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Archived thread' }] } }),
    ].join('\n') + '\n')

    const nowSec = Math.floor(Date.now() / 1000)
    utimesSync(oldFile, nowSec - 10_000, nowSec - 10_000)
    utimesSync(newFile, nowSec - 300, nowSec - 300)
    utimesSync(forkFile, nowSec - 200, nowSec - 200)
    utimesSync(subFile, nowSec - 100, nowSec - 100)
    utimesSync(archFile, nowSec - 50, nowSec - 50)

    const top2 = scanCodexSessions({ root: codexRoot, maxFiles: 2, includeSubagents: false })
    assert.deepEqual(
      top2.map((s) => s.engineRef).sort(),
      ['33333333-3333-4333-8333-333333333333', '55555555-5555-4555-8555-555555555555'],
      'scanCodexSessions must sort newest-first before maxFiles, keep user-forked thread, and exclude subagent',
    )
    const forkMeta = top2.find((s) => s.engineRef === '33333333-3333-4333-8333-333333333333')
    assert.equal(forkMeta?.isSubagent, undefined)
    assert.equal(forkMeta?.parentEngineRef, '22222222-2222-4222-8222-222222222222')

    const { db } = await initFakeCodexStateDb(codexRoot)
    try {
      db.prepare(`INSERT INTO threads (id, rollout_path, created_at, updated_at, source, model_provider, cwd, title, sandbox_policy, approval_mode, archived, first_user_message) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run('55555555-5555-4555-8555-555555555555', archFile, nowSec - 50, nowSec - 50, 'cli', 'openai', '/new', 'Archived thread', '{}', 'on-request', 1, 'Archived thread')
      db.prepare(`INSERT INTO threads (id, rollout_path, created_at, updated_at, source, model_provider, cwd, title, sandbox_policy, approval_mode, archived, first_user_message) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run('22222222-2222-4222-8222-222222222222', newFile, nowSec - 300, nowSec - 300, 'vscode', 'openai', '/new', 'Newest main thread', '{}', 'on-request', 0, 'Newest main thread')
    } finally { db.close() }

    const listed = await listCodexStoreSessions({ root: codexRoot, sourceStore: 'codex-desktop', sourceLabel: 'Codex Desktop', limit: 20 })
    assert.equal(listed.some((s) => s.engineRef === '55555555-5555-4555-8555-555555555555'), false, 'archived SQLite thread must NOT be resurrected by rollout scan')
    assert.equal(listed.some((s) => s.engineRef === '44444444-4444-4444-8444-444444444444'), false, 'subagent rollout must be excluded')
    assert.equal(listed.some((s) => s.engineRef === '33333333-3333-4333-8333-333333333333'), true, 'user-forked thread must be preserved')

    // 2. Claude: newest-first before maxFiles + subagent exclusion + task_updated status normalization + Edit diff
    const claudeRoot = join(dir, 'claude')
    const pA = join(claudeRoot, 'projects', 'aaa-old')
    const pZ = join(claudeRoot, 'projects', 'zzz-new')
    mkdirSync(join(pA, 'c-old', 'subagents'), { recursive: true })
    mkdirSync(pZ, { recursive: true })
    const cOld = join(pA, 'c-old.jsonl')
    const cSub = join(pA, 'c-old', 'subagents', 'agent-sub1.jsonl')
    const cNew = join(pZ, 'c-new.jsonl')
    writeFileSync(cOld, JSON.stringify({ type: 'user', sessionId: 'c-old', cwd: '/old', timestamp: '2025-01-01T00:00:00Z', message: { role: 'user', content: 'Old' } }) + '\n')
    writeFileSync(cSub, JSON.stringify({ type: 'user', sessionId: 'c-old', agentId: 'sub1', isSidechain: true, timestamp: '2026-12-03T00:00:00Z', message: { role: 'user', content: 'Sub' } }) + '\n')
    writeFileSync(cNew, [
      JSON.stringify({ type: 'user', sessionId: 'c-new', cwd: '/new', timestamp: '2026-12-02T00:00:00Z', message: { role: 'user', content: 'Edit file' } }),
      JSON.stringify({ type: 'system', subtype: 'task_updated', task_id: 'bg-1', timestamp: '2026-12-02T00:00:01Z', patch: { status: 'in_progress', description: 'Running checks' } }),
      JSON.stringify({ type: 'system', subtype: 'task_updated', task_id: 'bg-1', timestamp: '2026-12-02T00:00:02Z', patch: { status: 'unexpected_native_state', description: 'Custom update' } }),
      JSON.stringify({ type: 'assistant', sessionId: 'c-new', timestamp: '2026-12-02T00:00:03Z', message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'ed1', name: 'Edit', input: { file_path: '/new/a.ts', old_string: 'const a = 1', new_string: 'const a = 2' } }] } }),
      JSON.stringify({ type: 'user', sessionId: 'c-new', timestamp: '2026-12-02T00:00:04Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'ed1', content: 'OK' }] } }),
      JSON.stringify({ type: 'assistant', sessionId: 'c-new', timestamp: '2026-12-02T00:00:05Z', message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done!' }] } }),
    ].join('\n') + '\n')
    utimesSync(cOld, nowSec - 5000, nowSec - 5000)
    utimesSync(cSub, nowSec - 10, nowSec - 10)
    utimesSync(cNew, nowSec - 100, nowSec - 100)

    const claudeTop1 = scanClaudeSessions({ root: claudeRoot, maxFiles: 1, includeSubagents: false })
    assert.equal(claudeTop1.length, 1)
    assert.equal(claudeTop1[0]!.engineRef, 'c-new', 'scanClaudeSessions must pick newest top-level session without subagent pollution')

    const claudeBatch = sanitizeImportedBatch(importClaudeTranscript(cNew, { sessionId: 'ses_cl_1', engineRef: 'c-new' }))
    SessionImportHistoryResultSchema.parse(claudeBatch)
    for (const ev of claudeBatch.events) SessionEventDraftSchema.parse(ev)
    const editEnd = claudeBatch.events.find((e) => e.kind === 'tool_call_ended') as { diff?: Array<{ path: string }> } | undefined
    assert.equal(editEnd?.diff?.[0]?.path, '/new/a.ts', 'Claude Edit tool_call_ended must include derived diff')

    // 3. Antigravity brain/ supplement excludes DB subagents + Cursor excludes subagents & decodes cwd + OpenCode v1 reasoning/tools
    const home = join(dir, 'home')
    const agyDir = join(home, '.gemini', 'antigravity')
    mkdirSync(join(agyDir, 'conversations'), { recursive: true })
    mkdirSync(join(agyDir, 'brain', 'agy-indexed', '.system_generated', 'logs'), { recursive: true })
    mkdirSync(join(agyDir, 'brain', 'agy-subagent', '.system_generated', 'logs'), { recursive: true })
    mkdirSync(join(agyDir, 'brain', 'agy-unindexed', '.system_generated', 'logs'), { recursive: true })
    writeFileSync(join(agyDir, 'conversations', 'agy-indexed.db'), '')
    writeFileSync(join(agyDir, 'brain', 'agy-indexed', '.system_generated', 'logs', 'transcript_full.jsonl'),
      JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-12-01T00:00:00Z', content: '<USER_REQUEST>Indexed chat</USER_REQUEST>' }) + '\n')
    writeFileSync(join(agyDir, 'brain', 'agy-subagent', '.system_generated', 'logs', 'transcript_full.jsonl'),
      JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-12-02T00:00:00Z', content: '<USER_REQUEST>Subagent chat</USER_REQUEST>' }) + '\n')
    writeFileSync(join(agyDir, 'brain', 'agy-unindexed', '.system_generated', 'logs', 'transcript_full.jsonl'),
      JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-12-03T00:00:00Z', content: '<USER_REQUEST>Unindexed brain chat</USER_REQUEST>' }) + '\n')
    const { DatabaseSync } = await import('node:sqlite')
    const agyDb = new DatabaseSync(join(agyDir, 'conversation_summaries.db'))
    try {
      agyDb.exec(`CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, step_count INTEGER, parent_conversation_id TEXT, nesting_depth INTEGER, last_modified_time TEXT)`)
      agyDb.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)`).run('agy-indexed', 'Indexed chat', 2, '', 0, '2026-12-01T00:00:00Z')
      agyDb.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)`).run('agy-subagent', 'Subagent chat', 2, 'agy-indexed', 1, '2026-12-02T00:00:00Z')
    } finally { agyDb.close() }

    // Cursor project folder named after real temp dir so decoder resolves it on disk!
    const cursorProjReal = join(dir, 'cursor-my-proj')
    mkdirSync(cursorProjReal, { recursive: true })
    const cursorEncoded = cursorProjReal.replace(/^\/+/, '').replace(/\//g, '-')
    const curMainDir = join(home, '.cursor', 'projects', cursorEncoded, 'agent-transcripts', 'cur-main-1')
    const curSubDir = join(curMainDir, 'subagents')
    mkdirSync(curSubDir, { recursive: true })
    writeFileSync(join(curMainDir, 'cur-main-1.jsonl'), JSON.stringify({ role: 'user', content: [{ type: 'text', text: 'Cursor top prompt' }] }) + '\n')
    writeFileSync(join(curSubDir, 'cur-sub-1.jsonl'), JSON.stringify({ role: 'user', content: [{ type: 'text', text: 'Cursor subagent prompt' }] }) + '\n')

    const native = scanNativeAcpStores(home, { maxPerAgent: 50 })
    const agyIds = native.filter((s) => s.engine === 'antigravity').map((s) => s.engineRef).sort()
    assert.deepEqual(agyIds, ['agy-indexed', 'agy-unindexed'], 'Antigravity must supplement unindexed brain/ chats while excluding DB subagents')
    const cursorFound = native.filter((s) => s.engine === 'cursor')
    assert.deepEqual(cursorFound.map((s) => s.engineRef), ['cur-main-1'], 'Cursor must exclude subagents/*.jsonl')
    assert.equal(cursorFound[0]!.cwd, cursorProjReal, 'Cursor must decode project folder name back to real cwd')

    // OpenCode v1 JSON reasoning + tool parts + session meta
    const ocDir = join(home, '.local', 'share', 'opencode')
    mkdirSync(join(ocDir, 'storage', 'session', 'proj1'), { recursive: true })
    mkdirSync(join(ocDir, 'storage', 'message', 'oc_ses_1'), { recursive: true })
    mkdirSync(join(ocDir, 'storage', 'part', 'm1'), { recursive: true })
    mkdirSync(join(ocDir, 'storage', 'part', 'm2'), { recursive: true })
    writeFileSync(join(ocDir, 'storage', 'session', 'proj1', 'oc_ses_1.json'), JSON.stringify({ id: 'oc_ses_1', title: 'OpenCode Rich', directory: '/work/oc', time: { created: 1700000000000, updated: 1700000010000 } }))
    writeFileSync(join(ocDir, 'storage', 'message', 'oc_ses_1', 'm1.json'), JSON.stringify({ id: 'm1', role: 'user', time: { created: 1700000001000 } }))
    writeFileSync(join(ocDir, 'storage', 'message', 'oc_ses_1', 'm2.json'), JSON.stringify({ id: 'm2', role: 'assistant', modelID: 'gpt-5', time: { created: 1700000002000 } }))
    writeFileSync(join(ocDir, 'storage', 'part', 'm1', 'p1.json'), JSON.stringify({ type: 'text', text: 'Check tests' }))
    writeFileSync(join(ocDir, 'storage', 'part', 'm2', 'p1.json'), JSON.stringify({ type: 'reasoning', text: 'Let me run vitest' }))
    writeFileSync(join(ocDir, 'storage', 'part', 'm2', 'p2.json'), JSON.stringify({ type: 'tool', callID: 'tc1', tool: 'bash', state: { status: 'completed', input: { command: 'npm test' }, output: 'All green' } }))
    writeFileSync(join(ocDir, 'storage', 'part', 'm2', 'p3.json'), JSON.stringify({ type: 'text', text: 'Tests passed!' }))
    const ocBatch = importOpenCodeStoreTranscript(ocDir, 'oc_ses_1', { sessionId: 'ses_oc_1', engineRef: 'oc_ses_1' })
    assert.ok(ocBatch)
    SessionImportHistoryResultSchema.parse(sanitizeImportedBatch(ocBatch!))
    assert.equal(ocBatch!.title, 'OpenCode Rich')
    assert.equal(ocBatch!.cwd, '/work/oc')
    assert.ok(ocBatch!.events.some((e) => e.kind === 'reasoning'))
    assert.ok(ocBatch!.events.some((e) => e.kind === 'tool_call_started'))
    assert.ok(ocBatch!.events.some((e) => e.kind === 'tool_call_ended'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('DeviceNode default autoSync (omitted) and includePreexisting: true NEVER auto-import any external session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-no-auto-import-'))
  const homeDir = join(dir, 'home')
  const stateDir = join(dir, 'state')
  const workDir = join(dir, 'work')
  const claudeRoot = join(homeDir, '.claude')
  const projDir = join(claudeRoot, 'projects', 'p1')
  mkdirSync(projDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(workDir, { recursive: true })
  writeFileSync(join(projDir, 'ext-never-auto.jsonl'), JSON.stringify({
    type: 'user', sessionId: 'ext-never-auto', cwd: workDir, timestamp: new Date().toISOString(),
    message: { role: 'user', content: 'Should never auto import' },
  }) + '\n')

  const hub = await FakeHub.start()
  hub.pairCodes.add('pair-no-auto-1')
  const stubAdapter: AgentAdapter = {
    kind: 'claude',
    detect: async () => ({ found: true, path: '/usr/bin/claude', signedIn: 'yes' }),
    listModels: async () => [],
    defaultModel: () => undefined,
    capabilities: () => ({ fork: 'none', ask: [], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: true, resume: true, transport: 'cli', commands: false }),
    open: async () => { throw new Error('must not auto-open') },
    dispose: async () => undefined,
  }
  const node = new DeviceNode({
    hubUrl: hub.url,
    stateDir,
    homeDir,
    locations: {
      home: { path: homeDir, source: 'default' },
      vault: { path: join(dir, 'vault'), source: 'default' },
      workspace: { path: workDir, source: 'default' },
      shellData: { path: join(dir, 'shell'), source: 'default' },
    },
    store: fileTokenStore(join(stateDir, 'token.json')),
    device: { name: 'NoAutoMac', platform: 'macos', os: { name: 'macOS' }, app: { name: 'test', version: '0.1.0' } },
    agents: [{ id: 'claude', name: 'Claude', adapter: stubAdapter }],
    // Intentionally omit `autoSync` AND pass legacy `includePreexisting: true` — both must be ignored!
    discovery: { claude: claudeRoot, homeDir, includePreexisting: true },
    discoveryIntervalMs: 0,
  })
  try {
    await node.link.pair('pair-no-auto-1')
    await node.start()
    await waitFor(() => hub.hellos.length === 1, 4_000, 'hello')
    await new Promise((r) => setTimeout(r, 120))
    assert.equal(await node.syncDiscovered(), 0)
    assert.equal(hub.synced.length, 0, 'ZERO sessions may be auto-synced when autoSync is not explicitly true')
    const disc = await node.discoverExternalSessions({ limit: 50 })
    assert.equal(disc.sessions.some((s) => s.engineRef === 'ext-never-auto'), true, 'manual discovery still finds it')
    assert.equal(disc.total, 1)
  } finally {
    await node.stop()
    await hub.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
