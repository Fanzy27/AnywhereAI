// The built package resolves by name (workspace symlink -> dist) and the subpath exports work. `npm test` builds first.
import test from 'node:test'
import assert from 'node:assert/strict'
import * as root from '@anywhereai/docs'
import { parseTodos } from '@anywhereai/docs/mdTodos'
import { requiredGuides } from '@anywhereai/docs/guides'
import { GUIDES } from '@anywhereai/docs/guideSeeds'
import { validate } from '@anywhereai/docs/validate'

test('root and subpath exports agree', () => {
  assert.equal(root.parseTodos, parseTodos)
  assert.equal(root.requiredGuides, requiredGuides)
  assert.equal(root.validate, validate)
  assert.deepEqual(requiredGuides('system/home'), ['AGENTS.md', 'system/AGENTS.md'])
  assert.ok(Object.keys(GUIDES.zh).length > 0 && Object.keys(GUIDES.en).length > 0)
})
