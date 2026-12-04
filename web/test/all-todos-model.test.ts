import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { TodoItem } from '../src/data/types.ts'
import {
  DEFAULT_ALL_TODOS_FILTER,
  collectTodoProjects,
  filterAllTodos,
  hasTodoProject,
} from '../src/pages/docs/allTodosModel.ts'

const here = dirname(fileURLToPath(import.meta.url))
const srcDir = resolve(here, '../src')

const TODAY = '2026-11-30'

const SAMPLE: TodoItem[] = [
  {
    id: 'td_loose',
    text: '预约体检',
    due: '2026-11-30',
    priority: 'medium',
    done: false,
    by: 'human',
    doc: { path: 'inbox/tasks', line: 6 },
  },
  {
    id: 'td_proj_a',
    text: '跑小规模对比实验',
    due: '2026-11-28',
    priority: 'high',
    project: '论文项目A',
    projectPath: 'projects/paper-a',
    done: false,
    by: 'human',
    doc: { path: 'projects/paper-a', line: 15 },
  },
  {
    id: 'td_proj_sub',
    text: '补全消融表格',
    due: '2026-12-03',
    priority: 'low',
    project: '消融子课题',
    projectPath: 'projects/paper-a/ablation',
    projectAncestors: ['projects/paper-a'],
    done: false,
    by: 'agent',
    doc: { path: 'projects/paper-a/ablation', line: 10 },
  },
  {
    id: 'td_proj_done',
    text: '整理评测脚本',
    project: '评测基础设施',
    projectPath: 'projects/eval',
    done: true,
    by: 'human',
    doc: { path: 'projects/eval', line: 12 },
  },
]

test('hasTodoProject identifies both projectPath and project tag', () => {
  assert.equal(hasTodoProject(SAMPLE[0]), false)
  assert.equal(hasTodoProject(SAMPLE[1]), true)
  assert.equal(hasTodoProject(SAMPLE[2]), true)
})

test('collectTodoProjects aggregates open and total counts per project', () => {
  const projects = collectTodoProjects(SAMPLE)
  assert.equal(projects.length, 3)
  const paperA = projects.find((p) => p.key === 'projects/paper-a')
  assert.ok(paperA)
  assert.equal(paperA.openCount, 1)
  assert.equal(paperA.totalCount, 1)
  const evalProj = projects.find((p) => p.key === 'projects/eval')
  assert.ok(evalProj)
  assert.equal(evalProj.openCount, 0)
  assert.equal(evalProj.totalCount, 1)
})

test('filterAllTodos default includes both loose and project open todos sorted by due date', () => {
  const res = filterAllTodos(SAMPLE, DEFAULT_ALL_TODOS_FILTER, TODAY)
  assert.deepEqual(res.map((x) => x.id), ['td_proj_a', 'td_loose', 'td_proj_sub'])
})

test('filterAllTodos filters by project scope (onlyProjects, noProject, specific project & ancestors)', () => {
  const onlyProjects = filterAllTodos(SAMPLE, { ...DEFAULT_ALL_TODOS_FILTER, project: 'has_project' }, TODAY)
  assert.deepEqual(onlyProjects.map((x) => x.id), ['td_proj_a', 'td_proj_sub'])

  const noProject = filterAllTodos(SAMPLE, { ...DEFAULT_ALL_TODOS_FILTER, project: 'no_project' }, TODAY)
  assert.deepEqual(noProject.map((x) => x.id), ['td_loose'])

  const paperTree = filterAllTodos(SAMPLE, { ...DEFAULT_ALL_TODOS_FILTER, project: 'projects/paper-a' }, TODAY)
  assert.deepEqual(paperTree.map((x) => x.id), ['td_proj_a', 'td_proj_sub'])
})

