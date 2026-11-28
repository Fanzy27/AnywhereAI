import test from 'node:test'
import assert from 'node:assert/strict'
import {
  MAX_PROJECT_NESTING,
  buildProjectTree,
  countSubtreeProjects,
  isClosedProjectStatus,
  isPausedProjectStatus,
  isTopLevelProject,
  latestSubtreeUpdatedAt,
  nearestProjectOf,
  projectAncestorsOf,
  shapeTree,
} from '../src/docTree.ts'
import { withBodyNodes, withFolderNodes } from '../src/allFiles.ts'
import { buildIndex } from '../src/mdIndex.ts'
import { docRoleOf } from '../src/docSchemas.ts'

test('project hierarchy: only true top-level projects are roots; sub-projects and child logs nest cleanly', () => {
  const items = [
    { path: 'projects/alpha', type: 'project', updatedAt: '2026-11-20T10:00:00' },
    { path: 'projects/alpha/log', type: 'project-log', updatedAt: '2026-11-28T10:00:00' },
    { path: 'projects/alpha/decisions', type: 'project-decisions', updatedAt: '2026-11-21T10:00:00' },
    { path: 'projects/alpha/sub-exp', type: 'project', updatedAt: '2026-11-25T10:00:00' },
    { path: 'projects/alpha/sub-exp/log', type: 'project-log', updatedAt: '2026-11-27T10:00:00' },
    { path: 'projects/alpha/sub-exp/ablation', type: 'project', updatedAt: '2026-11-26T10:00:00' },
    { path: 'projects/beta', type: 'project', updatedAt: '2026-11-19T10:00:00' },
    { path: 'knowledge/papers/paper-alpha', type: 'paper', updatedAt: '2026-11-28T12:00:00' },
  ]
  const typeByPath = new Map(items.map((x) => [x.path, x.type]))

  assert.equal(MAX_PROJECT_NESTING, 3)
  assert.equal(isTopLevelProject('projects/alpha', typeByPath), true)
  assert.equal(isTopLevelProject('projects/beta', typeByPath), true)
  assert.equal(isTopLevelProject('projects/alpha/log', typeByPath), false)
  assert.equal(isTopLevelProject('projects/alpha/sub-exp', typeByPath), false)
  assert.equal(isTopLevelProject('projects/alpha/sub-exp/ablation', typeByPath), false)

  assert.deepEqual(projectAncestorsOf('projects/alpha/sub-exp/log', typeByPath), ['projects/alpha/sub-exp', 'projects/alpha'])
  assert.equal(nearestProjectOf('projects/alpha/sub-exp/log', typeByPath), 'projects/alpha/sub-exp')
  assert.equal(nearestProjectOf('knowledge/papers/paper-alpha', typeByPath), undefined)

  const tree = buildProjectTree(items)
  assert.deepEqual(tree.map((n) => n.doc.path), ['projects/alpha', 'projects/beta'])
  const alpha = tree[0]
  assert.equal(alpha.subprojects.length, 1)
  assert.equal(alpha.subprojects[0].doc.path, 'projects/alpha/sub-exp')
  assert.equal(alpha.subprojects[0].subprojects[0].doc.path, 'projects/alpha/sub-exp/ablation')
  assert.equal(countSubtreeProjects(alpha), 2)
  assert.deepEqual(alpha.subdocs.map((d) => d.path).sort(), ['projects/alpha/decisions', 'projects/alpha/log'])
  assert.equal(latestSubtreeUpdatedAt(alpha, (x) => x.updatedAt), '2026-11-28T10:00:00')
})

test('project status classifiers recognize active, paused, and closed statuses in zh/en', () => {
  assert.equal(isClosedProjectStatus('done'), true)
  assert.equal(isClosedProjectStatus('archived'), true)
  assert.equal(isClosedProjectStatus('已完成'), true)
  assert.equal(isClosedProjectStatus('已归档'), true)
  assert.equal(isClosedProjectStatus('进行中'), false)

  assert.equal(isPausedProjectStatus('paused'), true)
  assert.equal(isPausedProjectStatus('暂停'), true)
  assert.equal(isPausedProjectStatus('active'), false)
})

