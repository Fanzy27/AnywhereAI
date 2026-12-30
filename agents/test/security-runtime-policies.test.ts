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
import { execFileSync } from 'node:child_process'
import { existsSync, linkSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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
import { enforceChiefPolicy, enforceSubordinateBotPolicy } from '../runtime/policy-core.mjs'
// @ts-expect-error runtime ESM
import { checkSensitiveHostPath, isAllowedReadAttachmentPath, isSafeAttachmentFilePath, isSafeDshStagedAttachmentPath, isSafeSessionAttachmentDir, resolveCandidatePath } from '../runtime/path-guard.mjs'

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

test('Session-scoped attachment read-only exemption works across all DSH Bot roles (including delegate_only) while preserving strict credential/cross-session/symlink/write boundaries', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-sec-att-scope-'))
  try {
    const fakeHome = join(root, 'user-home')
    const vault = join(root, 'vault')
    const aaHome = join(fakeHome, '.anywhereai')
    const dshHome = join(aaHome, 'dsh-runtime', 'dsh')
    const sesAAttDir = join(aaHome, 'attachments', 'ses_alpha')
    const sesBAttDir = join(aaHome, 'attachments', 'ses_beta')
    const dshStagedDirA = join(dshHome, 'attachments', 'v1', 'files', 'aaaa1111')
    const dshStagedDirB = join(dshHome, 'attachments', 'v1', 'files', 'bbbb2222')
    const sshDir = join(fakeHome, '.ssh')
    const nodeDir = join(aaHome, 'node')

    for (const d of [vault, join(vault, 'sealed'), sesAAttDir, sesBAttDir, dshStagedDirA, dshStagedDirB, sshDir, nodeDir]) {
      mkdirSync(d, { recursive: true })
    }
    const attA = join(sesAAttDir, 'att_a1_screenshot.png')
    const attB = join(sesBAttDir, 'att_b1_secret.png')
    const dshFileA = join(dshStagedDirA, 'screenshot.png')
    const dshFileB = join(dshStagedDirB, 'other-session.png')
    const tokenFile = join(nodeDir, 'device-token.json')
    const dshCfg = join(dshHome, 'config.json')
    const sshKey = join(sshDir, 'id_rsa')
    writeFileSync(attA, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    writeFileSync(attB, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    writeFileSync(dshFileA, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    writeFileSync(dshFileB, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    writeFileSync(tokenFile, '{"deviceToken":"secret"}')
    writeFileSync(dshCfg, '{"secret":true}')
    writeFileSync(sshKey, 'PRIVATE KEY')

    // Plant symlink leaf & symlink intermediate dir inside ses_alpha attempting escape to ~/.ssh
    const symlinkLeaf = join(sesAAttDir, 'att_evil_link.png')
    symlinkSync(sshKey, symlinkLeaf)
    const symlinkDir = join(sesAAttDir, 'sub_escape')
    symlinkSync(sshDir, symlinkDir)

    const env = { HOME: join(aaHome, 'dsh-runtime', 'home'), AA_USER_HOME: fakeHome, DSH_HOME: dshHome, AA_HOME: aaHome }
    const nextAllow = async () => ({ kind: 'allow' })

    // 1. Structural fail-closed validators refuse credential roots, parent attachments/, DSH shared v1 root, and Core data store
    assert.equal(isSafeSessionAttachmentDir(sesAAttDir), true)
    assert.equal(isSafeSessionAttachmentDir('/var/lib/anywhereai-chief/home/attachments/ses_srv_1'), true)
    assert.equal(isSafeSessionAttachmentDir(aaHome), false)
    assert.equal(isSafeSessionAttachmentDir(join(aaHome, 'attachments')), false)
    assert.equal(isSafeSessionAttachmentDir(dshHome), false)
    assert.equal(isSafeSessionAttachmentDir(join(dshHome, 'attachments', 'v1')), false)
    assert.equal(isSafeSessionAttachmentDir('/var/lib/anywhereai-chief'), false)
    assert.equal(isSafeSessionAttachmentDir('/var/lib/anywhereai-chief/node'), false)
    assert.equal(isSafeSessionAttachmentDir('/var/lib/anywhereai/data/attachments/ab'), false)
    assert.equal(isSafeAttachmentFilePath(dshFileA), true)
    assert.equal(isSafeAttachmentFilePath(tokenFile), false)
    assert.equal(isSafeAttachmentFilePath('/var/lib/anywhereai/data/attachments/ab/deadbeef'), false)

    // 2. Direct checkSensitiveHostPath across macOS/Linux/Server paths + Windows-style segment validation
    assert.equal(
      checkSensitiveHostPath(resolveCandidatePath(attA, vault), {
        mode: 'read',
        vaultRoot: vault,
        homeDir: fakeHome,
        env,
        rawPath: attA,
        allowedReadDirs: [sesAAttDir],
      }).ok,
      true,
    )
    assert.equal(
      checkSensitiveHostPath(resolveCandidatePath(dshFileA, vault), {
        mode: 'read',
        vaultRoot: vault,
        homeDir: fakeHome,
        env,
        rawPath: dshFileA,
        allowedReadFiles: [dshFileA],
      }).ok,
      true,
    )
    // Linux server `/var/lib/anywhereai-chief/home/attachments/<sid>/<file>` allowed strictly for its own session
    const srvFile = '/var/lib/anywhereai-chief/home/attachments/ses_srv_1/att_1_shot.png'
    assert.equal(
      checkSensitiveHostPath(resolveCandidatePath(srvFile, vault), {
        mode: 'read',
        vaultRoot: vault,
        homeDir: fakeHome,
        env,
        rawPath: srvFile,
        allowedReadDirs: ['/var/lib/anywhereai-chief/home/attachments/ses_srv_1'],
      }).ok,
      true,
    )
    // Linux server sibling credentials & other session remain DENIED
    assert.equal(
      checkSensitiveHostPath(resolveCandidatePath('/var/lib/anywhereai-chief/node/device-token.json', vault), {
        mode: 'read',
        vaultRoot: vault,
        homeDir: fakeHome,
        env,
        allowedReadDirs: ['/var/lib/anywhereai-chief/home/attachments/ses_srv_1'],
      }).ok,
      false,
    )
    assert.equal(
      checkSensitiveHostPath(resolveCandidatePath('/var/lib/anywhereai-chief/home/attachments/ses_srv_2/att_2_secret.png', vault), {
        mode: 'read',
        vaultRoot: vault,
        homeDir: fakeHome,
        env,
        allowedReadDirs: ['/var/lib/anywhereai-chief/home/attachments/ses_srv_1'],
      }).ok,
      false,
    )
    // Misconfigured dangerous allowlist values MUST NOT bypass sensitive checks
    assert.equal(
      checkSensitiveHostPath(resolveCandidatePath(tokenFile, vault), {
        mode: 'read',
        vaultRoot: vault,
        homeDir: fakeHome,
        env,
        rawPath: tokenFile,
        allowedReadDirs: [aaHome, join(aaHome, 'attachments'), dshHome],
        allowedReadFiles: [tokenFile],
      }).ok,
      false,
    )
    // Cross-session, directory root, symlink leaf, symlink dir escape, `..` traversal, and write mode ALL DENIED
    for (const [label, targetPath, mode] of [
      ['cross-session attachment dir', attB, 'read'],
      ['cross-session DSH staged file', dshFileB, 'read'],
      ['session dir itself', sesAAttDir, 'read'],
      ['symlink leaf escape', symlinkLeaf, 'read'],
      ['symlink intermediate dir escape', join(symlinkDir, 'id_rsa'), 'read'],
      ['dotdot traversal to sibling session', `${sesAAttDir}/../ses_beta/att_b1_secret.png`, 'read'],
      ['dotdot traversal to device token', `${sesAAttDir}/../../node/device-token.json`, 'read'],
      ['DSH config inside DSH_HOME', dshCfg, 'read'],
      ['device token via AA_USER_HOME', tokenFile, 'read'],
      ['write to allowed attachment file', attA, 'write'],
      ['write to allowed DSH staged file', dshFileA, 'write'],
    ] as const) {
      assert.equal(
        checkSensitiveHostPath(resolveCandidatePath(targetPath, vault), {
          mode,
          vaultRoot: vault,
          homeDir: fakeHome,
          env,
          rawPath: targetPath,
          allowedReadDirs: [sesAAttDir],
          allowedReadFiles: [dshFileA],
        }).ok,
        false,
        `expected DENY for ${label}`,
      )
    }
    // Windows path shape check (`isAllowedReadAttachmentPath` works with backslash segments & blocks ADS/UNC/cross-session)
    const winDir = 'C:\\Users\\alice\\.anywhereai\\attachments\\ses_win'
    const winFile = 'C:\\Users\\alice\\.anywhereai\\attachments\\ses_win\\att_w1_shot.png'
    assert.equal(
      isAllowedReadAttachmentPath(
        { lexical: winFile, canonical: winFile },
        { mode: 'read', rawPath: winFile, allowedReadDirs: [winDir] },
      ),
      true,
    )
    assert.equal(
      isAllowedReadAttachmentPath(
        { lexical: 'C:\\Users\\alice\\.anywhereai\\attachments\\ses_other\\att_w2.png', canonical: 'C:\\Users\\alice\\.anywhereai\\attachments\\ses_other\\att_w2.png' },
        { mode: 'read', rawPath: 'C:\\Users\\alice\\.anywhereai\\attachments\\ses_other\\att_w2.png', allowedReadDirs: [winDir] },
      ),
      false,
    )
    assert.equal(
      isAllowedReadAttachmentPath(
        { lexical: `${winFile}:Zone.Identifier`, canonical: `${winFile}:Zone.Identifier` },
        { mode: 'read', rawPath: `${winFile}:Zone.Identifier`, allowedReadDirs: [winDir] },
      ),
      false,
    )
    assert.equal(
      isAllowedReadAttachmentPath(
        { lexical: `\\\\?\\${winFile}`, canonical: `\\\\?\\${winFile}` },
        { mode: 'read', rawPath: `\\\\?\\${winFile}`, allowedReadDirs: [winDir] },
      ),
      false,
    )
    assert.equal(
      checkSensitiveHostPath(
        { lexical: `\\\\?\\C:\\Users\\alice\\.anywhereai\\node\\device-token.json`, canonical: `\\\\?\\C:\\Users\\alice\\.anywhereai\\node\\device-token.json` },
        { mode: 'read', homeDir: 'C:\\Users\\alice', rawPath: '\\\\?\\C:\\Users\\alice\\.anywhereai\\node\\device-token.json', allowedReadDirs: [winDir] },
      ).ok,
      false,
    )
    // Existing subdirectory inside session attachment dir must NOT be allowed as a file read
    const subDirInsideAtt = join(sesAAttDir, 'nested_dir')
    mkdirSync(subDirInsideAtt, { recursive: true })
    assert.equal(
      isAllowedReadAttachmentPath(resolveCandidatePath(subDirInsideAtt, vault), {
        mode: 'read',
        rawPath: subDirInsideAtt,
        allowedReadDirs: [sesAAttDir],
      }),
      false,
    )

    // 3. End-to-end policy enforcement across Chief (delegate_only), Project Bot (delegate_only), Subordinate, Monitor, Reporter
    const prevDshHome = process.env.DSH_HOME
    const prevUserHome = process.env.AA_USER_HOME
    process.env.DSH_HOME = dshHome
    process.env.AA_USER_HOME = fakeHome
    try {
      const accessResolver = () => ({ allowedReadDirs: [sesAAttDir], allowedReadFiles: [dshFileA] })

      const chief = createFakeAgent('chief', vault)
      enforceChiefPolicy({ agent: chief.agent, vault, executionStance: 'delegate_only', resolveSessionAttachmentAccess: accessResolver })
      const cGuard = chief.preExecHandlers[0]!

      const proj = createFakeAgent('bot_proj', vault)
      enforceProjectBotPolicy({ agent: proj.agent, vault, docPath: 'projects/alpha', botId: 'bot_proj', executionStance: 'delegate_only', resolveSessionAttachmentAccess: accessResolver })
      const pGuard = proj.preExecHandlers[0]!

      const sub = createFakeAgent('bot_sub', vault)
      enforceSubordinateBotPolicy({ agent: sub.agent, vault, botId: 'bot_sub', resolveSessionAttachmentAccess: accessResolver })
      const sGuard = sub.preExecHandlers[0]!

      const mon = createFakeAgent('bot_mon', vault)
      enforceMonitorReadOnly({ agent: mon.agent, vault, resolveSessionAttachmentAccess: accessResolver })
      const mGuard = mon.preExecHandlers[0]!

      const rep = createFakeAgent('bot_rep', vault)
      enforceReporterPolicy({ agent: rep.agent, vault, botId: 'bot_rep', resolveSessionAttachmentAccess: accessResolver })
      const rGuard = rep.preExecHandlers[0]!

      for (const [roleLabel, guard] of [
        ['chief(delegate_only)', cGuard],
        ['project_bot(delegate_only)', pGuard],
        ['subordinate', sGuard],
        ['monitor', mGuard],
        ['reporter', rGuard],
      ] as const) {
        // Positive: single-file read & read_image on THIS session's attachments SUCCEED
        assert.deepEqual(await guard({ name: 'read_image', input: { file_path: attA } }, nextAllow), { kind: 'allow' }, `${roleLabel} read_image on own attachment`)
        assert.deepEqual(await guard({ name: 'read', input: { path: attA } }, nextAllow), { kind: 'allow' }, `${roleLabel} read on own attachment`)
        assert.deepEqual(await guard({ name: 'read_image', input: { file_path: dshFileA } }, nextAllow), { kind: 'allow' }, `${roleLabel} read_image on own DSH staged file`)
        // Negative: directory enumeration (glob/grep), cross-session attachments, symlinks, credentials, and writes DENIED
        assert.equal((await guard({ name: 'glob', input: { path: sesAAttDir } }, nextAllow)).kind, 'deny', `${roleLabel} glob on attachment dir must deny`)
        assert.equal((await guard({ name: 'grep', input: { path: attA } }, nextAllow)).kind, 'deny', `${roleLabel} grep on attachment file must deny`)
        assert.equal((await guard({ name: 'read_image', input: { file_path: attB } }, nextAllow)).kind, 'deny', `${roleLabel} cross-session attachment must deny`)
        assert.equal((await guard({ name: 'read_image', input: { file_path: dshFileB } }, nextAllow)).kind, 'deny', `${roleLabel} cross-session DSH staged file must deny`)
        assert.equal((await guard({ name: 'read', input: { path: symlinkLeaf } }, nextAllow)).kind, 'deny', `${roleLabel} symlink escape must deny`)
        assert.equal((await guard({ name: 'read', input: { path: tokenFile } }, nextAllow)).kind, 'deny', `${roleLabel} device token must deny`)
        assert.equal((await guard({ name: 'read', input: { path: dshCfg } }, nextAllow)).kind, 'deny', `${roleLabel} DSH config must deny`)
        assert.equal((await guard({ name: 'write', input: { path: attA, content: 'x' } }, nextAllow)).kind, 'deny', `${roleLabel} write to attachment must deny`)
      }
      // Chief delegate_only still blocks normal non-Vault source code reads
      const repoCode = join(root, 'repo', 'app.ts')
      mkdirSync(join(root, 'repo'), { recursive: true })
      writeFileSync(repoCode, 'export const a = 1\n')
      assert.equal((await cGuard({ name: 'read', input: { path: repoCode } }, nextAllow)).kind, 'deny')
      assert.equal((await pGuard({ name: 'read', input: { path: repoCode } }, nextAllow)).kind, 'deny')
    } finally {
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
      if (prevUserHome === undefined) delete process.env.AA_USER_HOME
      else process.env.AA_USER_HOME = prevUserHome
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('adversarial attachment path-guard: blocks dir/parent symlinks, hardlinks, FIFOs, prefix collisions, nested subdirs, sensitive ancestors, and Windows 8.3/ADS/NT/trailing-space bypasses', () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-redteam-att-'))
  try {
    const fakeHome = join(root, 'home')
    const aaHome = join(fakeHome, '.anywhereai')
    const attRoot = join(aaHome, 'attachments')
    const sesA = join(attRoot, 'ses_a')
    const sesAb = join(attRoot, 'ses_ab')
    const dshHome = join(aaHome, 'dsh')
    const dshV1File = join(dshHome, 'attachments', 'v1', 'files', 'h1', 'pic.png')
    const nodeDir = join(aaHome, 'node')
    const tokenFile = join(nodeDir, 'device-token.json')
    const vault = join(root, 'vault')

    mkdirSync(sesA, { recursive: true })
    mkdirSync(sesAb, { recursive: true })
    mkdirSync(join(dshHome, 'attachments', 'v1', 'files', 'h1'), { recursive: true })
    mkdirSync(nodeDir, { recursive: true })
    mkdirSync(vault, { recursive: true })
    writeFileSync(tokenFile, '{"token":"TOP_SECRET"}')
    const validFileA = join(sesA, 'att_1_ok.png')
    const prefixSiblingFile = join(sesAb, 'att_2_sibling.png')
    writeFileSync(validFileA, 'PNG')
    writeFileSync(prefixSiblingFile, 'OTHER')
    writeFileSync(dshV1File, 'DSH_PNG')

    // 1. Sensitive ancestor directories containing an `attachments` segment MUST be rejected structurally
    for (const badDir of [
      join(fakeHome, '.ssh', 'attachments', 'ses_1'),
      join(fakeHome, '.aws', 'attachments', 'ses_1'),
      join(fakeHome, '.gnupg', 'attachments', 'ses_1'),
      join(fakeHome, '.anywhereai', 'node', 'attachments', 'ses_1'),
      '/var/lib/anywhereai-chief/node/attachments/ses_1',
      join(fakeHome, 'Library', 'Keychains', 'attachments', 'ses_1'),
      join(fakeHome, '.config', 'gcloud', 'attachments', 'ses_1'),
      join(vault, 'sealed', 'attachments', 'ses_1'),
      join(aaHome, 'bot-executors', 'chief', 'claude', 'config', 'attachments', 'ses_1'),
    ]) {
      assert.equal(isSafeSessionAttachmentDir(badDir), false, `must reject unsafe dir: ${badDir}`)
    }
    for (const badFile of [
      join(fakeHome, '.ssh', 'attachments', 'id_rsa'),
      join(fakeHome, '.ssh', 'attachments', 'ses_1', 'id_rsa'),
      join(fakeHome, '.anywhereai', 'attachments', 'top_level.txt'),
      join(fakeHome, '.anywhereai', 'node', 'attachments', 'ses_1', 'device-token.json'),
      join(sesA, 'nested', 'deep.png'),
    ]) {
      assert.equal(isSafeAttachmentFilePath(badFile), false, `must reject unsafe file: ${badFile}`)
    }
    assert.equal(isSafeDshStagedAttachmentPath(dshV1File), true)
    assert.equal(isSafeDshStagedAttachmentPath(validFileA), false, 'platform cache file is not a DSH v1 staged path')

    // 2. Symlinked `<sid>` directory pointing to another session (`ses_link -> ses_ab`) MUST be blocked
    const sesLink = join(attRoot, 'ses_link')
    symlinkSync(sesAb, sesLink)
    assert.equal(isSafeSessionAttachmentDir(sesLink), false, 'symlinked session dir must be rejected')
    assert.equal(
      isAllowedReadAttachmentPath(resolveCandidatePath(join(sesLink, 'att_2_sibling.png'), vault), {
        mode: 'read',
        rawPath: join(sesLink, 'att_2_sibling.png'),
        allowedReadDirs: [sesLink],
      }),
      false,
    )

    // 3. Symlinked `attachments/` parent directory MUST be blocked
    const evilHome = join(root, 'evil-home')
    mkdirSync(evilHome, { recursive: true })
    const evilAttParent = join(evilHome, 'attachments')
    symlinkSync(attRoot, evilAttParent)
    assert.equal(isSafeSessionAttachmentDir(join(evilAttParent, 'ses_a')), false, 'symlinked attachments/ dir must be rejected')

    // 4. Symlinked external parent pointing to an allowed DSH staged file MUST NOT bypass allowedReadFiles
    const externalLinkDir = join(root, 'ext-link-to-dsh')
    symlinkSync(join(dshHome, 'attachments', 'v1', 'files', 'h1'), externalLinkDir)
    const viaExternalLink = join(externalLinkDir, 'pic.png')
    assert.equal(
      isAllowedReadAttachmentPath(resolveCandidatePath(viaExternalLink, vault), {
        mode: 'read',
        rawPath: viaExternalLink,
        allowedReadFiles: [dshV1File],
      }),
      false,
      'external symlink parent must not bypass allowedReadFiles lexical match',
    )

    // 5. Hardlink inside session attachment dir pointing to device-token.json MUST be blocked (`nlink > 1`)
    const hardlinkPath = join(sesA, 'att_hardlink_token.png')
    linkSync(tokenFile, hardlinkPath)
    assert.equal(
      isAllowedReadAttachmentPath(resolveCandidatePath(hardlinkPath, vault), {
        mode: 'read',
        rawPath: hardlinkPath,
        allowedReadDirs: [sesA],
      }),
      false,
      'hardlink escape (nlink > 1) must be blocked',
    )
    assert.equal(
      checkSensitiveHostPath(resolveCandidatePath(hardlinkPath, vault), {
        mode: 'read',
        vaultRoot: vault,
        homeDir: fakeHome,
        rawPath: hardlinkPath,
        allowedReadDirs: [sesA],
      }).ok,
      false,
    )

    // 6. Real POSIX FIFO special file inside session attachment dir MUST be blocked
    if (process.platform !== 'win32') {
      const fifoPath = join(sesA, 'att_pipe.fifo')
      execFileSync('mkfifo', [fifoPath])
      assert.equal(
        isAllowedReadAttachmentPath(resolveCandidatePath(fifoPath, vault), {
          mode: 'read',
          rawPath: fifoPath,
          allowedReadDirs: [sesA],
        }),
        false,
        'FIFO special file must be blocked',
      )
    }

    // 7. Prefix collision (`ses_a` vs `ses_ab`) and nested subdirectory file MUST be blocked
    assert.equal(
      isAllowedReadAttachmentPath(resolveCandidatePath(prefixSiblingFile, vault), {
        mode: 'read',
        rawPath: prefixSiblingFile,
        allowedReadDirs: [sesA],
      }),
      false,
      'prefix collision ses_ab must not match ses_a',
    )
    const nestedDir = join(sesA, 'sub')
    mkdirSync(nestedDir, { recursive: true })
    const nestedFile = join(nestedDir, 'nested.png')
    writeFileSync(nestedFile, 'NESTED')
    assert.equal(
      isAllowedReadAttachmentPath(resolveCandidatePath(nestedFile, vault), {
        mode: 'read',
        rawPath: nestedFile,
        allowedReadDirs: [sesA],
      }),
      false,
      'nested subdirectory inside session attachment dir must be blocked',
    )

    // 8. macOS/Linux ancestor symlink (e.g. `/var` -> `/private/var` on macOS) works for BOTH lexical & canonical paths
    const canonicalValidA = realpathSync(validFileA)
    assert.equal(
      isAllowedReadAttachmentPath(resolveCandidatePath(validFileA, vault), {
        mode: 'read',
        rawPath: validFileA,
        allowedReadDirs: [sesA],
      }),
      true,
    )
    assert.equal(
      isAllowedReadAttachmentPath(resolveCandidatePath(canonicalValidA, vault), {
        mode: 'read',
        rawPath: canonicalValidA,
        allowedReadDirs: [sesA],
      }),
      true,
    )

    // 9. Windows 8.3 short names, trailing space/dot traversal, drive-relative, and NT `\??\` prefix MUST be blocked
    const winDir = 'C:\\Users\\alice\\.anywhereai\\attachments\\ses_win'
    for (const badWin of [
      'C:\\Users\\alice\\.anywhereai\\attachments\\SES_WI~1\\att_1.png',
      'C:\\Users\\alice\\ANYWHE~1\\attachments\\ses_win\\att_1.png',
      'C:\\Users\\alice\\.anywhereai\\attachments\\ses_win\\.. \\ses_other\\att_2.png',
      'C:\\Users\\alice\\.anywhereai\\attachments\\ses_win.\\att_1.png',
      'C:\\Users\\alice\\.anywhereai\\attachments\\ses_win\\att_1.png ',
      'C:.anywhereai\\attachments\\ses_win\\att_1.png',
      '\\??\\C:\\Users\\alice\\.anywhereai\\attachments\\ses_win\\att_1.png',
      '\\??\\C:\\Users\\alice\\.anywhereai\\node\\device-token.json',
    ]) {
      assert.equal(
        isAllowedReadAttachmentPath(resolveCandidatePath(badWin, vault) ?? { lexical: badWin, canonical: badWin }, {
          mode: 'read',
          rawPath: badWin,
          allowedReadDirs: [winDir],
        }),
        false,
        `Windows bypass path must be rejected: ${badWin}`,
      )
    }
    assert.equal(
      checkSensitiveHostPath(
        { lexical: '\\??\\C:\\Users\\alice\\.anywhereai\\node\\device-token.json', canonical: '\\??\\C:\\Users\\alice\\.anywhereai\\node\\device-token.json' },
        { mode: 'read', homeDir: 'C:\\Users\\alice', rawPath: '\\??\\C:\\Users\\alice\\.anywhereai\\node\\device-token.json', allowedReadDirs: [winDir] },
      ).ok,
      false,
      'NT prefix \\??\\ must still hit sensitive host path denylist',
    )
    // Valid Windows drive-case & slash variant succeeds
    assert.equal(
      isAllowedReadAttachmentPath(
        { lexical: 'c:/Users/Alice/.anywhereai/attachments/ses_win/att_1.png', canonical: 'c:/Users/Alice/.anywhereai/attachments/ses_win/att_1.png' },
        { mode: 'read', rawPath: 'c:/Users/Alice/.anywhereai/attachments/ses_win/att_1.png', allowedReadDirs: [winDir] },
      ),
      true,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