test('filterAllTodos filters by status, due window, and search query', () => {
  const doneOnly = filterAllTodos(SAMPLE, { ...DEFAULT_ALL_TODOS_FILTER, status: 'done' }, TODAY)
  assert.deepEqual(doneOnly.map((x) => x.id), ['td_proj_done'])

  const overdue = filterAllTodos(SAMPLE, { ...DEFAULT_ALL_TODOS_FILTER, due: 'overdue' }, TODAY)
  assert.deepEqual(overdue.map((x) => x.id), ['td_proj_a'])

  const today = filterAllTodos(SAMPLE, { ...DEFAULT_ALL_TODOS_FILTER, due: 'today' }, TODAY)
  assert.deepEqual(today.map((x) => x.id), ['td_loose'])

  const week = filterAllTodos(SAMPLE, { ...DEFAULT_ALL_TODOS_FILTER, due: 'week' }, TODAY)
  assert.deepEqual(week.map((x) => x.id), ['td_loose', 'td_proj_sub'])

  const searched = filterAllTodos(SAMPLE, { ...DEFAULT_ALL_TODOS_FILTER, status: 'all', query: '消融' }, TODAY)
  assert.deepEqual(searched.map((x) => x.id), ['td_proj_sub'])
})

test('inbox/tasks docView renders AllTodosPanel before LiveDoc (outside sourceMode) so all open todos appear first', () => {
  const docsIdx = readFileSync(resolve(srcDir, 'pages/docs/index.tsx'), 'utf8')
  const start = docsIdx.indexOf('const docView = (f: Flat) =>')
  const end = docsIdx.indexOf('const curIsHtml =', start)
  assert.ok(start >= 0 && end > start, 'docView block found')
  const body = docsIdx.slice(start, end)
  const panelAt = body.indexOf('<AllTodosPanel')
  const liveAt = body.indexOf('<LiveDoc')
  assert.ok(panelAt > 0, 'AllTodosPanel rendered in docView')
  assert.ok(liveAt > 0, 'LiveDoc rendered in docView')
  assert.ok(panelAt < liveAt, 'AllTodosPanel must appear before LiveDoc on inbox/tasks')
  assert.match(body, /f\.node\.path === 'inbox\/tasks' && !sourceMode/, 'AllTodosPanel hides in raw sourceMode')
})

test('todo rows use two-part responsive layout and mobile CSS prevents narrow vertical text squishing', () => {
  const allTodosTsx = readFileSync(resolve(srcDir, 'pages/docs/AllTodos.tsx'), 'utf8')
  const markdownTsx = readFileSync(resolve(srcDir, 'pages/docs/markdown.tsx'), 'utf8')
  const docsCss = readFileSync(resolve(srcDir, 'pages/docs/docs.css'), 'utf8')
  const launchCss = readFileSync(resolve(srcDir, 'features/todo-launch/todo-launch.css'), 'utf8')

  for (const [name, src] of [['AllTodos.tsx', allTodosTsx], ['markdown.tsx', markdownTsx]]) {
    assert.ok(src.includes('className="docs-todo-row"'), `${name} renders .docs-todo-row`)
    assert.ok(src.includes('className="docs-todo-body"'), `${name} renders .docs-todo-body`)
    assert.ok(src.includes('docs-todo-title'), `${name} renders .docs-todo-title`)
    assert.ok(src.includes('className="docs-todo-meta"'), `${name} renders .docs-todo-meta`)
    assert.ok(src.includes('className="docs-todo-acts"'), `${name} renders .docs-todo-acts`)
  }
  assert.ok(markdownTsx.includes('className="docs-li-acts"'), 'markdown task list wraps row actions for mobile wrap')

  assert.match(docsCss, /\.docs-due\s*\{[^}]*white-space:\s*nowrap/, '.docs-due must not wrap mid-date')
  assert.match(docsCss, /\.docs-todo-title\s*\{[^}]*overflow-wrap:\s*anywhere/, '.docs-todo-title must wrap long emails/URLs')
  assert.match(docsCss, /\.docs-todo-body\s*\{[^}]*flex-direction:\s*column/, 'phone layout stacks title above metadata row')
  assert.match(docsCss, /\.docs-wl\.docs-todo-link\s*\{[^}]*min-width:\s*0/, 'inline detail link must not inherit 44px centered block padding on phone')
  assert.match(launchCss, /\.tl-start\s*\{[^}]*white-space:\s*nowrap/, '.tl-start button text must never wrap')
})
