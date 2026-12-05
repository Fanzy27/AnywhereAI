import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeEnv, stopShared } from './helpers.ts'
import {
  mergeMemoryMarkdown,
  trySmartDocMerge,
  allocateConflictCopyPath,
  type MigrationBundle,
  type MigrationReport,
  type HubDataSummary,
  type MigrationPreview,
} from '../src/index.ts'

after(async () => { await stopShared() })

function tmpDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

const VALID_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
  'base64',
)

test('pure helpers: mergeMemoryMarkdown is idempotent, trySmartDocMerge falls back cleanly, allocateConflictCopyPath avoids collisions', () => {
  const remote = '---\ntype: memory\n---\n# 总管记忆\n\n- 用户偏好 TypeScript\n'
  const local = '---\ntype: memory\n---\n# 总管记忆\n\n- 用户偏好 TypeScript\n- 正在开发迁移向导\n'
  const m1 = mergeMemoryMarkdown(remote, local, '2026-12-05', 'MacBook')
  assert.equal(m1.changed, true)
  assert.match(m1.body, /正在开发迁移向导/)
  assert.match(m1.body, /来自MacBook的合并记录（2026-12-05）/)
  // Idempotent on second run
  const m2 = mergeMemoryMarkdown(m1.body, local, '2026-12-05', 'MacBook')
  assert.equal(m2.changed, false)
  assert.equal(m2.body, m1.body)

  // Non-overlapping merge3 succeeds when sharing a common header
  const baseHeader = '---\ntype: note\ncreated: 2026-12-05\n---\n# 方案\n\n'
  const smartOk = trySmartDocMerge(
    'notes/plan',
    baseHeader + '## 服务器记录\n内容A\n',
    baseHeader + '## 服务器记录\n内容A\n\n## 本地补充\n内容B\n',
    '2026-12-05',
  )
  assert.ok(smartOk && smartOk.merged)
  assert.match(smartOk.body, /内容B/)

  // Overlapping conflict returns null (never raw <<<<<<<)
  const smartConflict = trySmartDocMerge(
    'notes/plan',
    baseHeader + '结论：选方案 A\n',
    baseHeader + '结论：选方案 B\n',
    '2026-12-05',
  )
  assert.equal(smartConflict, null)

  // Conflict copy path allocates cleanly and reuses identical body idempotently
  const existing = new Map<string, { body: string }>([
    ['notes/idea', { body: 'remote' }],
    ['notes/idea-local-2026-12-05', { body: 'older copy' }],
  ])
  const p1 = allocateConflictCopyPath('notes/idea', 'local body', '2026-12-05', existing, new Set())
  assert.equal(p1, 'notes/idea-local-2026-12-05-2')
  existing.set(p1, { body: 'local body' })
  const p2 = allocateConflictCopyPath('notes/idea', 'local body', '2026-12-05', existing, new Set())
  assert.equal(p2, p1)
})

