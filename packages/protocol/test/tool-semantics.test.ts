import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { classifyTool, unwrapShell, commandIntent, toolArgs, toolPaths } from '../src/tool-semantics.ts'

describe('shell commands', () => {
  test('unwrap bash -lc and cd prefix', () => {
    assert.equal(unwrapShell(`bash -lc "cd /repo && npm test"`), 'npm test')
    assert.equal(unwrapShell(`/bin/zsh -c 'set -e; pytest -q'`), 'pytest -q')
    assert.equal(unwrapShell('ls -la'), 'ls -la')
  })
  test('intent', () => {
    const cases: Array<[string, string]> = [
      ['npm test', 'test'], ['pnpm run test -- --watch', 'test'], ['node --test test/*.ts', 'test'], ['uv run pytest -x', 'test'],
      ['npm run build', 'build'], ['tsc -p . --noEmit', 'typecheck'], ['npx tsc --noEmit', 'typecheck'], ['npm install', 'install'],
      ['eslint src', 'lint'], ['prettier --write .', 'format'], ['npm run dev', 'dev'], ['git status', 'git'],
      ['rg foo src', 'search'], ['cat a.txt | head', 'read'], ['ls -la', 'list'], ['echo hi', 'run'], ['FOO=1 npm test', 'test'],
    ]
    for (const [cmd, want] of cases) assert.equal(commandIntent(cmd), want, cmd)
  })
  test('classify Bash with wrapper -> human label, command kept', () => {
    const s = classifyTool('Bash', { command: 'cd /repo && npm run build' })
    assert.equal(s.category, 'shell'); assert.equal(s.kind, 'run'); assert.equal(s.label, 'Build'); assert.equal(s.command, 'npm run build'); assert.equal(s.readOnly, false)
  })
  test('git read-only vs mutating', () => {
    assert.equal(classifyTool('Bash', { command: 'git diff HEAD~1' }).readOnly, true)
    assert.equal(classifyTool('Bash', { command: 'git commit -m x' }).readOnly, false)
    assert.equal(classifyTool('Bash', { command: 'git commit -m x' }).label, 'Git commit')
  })
  test('shell without command degrades, never throws', () => {
    const s = classifyTool('Bash', '{"command":'); assert.equal(s.category, 'shell'); assert.equal(s.command, undefined)
  })
})

describe('file and search tools', () => {
  test('claude tools', () => {
    assert.deepEqual(['Read', 'Edit', 'MultiEdit', 'Write', 'Grep', 'Glob', 'LS', 'WebFetch', 'WebSearch'].map((n) => classifyTool(n).category),
      ['read', 'edit', 'edit', 'write', 'search', 'glob', 'list', 'web_fetch', 'web_search'])
  })
  test('target and paths', () => {
    const r = classifyTool('Read', { file_path: '/a/b.ts' }); assert.equal(r.target, '/a/b.ts'); assert.deepEqual(r.paths, ['/a/b.ts']); assert.equal(r.readOnly, true)
    const g = classifyTool('Grep', { pattern: 'foo', path: 'src' }); assert.equal(g.target, 'foo'); assert.deepEqual(g.paths, ['src'])
    const m = classifyTool('MultiEdit', { file_path: '/x.ts', edits: [{ old_string: 'a', new_string: 'b' }] }); assert.deepEqual(m.paths, ['/x.ts'])
  })
  test('codex fileChange and locations', () => {
    const s = classifyTool('fileChange', undefined, {}, [{ path: '/p.ts' }, { path: '/q.ts' }])
    assert.equal(s.category, 'edit'); assert.deepEqual(s.paths, ['/p.ts', '/q.ts'])
  })
  test('toolPaths handles paths/edits arrays', () => {
    assert.deepEqual(toolPaths({ paths: ['/a', { path: '/b' }], edits: [{ file: '/c' }] }), ['/a', '/b', '/c'])
  })
})

describe('mcp, subagent, todo, question', () => {
  test('claude mcp name', () => {
    const s = classifyTool('mcp__github__create_issue', { title: 't' }); assert.equal(s.category, 'mcp'); assert.deepEqual(s.mcp, { server: 'github', tool: 'create_issue' }); assert.equal(s.label, 'MCP: github'); assert.equal(s.readOnly, false)
  })
  test('server reported separately', () => {
    const s = classifyTool('search_docs', {}, { server: 'docs' }); assert.equal(s.category, 'mcp'); assert.equal(s.mcp?.server, 'docs')
  })
  test('subagent / todo / question', () => {
    assert.equal(classifyTool('Task', { description: 'review the diff' }).target, 'review the diff')
    assert.equal(classifyTool('collab.wait').category, 'subagent')
    assert.equal(classifyTool('TodoWrite').category, 'todo')
    assert.equal(classifyTool('AskUserQuestion').category, 'question')
  })
})

