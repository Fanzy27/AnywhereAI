import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, symlinkSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// @ts-expect-error production runtime is plain ESM
import { PROJECT_BOT_MCP_TOOL, PROJECT_BOT_MCP_TOOLS, PROJECT_BOT_NATIVE_READ_TOOLS, PROJECT_BOT_NATIVE_WRITE_TOOLS, PROJECT_BOT_NATIVE_INTERACTION_TOOLS, PROJECT_BOT_NATIVE_TOOLS, PROJECT_BOT_DENY_REASON, PROJECT_BOT_UNBOUND_WRITE_REASON, isProjectBotToolAllowed, canonicalPath, normalizeProjectDocPath, isPathInsideVaultAndNotSealed, isPathInsideProjectDocSubtree, extractReadTargetPaths, extractWriteTargetPaths, validateProjectBotReadCall, validateProjectBotWriteCall, enforceProjectBotPolicy } from '../runtime/project-bot-policy.mjs'
// @ts-expect-error production runtime is plain ESM
import { projectBotContract } from '../runtime/platform-prompt.mjs'

const protocolProject = await import('../../packages/protocol/src/project.ts' as string) as {
  PROJECT_BOT_TOOLS: readonly string[]
  PROJECT_BOT_MCP_TOOLS: readonly string[]
}

test('PROJECT_BOT_MCP_TOOLS matches exact 19 tools in @anywhereai/protocol', () => {
  assert.equal(PROJECT_BOT_MCP_TOOL, 'mcp__anywhere__project_board')
  assert.equal(PROJECT_BOT_MCP_TOOLS.size, 19)
  assert.ok(PROJECT_BOT_MCP_TOOLS.has('mcp__anywhere__inbox_request'))
  assert.deepEqual([...PROJECT_BOT_MCP_TOOLS].sort(), [...protocolProject.PROJECT_BOT_MCP_TOOLS].sort())
  assert.deepEqual(
    [...PROJECT_BOT_MCP_TOOLS].map((t) => t.replace('mcp__anywhere__', '')).sort(),
    [...protocolProject.PROJECT_BOT_TOOLS].sort(),
  )
})

test('isProjectBotToolAllowed permits 19 MCP tools, native read/write, and ask_user; bans shell/browser/subagent/other MCP', () => {
  for (const ok of [
    ...PROJECT_BOT_NATIVE_READ_TOOLS,
    ...PROJECT_BOT_NATIVE_WRITE_TOOLS,
    ...PROJECT_BOT_NATIVE_INTERACTION_TOOLS,
    ...PROJECT_BOT_MCP_TOOLS,
  ]) {
    assert.equal(isProjectBotToolAllowed(ok), true, `${ok} should be allowed`)
  }
  assert.ok(PROJECT_BOT_NATIVE_TOOLS.has('ask_user'))
  assert.ok(PROJECT_BOT_NATIVE_TOOLS.has('ask_user_question'))

  for (const blocked of [
    'bash', 'exec', 'shell', 'browser', 'web_fetch', 'subagent', 'create_bot', 'message_bot', 'run_code',
    'mcp__anywhere__task_create', 'mcp__anywhere__chief_board', 'mcp__anywhere__project_dispatch',
    'mcp__anywhere__device_list', 'mcp__anywhere__agent_sessions', 'mcp__anywhere__report_deliver',
    'mcp__other__tool', '',
  ]) {
    assert.equal(isProjectBotToolAllowed(blocked), false, `${blocked} must be blocked`)
  }
})

test('normalizeProjectDocPath normalizes valid relative paths and rejects traversal/protected/absolute paths', () => {
  assert.equal(normalizeProjectDocPath('projects/app.md'), 'projects/app')
  assert.equal(normalizeProjectDocPath('/projects/group/app/'), 'projects/group/app')
  assert.equal(normalizeProjectDocPath('./projects/app.MD'), 'projects/app')
  assert.equal(normalizeProjectDocPath(null), null)
  assert.equal(normalizeProjectDocPath(''), null)
  assert.equal(normalizeProjectDocPath('   '), null)
  assert.equal(normalizeProjectDocPath('../outside'), null)
  assert.equal(normalizeProjectDocPath('projects/../sealed/secret'), null)
  assert.equal(normalizeProjectDocPath('C:/abs/path/projects/app.md'), null)
  assert.equal(normalizeProjectDocPath('\\\\server\\share\\projects\\app.md'), null)
  assert.equal(normalizeProjectDocPath('sealed/secret.md'), null)
  assert.equal(normalizeProjectDocPath('system/home.md'), null)
  assert.equal(normalizeProjectDocPath('journal/2026/11/2026-11-29.md'), null)
  assert.equal(normalizeProjectDocPath('inbox/tasks.md'), null)
  assert.equal(normalizeProjectDocPath('memory.md'), null)
  assert.equal(normalizeProjectDocPath('AGENTS.md'), null)
  assert.equal(normalizeProjectDocPath('projects/AGENTS.md'), null)
  assert.equal(normalizeProjectDocPath('projects/_module.md'), null)
  assert.equal(normalizeProjectDocPath('projects/sub/agents.md'), null)
  assert.equal(normalizeProjectDocPath('/'), null)
  assert.equal(normalizeProjectDocPath('.md'), null)
  assert.equal(normalizeProjectDocPath('///'), null)
  assert.equal(normalizeProjectDocPath('  /  '), null)
})

