/**
 * Phase 1 (0.2.0) Core Prompt Compiler Consumer & Hash-Logged Offline Fallback Tests (`agents/runtime/platform-prompt.mjs`).
 */
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
// @ts-expect-error production runtime is plain ESM
import { resolveCompiledPlatformPrompt, platformContract } from '../runtime/platform-prompt.mjs'

describe('platform-prompt.mjs Core compiler preference & offline fallback', () => {
  test('prefers Core POST /api/v1/prompts/compile when Hub responds cleanly', async () => {
    let seenUrl = ''
    let seenAuth = ''
    const out = await resolveCompiledPlatformPrompt({
      hubUrl: 'http://hub.local:4100/',
      token: 'aat_secret',
      role: 'agent',
      vault: '/tmp/vault',
      sessionId: 'ses_prompt_1',
      fetchImpl: async (url: string, init?: RequestInit) => {
        seenUrl = url
        seenAuth = String((init?.headers as Record<string, string>)?.authorization ?? '')
        return new Response(
          JSON.stringify({
            compiledHash: 'core_hash_999',
            text: '[AnywhereAI 内核安全边界]\nCORE_COMPILED_CONTRACT',
            sections: [{ layer: 'kernel_safety', id: 'kernel:safety', text: 'CORE_COMPILED_CONTRACT' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      },
    })
    assert.equal(seenUrl, 'http://hub.local:4100/api/v1/prompts/compile')
    assert.equal(seenAuth, 'Bearer aat_secret')
    assert.equal(out.source, 'core')
    assert.equal(out.compiledHash, 'core_hash_999')
    assert.match(out.text, /CORE_COMPILED_CONTRACT/)
  })

  test('falls back cleanly to local platformContract with structured SHA-256 hash warning when Core is unreachable', async () => {
    const warnings: string[] = []
    const out = await resolveCompiledPlatformPrompt({
      hubUrl: 'http://hub.offline:4100',
      token: 'aat_secret',
      role: 'agent',
      vault: '/tmp/vault',
      log: (msg: string) => warnings.push(msg),
      fetchImpl: async () => {
        throw new Error('ECONNREFUSED')
      },
    })
    assert.equal(out.source, 'local-fallback')
    assert.equal(out.text, platformContract('/tmp/vault', 'agent'))
    assert.equal(out.localHash.length, 16)
    assert.equal(warnings.length, 1)
    const parsed = JSON.parse(warnings[0]!)
    assert.equal(parsed.code, 'W_PLATFORM_PROMPT_LOCAL_FALLBACK')
    assert.equal(parsed.localHash, out.localHash)
  })
})
