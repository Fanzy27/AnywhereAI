import test from 'node:test'
import assert from 'node:assert/strict'
import type { TodoItem } from '../src/data/types.ts'
import {
  DEFAULT_ALL_TODOS_FILTER,
  collectTodoProjects,
  filterAllTodos,
  hasTodoProject,
} from '../src/pages/docs/allTodosModel.ts'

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