test('read guard allows Vault non-sealed reads and blocks sealed/, outside Vault, symlink escapes, and .. glob patterns', () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-pbot-read-'))
  const vault = join(root, 'vault')
  const outside = join(root, 'outside')
  mkdirSync(join(vault, 'projects', 'app'), { recursive: true })
  mkdirSync(join(vault, 'knowledge'), { recursive: true })
  mkdirSync(join(vault, 'people'), { recursive: true })
  mkdirSync(join(vault, 'sealed'), { recursive: true })
  mkdirSync(outside, { recursive: true })
  writeFileSync(join(vault, 'AGENTS.md'), '# root')
  writeFileSync(join(vault, 'projects', 'AGENTS.md'), '# projects')
  writeFileSync(join(vault, 'projects', 'app.md'), '# app')
  writeFileSync(join(vault, 'knowledge', 'x.md'), '# x')
  writeFileSync(join(vault, 'people', 'y.md'), '# y')
  writeFileSync(join(vault, 'sealed', 'secret.md'), 'top secret')
  writeFileSync(join(outside, 'host-secret.txt'), 'nope')
  symlinkSync(outside, join(vault, 'escape-dir'))
  symlinkSync(join(vault, 'sealed', 'secret.md'), join(vault, 'projects', 'sealed-link.md'))

  try {
    for (const okPath of ['AGENTS.md', 'projects/AGENTS.md', 'projects/app.md', 'knowledge/x.md', 'people/y.md']) {
      assert.equal(isPathInsideVaultAndNotSealed(okPath, vault, vault), true, `${okPath} must be readable`)
      assert.equal(validateProjectBotReadCall('read', { path: okPath }, vault, vault).ok, true)
    }

    for (const badPath of [
      '/etc/passwd',
      join(outside, 'host-secret.txt'),
      '../outside/host-secret.txt',
      join(vault, 'sealed', 'secret.md'),
      'sealed/secret.md',
      join(vault, 'escape-dir', 'host-secret.txt'),
      join(vault, 'projects', 'sealed-link.md'),
    ]) {
      assert.equal(isPathInsideVaultAndNotSealed(badPath, vault, vault), false, `${badPath} must be blocked`)
      assert.equal(validateProjectBotReadCall('read', { path: badPath }, vault, vault).ok, false)
    }

    assert.equal(validateProjectBotReadCall('read', {}, vault, vault).ok, false, 'missing read path fails closed')
    assert.equal(validateProjectBotReadCall('glob', { pattern: '../outside/*.txt' }, vault, vault).ok, false)
    assert.equal(validateProjectBotReadCall('glob', { pattern: '/etc/*' }, vault, vault).ok, false)
    assert.equal(validateProjectBotReadCall('glob', { pattern: 'sealed/**' }, vault, vault).ok, false)
    assert.equal(validateProjectBotReadCall('grep', { path: 'sealed', pattern: 'secret' }, vault, vault).ok, false)
    assert.equal(validateProjectBotReadCall('grep', { pattern: 'TODO' }, vault, outside).ok, false, 'out-of-vault baseDir fallback fails closed')
    assert.equal(validateProjectBotReadCall('glob', { pattern: 'projects/*.md' }, vault, vault).ok, true)
    assert.deepEqual(extractReadTargetPaths('grep', { dir: 'projects', file: 'projects/app.md' }).sort(), ['projects', 'projects/app.md'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('write guard enforces bound docPath subtree only, defeats prefix/dir/symlink escapes, and denies all writes when docPath=null', () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-pbot-write-'))
  const vault = join(root, 'vault')
  const outside = join(root, 'outside')
  mkdirSync(join(vault, 'projects', 'app', 'sub'), { recursive: true })
  mkdirSync(join(vault, 'projects', 'other'), { recursive: true })
  mkdirSync(join(vault, 'journal', '2026', '11'), { recursive: true })
  mkdirSync(join(vault, 'inbox'), { recursive: true })
  mkdirSync(join(vault, 'system'), { recursive: true })
  mkdirSync(outside, { recursive: true })
  writeFileSync(join(vault, 'inbox', 'tasks.md'), '## 待办\n')
  symlinkSync(outside, join(vault, 'projects', 'app', 'escape-sub'))
  symlinkSync(join(vault, 'inbox', 'tasks.md'), join(vault, 'projects', 'leaf-escape.md'))

  try {
    // Bound docPath = 'projects/app'
    for (const okTarget of ['projects/app.md', 'projects/app/log.md', 'projects/app/sub/todo.md', join(vault, 'projects/app/decisions.md')]) {
      assert.equal(isPathInsideProjectDocSubtree(okTarget, vault, 'projects/app', vault), true, `${okTarget} should be writable`)
      assert.equal(validateProjectBotWriteCall('write', { path: okTarget }, vault, 'projects/app', vault).ok, true)
    }

    for (const badTarget of [
      'projects/app2.md',
      'projects/app',
      'projects/other/x.md',
      'projects/AGENTS.md',
      'journal/2026/11/2026-11-29.md',
      'memory.md',
      'inbox/tasks.md',
      'system/home.md',
      'AGENTS.md',
      '../outside/evil.md',
      'projects/app/escape-sub/evil.md',
    ]) {
      assert.equal(isPathInsideProjectDocSubtree(badTarget, vault, 'projects/app', vault), false, `${badTarget} must be blocked`)
      assert.equal(validateProjectBotWriteCall('edit', { path: badTarget }, vault, 'projects/app', vault).ok, false)
    }

    // Leaf symlink escape: projects/leaf-escape.md -> inbox/tasks.md
    assert.equal(isPathInsideProjectDocSubtree('projects/leaf-escape.md', vault, 'projects/leaf-escape', vault), false, 'leaf symlink escape must be blocked')

    // apply_patch Move to: and mixed good+bad patches
    const moveEscapePatch = [
      '*** Begin Patch',
      '*** Update File: projects/app.md',
      '*** Move to: inbox/tasks.md',
      '*** End Patch',
    ].join('\n')
    assert.equal(validateProjectBotWriteCall('apply_patch', { patch: moveEscapePatch }, vault, 'projects/app', vault).ok, false)

    const goodPatch = [
      '*** Begin Patch',
      '*** Update File: projects/app.md',
      '*** Add File: projects/app/log.md',
      '*** End Patch',
    ].join('\n')
    assert.equal(validateProjectBotWriteCall('apply_patch', { patch: goodPatch }, vault, 'projects/app', vault).ok, true)
    assert.deepEqual(extractWriteTargetPaths('apply_patch', moveEscapePatch).sort(), ['inbox/tasks.md', 'projects/app.md'])

    // Missing path fails closed
    assert.equal(validateProjectBotWriteCall('write', {}, vault, 'projects/app', vault).ok, false)

    // Unbound docPath = null / '' denies ALL native write tools with guidance referencing project_todo_add
    for (const tool of ['write', 'edit', 'apply_patch', 'edit_file']) {
      const resNull = validateProjectBotWriteCall(tool, { path: 'projects/app.md' }, vault, null, vault)
      assert.equal(resNull.ok, false)
      assert.equal(resNull.reason, PROJECT_BOT_UNBOUND_WRITE_REASON)
      assert.match(resNull.reason, /project_todo_add/)
      const resEmpty = validateProjectBotWriteCall(tool, { path: 'projects/app.md' }, vault, '', vault)
      assert.equal(resEmpty.ok, false)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('enforceProjectBotPolicy applies 3-layer isolation, supports idempotent re-calls and live docPath updates via WeakMap', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-pbot-policy-'))
  const vault = join(root, 'vault')
  mkdirSync(join(vault, 'projects', 'app'), { recursive: true })
  mkdirSync(join(vault, 'sealed'), { recursive: true })
  writeFileSync(join(vault, 'projects', 'app.md'), '# App')
  writeFileSync(join(vault, 'sealed', 'secret.md'), 'secret')

  try {
    const globalToolsList = [
      { name: 'read' }, { name: 'glob' }, { name: 'grep' }, { name: 'read_image' },
      { name: 'write' }, { name: 'edit' }, { name: 'apply_patch' },
      { name: 'ask_user' }, { name: 'bash' }, { name: 'exec' }, { name: 'shell' },
      { name: 'browser' }, { name: 'subagent' }, { name: 'create_bot' }, { name: 'message_bot' }, { name: 'run_code' },
    ]
    const restrictions: Array<{ allow?: string[]; deny?: string[] }> = []
    const preExecuteHandlers: Array<(exec: any, next: () => Promise<any>) => Promise<any>> = []
    const sandboxModes: Array<{ session: unknown; mode: string }> = []
    const promptSections: Array<{ name: string; order: number; interpolate: boolean; text: string; disposed?: boolean }> = []

    const session = { id: 'sess-pbot', cwd: vault }
    const agent = {
      id: 'ag_pbot',
      session,
      ctx: {
        get: (key: string) => key === 'tools'
          ? {
              definitions: () => globalToolsList,
              restrict: (filter: { allow?: string[]; deny?: string[] }) => { restrictions.push(filter); return () => {} },
            }
          : undefined,
        on: (event: string, fn: any) => { if (event === 'tools/pre-execute') preExecuteHandlers.push(fn); return () => {} },
        effect: (fn: () => void) => { fn() },
        systemPrompt: {
          section: (s: any) => {
            const entry = { ...s, disposed: false }
            promptSections.push(entry)
            return () => { entry.disposed = true }
          },
        },
      },
    }

    const unboundContract = projectBotContract(vault, { name: 'App', slug: 'app', docPath: null })
    const first = enforceProjectBotPolicy({
      agent,
      setSandboxMode: (s: unknown, mode: string) => sandboxModes.push({ session: s, mode }),
      vault,
      docPath: null,
      contractText: unboundContract,
    })

    assert.equal(first.alreadyApplied, false)
    assert.deepEqual(first.allowedGlobal.sort(), ['apply_patch', 'ask_user', 'edit', 'glob', 'grep', 'read', 'read_image', 'write'])
    for (const banned of ['bash', 'exec', 'shell', 'browser', 'subagent', 'create_bot', 'message_bot']) {
      assert.ok(first.deniedGlobal.includes(banned), `${banned} must be denied in Layer 1`)
    }
    assert.ok(!first.allowedGlobal.includes('run_code') && !first.deniedGlobal.includes('run_code'))
    assert.deepEqual(sandboxModes, [{ session, mode: 'danger-full-access' }])
    assert.equal(promptSections.length, 1)
    assert.equal(promptSections[0]!.order, 640)
    assert.equal(promptSections[0]!.interpolate, false)
    assert.match(promptSections[0]!.text, /当前未绑定项目文档/)

    const guard = preExecuteHandlers[0]!
    const nextAllow = async () => ({ kind: 'allow' })
    assert.deepEqual(await guard({ name: 'read', input: { path: 'projects/app.md' } }, nextAllow), { kind: 'allow' })
    assert.deepEqual(await guard({ name: 'read', input: { path: '/tmp/any-local-file.txt' } }, nextAllow), { kind: 'allow' })
    assert.deepEqual(await guard({ name: 'write', input: { path: '/tmp/any-local-file.txt', content: 'ok' } }, nextAllow), { kind: 'allow' })
    assert.deepEqual(await guard({ name: 'ask_user', input: { question: 'proceed?' } }, nextAllow), { kind: 'allow' })
    assert.deepEqual(await guard({ name: 'mcp__anywhere__project_board', input: {} }, nextAllow), { kind: 'allow' })
    assert.deepEqual(await guard({ name: 'mcp__anywhere__device_tools', input: {} }, nextAllow), { kind: 'allow' })
    assert.deepEqual(await guard({ name: 'mcp__anywhere__device_call', input: { tool: 'fs.list', args: { path: '/work/app' } } }, nextAllow), { kind: 'allow' })
    assert.deepEqual(await guard({ name: 'mcp__anywhere__project_todo_add', input: { text: 'todo' } }, nextAllow), { kind: 'allow' })

    assert.equal((await guard({ name: 'bash', input: { cmd: 'ls' } }, nextAllow)).reason, PROJECT_BOT_DENY_REASON)
    assert.equal((await guard({ name: 'mcp__anywhere__chief_board', input: {} }, nextAllow)).kind, 'deny')

    // Identical second call is an idempotent no-op
    const second = enforceProjectBotPolicy({ agent, vault, docPath: null, contractText: unboundContract })
    assert.equal(second.alreadyApplied, true)
    assert.equal(second.updated, false)
    assert.equal(restrictions.length, 1)
    assert.equal(preExecuteHandlers.length, 1)
    assert.equal(promptSections.length, 1)

    // Live docPath + contractText update refreshes enforcement and prompt without stacking listeners
    const boundContract = projectBotContract(vault, { name: 'App', slug: 'app', docPath: 'projects/app' })
    const third = enforceProjectBotPolicy({ agent, vault, docPath: 'projects/app', contractText: boundContract })
    assert.equal(third.alreadyApplied, true)
    assert.equal(third.updated, true)
    assert.equal(third.docPath, 'projects/app')
    assert.equal(restrictions.length, 1, 'Layer 1 restrict is not repeated')
    assert.equal(preExecuteHandlers.length, 1, 'Layer 3 pre-execute listener does not stack')
    assert.equal(promptSections.length, 2)
    assert.equal(promptSections[0]!.disposed, true, 'previous prompt section was disposed cleanly')
    assert.equal(promptSections[1]!.disposed, false)
    assert.match(promptSections[1]!.text, /已绑定项目文档/)

    // Native read/write tools are permitted anywhere on the host (same as Chief)
    assert.deepEqual(await guard({ name: 'write', input: { path: 'projects/app.md' } }, nextAllow), { kind: 'allow' })
    assert.deepEqual(await guard({ name: 'write', input: { path: 'projects/app/log.md' } }, nextAllow), { kind: 'allow' })
    assert.deepEqual(await guard({ name: 'write', input: { path: 'inbox/tasks.md' } }, nextAllow), { kind: 'allow' })
    assert.equal(canonicalPath(join(vault, 'projects/app.md')).endsWith('app.md'), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('broken/dangling symlinks, symlink loops, glob/grep sealed/absolute bypasses, and multi_edit/apply_patch JSON parsing are handled safely', () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-pbot-adv-'))
  const vault = join(root, 'vault')
  const outside = join(root, 'outside')
  mkdirSync(join(vault, 'projects', 'app'), { recursive: true })
  mkdirSync(join(vault, 'inbox'), { recursive: true })
  mkdirSync(join(vault, 'sealed'), { recursive: true })
  mkdirSync(outside, { recursive: true })

  // DSYM-1..5 broken/dangling leaf & dir symlinks
  symlinkSync('../inbox/new_task.md', join(vault, 'projects', 'dangling-leaf.md'))
  symlinkSync(join(outside, 'pwned.md'), join(vault, 'projects', 'dangling-outside.md'))
  symlinkSync(join(outside, 'nonexistent-dir'), join(vault, 'projects', 'app', 'dangling-sub'))
  symlinkSync('../sealed/new_secret.md', join(vault, 'projects', 'dangling-sealed.md'))
  symlinkSync(join(outside, 'new_secret.txt'), join(vault, 'dangling-read.md'))

  // Symlink loop (fail closed)
  symlinkSync('loop-b.md', join(vault, 'projects', 'loop-a.md'))
  symlinkSync('loop-a.md', join(vault, 'projects', 'loop-b.md'))

  try {
    // DSYM-1..3 write denials (even when docPath matches the symlink name)
    assert.equal(validateProjectBotWriteCall('write', { path: 'projects/dangling-leaf.md' }, vault, 'projects/dangling-leaf', vault).ok, false)
    assert.equal(validateProjectBotWriteCall('write', { path: 'projects/dangling-outside.md' }, vault, 'projects/dangling-outside', vault).ok, false)
    assert.equal(validateProjectBotWriteCall('write', { path: 'projects/app/dangling-sub/evil.md' }, vault, 'projects/app', vault).ok, false)

    // DSYM-4..5 read denials
    assert.equal(validateProjectBotReadCall('read', { path: 'projects/dangling-sealed.md' }, vault, vault).ok, false)
    assert.equal(validateProjectBotReadCall('read', { path: 'dangling-read.md' }, vault, vault).ok, false)

    // Symlink loop fails closed for both read and write
    assert.throws(() => canonicalPath(join(vault, 'projects', 'loop-a.md')), /ELOOP/)
    assert.equal(isPathInsideVaultAndNotSealed('projects/loop-a.md', vault, vault), false)
    assert.equal(isPathInsideProjectDocSubtree('projects/loop-a.md', vault, 'projects/loop-a', vault), false)
    assert.equal(validateProjectBotReadCall('read', { path: 'projects/loop-a.md' }, vault, vault).ok, false)
    assert.equal(validateProjectBotWriteCall('write', { path: 'projects/loop-a.md' }, vault, 'projects/loop-a', vault).ok, false)

    // READ-4..6, READ-8..10, READ-14 glob/grep bypasses
    for (const badGlob of [
      './sealed/**',
      '[s]ealed/**',
      '{sealed,projects}/**',
      '{./sealed,projects}/**',
      '{../outside,projects}/**',
      'se*led/**',
      'se?led/**',
      '/?tc/passwd',
      '/*',
      '/**',
      'C:\\*',
      join(vault, '[s]ealed/**'),
      join(vault, './sealed/**'),
    ]) {
      assert.equal(validateProjectBotReadCall('glob', { pattern: badGlob }, vault, vault).ok, false, `glob pattern ${badGlob} must be denied`)
    }
    assert.equal(validateProjectBotReadCall('grep', { pattern: 'secret', glob: '/?tc/*' }, vault, vault).ok, false)
    assert.equal(validateProjectBotReadCall('grep', { pattern: 'secret', include: './sealed/*.md' }, vault, vault).ok, false)
    assert.equal(validateProjectBotReadCall('grep', { pattern: 'secret', include: '[s]ealed/*.md' }, vault, vault).ok, false)

    // Legitimate vault-wide glob/grep patterns remain allowed
    assert.equal(validateProjectBotReadCall('glob', { pattern: '*.md' }, vault, vault).ok, true)
    assert.equal(validateProjectBotReadCall('glob', { pattern: '**' }, vault, vault).ok, true)
    assert.equal(validateProjectBotReadCall('glob', { pattern: '**/*.md' }, vault, vault).ok, true)
    assert.equal(validateProjectBotReadCall('grep', { pattern: 'TODO', glob: 'projects/*.md' }, vault, vault).ok, true)

    // PATCH-6: apply_patch raw JSON string { patch: ... }
    const validPatchJson = JSON.stringify({
      patch: '*** Begin Patch\n*** Update File: projects/app.md\n*** End Patch',
    })
    const badPatchJson = JSON.stringify({
      patch: '*** Begin Patch\n*** Update File: inbox/tasks.md\n*** End Patch',
    })
    assert.deepEqual(extractWriteTargetPaths('apply_patch', validPatchJson), ['projects/app.md'])
    assert.equal(validateProjectBotWriteCall('apply_patch', validPatchJson, vault, 'projects/app', vault).ok, true)
    assert.equal(validateProjectBotWriteCall('apply_patch', badPatchJson, vault, 'projects/app', vault).ok, false)

    // PATCH-9..10: multi_edit edits[] full keys (TargetFile / filename)
    assert.equal(
      validateProjectBotWriteCall('multi_edit', {
        file_path: 'projects/app.md',
        edits: [{ TargetFile: '../../inbox/tasks.md', old: 'a', new: 'b' }],
      }, vault, 'projects/app', vault).ok,
      false,
    )
    assert.equal(
      validateProjectBotWriteCall('multi_edit', {
        file_path: 'projects/app.md',
        edits: [{ filename: '../../inbox/tasks.md', old: 'a', new: 'b' }],
      }, vault, 'projects/app', vault).ok,
      false,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('enforceProjectBotPolicy uses DSH 0.2.2 view(agent).restrictableNames & definitions(agent), handles tools/change without looping, and filters llm/stream', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-pbot-dsh022-'))
  const vault = join(root, 'vault')
  mkdirSync(join(vault, 'projects', 'app'), { recursive: true })

  try {
    // 1) view(agent).restrictableNames + tools/change + llm/stream
    const restrictable = new Set(['read', 'glob', 'grep', 'write', 'edit', 'ask_user', 'bash', 'web_fetch'])
    const restrictions: Array<{ allow?: string[]; deny?: string[] }> = []
    const changeListeners: Array<() => void> = []
    const llmStreamListeners: Array<(opts: any, next: () => any) => any> = []
    const llmCalls: any[] = []

    const rootCtx = {
      get: (key: string) => key === 'llm'
        ? {
            stream: async (opts: any) => {
              llmCalls.push(opts)
              let idx = 0
              const run = (): any => {
                const fn = llmStreamListeners[idx++]
                if (!fn) return { streamed: opts.tools.map((t: any) => t.name) }
                return fn(opts, run)
              }
              return run()
            },
          }
        : undefined,
      on: (event: string, fn: any) => {
        if (event === 'llm/stream') llmStreamListeners.push(fn)
        return () => {}
      },
    }

    const agent = {
      id: 'ag_pbot_022',
      session: { id: 'sess-pbot-022', cwd: vault },
      ctx: {
        root: rootCtx,
        get: (key: string) => key === 'tools'
          ? {
              definitions: (scope?: unknown) => scope === undefined ? [{ name: 'present' }] : [],
              view: () => ({ restrictableNames: restrictable }),
              restrict: (filter: { allow?: string[]; deny?: string[] }) => {
                restrictions.push(filter)
                for (const fn of changeListeners) fn()
                return () => {}
              },
            }
          : undefined,
        on: (event: string, fn: any) => {
          if (event === 'tools/change') changeListeners.push(fn)
          return () => {}
        },
        effect: (fn: () => any) => { fn() },
      },
    }

    const res = enforceProjectBotPolicy({
      agent,
      rootTools: { definitions: () => [{ name: 'present' }] },
      vault,
      docPath: 'projects/app',
    })
    assert.deepEqual(res.allowedGlobal.sort(), ['ask_user', 'edit', 'glob', 'grep', 'read', 'write'])
    assert.ok(res.deniedGlobal.includes('bash'))
    assert.ok(res.deniedGlobal.includes('web_fetch'))
    assert.equal(restrictions.length, 1, 'tools/change emitted by restrict must not loop')

    restrictable.add('read_image')
    for (const fn of changeListeners) fn()
    assert.equal(restrictions.length, 2)
    assert.ok(restrictions[1]!.allow!.includes('read_image'))

    const llm = rootCtx.get('llm')!
    const out = await llm.stream({
      sessionId: 'sess-pbot-022',
      tools: [
        { name: 'read' },
        { name: 'write' },
        { name: 'ask_user' },
        { name: 'bash' },
        { name: 'pwsh' },
        { name: 'subagent' },
        { name: 'mcp__anywhere__project_board' },
        { name: 'mcp__anywhere__chief_board' },
        { name: 'mcp__ext__secret_tool' },
      ],
    })
    assert.deepEqual(out.streamed, ['read', 'write', 'ask_user', 'mcp__anywhere__project_board'])
    assert.equal(llmCalls.length, 2)

    const chiefOut = await llm.stream({
      sessionId: 'sess-chief',
      tools: [{ name: 'bash' }, { name: 'mcp__anywhere__chief_board' }],
    })
    assert.deepEqual(chiefOut.streamed, ['bash', 'mcp__anywhere__chief_board'])

    // 2) definitions(agent) works when rootTools is omitted and definitions(undefined) returns []
    const agentDefsOnly = {
      id: 'ag_pbot_defs',
      session: { id: 'sess-pbot-defs', cwd: vault },
      ctx: {
        get: (key: string) => key === 'tools'
          ? {
              definitions: (scope?: unknown) => scope ? [{ name: 'read' }, { name: 'write' }, { name: 'bash' }] : [],
              restrict: (filter: { allow?: string[]; deny?: string[] }) => {
                restrictions.push(filter)
                return () => {}
              },
            }
          : undefined,
        on: () => () => {},
        effect: (fn: () => any) => { fn() },
      },
    }
    const defsRes = enforceProjectBotPolicy({ agent: agentDefsOnly, vault, docPath: null })
    assert.deepEqual(defsRes.allowedGlobal.sort(), ['read', 'write'])
    assert.deepEqual(defsRes.deniedGlobal, ['bash'])
    assert.equal(restrictions.length, 3)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('remediation regressions: physical left-to-right symlink+.. resolution, case-insensitive sealed/, relative glob symlinks, and nested braces', () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-pbot-r3-'))
  const vault = join(root, 'vault')
  const outside = join(root, 'outside')
  const outsideDeep = join(outside, 'deep')
  mkdirSync(join(vault, 'projects', 'app'), { recursive: true })
  mkdirSync(join(vault, 'sealed'), { recursive: true })
  mkdirSync(outsideDeep, { recursive: true })
  writeFileSync(join(outside, 'secret.txt'), 'OUTSIDE_SECRET_CONTENT')
  writeFileSync(join(vault, 'sealed', 'secret.md'), 'SEALED_SECRET_CONTENT')
  writeFileSync(join(vault, 'projects', 'app.md'), '# app')

  // Symlinks for NSYM-DOTDOT-* and NREAD-REL-SYMLINK-*
  symlinkSync(outsideDeep, join(vault, 'projects', 'app', 'link_out'))
  symlinkSync(outside, join(vault, 'projects', 'link_to_outside'))
  symlinkSync(vault, join(vault, 'projects', 'link_to_vault'))

  try {
    // 1) NSYM-DOTDOT-READ & NSYM-DOTDOT-WRITE: physical left-to-right resolution BEFORE `..` collapse
    assert.equal(isPathInsideVaultAndNotSealed('projects/app/link_out/../secret.txt', vault, vault), false)
    assert.equal(validateProjectBotReadCall('read', { file_path: 'projects/app/link_out/../secret.txt' }, vault, vault).ok, false)
    assert.equal(validateProjectBotReadCall('read', { file_path: `${vault}/projects/app/link_out/../secret.txt` }, vault, vault).ok, false)
    assert.equal(isPathInsideProjectDocSubtree('projects/app/link_out/../pwned.md', vault, 'projects/app', vault), false)
    assert.equal(validateProjectBotWriteCall('write', { file_path: 'projects/app/link_out/../pwned.md' }, vault, 'projects/app', vault).ok, false)
    assert.equal(canonicalPath('projects/app/link_out/../secret.txt', vault), join(canonicalPath(outside), 'secret.txt'))

    // 2) Case-insensitive sealed/ protection (APFS/Windows & uncreated sealed/)
    assert.equal(validateProjectBotReadCall('read', { file_path: 'Sealed/secret.md' }, vault, vault).ok, false)
    assert.equal(validateProjectBotReadCall('read', { file_path: 'SEALED/new_secret.md' }, vault, vault).ok, false)
    assert.equal(validateProjectBotReadCall('read_file', { path: join(vault, 'Sealed', 'secret.md') }, vault, vault).ok, false)
    assert.equal(validateProjectBotReadCall('glob', { pattern: join(vault, 'Sealed/**') }, vault, vault).ok, false)

    // Uncreated sealed/ directory case-variant check
    const freshRoot = mkdtempSync(join(tmpdir(), 'aa-pbot-uncreated-sealed-'))
    try {
      const freshVault = join(freshRoot, 'vault')
      mkdirSync(join(freshVault, 'projects'), { recursive: true })
      assert.equal(isPathInsideVaultAndNotSealed('Sealed/secret.md', freshVault, freshVault), false)
      assert.equal(validateProjectBotReadCall('read', { file_path: 'Sealed/secret.md' }, freshVault, freshVault).ok, false)
      assert.equal(validateProjectBotReadCall('read', { file_path: 'SEALED/new_secret.md' }, freshVault, freshVault).ok, false)
    } finally {
      rmSync(freshRoot, { recursive: true, force: true })
    }

    // 3) Relative glob/grep/ls symlink prefix validation
    assert.equal(validateProjectBotReadCall('glob', { pattern: 'projects/link_to_outside/*' }, vault, vault).ok, false)
    assert.equal(validateProjectBotReadCall('grep', { pattern: 'SECRET', glob: 'projects/link_to_outside/*' }, vault, vault).ok, false)
    assert.equal(validateProjectBotReadCall('glob', { pattern: 'projects/link_to_vault/[s]ealed/**' }, vault, vault).ok, false)
    assert.equal(validateProjectBotReadCall('glob', { pattern: 'projects/link_to_vault/Sealed/**' }, vault, vault).ok, false)
    assert.equal(validateProjectBotReadCall('glob', { pattern: 'projects/link_to_vault/se*led/**' }, vault, vault).ok, false)
    assert.equal(validateProjectBotReadCall('glob', { pattern: `${vault}*` }, vault, vault).ok, false)

    // Legitimate patterns must remain allowed
    assert.equal(validateProjectBotReadCall('glob', { pattern: '*.md' }, vault, vault).ok, true)
    assert.equal(validateProjectBotReadCall('glob', { pattern: '**' }, vault, vault).ok, true)
    assert.equal(validateProjectBotReadCall('glob', { pattern: '**/*.md' }, vault, vault).ok, true)
    assert.equal(validateProjectBotReadCall('glob', { pattern: '**/*sealed*' }, vault, vault).ok, true)

    // 4) Nested brace expansion with numeric range or single-element inner brace
    assert.equal(validateProjectBotReadCall('glob', { pattern: '{sealed,{1,2}}/**' }, vault, vault).ok, false)
    assert.equal(validateProjectBotReadCall('glob', { pattern: '{sealed,{a}}/**' }, vault, vault).ok, false)
    assert.equal(validateProjectBotReadCall('glob', { pattern: '{{1,2},Sealed}/**' }, vault, vault).ok, false)
    assert.equal(validateProjectBotReadCall('glob', { pattern: '{sealed{1,2}}/**' }, vault, vault).ok, false)
    assert.equal(validateProjectBotReadCall('glob', { pattern: '{projects,{1,2}}/**' }, vault, vault).ok, true)

    // 5) Extglob sealed/ bypasses (Iteration 4 remediation)
    for (const extglobBad of [
      '!(projects)/**',
      '@(sealed|projects)/**',
      '+(sealed)/**',
      '*(sealed|other)/**',
      '?(s)ealed/**',
      's!(x)ealed/**',
      '!(a|!(sealed))/**',
      '@(foo(1)|sealed)/**',
      'projects/link_to_vault/!(projects)/**',
      './!(projects)/**',
      '@(unclosed/**',
    ]) {
      assert.equal(validateProjectBotReadCall('glob', { pattern: extglobBad }, vault, vault).ok, false, `extglob ${extglobBad} must be denied`)
    }
    assert.equal(validateProjectBotReadCall('grep', { glob: '!(projects)/**' }, vault, vault).ok, false)
    assert.equal(validateProjectBotReadCall('grep', { pattern: 'SECRET', glob: '!(projects)/**' }, vault, vault).ok, false)

    // 6) Brace-range {x..y} sealed/ bypasses & branch cap (Iteration 4 remediation)
    for (const rangeBad of [
      '{r..t}ealed/**',
      '{R..T}ealed/**',
      '{t..r}ealed/**',
      '{r..t..1}ealed/**',
      '{s..s}ealed/**',
      '{a..z}ealed/**',
      './{r..t}ealed/**',
      'projects/link_to_vault/{r..t}ealed/**',
      '{1..100}foo/**',
      '{1..65}foo/**',
      '{!..-}ealed/**',
      '{{r..t}ealed,projects}/**',
    ]) {
      assert.equal(validateProjectBotReadCall('glob', { pattern: rangeBad }, vault, vault).ok, false, `brace-range ${rangeBad} must be denied`)
    }
    assert.equal(validateProjectBotReadCall('grep', { include: '{r..t}ealed/**' }, vault, vault).ok, false)
    assert.equal(validateProjectBotReadCall('grep', { pattern: 'SECRET', include: '{r..t}ealed/**' }, vault, vault).ok, false)

    // Uncreated sealed/ directory: extglob and brace-range must still deny
    const noSealedRoot = mkdtempSync(join(tmpdir(), 'aa-pbot-nosealed-'))
    try {
      const noSealedVault = join(noSealedRoot, 'vault')
      mkdirSync(join(noSealedVault, 'projects'), { recursive: true })
      assert.equal(validateProjectBotReadCall('glob', { pattern: '!(projects)/**' }, noSealedVault, noSealedVault).ok, false)
      assert.equal(validateProjectBotReadCall('glob', { pattern: '{r..t}ealed/**' }, noSealedVault, noSealedVault).ok, false)
    } finally {
      rmSync(noSealedRoot, { recursive: true, force: true })
    }

    // 7) Legitimate literal parens, non-sealed extglobs, and non-segment-0 braces remain allowed
    for (const okPattern of [
      '*.md',
      '**',
      '**/*.md',
      '**/*sealed*',
      'foo(1).md',
      'projects/foo(1).md',
      'projects/@(app|other)/**',
      '{a,b}/{sealed,other}/**',
      '!(sealed)/**',
      '!(s*)/**',
      '{1..64}foo/**',
    ]) {
      assert.equal(validateProjectBotReadCall('glob', { pattern: okPattern }, vault, vault).ok, true, `legitimate pattern ${okPattern} must remain allowed`)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Iteration 5 remediation regressions: POSIX char classes, bounded extglob depth/steps, and search-dir + relative-pattern base validation', () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-pbot-r5-'))
  const vault = join(root, 'vault')
  const outside = join(root, 'outside')
  mkdirSync(join(vault, 'projects', 'app'), { recursive: true })
  mkdirSync(join(vault, 'knowledge'), { recursive: true })
  mkdirSync(join(vault, 'sealed'), { recursive: true })
  mkdirSync(outside, { recursive: true })
  writeFileSync(join(vault, 'projects', 'app.md'), '# app\nTODO: fix\n')
  writeFileSync(join(vault, 'projects', 'app', 'notes.md'), '# notes\nTODO: review\n')
  writeFileSync(join(vault, 'sealed', 'secret.md'), 'SECRET\n')
  writeFileSync(join(outside, 'leak.txt'), 'OUTSIDE_LEAK\n')
  symlinkSync('..', join(vault, 'projects', 'link_to_vault'))
  symlinkSync(outside, join(vault, 'projects', 'link_out_sub'))

  try {
    // 1) POSIX character classes [[:...:]]
    for (const badPosix of [
      '[[:alpha:]]ealed/**',
      '[[:lower:]]ealed/**',
      '[[:upper:]]ealed/**',
      '[[:alnum:]]ealed/**',
      '[[:ascii:]]ealed/**',
      '[[:word:]]ealed/**',
      '[[:graph:]]ealed/**',
      '[[:print:]]ealed/**',
      '[s[:digit:]]ealed/**',
      '[^[:digit:]]ealed/**',
      'projects/link_to_vault/[[:alpha:]]ealed/**',
      '[[:unknown:]]ealed/**',
      '[[:alpha]ealed/**',
      '[[:alpha:]ealed/**',
      '[[.ch.]]ealed/**',
      '[[=a=]]ealed/**',
      '[a-[:digit:]]ealed/**',
    ]) {
      assert.equal(validateProjectBotReadCall('glob', { pattern: badPosix }, vault, vault).ok, false, `POSIX pattern ${badPosix} must be denied`)
    }
    for (const okPosix of ['[[:alpha:]]*.md', '[[:digit:]]*.md', '[[:xdigit:]]ealed/**']) {
      assert.equal(validateProjectBotReadCall('glob', { pattern: okPosix }, vault, vault).ok, true, `legitimate POSIX pattern ${okPosix} must be allowed`)
    }

    // 1b) Negated uppercase/lowercase character classes (Iteration 6 remediation)
    for (const badNegClass of [
      '[!0-9[:upper:]]ealed/**',
      '[^[:upper:]]ealed/**',
      '[^S]ealed/**',
      '[!A-Z]ealed/**',
      '[^[:lower:]]ealed/**',
      '[!a-z]ealed/**',
      'projects/link_to_vault/[^[:upper:]]ealed/**',
    ]) {
      assert.equal(validateProjectBotReadCall('glob', { pattern: badNegClass }, vault, vault).ok, false, `negated char class ${badNegClass} must be denied`)
      assert.equal(validateProjectBotReadCall('grep', { pattern: 'SECRET', glob: badNegClass }, vault, vault).ok, false, `grep negated char class ${badNegClass} must be denied`)
    }
    for (const okNegClass of ['[^[:alpha:]]*.md', '[^a-zA-Z]ealed/**', '[^sS]ealed/**']) {
      assert.equal(validateProjectBotReadCall('glob', { pattern: okNegClass }, vault, vault).ok, true, `legitimate negated char class ${okNegClass} must be allowed`)
    }

    // 1c) Negated extglob !(...) polarity inversion vectors (Iteration 7 remediation)
    for (const badNegExtglob of [
      '!([!a-z]ealed)/**',
      '!(s[^a-z]aled)/**',
      '!(SEALED)/**',
      '!([A-Z]ealed)/**',
      '!([[:upper:]]ealed)/**',
      '!(S*d)/**',
      '!(*SEALED*)/**',
      '!(S?aled)/**',
      '!(s[E]aled)/**',
      '!(SEALED|other)/**',
      'projects/link_to_vault/!(SEALED)/**',
      'projects/link_to_vault/!([!a-z]ealed)/**',
      '!(!(sealed))/**',
    ]) {
      assert.equal(validateProjectBotReadCall('glob', { pattern: badNegExtglob }, vault, vault).ok, false, `negated extglob ${badNegExtglob} must be denied`)
      assert.equal(validateProjectBotReadCall('grep', { pattern: 'SECRET', glob: badNegExtglob }, vault, vault).ok, false, `grep negated extglob ${badNegExtglob} must be denied`)
    }
    for (const okNegExtglob of [
      '!(sealed)/**',
      '!(s*)/**',
      '!(s*d)/**',
      '!(s[e]aled)/**',
      '!(s?aled)/**',
      '!(*sealed*)/**',
    ]) {
      assert.equal(validateProjectBotReadCall('glob', { pattern: okNegExtglob }, vault, vault).ok, true, `legitimate negated extglob ${okNegExtglob} must be allowed`)
      assert.equal(validateProjectBotReadCall('grep', { pattern: 'TODO', glob: okNegExtglob }, vault, vault).ok, true, `grep legitimate negated extglob ${okNegExtglob} must be allowed`)
    }

    // 1d) Inverted character ranges and non-standard POSIX classes inside !(...) (Iteration 8 remediation)
    for (const badIter8 of [
      '!([!z-a]ealed)/**',
      '!([^z-a]ealed)/**',
      '!([!Z-A]ealed)/**',
      '!([^9-0]ealed)/**',
      '!([!a-Z]ealed)/**',
      '!(s[^a-Z]aled)/**',
      '!(s[!z-a]aled)/**',
      '!(se[!z-a]led)/**',
      '!(s[^a-[]aled)/**',
      'projects/link_to_vault/!([!z-a]ealed)/**',
      'projects/link_to_vault/!([^z-a]ealed)/**',
      '[z-a]ealed/**',
      '!([[:word:]]ealed)/**',
      '!(s[[:word:]]aled)/**',
      'projects/link_to_vault/!([[:word:]]ealed)/**',
      '!([[:ascii:]]ealed)/**',
      '!(s[[:ascii:]]aled)/**',
      '[[:word:]]ealed/**',
      '[^[:word:]]ealed/**',
      '!([^[:word:]]ealed)/**',
      '[^[:ascii:]]ealed/**',
      '!([^[:ascii:]]ealed)/**',
      '[!0-9]ealed',
    ]) {
      assert.equal(validateProjectBotReadCall('glob', { pattern: badIter8 }, vault, vault).ok, false, `iter8 pattern ${badIter8} must be denied`)
      assert.equal(validateProjectBotReadCall('grep', { pattern: 'SECRET', glob: badIter8 }, vault, vault).ok, false, `grep iter8 pattern ${badIter8} must be denied`)
    }
    for (const okIter8 of [
      '!([[:alpha:]]ealed)/**',
      '!([[:lower:]]ealed)/**',
      '!(s[!0-9]aled)/**',
      '!([^[:digit:]]ealed)/**',
      '[^A-z]ealed/**',
      '[[:word:]]*.md',
    ]) {
      assert.equal(validateProjectBotReadCall('glob', { pattern: okIter8 }, vault, vault).ok, true, `legitimate iter8 pattern ${okIter8} must be allowed`)
      assert.equal(validateProjectBotReadCall('grep', { pattern: 'TODO', glob: okIter8 }, vault, vault).ok, true, `grep legitimate iter8 pattern ${okIter8} must be allowed`)
    }

    // 1e) [:print:] POSIX class portability & POSIX backslash escapes outside [...] (Iteration 9 remediation)
    for (const badIter9 of [
      '!([[:print:]]ealed)/**',
      '!(s[[:print:]]aled)/**',
      '!([[:digit:][:print:]]ealed)/**',
      'projects/link_to_vault/!([[:print:]]ealed)/*',
      'projects/link_to_vault/!([[:print:]]ealed)/**',
      '[^[:print:]]ealed/**',
      '[![:print:]]ealed/**',
      '[[:print:]]ealed/**',
      'projects/link_to_vault/[^[:print:]]ealed/**',
      '!([^[:print:]]ealed)/**',
      'seale\\d/**',
      '\\s\\e\\a\\l\\e\\d/**',
      's\\ealed/**',
      'seale\\d/secret.md',
      'projects/link_to_vault/seale\\d/**',
      '!(seale\\d)/**',
      '!(s\\ealed)/**',
      '!(s\\*)/**',
      's\\e[a]led/**',
      '{\\s\\e\\a\\l\\e\\d,foo}/**',
      'seale\\',
      'projects/link\\_to\\_vault/sealed/**',
      'projects/link\\_out\\_sub/*',
      'projects/\\.\\./sealed/**',
      'projects/\\./link_to_vault/sealed/**',
      'projects/link_to_vault/\\./sealed/**',
      'projects/link_to_vault/\\[s]ealed/**',
      'projects/link_to_vault/\\*ealed/**',
      'projects/link_to_vault/\\{s,x\\}ealed/**',
      '\\tmp',
      '\\etc/passwd',
      'sealed\\/secret.md',
    ]) {
      assert.equal(validateProjectBotReadCall('glob', { pattern: badIter9 }, vault, vault).ok, false, `iter9 pattern ${badIter9} must be denied`)
      assert.equal(validateProjectBotReadCall('grep', { pattern: 'SECRET', glob: badIter9 }, vault, vault).ok, false, `grep iter9 pattern ${badIter9} must be denied`)
    }
    for (const okIter9 of [
      '[[:print:]]*.md',
      'projects/\\app.md',
      'projects/app\\.md',
      'projects/\\*.md',
      'projects/link_to_vault/\\./!(sealed)/**',
    ]) {
      assert.equal(validateProjectBotReadCall('glob', { pattern: okIter9 }, vault, vault).ok, true, `legitimate iter9 pattern ${okIter9} must be allowed`)
      assert.equal(validateProjectBotReadCall('grep', { pattern: 'TODO', glob: okIter9 }, vault, vault).ok, true, `grep legitimate iter9 pattern ${okIter9} must be allowed`)
    }

    // 2) Bounded extglob nesting depth & evaluation step/memoization bounds
    const depth40 = `${'*('.repeat(40)}?${')'.repeat(40)}/**`
    const t0 = performance.now()
    const res40 = validateProjectBotReadCall('glob', { pattern: depth40 }, vault, vault)
    const elapsed40 = performance.now() - t0
    assert.equal(res40.ok, false, 'depth-40 nested extglob must fail closed')
    assert.ok(elapsed40 < 50, `depth-40 nested extglob took ${elapsed40.toFixed(2)}ms (>= 50ms)`)

    const depth17 = `${'*('.repeat(17)}?${')'.repeat(17)}/**`
    assert.equal(validateProjectBotReadCall('glob', { pattern: depth17 }, vault, vault).ok, false)

    const depth15 = `${'*('.repeat(15)}?${')'.repeat(15)}/**`
    const t1 = performance.now()
    const res15 = validateProjectBotReadCall('glob', { pattern: depth15 }, vault, vault)
    const elapsed15 = performance.now() - t1
    assert.equal(res15.ok, false)
    assert.ok(elapsed15 < 50, `depth-15 nested extglob took ${elapsed15.toFixed(2)}ms (>= 50ms)`)

    // Wide branching extglob within depth limit stays fast via memoization + step budget
    let wideBranch = '?'
    for (let d = 0; d < 10; d++) wideBranch = `*(${wideBranch}|${wideBranch})`
    const t2 = performance.now()
    const resWide = validateProjectBotReadCall('glob', { pattern: `${wideBranch}/**` }, vault, vault)
    const elapsedWide = performance.now() - t2
    assert.equal(resWide.ok, false)
    assert.ok(elapsedWide < 50, `wide nested extglob took ${elapsedWide.toFixed(2)}ms (>= 50ms)`)

    // Normal extglobs remain unaffected
    assert.equal(validateProjectBotReadCall('glob', { pattern: '!(a|!(sealed))/**' }, vault, vault).ok, false)
    assert.equal(validateProjectBotReadCall('glob', { pattern: '!(sealed)/**' }, vault, vault).ok, true)
    assert.equal(validateProjectBotReadCall('glob', { pattern: '!(s*)/**' }, vault, vault).ok, true)

    // 3) Search-directory + relative-pattern base validation
    assert.equal(validateProjectBotReadCall('glob', { path: 'projects', pattern: 'link_to_vault/sealed/**' }, vault, vault).ok, false)
    assert.equal(validateProjectBotReadCall('glob', { dir: 'projects', pattern: 'link_to_vault/!(projects)/**' }, vault, vault).ok, false)
    assert.equal(validateProjectBotReadCall('glob', { cwd: 'projects', pattern: 'link_to_vault/{r..t}ealed/**' }, vault, vault).ok, false)
    assert.equal(validateProjectBotReadCall('grep', { path: 'projects', glob: 'link_to_vault/sealed/**', pattern: 'SECRET' }, vault, vault).ok, false)
    assert.equal(validateProjectBotReadCall('glob', { searchPath: 'projects', pattern: 'link_out_sub/**' }, vault, vault).ok, false)
    assert.equal(validateProjectBotReadCall('glob', { path: 'projects', pattern: 'link_to_vault/[[:alpha:]]ealed/**' }, vault, vault).ok, false)
    assert.equal(validateProjectBotReadCall('glob', { paths: ['knowledge', 'projects'], pattern: 'link_to_vault/sealed/**' }, vault, vault).ok, false)
    assert.equal(validateProjectBotReadCall('glob', { path: 'sealed', pattern: '*.md' }, vault, vault).ok, false)

    // Legitimate search-dir + relative-pattern calls remain allowed
    assert.equal(validateProjectBotReadCall('glob', { path: 'projects', pattern: '*.md' }, vault, vault).ok, true)
    assert.equal(validateProjectBotReadCall('grep', { path: 'projects/app', glob: '*.md', pattern: 'TODO' }, vault, vault).ok, true)
    assert.equal(validateProjectBotReadCall('grep', { path: 'projects/app.md', glob: '*.md', pattern: 'TODO' }, vault, vault).ok, true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Project Bot policy allows explicitly mounted third-party user MCP tools while staying fail-closed for unmounted, anywhere-only, and native restricted tools', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-pbot-usermcp-'))
  const vault = join(root, 'vault')
  mkdirSync(join(vault, 'projects'), { recursive: true })
  writeFileSync(join(vault, 'projects', 'app.md'), '# app')

  try {
    // Pure predicate checks
    assert.equal(isProjectBotToolAllowed('mcp__linear__list_issues'), false, 'must fail closed without isUserMcpTool')
    assert.equal(
      isProjectBotToolAllowed('mcp__linear__list_issues', { isUserMcpTool: (n) => n === 'mcp__linear__list_issues' }),
      true,
    )
    assert.equal(
      isProjectBotToolAllowed('mcp__github__delete_repo', { isUserMcpTool: (n) => n === 'mcp__linear__list_issues' }),
      false,
    )
    // Defense in depth: even a buggy predicate returning true for everything can NEVER unlock Chief-only mcp__anywhere__* or bash
    const alwaysTrue = () => true
    assert.equal(isProjectBotToolAllowed('mcp__anywhere__task_create', { isUserMcpTool: alwaysTrue }), false)
    assert.equal(isProjectBotToolAllowed('mcp__anywhere__device_list', { isUserMcpTool: alwaysTrue }), false)
    assert.equal(isProjectBotToolAllowed('mcp__anywhere__device_call', { isUserMcpTool: alwaysTrue }), true)
    assert.equal(isProjectBotToolAllowed('mcp__anywhere__device_tools', { isUserMcpTool: alwaysTrue }), true)
    assert.equal(isProjectBotToolAllowed('bash', { isUserMcpTool: alwaysTrue }), false)
    assert.equal(isProjectBotToolAllowed('browser', { isUserMcpTool: alwaysTrue }), false)
    assert.equal(isProjectBotToolAllowed('mcp__anywhere__project_board', { isUserMcpTool: alwaysTrue }), true)

    // Live agent enforcement: dynamic mount & unmount reflected in llm/stream, tools.restrict, and tools/pre-execute
    const mountedUserTools = new Set<string>(['mcp__linear__list_issues'])
    const llmStreamListeners: any[] = []
    const changeListeners: any[] = []
    let preExecGuard: any
    const restrictions: Array<{ allow?: string[]; deny?: string[] }> = []

    const rootCtx = {
      get: (key: string) => key === 'llm'
        ? {
            stream: async (opts: any) => {
              let idx = 0
              const run = (): any => {
                const fn = llmStreamListeners[idx++]
                if (!fn) return { streamed: opts.tools.map((t: any) => t.name) }
                return fn(opts, run)
              }
              return run()
            },
          }
        : undefined,
      on: (event: string, fn: any) => {
        if (event === 'llm/stream') llmStreamListeners.push(fn)
        return () => {}
      },
    }

    const agent = {
      id: 'ag_pbot_mcp',
      session: { id: 'sess-pbot-mcp', cwd: vault },
      ctx: {
        root: rootCtx,
        get: (key: string) => key === 'tools'
          ? {
              definitions: (scope?: unknown) => scope
                ? [
                    { name: 'read' },
                    { name: 'bash' },
                    { name: 'mcp__anywhere__project_board' },
                    { name: 'mcp__anywhere__chief_board' },
                    { name: 'mcp__linear__list_issues' },
                    { name: 'mcp__unmounted__evil' },
                  ]
                : [],
              restrict: (filter: { allow?: string[]; deny?: string[] }) => {
                restrictions.push(filter)
                return () => {}
              },
            }
          : undefined,
        on: (event: string, fn: any) => {
          if (event === 'tools/change') changeListeners.push(fn)
          if (event === 'tools/pre-execute') preExecGuard = fn
          return () => {}
        },
        effect: (fn: () => any) => { fn() },
      },
    }

    const res = enforceProjectBotPolicy({
      agent,
      vault,
      docPath: 'projects/app',
      isUserMcpTool: (name: string) => mountedUserTools.has(name),
    })
    assert.ok(res.allowedGlobal.includes('mcp__linear__list_issues'))
    assert.ok(res.allowedGlobal.includes('mcp__anywhere__project_board'))
    assert.ok(res.deniedGlobal.includes('bash'))
    assert.ok(res.deniedGlobal.includes('mcp__anywhere__chief_board'))
    assert.ok(res.deniedGlobal.includes('mcp__unmounted__evil'))

    const llm = rootCtx.get('llm')!
    const out1 = await llm.stream({
      sessionId: 'sess-pbot-mcp',
      tools: [
        { name: 'read' },
        { name: 'bash' },
        { name: 'mcp__anywhere__project_board' },
        { name: 'mcp__anywhere__chief_board' },
        { name: 'mcp__linear__list_issues' },
        { name: 'mcp__unmounted__evil' },
      ],
    })
    assert.deepEqual(out1.streamed, ['read', 'mcp__anywhere__project_board', 'mcp__linear__list_issues'])

    const nextAllow = async () => ({ kind: 'allow' })
    assert.deepEqual(await preExecGuard({ name: 'mcp__linear__list_issues', input: {} }, nextAllow), { kind: 'allow' })
    assert.equal((await preExecGuard({ name: 'mcp__unmounted__evil', input: {} }, nextAllow)).kind, 'deny')
    assert.equal((await preExecGuard({ name: 'mcp__anywhere__chief_board', input: {} }, nextAllow)).kind, 'deny')
    assert.equal((await preExecGuard({ name: 'bash', input: { cmd: 'ls' } }, nextAllow)).kind, 'deny')
    assert.deepEqual(await preExecGuard({ name: 'write', input: { file_path: 'memory.md', content: 'x' } }, nextAllow), { kind: 'allow' })

    // Unbind linear dynamically -> immediately blocked in llm/stream & tools/pre-execute & restrict
    mountedUserTools.delete('mcp__linear__list_issues')
    for (const fn of changeListeners) fn()
    assert.equal((await preExecGuard({ name: 'mcp__linear__list_issues', input: {} }, nextAllow)).kind, 'deny')
    const out2 = await llm.stream({
      sessionId: 'sess-pbot-mcp',
      tools: [
        { name: 'read' },
        { name: 'mcp__anywhere__project_board' },
        { name: 'mcp__linear__list_issues' },
      ],
    })
    assert.deepEqual(out2.streamed, ['read', 'mcp__anywhere__project_board'])
    assert.equal(restrictions[restrictions.length - 1]!.allow!.includes('mcp__linear__list_issues'), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Project Bot can edit its own configDocPath even when docPath is null, while other paths stay blocked', () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-pbot-cfg-'))
  const vault = join(root, 'vault')
  mkdirSync(join(vault, 'projects', 'alpha'), { recursive: true })
  mkdirSync(join(vault, 'projects', 'other'), { recursive: true })
  writeFileSync(join(vault, 'projects', 'alpha', 'config.md'), '---\ntype: project-config\n---\n')
  writeFileSync(join(vault, 'projects', 'other', 'config.md'), '---\ntype: project-config\n---\n')
  try {
    const cfgPath = 'projects/alpha/config'
    assert.equal(validateProjectBotWriteCall('edit', { path: 'projects/alpha/config.md' }, vault, null, vault, cfgPath).ok, true)
    assert.equal(validateProjectBotWriteCall('write', { file_path: join(vault, 'projects/alpha/config.md') }, vault, null, vault, cfgPath).ok, true)
    assert.equal(validateProjectBotWriteCall('edit', { path: 'projects/other/config.md' }, vault, null, vault, cfgPath).ok, false)
    assert.equal(validateProjectBotWriteCall('write', { path: 'projects/alpha.md' }, vault, null, vault, cfgPath).ok, false)
    assert.equal(validateProjectBotWriteCall('write', { path: 'inbox/tasks.md' }, vault, null, vault, cfgPath).ok, false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
