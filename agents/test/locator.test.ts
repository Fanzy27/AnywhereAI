import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chiefSessionsOf, StateJsonLocator } from '../src/locator.ts'

const state = {
  mainBotIds: ['chief-1'],
  bots: {
    'chief-1': { id: 'chief-1', name: 'Chief', sessionId: 'chief-2', openParts: [{ sessionId: 'chief-3' }] },
    'w-1': { id: 'w-1', name: 'Worker', sessionId: 'w-1' },
  },
}

test('chiefSessionsOf: main bot by name, current + open parts, never workers', () => {
  assert.deepEqual(chiefSessionsOf(state, 'Chief').sort(), ['chief-2', 'chief-3'])
  assert.deepEqual(chiefSessionsOf({ mainBotIds: ['chief-1'], bots: { 'chief-1': { id: 'chief-1', name: 'Boss' } } }, 'Chief'), ['chief-1'])
  assert.deepEqual(chiefSessionsOf({}, 'Chief'), [])
})

test('StateJsonLocator re-reads on change, keeps last answer on a bad file, never writes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-loc-'))
  try {
    const file = join(dir, 'state.json')
    const locator = new StateJsonLocator(file, 'Chief')
    assert.equal(locator.isChief('chief-2'), false, 'missing file')
    writeFileSync(file, JSON.stringify(state))
    assert.equal(locator.isChief('chief-2'), true)
    assert.equal(locator.isChief('w-1'), false)
    writeFileSync(`${file}.tmp`, JSON.stringify({ ...state, bots: { ...state.bots, 'chief-1': { ...state.bots['chief-1'], sessionId: 'chief-9' } } }))
    renameSync(`${file}.tmp`, file)
    assert.equal(locator.isChief('chief-9'), true)
    writeFileSync(file, '{broken')
    assert.equal(locator.isChief('chief-9'), true, 'unreadable file keeps the last good answer')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
