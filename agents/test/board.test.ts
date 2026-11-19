import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BoardInjector, boundBoard, UNREACHABLE_NOTICE } from '../src/board.ts'
import type { BoardResult, HubClient } from '../src/hub-client.ts'

const hubOf = (answers: BoardResult[]): HubClient & { etags: Array<string | undefined> } => {
  const etags: Array<string | undefined> = []
  return {
    etags,
    async fetchBoard(_signal, etag) { etags.push(etag); return answers.shift() ?? { kind: 'unreachable', reason: 'empty' } },
    openEvents() { throw new Error('unused') },
  }
}

test('boundBoard keeps short text, cuts long text on a line with a marker, within the limit', () => {
  assert.equal(boundBoard('a\r\nb\n', 100), 'a\nb')
  const long = Array.from({ length: 400 }, (_, i) => `line ${i} ${'x'.repeat(20)}`).join('\n')
  const cut = boundBoard(long, 2500)
  assert.ok(Array.from(cut).length <= 2500)
  assert.match(cut, /board truncated/)
  assert.ok(!cut.split('\n').some((l) => l.startsWith('line') && !/x{20}$/.test(l.replace(/ \.\.\..*/, ''))), 'no half lines')
  assert.equal(Array.from(boundBoard('中'.repeat(3000), 2500)).length <= 2500, true)
})

test('injects on first sight and on change, skips unchanged', async () => {
  const injector = new BoardInjector(hubOf([{ kind: 'ok', text: 'A' }, { kind: 'ok', text: 'A' }, { kind: 'ok', text: 'B' }]), 2500)
  assert.deepEqual(await injector.next('s1'), { kind: 'inject', text: 'A', reason: 'changed' })
  assert.deepEqual(await injector.next('s1'), { kind: 'skip', reason: 'unchanged' })
  assert.deepEqual(await injector.next('s1'), { kind: 'inject', text: 'B', reason: 'changed' })
})

test('sessions are independent', async () => {
  const injector = new BoardInjector(hubOf([{ kind: 'ok', text: 'A' }, { kind: 'ok', text: 'A' }]), 2500)
  assert.equal((await injector.next('s1')).kind, 'inject')
  assert.equal((await injector.next('s2')).kind, 'inject')
})

test('ETag is sent back and 304 is a skip', async () => {
  const hub = hubOf([{ kind: 'ok', text: 'A', etag: '"v1"' }, { kind: 'not-modified' }])
  const injector = new BoardInjector(hub, 2500)
  await injector.next('s1')
  assert.deepEqual(await injector.next('s1'), { kind: 'skip', reason: 'not-modified' })
  assert.deepEqual(hub.etags, [undefined, '"v1"'])
})

test('unreachable: one notice per outage, then the board comes back even if unchanged text', async () => {
  const injector = new BoardInjector(hubOf([
    { kind: 'ok', text: 'A' },
    { kind: 'unreachable', reason: 'timeout' },
    { kind: 'unreachable', reason: 'timeout' },
    { kind: 'ok', text: 'A' },
  ]), 2500)
  await injector.next('s1')
  assert.deepEqual(await injector.next('s1'), { kind: 'inject', text: UNREACHABLE_NOTICE, reason: 'unreachable' })
  assert.deepEqual(await injector.next('s1'), { kind: 'skip', reason: 'still-unreachable' })
  assert.deepEqual(await injector.next('s1'), { kind: 'inject', text: 'A', reason: 'changed' })
  assert.ok(!UNREACHABLE_NOTICE.includes('\n'), 'notice is one line')
})
