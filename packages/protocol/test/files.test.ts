/** File read/list wire schemas (inspector panel, owner feedback 2026-11-22). Own work. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FileListParamsSchema, FileListResultSchema, FileReadParamsSchema, FileReadResultSchema, METHODS } from '../src/index.ts'

test('file read/list schemas accept the contract shapes and reject malformed paths', () => {
  assert.equal(FileReadParamsSchema.safeParse({ path: '/repo/a.md' }).success, true)
  assert.equal(FileReadParamsSchema.safeParse({ path: '/repo/a.md', maxBytes: 4096 }).success, true)
  assert.equal(FileReadParamsSchema.safeParse({ path: '' }).success, false)
  assert.equal(FileReadParamsSchema.safeParse({}).success, false)
  assert.equal(FileListParamsSchema.safeParse({ path: '/repo' }).success, true)
  assert.equal(FileListParamsSchema.safeParse({ path: '' }).success, false)
  const read = FileReadResultSchema.safeParse({ path: '/repo/a.md', text: 'x', bytes: 1, truncated: false })
  assert.equal(read.success, true)
  const list = FileListResultSchema.safeParse({ path: '/repo', entries: [{ name: 'a', kind: 'dir' }, { name: 'b', kind: 'file' }], truncated: false })
  assert.equal(list.success, true)
  assert.equal(FileListResultSchema.safeParse({ path: '/repo', entries: [{ name: 'a', kind: 'jar' }], truncated: false }).success, false)
  assert.ok(METHODS['node.file.read'] && METHODS['node.file.list'], 'both methods are registered')
})
