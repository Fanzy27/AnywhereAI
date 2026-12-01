import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseTodos } from '@anywhereai/docs'
import { makeEnv, nodeHello, TestDevice, type Env } from './helpers.ts'

const ROOT_GUIDE = '---\ntype: guide\ncreated: 2026-12-01\n---\n# Root Guide\nRead before writing.\n'
const PROJECTS_GUIDE = '---\ntype: guide\ncreated: 2026-12-01\n---\n# Projects Guide\nKeep project docs valid.\n'

const PROJECT_DOC = [
  '---',
  'type: project',
  'created: 2026-12-01',
  '---',
  '# AnywhereAI',
  '',
  '## 目标',
  '保证文档并发写入与待办追加零丢失。',
  '',
  '## 现状',
  '基线状态：等待排查。',
  '',
  '## 下一步',
  '- 完成端到端并发验证。',
  '',
  '## 待办',
  '- [ ] 既有基线待办 <!-- todo:td_seed01 by=agent -->',
  '',
  '## 近期日志',
  '- 2026-12-01 初始化项目文档',
  '',
].join('\n')

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex')

async function pairChiefToken(env: Env): Promise<string> {
  const code = await env.auth.createPairingCode({ kind: 'admin' }, { role: 'client', agent: true })
  const r = await env.auth.pair(
    {
      protocolVersions: ['1.0'],
      pairingCode: code.pairingCode,
      device: {
        id: 'chief-host-' + Math.random().toString(36).slice(2, 6),
        name: 'chief',
        platform: 'linux',
        os: { name: 'linux' },
        app: { name: 'test', version: '0' },
      },
      client: { kind: 'node', version: '0' },
    },
    '127.0.0.1',
  )
  return r.deviceToken
}

