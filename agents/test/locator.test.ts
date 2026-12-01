import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { botSessionsOf, chiefSessionsOf, isProjectBotRecord, StateJsonLocator, StaticChiefLocator } from '../src/locator.ts'

const state = {
  mainBotIds: ['chief-1', 'pbot-1', 'mon-1', 'rep-1'],
  bots: {
    'chief-1': { id: 'chief-1', name: 'Chief', sessionId: 'chief-2', openParts: [{ sessionId: 'chief-3' }] },
    'pbot-1': { id: 'pbot-1', name: 'App 管家', brief: '项目管家', sessionId: 'pbot-sess-1', openParts: [{ sessionId: 'pbot-sess-2' }] },
    'mon-1': { id: 'mon-1', name: '监控员', brief: '信息源监控员', sessionId: 'mon-sess-1' },
    'rep-1': { id: 'rep-1', name: '报告员', brief: '定期报告员', sessionId: 'rep-sess-1' },
    'w-1': { id: 'w-1', name: 'Worker', sessionId: 'w-1' },
  },
}

test('chiefSessionsOf: main bot by name, current + open parts, excludes Project Bots, 监控员, 报告员, and workers', () => {
  assert.deepEqual(chiefSessionsOf(state, 'Chief').sort(), ['chief-2', 'chief-3'])
  // Even if a Project Bot / Monitor / Reporter / custom AnywhereAI Bot is the ONLY entry in mainBotIds, chiefSessionsOf must NOT select it!
  assert.deepEqual(chiefSessionsOf({
    mainBotIds: ['pbot-1', 'mon-1', 'rep-1', 'custom-1'],
    bots: {
      'pbot-1': state.bots['pbot-1'],
      'mon-1': state.bots['mon-1'],
      'rep-1': state.bots['rep-1'],
      'custom-1': { id: 'custom-1', name: 'Researcher', role: 'AnywhereAI Bot', sessionId: 'custom-sess-1' },
    },
  }, 'Chief'), [])
  assert.deepEqual(chiefSessionsOf({ mainBotIds: ['chief-1'], bots: { 'chief-1': { id: 'chief-1', name: 'Boss' } } }, 'Chief'), ['chief-1'])
  assert.deepEqual(chiefSessionsOf({}, 'Chief'), [])
})

test('botSessionsOf and isProjectBotRecord extract Project Bot sessions cleanly', () => {
  assert.deepEqual(botSessionsOf(state, 'pbot-1').sort(), ['pbot-sess-1', 'pbot-sess-2'])
  assert.deepEqual(botSessionsOf(state, 'missing'), [])
  assert.equal(isProjectBotRecord(state.bots['pbot-1']), true)
  assert.equal(isProjectBotRecord(state.bots['chief-1']), false)
  assert.equal(isProjectBotRecord({ id: 'ag_x' }, new Set(['ag_x'])), true)
})

test('StateJsonLocator re-reads on change, maps Project Bot sessions, keeps last answer on bad file, never writes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-loc-'))
  try {
    const file = join(dir, 'state.json')
    const locator = new StateJsonLocator(file, 'Chief')
    assert.equal(locator.isChief('chief-2'), false, 'missing file')
    assert.equal(locator.isProjectBotSession('pbot-sess-1'), false)
    writeFileSync(file, JSON.stringify(state))
    assert.equal(locator.isChief('chief-2'), true)
    assert.equal(locator.isChief('pbot-sess-1'), false)
    assert.equal(locator.isChief('w-1'), false)
    assert.deepEqual(locator.botSessionIds('pbot-1').sort(), ['pbot-sess-1', 'pbot-sess-2'])
    assert.equal(locator.agentIdForSession('pbot-sess-1'), 'pbot-1')
    assert.equal(locator.agentIdForSession('pbot-sess-2'), 'pbot-1')
    assert.equal(locator.isProjectBotSession('pbot-sess-1'), true)
    assert.equal(locator.isProjectBotSession('chief-2'), false)

    writeFileSync(`${file}.tmp`, JSON.stringify({ ...state, bots: { ...state.bots, 'chief-1': { ...state.bots['chief-1'], sessionId: 'chief-9' } } }))
    renameSync(`${file}.tmp`, file)
    assert.equal(locator.isChief('chief-9'), true)
    writeFileSync(file, '{broken')
    assert.equal(locator.isChief('chief-9'), true, 'unreadable file keeps the last good answer')
    assert.equal(locator.isProjectBotSession('pbot-sess-1'), true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('StaticChiefLocator supports optional botSessions & projectBotAgentIds', () => {
  const loc = new StaticChiefLocator(['chief-s'], {
    botSessions: { ag_p1: ['p1-s1', 'p1-s2'] },
    projectBotAgentIds: ['ag_p1'],
  })
  assert.equal(loc.isChief('chief-s'), true)
  assert.equal(loc.isChief('p1-s1'), false)
  assert.deepEqual(loc.botSessionIds('ag_p1'), ['p1-s1', 'p1-s2'])
  assert.equal(loc.agentIdForSession('p1-s2'), 'ag_p1')
  assert.equal(loc.isProjectBotSession('p1-s1'), true)
  assert.equal(loc.isProjectBotSession('chief-s'), false)
})
