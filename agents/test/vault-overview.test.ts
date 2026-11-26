import { test } from 'node:test'
import assert from 'node:assert/strict'
import { VaultOverviewInjector, boundVaultOverview, VAULT_SOURCE_KIND } from '../src/vault.ts'
import type { VaultOverviewResult, HubClient } from '../src/hub-client.ts'

const hubOf = (answers: VaultOverviewResult[]): HubClient & { etags: Array<string | undefined> } => {
  const etags: Array<string | undefined> = []
  return {
    etags,
    async fetchBoard() { return { kind: 'ok', text: 'board' } },
    async fetchVaultOverview(_signal, etag) { etags.push(etag); return answers.shift() ?? { kind: 'unavailable', reason: 'empty' } },
    async nextWake() { return {} },
    async ackWake() {},
    async dailyRun() { return {} },
    async userTimezone() { return undefined },
    openEvents() { throw new Error('unused') },
  }
}

test('boundVaultOverview keeps short text and cuts long text on a line boundary within max', () => {
  assert.equal(VAULT_SOURCE_KIND, 'anywhere-vault')
  assert.equal(boundVaultOverview('a\r\nb\n', 100), 'a\nb')
  const long = Array.from({ length: 300 }, (_, i) => `- doc-${i} · ${'中'.repeat(12)}`).join('\n')
  const cut = boundVaultOverview(long, 1200)
  assert.ok(Array.from(cut).length <= 1200)
  assert.match(cut, /vault overview truncated/)
})

test('VaultOverviewInjector injects on first sight and on change, skips unchanged and 304', async () => {
  const hub = hubOf([
    { kind: 'ok', text: '== Vault overview ==\n- projects/a', etag: '"h1"' },
    { kind: 'not-modified' },
    { kind: 'ok', text: '== Vault overview ==\n- projects/a', etag: '"h1"' },
    { kind: 'ok', text: '== Vault overview ==\n- projects/a\n- projects/b', etag: '"h2"' },
  ])
  const injector = new VaultOverviewInjector(hub, 2400)
  assert.deepEqual(await injector.next('s1'), { kind: 'inject', text: '== Vault overview ==\n- projects/a', reason: 'changed' })
  assert.deepEqual(await injector.next('s1'), { kind: 'skip', reason: 'not-modified' })
  assert.deepEqual(await injector.next('s1'), { kind: 'skip', reason: 'unchanged' })
  assert.deepEqual(await injector.next('s1'), { kind: 'inject', text: '== Vault overview ==\n- projects/a\n- projects/b', reason: 'changed' })
  assert.deepEqual(hub.etags, [undefined, '"h1"', '"h1"', '"h1"'])
})

test('VaultOverviewInjector skips silently when unavailable and isolates sessions', async () => {
  const injector = new VaultOverviewInjector(hubOf([
    { kind: 'unavailable', reason: 'HTTP 404' },
    { kind: 'ok', text: 'V1' },
    { kind: 'ok', text: 'V1' },
  ]), 2400)
  assert.deepEqual(await injector.next('s1'), { kind: 'skip', reason: 'unavailable' })
  assert.deepEqual(await injector.next('s1'), { kind: 'inject', text: 'V1', reason: 'changed' })
  assert.deepEqual(await injector.next('s2'), { kind: 'inject', text: 'V1', reason: 'changed' })
})
