// Structured error contract (dev-standards §2): every validator issue is { code, line, params, expected, fix }.
import test from 'node:test'
import assert from 'node:assert/strict'
import { validateWorkbench } from '../src/workbenchDoc.ts'
import { validateNav } from '../src/navDoc.ts'
import { validateTodos } from '../src/mdTodos.ts'
import { validateEvents } from '../src/mdEvents.ts'
import { guideIssue } from '../src/guides.ts'
import { validate } from '../src/validate.ts'

const strictShape = (i: unknown, what: string): void => {
  assert.ok(i && typeof i === 'object', what)
  const o = i as Record<string, unknown>
  assert.deepEqual(Object.keys(o).sort(), ['code', 'expected', 'fix', 'line', 'params'], what)
  assert.match(String(o.code), /^E_[A-Z0-9_]+$/, what)
  assert.ok(Number.isInteger(o.line) && (o.line as number) >= 1, `${what}: line`)
  assert.equal(typeof o.params, 'object', `${what}: params`)
  for (const v of Object.values(o.params as object)) assert.ok(typeof v === 'string' || typeof v === 'number', `${what}: param value`)
  assert.ok(typeof o.expected === 'string' && o.expected.length > 0, `${what}: expected`)
  assert.ok(typeof o.fix === 'string' && o.fix.length > 0, `${what}: fix`)
}

test('workbench validator issues have the {code,line,params,expected,fix} shape', () => {
  const bad = '---\ntype: workbench\ncreated: 2026-11-20\n---\n# H\n\n## main\n\n### C\n\n```widget\ninboxx\n```\n'
  const issues = validateWorkbench(bad)
  assert.ok(issues.length > 0)
  issues.forEach((i, n) => strictShape(i, `wb[${n}] ${i.code}`))
})

test('nav validator issues have the shape', () => {
  const issues = validateNav('---\ntype: nav\ncreated: 2026-11-20\n---\n# T\n\n## core\n- inbox\n\n## mounted\n- books {icon: nope}\n- books\nnot an item\n')
  assert.ok(issues.length > 0)
  issues.forEach((i, n) => strictShape(i, `nav[${n}] ${i.code}`))
})

test('todo and event validator issues have the shape', () => {
  const todos = validateTodos('- [ ] a @prio(urgent) <!-- todo:t1 state=bogus -->\n- [ ] b <!-- todo:t1 -->\n')
  assert.ok(todos.length > 0)
  todos.forEach((i, n) => strictShape(i, `todo[${n}] ${i.code}`))
  const events = validateEvents('- 2026-11-20 25:00-26:00 x <!-- event:e1 status=bogus -->\n- 2026-11-20 10:00-09:00 y <!-- event:e1 -->\n', true)
  assert.ok(events.length > 0)
  events.forEach((i, n) => strictShape(i, `event[${n}] ${i.code}`))
})

test('E_GUIDE_UNREAD carries the shape and names the unread guides', () => {
  const get = (p: string) => (p === 'AGENTS.md' || p === 'system/AGENTS.md' ? 'guide' : undefined)
  const gi = guideIssue('system/home', 'agent', [], get)
  assert.ok(gi)
  strictShape(gi, 'guide')
  assert.equal(gi.code, 'E_GUIDE_UNREAD')
  assert.equal(gi.params.doc, 'system/home')
  assert.equal(guideIssue('system/home', 'human', [], get), null)
})

test('composite validate(): every issue has code/line/params; sub-validator issues are fully shaped', () => {
  const out = validate('# no frontmatter\n- [ ] a @prio(urgent) <!-- todo:t1 -->\n')
  assert.ok(out.length > 0)
  for (const i of out) {
    assert.match(i.code, /^E_[A-Z0-9_]+$/)
    assert.ok(Number.isInteger(i.line) && i.line >= 1)
    assert.equal(typeof i.params, 'object')
    if (i.code.startsWith('E_TODO') || i.code.startsWith('E_EVENT') || i.code.startsWith('E_WB') || i.code.startsWith('E_NAV')) strictShape(i, i.code)
  }
})
