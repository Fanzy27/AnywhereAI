import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { resolveProjectModelDisplay } from '../src/features/chat/projectModelDefaults.ts'

const webRoot = resolve(import.meta.dirname, '..')

test('resolveProjectModelDisplay dynamically follows agent.preferences -> live catalog default -> explicit override with zero hardcoded models', () => {
  const catalog = {
    agentId: 'claude',
    model: 'claude-sonnet-live',
    models: [
      {
        id: 'claude-sonnet-live',
        name: 'Claude Sonnet Live',
        defaultEffort: 'medium',
        efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }],
      },
      {
        id: 'claude-opus-live',
        name: 'Claude Opus Live',
        defaultEffort: 'high',
        efforts: [{ id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }],
      },
    ],
  }

  // 1. User previously selected model + effort for this agent in an earlier session -> inherited directly
  const fromPref = resolveProjectModelDisplay({
    agent: { name: 'Claude Code', preferences: { model: 'claude-opus-live', effort: 'high' } },
    catalog,
    deviceOnline: true,
  })
  assert.equal(fromPref.source, 'preference')
  assert.equal(fromPref.isOverride, false)
  assert.equal(fromPref.summary, 'Claude Opus Live · High')
  assert.equal(fromPref.effectiveModelId, 'claude-opus-live')

  // 2. Saved preference stays visible immediately even while catalog is still loading
  const prefWhileLoading = resolveProjectModelDisplay({
    agent: { name: 'Claude Code', preferences: { model: 'claude-opus-live', effort: 'high' } },
    catalog: undefined,
    loading: true,
    deviceOnline: true,
  })
  assert.equal(prefWhileLoading.source, 'preference')
  assert.equal(prefWhileLoading.summary, 'claude-opus-live · high')

  // 3. No saved preference -> falls back to live catalog default from device
  const fromCatalog = resolveProjectModelDisplay({
    agent: { name: 'Claude Code' },
    catalog,
    deviceOnline: true,
  })
  assert.equal(fromCatalog.source, 'agent_default')
  assert.equal(fromCatalog.summary, 'Claude Sonnet Live · Medium')
  assert.equal(fromCatalog.inheritedModelLabel, 'Claude Sonnet Live')
  assert.equal(fromCatalog.inheritedEffortLabel, 'Medium')

  // 4. Explicit project override -> displays override & does NOT leak stale effort from another saved model
  const overriddenModel = resolveProjectModelDisplay({
    agent: { name: 'Claude Code', preferences: { model: 'claude-opus-live', effort: 'high' } },
    catalog,
    deviceOnline: true,
    overrideModel: 'claude-sonnet-live',
  })
  assert.equal(overriddenModel.source, 'override')
  assert.equal(overriddenModel.isOverride, true)
  assert.equal(overriddenModel.summary, 'Claude Sonnet Live · Medium')
  assert.equal(overriddenModel.inheritedModelLabel, 'Claude Opus Live')
  assert.equal(overriddenModel.inheritedEffortLabel, 'High')

  // 5. Device offline & no saved preferences -> honest offline fallback
  const offline = resolveProjectModelDisplay({
    agent: { name: 'Claude Code' },
    catalog: undefined,
    deviceOnline: false,
  })
  assert.equal(offline.source, 'offline')
  assert.equal(offline.summary, '')

  // 6. Online, loaded, empty catalog -> native fallback without inventing model names
  const nativeFallback = resolveProjectModelDisplay({
    agent: { name: 'Custom CLI' },
    catalog: { agentId: 'custom', models: [] },
    loading: false,
    deviceOnline: true,
  })
  assert.equal(nativeFallback.source, 'native_fallback')
  assert.equal(nativeFallback.summary, '')
})

test('Desktop Shell uses Scheme A navigation grouping (3 core top, calendar/docs + separator + sources/settings bottom) and removes top-bar compass', () => {
  const shellSrc = readFileSync(resolve(webRoot, 'src/shell/Shell.tsx'), 'utf8')
  assert.match(shellSrc, /id:\s*'today'[^}]*group:\s*'core'/)
  assert.match(shellSrc, /id:\s*'inbox'[^}]*group:\s*'core'/)
  assert.match(shellSrc, /id:\s*'chat'[^}]*group:\s*'core'/)
  assert.match(shellSrc, /id:\s*'calendar'[^}]*group:\s*'library'/)
  assert.match(shellSrc, /id:\s*'docs'[^}]*group:\s*'library'/)
  assert.match(shellSrc, /id:\s*'sources'[^}]*group:\s*'system'/)
  assert.match(shellSrc, /id:\s*'settings'[^}]*group:\s*'system'/)
  assert.match(shellSrc, /className="side-sep"/)
  assert.doesNotMatch(shellSrc, /strip-guide/, 'permanent top-bar guide compass button is removed')
})
