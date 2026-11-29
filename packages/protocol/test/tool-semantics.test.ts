import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  canonicalizeToolStart,
  classifyTool,
  deriveDiffs,
  parsePatchToDiffs,
} from '../src/tool-semantics.ts'

describe('unified canonical tool semantics (DSH + Claude + Codex + ACP + MCP)', () => {
  it('classifies DSH native tools cleanly into canonical kinds and titles', () => {
    const read = canonicalizeToolStart('fs_read', { path: '/repo/src/app.ts', offset: 1, limit: 40 })
    assert.equal(read.toolKind, 'read')
    assert.equal(read.semantic.category, 'read')
    assert.equal(read.title, '/repo/src/app.ts')
    assert.deepEqual(read.locations, [{ path: '/repo/src/app.ts' }])

    const patch = canonicalizeToolStart('fs_patch', { path: '/repo/src/app.ts', old_string: 'a', new_string: 'b' })
    assert.equal(patch.toolKind, 'edit')
    assert.equal(patch.semantic.category, 'edit')
    assert.equal(patch.title, '/repo/src/app.ts')

    const bash = canonicalizeToolStart('bash_local', { command: 'npm test -- --grep smoke' })
    assert.equal(bash.toolKind, 'run')
    assert.equal(bash.semantic.category, 'shell')
    assert.equal(bash.title, 'npm test -- --grep smoke')

    const vault = canonicalizeToolStart('vault_write', { path: 'notes/plan.md', content: '# Plan' })
    assert.equal(vault.toolKind, 'edit')
    assert.equal(vault.semantic.category, 'write')
    assert.equal(vault.title, 'notes/plan.md')

    const sub = canonicalizeToolStart('subagent_spawn', { description: 'Audit mobile CSS' })
    assert.equal(sub.toolKind, 'other')
    assert.equal(sub.semantic.category, 'subagent')
    assert.equal(sub.title, 'Audit mobile CSS')
  })

  it('classifies Claude, Codex, ACP, and MCP tools consistently', () => {
    assert.equal(classifyTool('replace_file_content', { target_path: 'a.ts' }).kind, 'edit')
    assert.equal(classifyTool('execute_command', { command: 'git status' }).kind, 'run')
    assert.equal(classifyTool('codebase_search', { query: 'sessionStore' }).kind, 'search')
    assert.equal(classifyTool('TaskCreate', { todos: [] }).category, 'todo')

    const mcp = canonicalizeToolStart('mcp__anywhere__doc_write', { path: 'inbox/today.md' })
    assert.equal(mcp.server, 'anywhere')
    assert.equal(mcp.toolName, 'doc_write')
    assert.equal(mcp.semantic.category, 'mcp')
  })

  it('parses Codex Begin Patch and standard unified diffs into DiffFile[]', () => {
    const codexPatch = [
      '*** Begin Patch',
      '*** Update File: src/store.ts',
      '@@ -1,2 +1,2 @@',
      '-const x = 1',
      '+const x = 2',
      ' export { x }',
      '*** Add File: src/new.ts',
      '+export const ok = true',
      '*** End Patch',
    ].join('\n')
    const parsed = parsePatchToDiffs(codexPatch)
    assert.equal(parsed.length, 2)
    const [d0, d1] = parsed
    assert.ok(d0 && d1)
    assert.equal(d0.path, 'src/store.ts')
    assert.equal(d0.oldText, 'const x = 1\nexport { x }')
    assert.equal(d0.newText, 'const x = 2\nexport { x }')
    assert.equal(d1.path, 'src/new.ts')
    assert.equal(d1.oldText, null)
    assert.equal(d1.newText, 'export const ok = true')

    const viaDerive = deriveDiffs('apply_patch', { patch: codexPatch })
    assert.equal(viaDerive.length, 2)

    const unified = [
      'diff --git a/web/app.tsx b/web/app.tsx',
      '--- a/web/app.tsx',
      '+++ b/web/app.tsx',
      '@@ -10,2 +10,2 @@',
      '-oldLine()',
      '+newLine()',
      ' keep()',
    ].join('\n')
    const uDiffs = deriveDiffs('fileChange', { changes: [{ path: 'web/app.tsx', kind: 'update', diff: unified }] })
    assert.equal(uDiffs.length, 1)
    const [u0] = uDiffs
    assert.ok(u0)
    assert.equal(u0.path, 'web/app.tsx')
    assert.equal(u0.oldText, 'oldLine()\nkeep()')
    assert.equal(u0.newText, 'newLine()\nkeep()')
  })
})