test('mdIndex derives projectPath and projectAncestors for nested sub-project todos', () => {
  const docs = [
    { path: 'projects/rl', title: 'RL 研究', type: 'project' },
    { path: 'projects/rl/variance', title: '降方差子项目', type: 'project' },
    { path: 'projects/rl/variance/log', title: '实验日志', type: 'project-log' },
  ]
  const bodies = {
    'projects/rl': '---\ntype: project\ncreated: 2026-11-20\n---\n# RL 研究\n\n## 待办\n- [ ] 顶层任务\n',
    'projects/rl/variance': '---\ntype: project\ncreated: 2026-11-21\n---\n# 降方差子项目\n\n## 待办\n- [ ] 子项目任务\n',
    'projects/rl/variance/log': '---\ntype: project-log\ncreated: 2026-11-22\n---\n# 实验日志\n\n## 日志\n- [ ] 日志里的跟进任务\n',
  }
  const idx = buildIndex(docs, (p) => bodies[p])
  const tTop = idx.todos.find((t) => t.text === '顶层任务')
  const tSub = idx.todos.find((t) => t.text === '子项目任务')
  const tLog = idx.todos.find((t) => t.text === '日志里的跟进任务')

  assert.equal(tTop?.projectPath, 'projects/rl')
  assert.equal(tTop?.projectAncestors, undefined)

  assert.equal(tSub?.projectPath, 'projects/rl/variance')
  assert.deepEqual(tSub?.projectAncestors, ['projects/rl'])

  assert.equal(tLog?.projectPath, 'projects/rl/variance')
  assert.deepEqual(tLog?.projectAncestors, ['projects/rl'])
  assert.equal(tLog?.project, '降方差子项目')
})

test('withFolderNodes preserves empty folders and shapeTree coalesces folder + owner doc cleanly', () => {
  const bodies = {
    'projects/a': '---\ntype: project\ncreated: 2026-11-20\n---\n# Project A\n',
    'projects/a/log': '---\ntype: project-log\ncreated: 2026-11-20\n---\n# Log\n',
  }
  const withDocs = withBodyNodes([], Object.keys(bodies), (p) => bodies[p], 'en')
  const withFolders = withFolderNodes(withDocs, ['knowledge/papers', 'projects/a/assets', 'sandbox'])
  const shaped = shapeTree(withFolders, 'en')

  const projDir = shaped.find((n) => n.path === 'projects')
  assert.ok(projDir)
  // projects/a must remain a single project owner node holding both log and assets folder
  const aNodes = (projDir.children ?? []).filter((n) => n.path === 'projects/a')
  assert.equal(aNodes.length, 1)
  assert.equal(aNodes[0].type, 'project')
  const aKidPaths = (aNodes[0].children ?? []).map((c) => c.path).sort()
  assert.deepEqual(aKidPaths, ['projects/a/assets', 'projects/a/log'])

  const know = shaped.find((n) => n.path === 'knowledge')
  assert.ok(know && know.type === 'folder')
  assert.ok(know.children?.some((c) => c.path === 'knowledge/papers' && c.type === 'folder'))
  assert.ok(shaped.some((n) => n.path === 'sandbox' && n.type === 'folder'))
})

test('docRoleOf classifies document types into entity, subdoc, temporal, and meta', () => {
  assert.equal(docRoleOf('project'), 'entity')
  assert.equal(docRoleOf('paper'), 'entity')
  assert.equal(docRoleOf('project-log'), 'subdoc')
  assert.equal(docRoleOf('project-decisions'), 'subdoc')
  assert.equal(docRoleOf('daily'), 'temporal')
  assert.equal(docRoleOf('memory'), 'meta')
  assert.equal(docRoleOf('guide'), 'meta')
})
