import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  importClaudeTranscript,
  importCodexRollout,
  listCodexStoreSessions,
  mirrorCodexThread,
  updateCodexStoreTitle,
  writeClaudeCustomTitle,
} from '../src/discovery/index.ts'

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
