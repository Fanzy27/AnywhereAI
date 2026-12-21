import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const policyCore = await import('../runtime/policy-core.mjs' as string) as {
  CODE_WRITE_POLICIES: Set<string>
  normalizeCodeWritePolicy: (raw: unknown, opts?: { docsEnabled?: boolean }) => string
  checkManagerProjectWritePolicy: (input: {
    resolved: { canonical: string; raw: string } | null
    rawTarget: string
    rootPath?: string | null
    codeWritePolicy?: string
    docsEnabled?: boolean
    roleLabel?: string
  }) => { ok: boolean; policy: string; reason?: string }
}

describe('0.2.0 Phase 4: agents vault_only -> read_only strict security floor', () => {
  test('CODE_WRITE_POLICIES includes read_only and clamps vault_only -> read_only when docsEnabled === false', () => {
    assert.equal(policyCore.CODE_WRITE_POLICIES.has('read_only'), true)
    assert.equal(policyCore.normalizeCodeWritePolicy('vault_only', { docsEnabled: true }), 'vault_only')
    assert.equal(policyCore.normalizeCodeWritePolicy('vault_only', { docsEnabled: false }), 'read_only')
    assert.equal(policyCore.normalizeCodeWritePolicy('repo_markdown', { docsEnabled: false }), 'repo_markdown')
    assert.equal(policyCore.normalizeCodeWritePolicy('project_code', { docsEnabled: false }), 'project_code')
    assert.equal(policyCore.normalizeCodeWritePolicy('read_only', { docsEnabled: true }), 'read_only')
  })

  test('checkManagerProjectWritePolicy denies ALL writes (Markdown and source code) when vault_only clamps to read_only', () => {
    const repoDir = realpathSync(mkdtempSync(join(tmpdir(), 'aa-agent-floor-')))
    try {
      const mdPath = join(repoDir, 'README.md')
      const codePath = join(repoDir, 'src', 'index.ts')
      const mdTarget = { canonical: mdPath, raw: mdPath }
      const codeTarget = { canonical: codePath, raw: codePath }

      const resMd = policyCore.checkManagerProjectWritePolicy({
        resolved: mdTarget,
        rawTarget: mdTarget.raw,
        rootPath: repoDir,
        codeWritePolicy: 'vault_only',
        docsEnabled: false,
      })
      assert.equal(resMd.ok, false)
      assert.equal(resMd.policy, 'read_only')
      assert.match(resMd.reason ?? '', /read_only/)

      const resCode = policyCore.checkManagerProjectWritePolicy({
        resolved: codeTarget,
        rawTarget: codeTarget.raw,
        rootPath: repoDir,
        codeWritePolicy: 'vault_only',
        docsEnabled: false,
      })
      assert.equal(resCode.ok, false)
      assert.equal(resCode.policy, 'read_only')

      // Contrast: repo_markdown still permits repo .md writes even when anywhere.docs is disabled
      const resRepoMd = policyCore.checkManagerProjectWritePolicy({
        resolved: mdTarget,
        rawTarget: mdTarget.raw,
        rootPath: repoDir,
        codeWritePolicy: 'repo_markdown',
        docsEnabled: false,
      })
      assert.equal(resRepoMd.ok, true)
      assert.equal(resRepoMd.policy, 'repo_markdown')
    } finally {
      rmSync(repoDir, { recursive: true, force: true })
    }
  })

  test('enforceProjectBotPolicy blocks bash/pwsh execution in read_only mode and resolveCompiledPlatformPrompt sends slotted identity for role=agent', async () => {
    const projPolicy = await import('../runtime/project-bot-policy.mjs' as string) as {
      isProjectBotToolAllowed: (name: string, opts?: Record<string, unknown>) => boolean
    }
    const platformPrompt = await import('../runtime/platform-prompt.mjs' as string) as {
      resolveCompiledPlatformPrompt: (opts?: Record<string, unknown>) => Promise<{ text: string; source: string }>
    }

    // In read_only (vault_only with docsEnabled:false), hands_on exec/write tools must be denied
    assert.equal(
      projPolicy.isProjectBotToolAllowed('bash', {
        executionStance: 'hands_on',
        codeWritePolicy: 'vault_only',
        docsEnabled: false,
      }),
      false,
    )
    assert.equal(
      projPolicy.isProjectBotToolAllowed('write', {
        executionStance: 'hands_on',
        codeWritePolicy: 'vault_only',
        docsEnabled: false,
      }),
      false,
    )

    // resolveCompiledPlatformPrompt for role='agent' sends domain-neutral slotted identity to Core
    let capturedBody: Record<string, unknown> | null = null
    const origFetch = globalThis.fetch
    globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
      capturedBody = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : null
      return new Response(JSON.stringify({ text: 'compiled-microkernel-prompt', promptHash: 'h1', tokensUsed: 10 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch
    try {
      const res = await platformPrompt.resolveCompiledPlatformPrompt({
        hubUrl: 'http://127.0.0.1:1',
        token: 'tok_test',
        role: 'agent',
        vault: null,
        meta: { botId: 'bot_custom_1' },
      })
      assert.equal(res.source, 'core')
      assert.ok(capturedBody)
      const sent = String((capturedBody as Record<string, unknown>)['botIdentityText'] ?? '')
      assert.ok(sent.includes('{{memory_rule}}'), 'role=agent must send slotted identity to Core')
      assert.doesNotMatch(sent, /收件箱|待办|日程|Vault/)
    } finally {
      globalThis.fetch = origFetch
    }
  })
})