async function mcpCall(env: Env, token: string, name: string, args: Record<string, unknown> = {}) {
  const res = await env.http('POST', '/api/v1/mcp', {
    token,
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  const text = res.body?.result?.content?.[0]?.text
  assert.ok(typeof text === 'string', JSON.stringify(res.body))
  return JSON.parse(text) as Record<string, any>
}

interface E2eHarness {
  root: string
  vaultDir: string
  env: Env
  dev: TestDevice
  projectId: string
  projectBotSessionId: string
  projectBotToken: string
  docFile: string
  /** Simulated native tools wired through real installVaultObserver + multi-adapter HostChannel + core.vault.observe */
  nativeRead(file: string): Promise<string>
  nativeEdit(file: string, oldStr: string, newStr: string, opts?: { beforeWriteHook?: () => Promise<void> }): Promise<any>
  nativeWrite(file: string, content: string): Promise<any>
  cleanup(): Promise<void>
}

async function setupProjectE2e(): Promise<E2eHarness> {
  const root = await mkdtemp(join(tmpdir(), 'aa-vault-concurrent-e2e-'))
  const vaultDir = join(root, 'vault')
  const env = await makeEnv({ AA_VAULT: vaultDir, AA_DATA_DIR: join(root, 'data'), AA_DOC_WRITES_PER_MIN: '500' })
  let dev: TestDevice | undefined
  let chiefAdapter: any
  let projectBotAdapter: any
  const cleanup = async () => {
    await chiefAdapter?.dispose?.().catch(() => {})
    await projectBotAdapter?.dispose?.().catch(() => {})
    dev?.close()
    await env.close()
    await rm(root, { recursive: true, force: true })
  }
  try {
    const seed = await env.http('POST', '/api/v1/docs/commit', {
      body: {
        session: 'system',
        lang: 'zh',
        writes: [
          { path: 'AGENTS.md', body: ROOT_GUIDE },
          { path: 'projects/AGENTS.md', body: PROJECTS_GUIDE },
          { path: 'projects/anywhereai', body: PROJECT_DOC },
        ],
      },
    })
    assert.equal(seed.status, 200, JSON.stringify(seed.body))
    assert.equal(seed.body.ok, true)

    const paired = await env.pairDevice('e2e-host')
    dev = new TestDevice(env, paired.token, 'e2e-host')
    dev.agents = [
      { ...(nodeHello().agents[0] as any), id: 'claude', kind: 'cli', name: 'Claude' },
      { ...(nodeHello().agents[0] as any), id: 'chief', kind: 'super', name: 'Anywhere' },
    ]
    const botId = 'bot_anywhereai'
    dev.handlers.set('node.bot.create', (p: any) => ({
      agent: {
        ...(nodeHello().agents[0] as any),
        id: botId,
        kind: 'server-bot',
        name: p.name,
        engine: { runtime: 'dsh', model: 'deepseek-chat' },
      },
    }))
    dev.handlers.set('node.session.open', (p: any) => ({
      session: { id: p.sessionId, agentId: p.agentId, title: p.title ?? '', state: 'idle', startedBy: p.startedBy ?? 'you', writes: p.writes },
    }))
    dev.handlers.set('node.session.list', () => ({ sessions: [] }))
    await dev.connect()

    const chiefToken = await pairChiefToken(env)
    const created = await env.http('POST', '/api/v1/projects', {
      body: {
        deviceId: paired.deviceId,
        rootPath: '/work/anywhereai',
        name: 'AnywhereAI',
        slug: 'anywhereai',
        enableBot: true,
        docMode: 'existing',
        docPath: 'projects/anywhereai',
      },
    })
    assert.equal(created.status, 201, JSON.stringify(created.body))
    const project = created.body.project
    const prov = await env.http('POST', '/api/v1/chief/project-bot', {
      token: chiefToken,
      body: { agentId: project.botAgentId, projectId: project.id },
    })
    assert.equal(prov.status, 200, JSON.stringify(prov.body))
    const projectBotToken = prov.body.token as string
    const projectBotSessionId = project.botSessionId as string

    // Wire REAL HostChannel + multi-adapter (Chief FIRST, Project Bot SECOND) + REAL installVaultObserver
    const { HostChannel } = await import('../../../agents/runtime/channel.mjs' as string) as any
    const { createDshAdapter } = await import('../../../agents/runtime/adapter.mjs' as string) as any
    const { installVaultObserver } = await import('../../../agents/runtime/vault-observer.mjs' as string) as any

    const pendingObserve = new Map<string, { resolve: (v: any) => void }>()
    const fakeChild = Object.assign(new EventEmitter(), {
      connected: true,
      exitCode: null,
      send(msg: any, cb?: (err?: Error | null) => void) {
        if (msg?.type === 'request') {
          const engineRef = msg.params?.botId === botId ? 'native:project-bot' : 'native:chief'
          queueMicrotask(() => fakeChild.emit('message', { type: 'response', id: msg.id, value: { engineRef } }))
        } else if (msg?.type === 'vault-observation-result' && typeof msg.requestId === 'string') {
          const p = pendingObserve.get(msg.requestId)
          if (p) { pendingObserve.delete(msg.requestId); p.resolve(msg) }
        }
        cb?.(null)
        return true
      },
      kill() {},
    })
    const channel = new HostChannel(fakeChild)
    fakeChild.emit('message', { type: 'ready' })

    const liveDev = dev
    const observeVault = (params: any) => liveDev.rpc('core.vault.observe', params)
    class StubDraftEmitter { emit() {} }
    chiefAdapter = createDshAdapter({ channel, DraftEmitter: StubDraftEmitter, role: 'chief', observeVault })
    projectBotAdapter = createDshAdapter({ channel, DraftEmitter: StubDraftEmitter, role: 'chief', fixedBotId: botId, observeVault })

    await dev.upsertSession('ses_chief_main', { agentId: 'chief' })
    await chiefAdapter.open({ sessionId: 'ses_chief_main', cwd: vaultDir })
    await projectBotAdapter.open({ sessionId: projectBotSessionId, cwd: vaultDir })

    let preExec: ((exec: any, next: () => Promise<any>) => Promise<any>) | undefined
    let postExec: ((exec: any, result: any, next: () => Promise<any>) => Promise<any>) | undefined
    const hostCtx = {
      on(name: string, fn: any) {
        if (name === 'tools/pre-execute') preExec = fn
        if (name === 'tools/post-execute') postExec = fn
      },
    }
    const emitFromHost = (msg: any) => { fakeChild.emit('message', msg) }
    const requestObserve = (payload: any) => new Promise((resolve) => {
      const requestId = randomUUID()
      pendingObserve.set(requestId, { resolve })
      emitFromHost({ type: 'vault-observation', requestId, ...payload })
    })
    installVaultObserver(hostCtx, { root: vaultDir, emit: emitFromHost, requestObserve })

    const docFile = join(vaultDir, 'projects/anywhereai.md')

    const nativeRead = async (file: string): Promise<string> => {
      const content = await readFile(file, 'utf8')
      const lines = content.split('\n').map((text, i) => ({ number: i + 1, text }))
      const exec = { name: 'read', callId: 'read-' + randomUUID(), agent: { id: 'native:project-bot' }, arguments: { file_path: file } }
      await postExec!(exec, { isError: false, value: { path: file, lines } }, async () => ({ kind: 'allow' }))
      return content
    }

    const nativeEdit = async (file: string, oldStr: string, newStr: string, opts?: { beforeWriteHook?: () => Promise<void> }): Promise<any> => {
      const exec = { name: 'edit', callId: 'edit-' + randomUUID(), agent: { id: 'native:project-bot' }, arguments: { file_path: file } }
      await preExec!(exec, async () => ({ kind: 'allow' }))
      const before = await readFile(file, 'utf8')
      assert.ok(before.includes(oldStr), `expected "${oldStr}" in file before edit`)
      const after = before.replace(oldStr, newStr)
      if (opts?.beforeWriteHook) await opts.beforeWriteHook()
      await writeFile(file, after, 'utf8')
      return postExec!(exec, { isError: false, value: { path: file, before, after } }, async () => ({ kind: 'allow' }))
    }

    const nativeWrite = async (file: string, content: string): Promise<any> => {
      const exec = { name: 'write', callId: 'write-' + randomUUID(), agent: { id: 'native:project-bot' }, arguments: { file_path: file } }
      await preExec!(exec, async () => ({ kind: 'allow' }))
      const before = await readFile(file, 'utf8').catch(() => null)
      await writeFile(file, content, 'utf8')
      return postExec!(exec, { isError: false, value: { path: file, operation: before === null ? 'create' : 'update', before, after: content } }, async () => ({ kind: 'allow' }))
    }

    // Read required AGENTS.md guides synchronously through the real multi-adapter channel
    await nativeRead(join(vaultDir, 'AGENTS.md'))
    await nativeRead(join(vaultDir, 'projects/AGENTS.md'))

    return {
      root,
      vaultDir,
      env,
      dev,
      projectId: project.id,
      projectBotSessionId,
      projectBotToken,
      docFile,
      nativeRead,
      nativeEdit,
      nativeWrite,
      cleanup,
    }
  } catch (err) {
    await cleanup()
    throw err
  }
}

async function commitServerTodo(
  h: E2eHarness,
  opts: { text: string; prio?: string; notes?: string },
): Promise<{ ok: boolean; todo_id?: string; revision?: number; detail_doc?: string; code?: string; details?: any }> {
  const slug = `todo-${randomUUID().slice(0, 8)}`
  const todoId = `td_${slug.slice(-8)}`
  const detailPath = `projects/anywhereai/${slug}`
  const prioTag = opts.prio ? ` @prio(${opts.prio})` : ''
  const detailBody = [
    '---',
    'type: note',
    'created: 2026-12-01',
    '---',
    `# ${opts.text}`,
    '',
    '## 背景与说明',
    opts.notes ?? opts.text,
    '',
    '## 关联文档',
    '- [[projects/anywhereai]]',
    '',
  ].join('\n')

  for (let attempt = 0; attempt < 4; attempt++) {
    const cur = (await h.env.http('GET', '/api/v1/docs/projects/anywhereai')).body.doc
    const body = String(cur.body)
    const sectionIdx = body.indexOf('## 待办')
    const nextSec = sectionIdx >= 0 ? body.indexOf('\n## ', sectionIdx + 5) : -1
    const todoLine = `- [ ] ${opts.text} [[${detailPath}|详情]]${prioTag} <!-- todo:${todoId} by=agent -->`
    const updated = nextSec >= 0
      ? body.slice(0, nextSec).trimEnd() + '\n' + todoLine + '\n\n' + body.slice(nextSec + 1)
      : body.trimEnd() + '\n' + todoLine + '\n'
    const res = await h.env.http('POST', '/api/v1/docs/commit', {
      body: {
        session: 'ui',
        lang: 'zh',
        description: `server todo (${slug})`,
        writes: [
          { path: detailPath, body: detailBody, base_revision: 0 },
          { path: 'projects/anywhereai', body: updated, base_revision: cur.revision },
        ],
      },
    })
    if (res.status === 200 && res.body.ok) {
      await (h.env.core.vault as any).syncFromDbOnce()
      const after = (await h.env.http('GET', '/api/v1/docs/projects/anywhereai')).body.doc
      const parsed = parseTodos('projects/anywhereai', after.body, { defaultProject: 'anywhereai' })
      const added = parsed.find((t) => t.text.includes(opts.text))
      return { ok: true, todo_id: added?.id, revision: after.revision, detail_doc: detailPath }
    }
    if (res.body?.code !== 'E_CONFLICT') {
      return { ok: false, code: res.body?.code ?? 'E_CONFLICT', details: res.body }
    }
  }
  return { ok: false, code: 'E_CONFLICT' }
}

test('E2E: interleaved native edit (local replace + full save) overlapping two consecutive server-side todo commits preserves BOTH todos, detail docs, and file edit in DB and disk', async () => {
  const h = await setupProjectE2e()
  try {
    // Verify retired project_todo_add MCP tool is removed
    const retired = await mcpCall(h.env, h.projectBotToken, 'project_todo_add', { text: 'retired' })
    assert.equal(retired.ok, false)
    assert.equal(retired.code, 'E_UNSUPPORTED_METHOD')

    let todo1: any
    let todo2: any

    // Simulate the exact field race:
    // 1. Native `edit` reads rev 1 (PROJECT_DOC) into memory and prepares its local replacement.
    // 2. BEFORE `edit` writes back and observes, TWO server-side todo commits bump consecutive
    //    revisions (rev 2 and rev 3) with companion detail docs (projects/anywhereai/todo-*.md).
    // 3. `edit` writes its stale whole-file replacement back to disk and fires tools/post-execute.
    const editDecision = await h.nativeEdit(
      h.docFile,
      '基线状态：等待排查。',
      '基线状态：文件工具已完成局部替换保存。',
      {
        beforeWriteHook: async () => {
          todo1 = await commitServerTodo(h, {
            text: '修复并发覆盖导致待办行丢失（1）',
            prio: 'high',
            notes: '复现并验证 rev+1 与详情文档同步落盘。',
          })
          assert.equal(todo1.ok, true, JSON.stringify(todo1))
          assert.ok(todo1.detail_doc)

          todo2 = await commitServerTodo(h, {
            text: '修复并发覆盖导致待办行丢失（2）',
            prio: 'medium',
            notes: '连续两次追加，验证修订号连续递增且不丢失。',
          })
          assert.equal(todo2.ok, true, JSON.stringify(todo2))
          assert.equal(todo2.revision, todo1.revision + 1, 'two consecutive todo appends produce consecutive revisions')
          assert.ok(todo2.detail_doc)
        },
      },
    )

    assert.equal(editDecision.kind, 'allow', JSON.stringify(editDecision))
    assert.ok(
      Array.isArray(editDecision.additionalContexts)
      && editDecision.additionalContexts.some((c: any) =>
        c && typeof c === 'object'
        && c.role === 'user'
        && typeof c.id === 'string'
        && c.source?.kind === 'anywhere-vault-feedback'
        && Array.isArray(c.content)
        && c.content.some((b: any) => b?.type === 'text' && String(b.text).includes('三方合并')),
      ),
      'agent receives explicit merge notice as a valid DSH UserMessage object',
    )

    // Verify Postgres DB has ALL THREE changes (file edit + todo1 + todo2)
    const dbDoc = (await h.env.http('GET', '/api/v1/docs/projects/anywhereai')).body.doc
    const dbTodos = parseTodos('projects/anywhereai', dbDoc.body, { defaultProject: 'anywhereai' })
    assert.ok(dbDoc.body.includes('基线状态：文件工具已完成局部替换保存。'), 'DB must keep file edit')
    assert.ok(dbTodos.some((t) => t.id === todo1.todo_id), 'DB must keep todo 1')
    assert.ok(dbTodos.some((t) => t.id === todo2.todo_id), 'DB must keep todo 2')

    // Verify Vault disk matches DB byte-for-byte and contains ALL THREE changes
    const diskBody = await readFile(h.docFile, 'utf8')
    assert.equal(diskBody, dbDoc.body, 'Vault disk file must match committed DB body')
    assert.ok(diskBody.includes(todo1.todo_id), 'Disk must contain todo 1')
    assert.ok(diskBody.includes(todo2.todo_id), 'Disk must contain todo 2')

    // Verify both detail docs exist in DB and on disk
    for (const det of [todo1.detail_doc, todo2.detail_doc]) {
      assert.equal((await h.env.http('GET', `/api/v1/docs/${det}`)).status, 200)
      const detDisk = await readFile(join(h.vaultDir, `${det}.md`), 'utf8')
      assert.ok(detDisk.includes('[[projects/anywhereai]]'))
    }

    // Subsequent scan must remain clean with zero diagnostics
    await h.env.core.vault!.scan()
    assert.deepEqual(h.env.core.vault!.diagnostics(), [])
  } finally {
    await h.cleanup()
  }
})

test('E2E: stale whole-file write after read + server todo commit merges cleanly instead of clobbering the appended todo', async () => {
  const h = await setupProjectE2e()
  try {
    // 1. Agent reads projects/anywhereai.md (records lastSeen)
    const seenV1 = await h.nativeRead(h.docFile)

    // 2. Server-side commit appends a new todo (bumps DB + disk)
    const added = await commitServerTodo(h, {
      text: '补充整篇保存防覆盖测试',
      notes: '防止旧内容整篇写回把刚加的待办挤掉。',
    })
    assert.equal(added.ok, true, JSON.stringify(added))

    // 3. Agent performs whole-file `write` based on stale `seenV1` (WITHOUT the new todo!)
    const staleWholeWrite = seenV1.replace(
      '- 2026-12-01 初始化项目文档',
      '- 2026-12-01 初始化项目文档\n- 2026-12-01 补充日志（基于旧内容整篇保存）',
    )
    const writeDecision = await h.nativeWrite(h.docFile, staleWholeWrite)
    assert.equal(writeDecision.kind, 'allow', JSON.stringify(writeDecision))

    const dbBody = (await h.env.http('GET', '/api/v1/docs/projects/anywhereai')).body.doc.body
    const diskBody = await readFile(h.docFile, 'utf8')
    assert.equal(diskBody, dbBody)
    assert.ok(dbBody.includes('补充日志（基于旧内容整篇保存）'), 'whole-file write edit preserved')
    assert.ok(dbBody.includes(added.todo_id), 'server todo line preserved across stale whole-file write')
    assert.deepEqual(h.env.core.vault!.diagnostics(), [])
  } finally {
    await h.cleanup()
  }
})

test('E2E: reverse race (disk edited BEFORE server todo commits, before observe arrives) + concurrent todo-section appends preserve both sides', async () => {
  const h = await setupProjectE2e()
  try {
    const baseBody = await readFile(h.docFile, 'utf8')
    // File tool writes BOTH a status edit AND a new todo line at the end of ## 待办 to disk BEFORE observe arrives
    const diskEdited = baseBody
      .replace('基线状态：等待排查。', '基线状态：先落盘的本地编辑。')
      .replace(
        '- [ ] 既有基线待办 <!-- todo:td_seed01 by=agent -->',
        '- [ ] 既有基线待办 <!-- todo:td_seed01 by=agent -->\n- [ ] 文件工具追加的待办',
      )
    await writeFile(h.docFile, diskEdited, 'utf8')

    // Now server-side todo commits on Core while disk has the uncommitted edit!
    const added = await commitServerTodo(h, {
      text: '反向竞态工具待办',
      notes: '验证 syncFromDbOnce 三方合并落盘且返回前确认磁盘存在。',
    })
    assert.equal(added.ok, true, JSON.stringify(added))

    // Immediately after syncFromDbOnce completes, BOTH the uncommitted disk edit AND the new todo MUST be on disk!
    const diskRightAfterTodo = await readFile(h.docFile, 'utf8')
    assert.ok(diskRightAfterTodo.includes('基线状态：先落盘的本地编辑。'), 'uncommitted file edit preserved on disk')
    assert.ok(diskRightAfterTodo.includes('- [ ] 文件工具追加的待办'), 'file-added todo preserved on disk')
    assert.ok(diskRightAfterTodo.includes(added.todo_id!), 'tool-added todo confirmed on disk')

    // Now the delayed observe for the file edit arrives at Core
    const obs = await h.dev.rpc('core.vault.observe', {
      sessionId: h.projectBotSessionId,
      reads: [],
      writes: [{ path: 'projects/anywhereai', body: diskEdited, base_body: baseBody, base_body_hash: sha256(baseBody) }],
    })
    assert.equal(obs.accepted, 1, JSON.stringify(obs))

    const finalDb = (await h.env.http('GET', '/api/v1/docs/projects/anywhereai')).body.doc.body
    const finalDisk = await readFile(h.docFile, 'utf8')
    assert.equal(finalDisk, finalDb)
    assert.ok(finalDb.includes('基线状态：先落盘的本地编辑。'))
    assert.ok(finalDb.includes('- [ ] 文件工具追加的待办'))
    assert.ok(finalDb.includes(added.todo_id!))
    assert.deepEqual(h.env.core.vault!.diagnostics(), [])
  } finally {
    await h.cleanup()
  }
})

test('E2E: simultaneous Promise.all stress (interleaved file edits + server todo commits) loses zero writes across 5 rounds', async () => {
  const h = await setupProjectE2e()
  try {
    const addedTodoIds: string[] = []
    for (let i = 1; i <= 5; i++) {
      const prevStatus = i === 1 ? '基线状态：等待排查。' : `基线状态：第 ${i - 1} 轮编辑。`
      const nextStatus = `基线状态：第 ${i} 轮编辑。`
      const [todoRes, editRes] = await Promise.all([
        commitServerTodo(h, {
          text: `并发压测待办 #${i}`,
          notes: `第 ${i} 轮并发验证`,
        }),
        h.nativeEdit(h.docFile, prevStatus, nextStatus),
      ])
      assert.equal(todoRes.ok, true, `round ${i} todo failed: ${JSON.stringify(todoRes)}`)
      assert.equal(editRes.kind, 'allow', `round ${i} edit failed: ${JSON.stringify(editRes)}`)
      addedTodoIds.push(todoRes.todo_id!)
    }

    const finalDb = (await h.env.http('GET', '/api/v1/docs/projects/anywhereai')).body.doc.body
    const finalDisk = await readFile(h.docFile, 'utf8')
    assert.equal(finalDisk, finalDb)
    assert.ok(finalDb.includes('基线状态：第 5 轮编辑。'))
    for (const id of addedTodoIds) {
      assert.ok(finalDb.includes(id), `missing todo ${id} in DB`)
      assert.ok(finalDisk.includes(id), `missing todo ${id} on disk`)
    }
    assert.deepEqual(h.env.core.vault!.diagnostics(), [])
  } finally {
    await h.cleanup()
  }
})

test('E2E: true overlapping conflict never overwrites DB and never clobbers unmergeable local disk rewrite', async () => {
  const h = await setupProjectE2e()
  try {
    // Part A: overlapping observe() on the exact same line must reject with E_CONFLICT instead of clobbering DB
    const baseBody = await readFile(h.docFile, 'utf8')
    const dbUpdate = await h.env.http('POST', '/api/v1/docs/commit', {
      body: {
        session: 'ui',
        lang: 'zh',
        writes: [{
          path: 'projects/anywhereai',
          base_revision: 1,
          body: baseBody.replace('基线状态：等待排查。', '基线状态：UI 修改版本。'),
        }],
      },
    })
    assert.equal(dbUpdate.body.ok, true)

    const conflictingEdit = baseBody.replace('基线状态：等待排查。', '基线状态：文件工具冲突版本。')
    const obsConflict = await h.dev.rpc('core.vault.observe', {
      sessionId: h.projectBotSessionId,
      reads: [],
      writes: [{ path: 'projects/anywhereai', body: conflictingEdit, base_body: baseBody, base_body_hash: sha256(baseBody) }],
    })
    assert.equal(obsConflict.accepted, 0)
    assert.equal(obsConflict.results[0].code, 'E_CONFLICT')
    const dbStillUi = (await h.env.http('GET', '/api/v1/docs/projects/anywhereai')).body.doc.body
    assert.ok(dbStillUi.includes('基线状态：UI 修改版本。'), 'overlapping edit must NOT overwrite DB')

    // Part B: unmergeable local disk rewrite stays preserved untouched during syncFromDbOnce
    const unmergeableDisk = [
      '---',
      'type: project',
      'created: 2026-12-01',
      '---',
      '# AnywhereAI',
      '',
      '## 目标',
      '外部人工彻底重写了整篇文档（删除了待办章节）。',
      '',
      '## 近期日志',
      '- 外部人工重写',
      '',
    ].join('\n')
    await writeFile(h.docFile, unmergeableDisk, 'utf8')
    await (h.env.core.vault as any).syncFromDbOnce()
    assert.equal(await readFile(h.docFile, 'utf8'), unmergeableDisk)
  } finally {
    await h.cleanup()
  }
})
