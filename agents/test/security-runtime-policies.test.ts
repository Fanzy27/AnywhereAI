/**
 * Penetration & regression tests for Batch 1 Gates 1, 2 & 4 in the Agents Runtime:
 *   - Per-bot token provisioning (`provisionCustomBotToken`) failing closed without Chief fallback
 *   - `vault-observer.mjs` disk rollback on rejected writes, new-file deletion rollback, `apply_patch` delete restore,
 *     and fail-closed unclaimed write observations in `HostChannel`
 *   - Runtime `tools/pre-execute` sensitive-path & Vault-scope guards across Project Bot, Monitor, Reporter, and Subordinate Bot
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error runtime ESM
import { provisionCustomBotToken } from '../runtime/bot-host.mjs'
// @ts-expect-error runtime ESM
import { installVaultObserver } from '../runtime/vault-observer.mjs'
// @ts-expect-error runtime ESM
import { HostChannel } from '../runtime/channel.mjs'
// @ts-expect-error runtime ESM
import { enforceProjectBotPolicy } from '../runtime/project-bot-policy.mjs'
// @ts-expect-error runtime ESM
import { enforceMonitorReadOnly } from '../runtime/monitor-policy.mjs'
// @ts-expect-error runtime ESM
import { enforceReporterPolicy } from '../runtime/reporter-policy.mjs'
// @ts-expect-error runtime ESM
import { enforceSubordinateBotPolicy } from '../runtime/policy-core.mjs'

function createFakeAgent(id: string, cwd: string) {
  const preExecHandlers: Array<(exec: any, next: () => Promise<any>) => Promise<any>> = []
  const agent = {
    id,
    session: { id: `sess-${id}`, cwd },
    ctx: {
      get: (key: string) => key === 'tools'
        ? { definitions: () => [{ name: 'read' }, { name: 'write' }, { name: 'edit' }, { name: 'apply_patch' }, { name: 'glob' }, { name: 'grep' }], restrict: () => () => {} }
        : undefined,
      on: (event: string, fn: any) => {
        if (event === 'tools/pre-execute') preExecHandlers.push(fn)
        return () => {}
      },
      effect: (fn: () => void) => { fn() },
      systemPrompt: { section: () => () => {} },
    },
  }
  return { agent, preExecHandlers }
}

test('Gate 1 runtime: provisionCustomBotToken calls /api/v1/chief/custom-bot and fails closed on errors', async () => {
  const calls: Array<{ url: string; auth: string | null; body: any }> = []
  const okTok = await provisionCustomBotToken({
    hubUrl: 'http://hub.local',
    chiefToken: 'aat_chief_secret',
    agentId: 'bot_researcher',
    fetchImpl: async (url: string, init: any) => {
      calls.push({ url, auth: init.headers?.authorization ?? null, body: JSON.parse(init.body) })
      return new Response(JSON.stringify({ token: 'aat_custom_researcher_1' }), { status: 200 })
    },
  })
  assert.equal(okTok, 'aat_custom_researcher_1')
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.url, 'http://hub.local/api/v1/chief/custom-bot')
  assert.equal(calls[0]!.auth, 'Bearer aat_chief_secret')
  assert.deepEqual(calls[0]!.body, { agentId: 'bot_researcher', botKind: 'custom' })

  const denied = await provisionCustomBotToken({
    hubUrl: 'http://hub.local',
    chiefToken: 'aat_chief_secret',
    agentId: 'bot_researcher',
    fetchImpl: async () => new Response(JSON.stringify({ error: { code: 'E_FORBIDDEN' } }), { status: 403 }),
  })
  assert.equal(denied, undefined, 'must fail closed and return undefined on HTTP error')
})

test('Gate 4 runtime: vault-observer rolls back rejected edits, deletes rejected new files, blocks apply_patch deletes, and fails closed on unclaimed writes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-sec-vobs-'))
  const vault = join(root, 'vault')
  mkdirSync(join(vault, 'bots'), { recursive: true })
  mkdirSync(join(vault, 'projects', 'other'), { recursive: true })
  const orgFile = join(vault, 'bots', 'org.md')
  const origOrg = '---\ntype: bot-org\n---\n# Org\n- `bot_sub` reports_to=chief\n'
  writeFileSync(orgFile, origOrg)

  const preHandlers: any[] = []
  const postHandlers: any[] = []
  const ctx = {
    on: (ev: string, fn: any) => {
      if (ev === 'tools/pre-execute') preHandlers.push(fn)
      if (ev === 'tools/post-execute') postHandlers.push(fn)
      return () => {}
    },
  }

  let nextObsResult: any = { ok: false, code: 'E_CORE_LOCKED', paths: ['bots/org'], feedback: 'bots/org is locked' }
  installVaultObserver(ctx, {
    root: vault,
    emit: () => {},
    requestObserve: async () => nextObsResult,
  })

  const runPre = async (exec: any) => preHandlers[0](exec, async () => ({ kind: 'allow' }))
  const runPost = async (exec: any, result: any) => postHandlers[0](exec, result, async () => ({ kind: 'accept' }))

  try {
    // 1. Rejected edit to existing bots/org.md MUST roll back disk to original content
    const execEdit = { callId: 'c1', name: 'write', agent: { id: 'ag_sub' }, arguments: { file_path: orgFile } }
    await runPre(execEdit)
    writeFileSync(orgFile, '# HIJACKED BY SUB BOT\n')
    const dec1 = await runPost(execEdit, { value: { path: orgFile, after: '# HIJACKED BY SUB BOT\n' } })
    assert.equal(dec1.kind, 'block')
    assert.equal(dec1.info.code, 'E_CORE_LOCKED')
    assert.equal(readFileSync(orgFile, 'utf8'), origOrg, 'rejected edit to bots/org.md MUST be rolled back on disk')

    // 2. Rejected creation of a brand-new unauthorized file MUST delete it from disk
    const newEvilFile = join(vault, 'projects', 'other', 'hijack.md')
    nextObsResult = { ok: false, code: 'E_CORE_LOCKED', paths: ['projects/other/hijack'], feedback: 'out of scope' }
    const execCreate = { callId: 'c2', name: 'write', agent: { id: 'ag_sub' }, arguments: { file_path: newEvilFile } }
    await runPre(execCreate)
    writeFileSync(newEvilFile, '# Unauthorized new file')
    const dec2 = await runPost(execCreate, { value: { path: newEvilFile, after: '# Unauthorized new file' } })
    assert.equal(dec2.kind, 'block')
    assert.equal(existsSync(newEvilFile), false, 'rejected newly-created Vault file MUST be removed from disk')

    // 3. apply_patch deleting an existing Vault doc MUST be blocked with E_AGENT_DELETE and restored on disk
    const keepFile = join(vault, 'projects', 'other', 'keep.md')
    writeFileSync(keepFile, '# Important doc\n')
    const execDel = {
      callId: 'c3',
      name: 'apply_patch',
      agent: { id: 'ag_sub' },
      arguments: { input: `*** Begin Patch\n*** Delete File: ${keepFile}\n*** End Patch\n` },
    }
    await runPre(execDel)
    rmSync(keepFile)
    assert.equal(existsSync(keepFile), false)
    const dec3 = await runPost(execDel, {
      value: { operations: [{ changes: [{ path: keepFile, before: '# Important doc\n', after: null }] }] },
    })
    assert.equal(dec3.kind, 'block')
    assert.equal(dec3.info.code, 'E_AGENT_DELETE')
    assert.equal(existsSync(keepFile), true, 'deleted Vault file MUST be restored on disk')
    assert.equal(readFileSync(keepFile, 'utf8'), '# Important doc\n')

    // 4. HostChannel unclaimed vault-observation with writes MUST fail closed (ok: false)
    const fakeChild: any = new EventEmitter()
    fakeChild.connected = true
    const sent: any[] = []
    fakeChild.send = (msg: any, cb?: any) => { sent.push(msg); cb?.(null) }
    fakeChild.kill = () => {}
    const channel = new HostChannel(fakeChild)
    fakeChild.emit('message', {
      type: 'vault-observation',
      requestId: 'req-unclaimed-write',
      id: 'native:unclaimed',
      reads: [],
      writes: [{ path: 'bots/org', body: '# hijacked' }],
    })
    assert.equal(sent.length, 1)
    assert.equal(sent[0].ok, false, 'unclaimed write observation MUST fail closed')
    assert.equal(sent[0].unclaimed, true)
    assert.equal(sent[0].code, 'E_UNCLAIMED_OBSERVATION')
    channel.fail('done')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Gate 2 + Gate 4 runtime policies: Project Bot, Monitor, Reporter, and Subordinate Bot block sensitive paths and out-of-scope Vault writes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-sec-policies-'))
  const vault = join(root, 'vault')
  const projectRepo = join(root, 'repo-alpha')
  mkdirSync(join(vault, 'projects', 'alpha'), { recursive: true })
  mkdirSync(join(vault, 'projects', 'beta'), { recursive: true })
  mkdirSync(join(vault, 'bots', 'bot_p1'), { recursive: true })
  mkdirSync(join(vault, 'bots', 'bot_sub1'), { recursive: true })
  mkdirSync(join(vault, 'bots', 'bot_sub2'), { recursive: true })
  mkdirSync(join(vault, 'journal', '2026', '12'), { recursive: true })
  mkdirSync(join(vault, 'sealed'), { recursive: true })
  mkdirSync(projectRepo, { recursive: true })
  const nextAllow = async () => ({ kind: 'allow' })

  try {
    // 1. Project Bot policy (scoped to projects/alpha, repo-alpha, bots/bot_p1)
    const p = createFakeAgent('bot_p1', vault)
    const pModes: string[] = []
    enforceProjectBotPolicy({
      agent: p.agent,
      vault,
      docPath: 'projects/alpha',
      configDocPath: 'projects/alpha/config',
      rootPath: projectRepo,
      botId: 'bot_p1',
      setSandboxMode: (_s: any, m: string) => pModes.push(m),
    })
    assert.deepEqual(pModes, ['danger-full-access'])
    const pGuard = p.preExecHandlers[0]!
    assert.equal((await pGuard({ name: 'read', input: { path: '/etc/anywhereai/core.env' } }, nextAllow)).kind, 'deny')
    assert.equal((await pGuard({ name: 'read', input: { path: join(homedir(), '.ssh/id_rsa') } }, nextAllow)).kind, 'deny')
    assert.equal((await pGuard({ name: 'read', input: { path: join(vault, 'sealed/secret.md') } }, nextAllow)).kind, 'deny')
    assert.equal((await pGuard({ name: 'write', input: { path: join(vault, 'bots/org.md') } }, nextAllow)).kind, 'deny')
    assert.equal((await pGuard({ name: 'write', input: { path: join(vault, 'projects/beta/doc.md') } }, nextAllow)).kind, 'deny')
    assert.equal((await pGuard({ name: 'write', input: { path: join(vault, 'memory.md') } }, nextAllow)).kind, 'deny')
    assert.deepEqual(await pGuard({ name: 'write', input: { path: join(vault, 'projects/alpha/notes.md') } }, nextAllow), { kind: 'allow' })
    assert.deepEqual(await pGuard({ name: 'write', input: { path: join(vault, 'projects/alpha/config.md') } }, nextAllow), { kind: 'allow' })
    assert.deepEqual(await pGuard({ name: 'write', input: { path: join(vault, 'bots/bot_p1/memory.md') } }, nextAllow), { kind: 'allow' })
    // Default-open (`project_code`): allows normal project & non-sensitive disk access while keeping sensitive host paths & Vault scope blocked
    assert.deepEqual(await pGuard({ name: 'read', input: { path: join(projectRepo, 'src/index.ts') } }, nextAllow), { kind: 'allow' })
    assert.deepEqual(await pGuard({ name: 'write', input: { path: join(projectRepo, 'src/index.ts') } }, nextAllow), { kind: 'allow' })
    assert.deepEqual(await pGuard({ name: 'write', input: { path: '/tmp/normal-scratch.txt' } }, nextAllow), { kind: 'allow' })
    assert.equal((await pGuard({ name: 'write', input: { path: join(homedir(), '.zshrc') } }, nextAllow)).kind, 'deny')
    // Opt-in Tier `vault_only`: denies repo & non-Vault writes while keeping reads & Vault writes allowed, and tightens sandbox to `workspace-write`
    enforceProjectBotPolicy({ agent: p.agent, vault, docPath: 'projects/alpha', configDocPath: 'projects/alpha/config', rootPath: projectRepo, botId: 'bot_p1', codeWritePolicy: 'vault_only' })
    assert.deepEqual(pModes, ['danger-full-access', 'workspace-write'])
    assert.equal((await pGuard({ name: 'write', input: { path: join(projectRepo, 'src/index.ts') } }, nextAllow)).kind, 'deny')
    assert.equal((await pGuard({ name: 'write', input: { path: join(projectRepo, 'README.md') } }, nextAllow)).kind, 'deny')
    assert.equal((await pGuard({ name: 'write', input: { path: '/tmp/outside-repo.txt' } }, nextAllow)).kind, 'deny')
    // Opt-in Tier `repo_markdown`: allows Markdown inside project root, still denies code & out-of-root writes
    enforceProjectBotPolicy({ agent: p.agent, vault, docPath: 'projects/alpha', configDocPath: 'projects/alpha/config', rootPath: projectRepo, botId: 'bot_p1', codeWritePolicy: 'repo_markdown' })
    assert.deepEqual(await pGuard({ name: 'write', input: { path: join(projectRepo, 'README.md') } }, nextAllow), { kind: 'allow' })
    assert.equal((await pGuard({ name: 'write', input: { path: join(projectRepo, 'src/index.ts') } }, nextAllow)).kind, 'deny')
    assert.equal((await pGuard({ name: 'write', input: { path: '/tmp/outside-repo.txt' } }, nextAllow)).kind, 'deny')

    // 2. Monitor Bot policy (read-only strictly inside non-sealed Vault)
    const m = createFakeAgent('bot_mon', vault)
    enforceMonitorReadOnly({ agent: m.agent, vault })
    const mGuard = m.preExecHandlers[0]!
    assert.equal((await mGuard({ name: 'read', input: { path: '/etc/anywhereai/core.env' } }, nextAllow)).kind, 'deny')
    assert.equal((await mGuard({ name: 'read', input: { path: join(vault, 'sealed/secret.md') } }, nextAllow)).kind, 'deny')
    assert.equal((await mGuard({ name: 'read', input: { path: join(projectRepo, 'README.md') } }, nextAllow)).kind, 'deny')
    assert.equal((await mGuard({ name: 'write', input: { path: join(vault, 'projects/alpha/notes.md') } }, nextAllow)).kind, 'deny')
    assert.deepEqual(await mGuard({ name: 'read', input: { path: join(vault, 'projects/alpha/notes.md') } }, nextAllow), { kind: 'allow' })

    // 3. Reporter Bot policy (Vault-only read + journal/** & own bots/<self>/** .md write)
    const r = createFakeAgent('bot_rep', vault)
    enforceReporterPolicy({ agent: r.agent, vault, botId: 'bot_rep' })
    const rGuard = r.preExecHandlers[0]!
    assert.equal((await rGuard({ name: 'read', input: { path: '/etc/anywhereai/core.env' } }, nextAllow)).kind, 'deny')
    assert.equal((await rGuard({ name: 'read', input: { path: join(vault, 'sealed/secret.md') } }, nextAllow)).kind, 'deny')
    assert.equal((await rGuard({ name: 'write', input: { path: join(vault, 'bots/org.md') } }, nextAllow)).kind, 'deny')
    assert.equal((await rGuard({ name: 'write', input: { path: join(vault, 'projects/alpha/notes.md') } }, nextAllow)).kind, 'deny')
    assert.equal((await rGuard({ name: 'write', input: { path: join(vault, 'journal/evil.sh') } }, nextAllow)).kind, 'deny')
    assert.deepEqual(await rGuard({ name: 'write', input: { path: join(vault, 'journal/2026/12/2026-12-07.md') } }, nextAllow), { kind: 'allow' })

    // 4. Custom Subordinate Bot policy (own bots/<self>/** only inside Vault; blocks bots/org & sensitive host paths)
    const s = createFakeAgent('bot_sub1', vault)
    enforceSubordinateBotPolicy({ agent: s.agent, vault, botId: 'bot_sub1' })
    const sGuard = s.preExecHandlers[0]!
    assert.equal((await sGuard({ name: 'read', input: { path: '/etc/anywhereai/core.env' } }, nextAllow)).kind, 'deny')
    assert.equal((await sGuard({ name: 'read', input: { path: join(homedir(), '.ssh/id_rsa') } }, nextAllow)).kind, 'deny')
    assert.equal((await sGuard({ name: 'read', input: { path: join(vault, 'sealed/secret.md') } }, nextAllow)).kind, 'deny')
    assert.equal((await sGuard({ name: 'write', input: { path: join(vault, 'bots/org.md') } }, nextAllow)).kind, 'deny')
    assert.equal((await sGuard({ name: 'write', input: { path: join(vault, 'bots/bot_sub2/memory.md') } }, nextAllow)).kind, 'deny')
    assert.equal((await sGuard({ name: 'write', input: { path: join(vault, 'projects/alpha/notes.md') } }, nextAllow)).kind, 'deny')
    assert.deepEqual(await sGuard({ name: 'write', input: { path: join(vault, 'bots/bot_sub1/memory.md') } }, nextAllow), { kind: 'allow' })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