describe('fallbacks', () => {
  test('unknown name uses hint, else other', () => {
    assert.equal(classifyTool('weird_tool').category, 'other')
    assert.equal(classifyTool('weird_tool', {}, { hintKind: 'run' }).category, 'shell')
    assert.equal(classifyTool('weird_tool', {}, { hintKind: 'edit' }).kind, 'edit')
  })
  test('named tool beats a misleading hint', () => {
    assert.equal(classifyTool('Read', {}, { hintKind: 'run' }).category, 'read')
  })
  test('toolArgs', () => {
    assert.deepEqual(toolArgs('{"a":1}'), { a: 1 }); assert.equal(toolArgs('{"a":'), undefined); assert.equal(toolArgs([1]), undefined); assert.equal(toolArgs(null), undefined)
  })
})

import { deriveDiffs, deriveTodos, countGroupActions } from '../src/tool-semantics.ts'
describe('derived detail', () => {
  test('Edit -> one diff, MultiEdit -> many, Write -> whole-file add', () => {
    assert.deepEqual(deriveDiffs('Edit', { file_path: '/a.ts', old_string: 'x', new_string: 'y' }), [{ path: '/a.ts', oldText: 'x', newText: 'y' }])
    assert.equal(deriveDiffs('MultiEdit', { file_path: '/a.ts', edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: 'd' }] }).length, 2)
    assert.deepEqual(deriveDiffs('Write', { file_path: '/n.ts', content: 'hi' }), [{ path: '/n.ts', oldText: null, newText: 'hi' }])
    assert.deepEqual(deriveDiffs('Read', { file_path: '/a.ts' }), [])
    assert.deepEqual(deriveDiffs('Edit', '{"file_path":'), [])
  })
  test('TodoWrite / plan entries', () => {
    const t = deriveTodos('TodoWrite', { todos: [{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' }, { content: 'c', status: 'pending' }] })
    assert.deepEqual(t.map((x) => x.status), ['done', 'running', 'pending'])
    assert.deepEqual(deriveTodos('update_plan', { plan: [{ step: 's', status: 'completed' }] }), [{ text: 's', status: 'done' }])
    assert.deepEqual(deriveTodos('Bash', { command: 'ls' }), [])
  })
  test('group counts by action with distinct files', () => {
    const r = countGroupActions([classifyTool('Read', { file_path: '/a' }), classifyTool('Read', { file_path: '/b' }), classifyTool('Read', { file_path: '/a' }), classifyTool('Bash', { command: 'npm test' }), classifyTool('Bash', { command: 'cat x.txt' })])
    assert.deepEqual(r, [{ action: 'read', count: 4, files: 2 }, { action: 'command', count: 1, files: 0 }])
  })
})

import { subagentCallOf, parseAgentStates, countSubagentStatuses } from '../src/tool-semantics.ts'
describe('sub-agent calls', () => {
  test('actions and receivers', () => {
    assert.equal(subagentCallOf('collab.wait', { tool: 'wait', receivers: ['t1', 't2'] })?.action, 'wait')
    assert.deepEqual(subagentCallOf('collab.wait', { receivers: ['t1', 't2'] })?.receivers, ['t1', 't2'])
    assert.equal(subagentCallOf('collab.spawnAgent', { prompt: 'check x' })?.prompt, 'check x')
    assert.equal(subagentCallOf('subagent.spawn')?.action, 'spawn')
    assert.equal(subagentCallOf('Task', { description: 'review' })?.action, 'spawn')
    assert.equal(subagentCallOf('Bash', { command: 'ls' }), undefined)
  })
  test('agent states and counts', () => {
    const s = parseAgentStates(JSON.stringify({ a: { status: 'completed', completed: 'all good' }, b: { status: 'running' }, c: { status: 'errored' } }))
    assert.deepEqual(s.map((x) => [x.id, x.status]), [['a', 'done'], ['b', 'running'], ['c', 'failed']])
    assert.equal(s[0]!.message, 'all good')
    assert.deepEqual(parseAgentStates('{}'), []); assert.deepEqual(parseAgentStates('nope'), [])
    assert.deepEqual(countSubagentStatuses(['running', 'done', 'done']), { running: 1, done: 2, failed: 0, stopped: 0 })
  })
})