test('end-to-end Local Hub -> Remote Hub migration: summary, preview, keep_both + Chief handoff, secret re-encryption, and idempotency', async () => {
  const localDataDir = tmpDir('aa-mig-local-')
  const remoteDataDir = tmpDir('aa-mig-remote-')
  const localEnv = await makeEnv({ AA_DATA_DIR: localDataDir, AA_SOURCE_SECRET_KEY: 'local-secret-key-aaa' })
  const remoteEnv = await makeEnv({ AA_DATA_DIR: remoteDataDir, AA_SOURCE_SECRET_KEY: 'remote-secret-key-bbb' })

  try {
    // 1. Fresh hubs report hasUserData = false
    const emptyLocal = await localEnv.http('GET', '/api/v1/migration/summary')
    assert.equal(emptyLocal.status, 200)
    assert.equal((emptyLocal.body.summary as HubDataSummary).hasUserData, false)

    // 2. Populate LOCAL Hub with docs, memory, folder, image asset, Chief session + events, project, task, source (with secret), rule, watcher, reminder, MCP (with secret), builtin bot rule
    const localDev = await localEnv.pairDevice('local-mac', 'device', 'full')
    const remoteDev = await remoteEnv.pairDevice('local-mac-on-remote', 'device', 'full')

    await localEnv.http('POST', '/api/v1/docs/folders', { body: { path: 'notes/local-dir' } })
    const localCommit = await localEnv.http('POST', '/api/v1/docs/commit', {
      body: {
        session: 'ui',
        lang: 'zh',
        writes: [
          { path: 'notes/local-only', body: '---\ntype: note\ncreated: 2026-12-05\nsummary: 本地笔记\n---\n# 本地独有笔记\n\n本地记录内容。\n' },
          { path: 'notes/shared', body: '---\ntype: note\ncreated: 2026-12-05\nsummary: 共同文档\n---\n# 共同文档\n\n本地版本的结论。\n' },
          { path: 'bots/chief/memory', body: '---\ntype: bot-memory\nbot_id: chief\nbot_name: Anywhere\ncreated: 2026-12-05\nupdated: 2026-12-05\nsummary: 总管长期记忆\n---\n# 总管记忆\n\n## 专属长期要求\n- 本地偏好：早上 9 点看简报\n\n## 常用工作偏好与经验\n- 用中文回答\n' },
        ],
      },
    })
    assert.equal(localCommit.status, 200, JSON.stringify(localCommit.body))

    // Save binary image asset in local Hub
    await localEnv.hub.docAssets!.save({
      path: 'notes/assets/local-pic.png',
      data: VALID_PNG,
      mediaType: 'image/png',
      session: 'ui',
    })

    // Seed local Chief session + events
    const t0 = Date.now() - 60_000
    await localEnv.db.query(
      `INSERT INTO sessions (id, agent_id, device_id, title, state, started_by, writes, kind, turn_count, turn_active, last_seq, created_at, last_at)
       VALUES ('ses_local_chief', 'dsh', $1, 'Anywhere 总管', 'idle', 'you', true, 'normal', 2, false, 4, $2, $3)`,
      [localDev.deviceId, t0, t0 + 10_000],
    )
    await localEnv.db.query(
      `INSERT INTO session_events (session_id, seq, agent_path, kind, payload, received_at) VALUES
       ('ses_local_chief', 1, '[]', 'user_message', '{"input":"帮我规划 Q4 路线图"}', $1),
       ('ses_local_chief', 2, '[]', 'assistant_message', '{"text":"已整理三个核心里程碑。"}', $2),
       ('ses_local_chief', 3, '[]', 'turn_ended', '{"outcome":{"kind":"completed"}}', $3)`,
      [t0 + 1000, t0 + 2000, t0 + 3000],
    )

    // Seed local project, task, source (with encrypted secret), rule, watcher, reminder, MCP (with secret), builtin bot rule
    await localEnv.db.query(
      `INSERT INTO projects (id, name, slug, description, status, device_id, root_path, default_permission, routing_hint, autonomy_mode, status_summary, created_at, updated_at)
       VALUES ('prj_loc_1', '本地项目', 'local-proj', '本地描述', 'active', $1, '/Users/demo/local-proj', 'full', '', 'auto_low_risk', '', $2, $2)`,
      [localDev.deviceId, t0],
    )
    await localEnv.db.query(
      `INSERT INTO tasks (id, title, goal, state, device_id, done_when, session_ids, created_by, origin, started_at, updated_at)
       VALUES ('tk_loc_1', '整理测试报告', '完成性能回归', 'running', $1, '["测试全绿"]'::jsonb, '["ses_old"]'::jsonb, 'chief', 'chief', $2, $2)`,
      [localDev.deviceId, t0],
    )
    const localSrcSecret = localEnv.hub.sources!.service.vault.encryptJson({ botToken: 'xoxb-local-secret-token' })
    await localEnv.db.query(
      `INSERT INTO information_sources (id, kind, name, paused, retention_days, stale_after_minutes, cloud_analysis, token_hash, created_at, updated_at, connection_mode, placement, provider, connector_config, connector_secret_enc)
       VALUES ('src_loc_1', 'slack', '本地工作群', false, 30, 60, false, 'hash_loc_src_1', $1, $1, 'cloud', 'cloud', 'slack_bot', '{"channel":"C123"}'::jsonb, $2)`,
      [t0, localSrcSecret],
    )
    await localEnv.db.query(
      `INSERT INTO proactive_rules (id, enabled, name, trigger_kind, condition, action, quiet, priority, created_at, updated_at)
       VALUES ('rule_loc_1', true, '每日巡检', 'schedule', '{"time":"09:00"}'::jsonb, '{"kind":"wake","text":"检查今日事项"}'::jsonb, false, 60, $1, $1)`,
      [t0],
    )
    await localEnv.db.query(
      `INSERT INTO watchers (id, name, enabled, every_minutes, cooldown_minutes, max_wakes_per_day, priority, quiet_bypass, evaluator_kind, config, state, last_status, created_by, created_at, updated_at)
       VALUES ('wat_loc_1', '价格监控', true, 30, 60, 5, 82, false, 'trigger_only', '{}'::jsonb, '{}'::jsonb, 'idle', 'user', $1, $1)`,
      [t0],
    )
    await localEnv.db.query(
      `INSERT INTO reminders (id, title, body, due_at, status, created_at)
       VALUES ('rem_loc_1', '提交报销', '周五前提交', $1, 'pending', $2)`,
      [Date.now() + 86_400_000, t0],
    )
    await localEnv.db.query(
      `INSERT INTO mcp_servers (id, slug, name, enabled, transport, url, auth_type, auth_config_json, auth_status, connection_status, created_at, updated_at)
       VALUES ('mcp_loc_1', 'github-mcp', 'GitHub MCP', true, 'streamable-http', 'https://mcp.example.com', 'bearer', '{}'::jsonb, 'authorized', 'unknown', $1, $1)`,
      [t0],
    )
    const localMcpSecret = localEnv.hub.sources!.service.vault.encryptJson({ token: 'ghp_local_mcp_secret' })
    await localEnv.db.query(
      `INSERT INTO mcp_server_credentials (server_id, secrets_enc, updated_at) VALUES ('mcp_loc_1', $1, $2)`,
      [localMcpSecret, t0],
    )
    await localEnv.http('PUT', '/api/v1/builtin-bots/reporter/rules', { body: { prompt: '简报控制在 300 字以内', enabled: true } })
    await localEnv.http('PUT', '/api/v1/server/chief-model', {
      body: { protocol: 'openai', wireApi: 'openai-completions', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-local-12345678', primaryModel: 'gpt-4.1', models: ['gpt-4.1'] },
    })

    // 3. Populate REMOTE Hub with its own docs, memory, Chief session, and different Model API
    const remoteCommit = await remoteEnv.http('POST', '/api/v1/docs/commit', {
      body: {
        session: 'ui',
        lang: 'zh',
        writes: [
          { path: 'notes/remote-only', body: '---\ntype: note\ncreated: 2026-12-05\nsummary: 服务器笔记\n---\n# 服务器独有笔记\n\n云端内容。\n' },
          { path: 'notes/shared', body: '---\ntype: note\ncreated: 2026-12-05\nsummary: 共同文档\n---\n# 共同文档\n\n服务器版本的结论。\n' },
          { path: 'bots/chief/memory', body: '---\ntype: bot-memory\nbot_id: chief\nbot_name: Anywhere\ncreated: 2026-12-05\nupdated: 2026-12-05\nsummary: 总管长期记忆\n---\n# 总管记忆\n\n## 专属长期要求\n- 服务器偏好：晚上 10 点复盘\n\n## 常用工作偏好与经验\n- 保留周报模板\n' },
        ],
      },
    })
    assert.equal(remoteCommit.status, 200, JSON.stringify(remoteCommit.body))
    await remoteEnv.db.query(
      `INSERT INTO sessions (id, agent_id, device_id, title, state, started_by, writes, kind, turn_count, turn_active, last_seq, created_at, last_at)
       VALUES ('ses_remote_chief', 'dsh', $1, 'Anywhere 总管', 'idle', 'you', true, 'normal', 3, false, 3, $2, $3)`,
      [remoteDev.deviceId, t0, t0 + 20_000],
    )
    await remoteEnv.http('PUT', '/api/v1/server/chief-model', {
      body: { protocol: 'anthropic', wireApi: 'anthropic-messages', baseUrl: 'https://api.anthropic.com', apiKey: 'sk-ant-remote-12345678', primaryModel: 'claude-sonnet-4', models: ['claude-sonnet-4'] },
    })

    // 4. Verify summaries on both Hubs
    const localSumRes = await localEnv.http('GET', '/api/v1/migration/summary')
    const remoteSumRes = await remoteEnv.http('GET', '/api/v1/migration/summary')
    const localSum = localSumRes.body.summary as HubDataSummary
    const remoteSum = remoteSumRes.body.summary as HubDataSummary
    assert.equal(localSum.hasUserData, true)
    assert.equal(remoteSum.hasUserData, true)
    assert.equal(localSum.docs.userDocs, 3)
    assert.equal(localSum.chief.turnCount, 2)
    assert.equal(localSum.structured.projects, 1)
    assert.equal(localSum.structured.mcpServers, 1)
    assert.equal(remoteSum.chief.modelName, 'claude-sonnet-4')

    // 5. Export from LOCAL Hub and preview against REMOTE Hub
    const exportRes = await localEnv.http('POST', '/api/v1/migration/export', {
      body: { includeSecrets: true, includeInlineAssets: true, sourceLabel: 'My-MacBook' },
    })
    assert.equal(exportRes.status, 200)
    const bundle = exportRes.body.bundle as MigrationBundle
    assert.equal(bundle.version, 1)
    assert.equal(bundle.chiefSessions.length, 1)
    assert.equal(bundle.chiefSessions[0]!.turnDigest.length, 1)
    assert.equal(bundle.assets.length, 1)
    assert.ok(bundle.assets[0]!.dataBase64, 'small PNG asset should be inlined')

    const previewRes = await remoteEnv.http('POST', '/api/v1/migration/preview', { body: { bundle } })
    assert.equal(previewRes.status, 200)
    const preview = previewRes.body.preview as MigrationPreview
    assert.ok(preview.docs.localOnly.includes('notes/local-only'))
    assert.ok(preview.docs.remoteOnly.includes('notes/remote-only'))
    assert.ok(preview.docs.conflicts.some((c) => c.path === 'notes/shared'))
    assert.equal(preview.chief.hasConflict, true)
    assert.equal(preview.model.differs, true)

    // 6. Apply `server_only` first -> touches nothing on remote
    const noopRes = await remoteEnv.http('POST', '/api/v1/migration/apply', {
      body: { bundle, options: { strategy: 'server_only' } },
    })
    assert.equal(noopRes.status, 200)
    assert.equal((noopRes.body.report as MigrationReport).docs.imported, 0)

    // 7. Apply `merge` with `keep_both` + `keep_server_handoff`
    const applyRes = await remoteEnv.http('POST', '/api/v1/migration/apply', {
      body: {
        bundle,
        options: {
          strategy: 'merge',
          docConflictPolicy: 'keep_both',
          chiefPolicy: 'keep_server_handoff',
          modelPolicy: 'keep_server',
          targetDeviceId: remoteDev.deviceId,
          sourceLabel: 'My-MacBook',
        },
      },
    })
    assert.equal(applyRes.status, 200)
    const report = applyRes.body.report as MigrationReport
    assert.equal(report.docs.imported, 1) // notes/local-only
    assert.equal(report.docs.conflictCopies.length, 1)
    assert.equal(report.docs.conflictCopies[0]!.originalPath, 'notes/shared')
    assert.equal(report.docs.assetsImported, 1)
    assert.equal(report.structured.projectsImported, 1)
    assert.equal(report.structured.tasksImported, 1)
    assert.equal(report.structured.sourcesImported, 1)
    assert.equal(report.structured.rulesImported, 1)
    assert.equal(report.structured.watchersImported, 1)
    assert.equal(report.structured.remindersImported, 1)
    assert.equal(report.structured.mcpImported, 1)
    assert.equal(report.structured.settingsUpdated, true)
    assert.equal(report.chief.archivedSessionIds.length, 1)
    assert.ok(report.chief.handoffDocPath?.startsWith('archive/local-chief-handoff-'))
    assert.equal(report.chief.memoryMerged, true)
    assert.equal(report.chief.wakeEnqueued, true)
    assert.ok(report.backupFile && existsSync(join(remoteDataDir, 'backups', report.backupFile)))

    // Verify server original `notes/shared` was preserved AND conflict copy has local content
    const sharedRemote = (await remoteEnv.db.query<{ body: string }>("SELECT body FROM documents WHERE path = 'notes/shared'")).rows[0]
    assert.match(sharedRemote!.body, /服务器版本的结论/)
    const sharedCopy = (await remoteEnv.db.query<{ body: string }>('SELECT body FROM documents WHERE path = $1', [report.docs.conflictCopies[0]!.copyPath])).rows[0]
    assert.match(sharedCopy!.body, /本地版本的结论/)

    // Verify `bots/chief/memory` merged both server and local preferences
    const mergedMem = (await remoteEnv.db.query<{ body: string }>("SELECT body FROM documents WHERE path = 'bots/chief/memory'")).rows[0]
    assert.match(mergedMem!.body, /晚上 10 点复盘/)
    assert.match(mergedMem!.body, /早上 9 点看简报/)

    // Verify archived local Chief session exists as read-only (`state = 'archived'`, `device_id IS NULL`) with events
    const archivedSess = (await remoteEnv.db.query<{ state: string; device_id: string | null; title: string }>(
      'SELECT state, device_id, title FROM sessions WHERE id = $1',
      [report.chief.archivedSessionIds[0]],
    )).rows[0]
    assert.equal(archivedSess!.state, 'archived')
    assert.equal(archivedSess!.device_id, null)
    assert.match(archivedSess!.title, /My-MacBook归档/)

    // Verify stale `running` task downgraded to `queued`
    const migTask = (await remoteEnv.db.query<{ state: string }>("SELECT state FROM tasks WHERE title = '整理测试报告'")).rows[0]
    assert.equal(migTask!.state, 'queued')

    // Verify source & MCP secrets were re-encrypted under REMOTE Hub's SecretVault!
    const migSrc = (await remoteEnv.db.query<{ connector_secret_enc: string }>("SELECT connector_secret_enc FROM information_sources WHERE name = '本地工作群'")).rows[0]
    assert.deepEqual(remoteEnv.hub.sources!.service.vault.decryptJson(migSrc!.connector_secret_enc), { botToken: 'xoxb-local-secret-token' })
    const migMcp = (await remoteEnv.db.query<{ secrets_enc: string }>(
      `SELECT c.secrets_enc FROM mcp_server_credentials c JOIN mcp_servers s ON s.id = c.server_id WHERE s.slug = 'github-mcp'`,
    )).rows[0]
    assert.deepEqual(remoteEnv.hub.sources!.service.vault.decryptJson(migMcp!.secrets_enc), { token: 'ghp_local_mcp_secret' })

    // Verify migration_handoff wake exists in chief_wakes
    const wakeRow = (await remoteEnv.db.query<{ kind: string; text: string }>(
      "SELECT kind, text FROM chief_wakes WHERE kind = 'migration_handoff'",
    )).rows[0]
    assert.ok(wakeRow)
    assert.match(wakeRow.text, /My-MacBook迁移交接通知/)

    // 8. Re-applying the exact same bundle is idempotent (no duplicates!)
    const replayRes = await remoteEnv.http('POST', '/api/v1/migration/apply', {
      body: {
        bundle,
        options: {
          strategy: 'merge',
          docConflictPolicy: 'keep_both',
          chiefPolicy: 'keep_server_handoff',
          targetDeviceId: remoteDev.deviceId,
          sourceLabel: 'My-MacBook',
        },
      },
    })
    assert.equal(replayRes.status, 200)
    const replay = replayRes.body.report as MigrationReport
    assert.equal(replay.structured.projectsImported, 0)
    assert.equal(replay.structured.tasksImported, 0)
    assert.equal(replay.structured.sourcesImported, 0)
    assert.equal(replay.structured.rulesImported, 0)
    assert.equal(replay.structured.watchersImported, 0)
    assert.equal(replay.structured.remindersImported, 0)
    assert.equal(replay.structured.mcpImported, 0)
    assert.equal(replay.chief.memoryMerged, false)
    assert.equal(replay.chief.wakeEnqueued, false)
  } finally {
    await localEnv.close()
    await remoteEnv.close()
    rmSync(localDataDir, { recursive: true, force: true })
    rmSync(remoteDataDir, { recursive: true, force: true })
  }
})

test('migration policies: keep_server_archive_only leaves server Chief untouched; local_override backs up & archives remote-only docs', async () => {
  const localDataDir = tmpDir('aa-mig-ov-local-')
  const remoteDataDir = tmpDir('aa-mig-ov-remote-')
  const localEnv = await makeEnv({ AA_DATA_DIR: localDataDir })
  const remoteEnv = await makeEnv({ AA_DATA_DIR: remoteDataDir })

  try {
    const lc = await localEnv.http('POST', '/api/v1/docs/commit', {
      body: {
        session: 'ui',
        lang: 'zh',
        writes: [
          { path: 'notes/a', body: '---\ntype: note\ncreated: 2026-12-05\nsummary: 本地 A\n---\n# 本地 A\n\n本地正文\n' },
          { path: 'bots/chief/memory', body: '---\ntype: bot-memory\nbot_id: chief\nbot_name: Anywhere\ncreated: 2026-12-05\nupdated: 2026-12-05\nsummary: 总管记忆\n---\n# 总管记忆\n\n## 专属长期要求\n- 本地记忆核心\n\n## 常用工作偏好与经验\n- 无\n' },
        ],
      },
    })
    assert.equal(lc.status, 200, JSON.stringify(lc.body))
    const rc = await remoteEnv.http('POST', '/api/v1/docs/commit', {
      body: {
        session: 'ui',
        lang: 'zh',
        writes: [
          { path: 'notes/a', body: '---\ntype: note\ncreated: 2026-12-05\nsummary: 服务器 A\n---\n# 服务器 A\n\n旧服务器正文\n' },
          { path: 'notes/server-extra', body: '---\ntype: note\ncreated: 2026-12-05\nsummary: 服务器独有\n---\n# 服务器独有\n\n保留到归档\n' },
          { path: 'bots/chief/memory', body: '---\ntype: bot-memory\nbot_id: chief\nbot_name: Anywhere\ncreated: 2026-12-05\nupdated: 2026-12-05\nsummary: 总管记忆\n---\n# 总管记忆\n\n## 专属长期要求\n- 服务器旧记忆\n\n## 常用工作偏好与经验\n- 无\n' },
        ],
      },
    })
    assert.equal(rc.status, 200, JSON.stringify(rc.body))

    const exp = await localEnv.http('POST', '/api/v1/migration/export', { body: { includeSecrets: false } })
    const bundle = exp.body.bundle as MigrationBundle

    // A) keep_server_archive_only: does NOT modify server Chief memory and does NOT enqueue wake
    const archOnlyRes = await remoteEnv.http('POST', '/api/v1/migration/apply', {
      body: {
        bundle,
        options: {
          strategy: 'merge',
          docConflictPolicy: 'prefer_server',
          chiefPolicy: 'keep_server_archive_only',
        },
      },
    })
    assert.equal(archOnlyRes.status, 200)
    const archReport = archOnlyRes.body.report as MigrationReport
    assert.equal(archReport.chief.memoryMerged, false)
    assert.equal(archReport.chief.wakeEnqueued, false)
    const memAfterArchOnly = (await remoteEnv.db.query<{ body: string }>("SELECT body FROM documents WHERE path = 'bots/chief/memory'")).rows[0]
    assert.match(memAfterArchOnly!.body, /服务器旧记忆/)
    assert.doesNotMatch(memAfterArchOnly!.body, /本地记忆核心/)

    // B) local_override + replace_with_local_handoff: creates backup snapshot, archives remote-only doc, backs up server Chief memory, replaces docs
    const ovRes = await remoteEnv.http('POST', '/api/v1/migration/apply', {
      body: {
        bundle,
        options: {
          strategy: 'local_override',
          docConflictPolicy: 'prefer_local',
          chiefPolicy: 'replace_with_local_handoff',
          archiveRemoteOnlyDocsOnOverride: true,
          createBackup: true,
        },
      },
    })
    assert.equal(ovRes.status, 200)
    const ovReport = ovRes.body.report as MigrationReport
    assert.equal(ovReport.docs.updated, 1)
    assert.equal(ovReport.docs.archivedRemoteOnly, 1)
    assert.ok(ovReport.chief.serverMemoryBackupPath?.startsWith('archive/server-chief-before-migration-'))
    assert.equal(ovReport.chief.memoryMerged, true)
    assert.equal(ovReport.chief.wakeEnqueued, true)

    const aAfter = (await remoteEnv.db.query<{ body: string }>("SELECT body FROM documents WHERE path = 'notes/a'")).rows[0]
    assert.match(aAfter!.body, /本地正文/)
    const serverExtraOrig = (await remoteEnv.db.query<{ path: string }>("SELECT path FROM documents WHERE path = 'notes/server-extra'")).rows[0]
    assert.equal(serverExtraOrig, undefined)
    const serverExtraArchived = (await remoteEnv.db.query<{ path: string }>("SELECT path FROM documents WHERE path LIKE 'archive/server-before-migration-%/notes/server-extra'")).rows[0]
    assert.ok(serverExtraArchived, 'remote-only doc must be safely archived instead of permanently deleted')

    const backups = readdirSync(join(remoteDataDir, 'backups')).filter((f) => f.startsWith('pre-migration-'))
    assert.ok(backups.length >= 1)
  } finally {
    await localEnv.close()
    await remoteEnv.close()
    rmSync(localDataDir, { recursive: true, force: true })
    rmSync(remoteDataDir, { recursive: true, force: true })
  }
})
