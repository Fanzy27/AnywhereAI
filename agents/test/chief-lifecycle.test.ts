import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error production runtime is plain ESM
import { ensurePairedBeforeStandby, writeChiefStatus } from '../runtime/chief-lifecycle.mjs'

describe('chief runtime lifecycle helpers', () => {
  test('reuses existing stored device credentials without calling /api/v1/pair', async () => {
    let calls = 0
    const saved = { deviceId: 'dev_existing', deviceToken: 'aat_existing', hubUrl: 'ws://127.0.0.1:8787/api/v1/link' }
    const store = {
      load: () => saved,
      save: () => { throw new Error('should not save when already paired') },
    }
    const res = await ensurePairedBeforeStandby({
      hubBase: 'http://127.0.0.1:8787',
      hubWsUrl: 'ws://127.0.0.1:8787/api/v1/link',
      store,
      pairCode: 'IGNORED-CODE',
      fetchImpl: async () => { calls++; throw new Error('unexpected fetch') },
    })
    assert.equal(calls, 0)
    assert.equal(res.paired, 'existing')
    assert.deepEqual(res.credentials, saved)
  })

  test('exchanges AA_PAIR_CODE immediately before model-standby and retries transient 5xx', async () => {
    let attempts = 0
    let stored: Record<string, unknown> | undefined
    const store = {
      load: () => stored,
      save: (c: Record<string, unknown>) => { stored = c },
    }
    const res = await ensurePairedBeforeStandby({
      hubBase: 'http://127.0.0.1:8787',
      hubWsUrl: 'ws://127.0.0.1:8787/api/v1/link',
      store,
      pairCode: 'PAIR-1234',
      retryDelayMs: 1,
      sleepImpl: async () => {},
      fetchImpl: async (url: string, init?: RequestInit) => {
        attempts++
        assert.equal(url, 'http://127.0.0.1:8787/api/v1/pair')
        const parsed = JSON.parse(String(init?.body ?? '{}'))
        assert.equal(parsed.pairingCode, 'PAIR-1234')
        if (attempts === 1) {
          return new Response(JSON.stringify({ error: { code: 'E_INTERNAL', message: 'restarting' } }), { status: 503 })
        }
        return new Response(JSON.stringify({
          deviceId: 'dev_chief_1',
          deviceToken: 'aat_secret_token_xyz',
          tokenId: 'tok_1',
        }), { status: 200 })
      },
    })
    assert.equal(attempts, 2)
    assert.equal(res.paired, 'fresh')
    assert.equal(stored?.['deviceId'], 'dev_chief_1')
    assert.equal(stored?.['deviceToken'], 'aat_secret_token_xyz')
    assert.equal(stored?.['hubUrl'], 'ws://127.0.0.1:8787/api/v1/link')
  })

  test('fails fast on expired/invalid pairing code (4xx) without retrying', async () => {
    let attempts = 0
    const store = { load: () => undefined, save: () => {} }
    await assert.rejects(
      ensurePairedBeforeStandby({
        hubBase: 'http://127.0.0.1:8787',
        hubWsUrl: 'ws://127.0.0.1:8787/api/v1/link',
        store,
        pairCode: 'EXPIRED-CODE',
        maxAttempts: 5,
        retryDelayMs: 1,
        sleepImpl: async () => {},
        fetchImpl: async () => {
          attempts++
          return new Response(JSON.stringify({ error: { code: 'E_PAIRING_INVALID', message: 'expired' } }), { status: 400 })
        },
      }),
      /E_PAIRING_INVALID/,
    )
    assert.equal(attempts, 1)
  })

  test('writeChiefStatus writes atomic JSON and scrubs secrets', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aa-chief-status-'))
    try {
      const file = join(dir, 'node', 'status.json')
      const secret = 'aat_super_secret_token_999999'
      writeChiefStatus(file, {
        state: 'error',
        code: 'E_CHIEF_RUNTIME_START',
        error: `failed with token=${secret}`,
      }, [secret])
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      assert.equal(parsed.state, 'error')
      assert.equal(parsed.pid, process.pid)
      assert.ok(!JSON.stringify(parsed).includes(secret))
      assert.ok(parsed.error.includes('[REDACTED]'))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
