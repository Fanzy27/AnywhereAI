import test from 'node:test'
import assert from 'node:assert/strict'
import {
  projectConfigDocPath,
  renderProjectConfigDoc,
  parseProjectConfigDoc,
  validateProjectConfigDoc,
  validate,
  docRoleOf,
} from '../src/index.ts'

test('projectConfigDocPath derives clean vault-relative config paths with or without docPath', () => {
  assert.equal(projectConfigDocPath('projects/anywhere-ai', 'anywhere-ai'), 'projects/anywhere-ai/config')
  assert.equal(projectConfigDocPath('projects/anywhere-ai/index', 'anywhere-ai'), 'projects/anywhere-ai/config')
  assert.equal(projectConfigDocPath('projects/anywhere-ai/index.md', 'anywhere-ai'), 'projects/anywhere-ai/config')
  assert.equal(projectConfigDocPath('projects/anywhere-ai.md', 'anywhere-ai'), 'projects/anywhere-ai/config')
  assert.equal(projectConfigDocPath('projects/anywhere-ai/config', 'anywhere-ai'), 'projects/anywhere-ai/config')
  assert.equal(projectConfigDocPath(null, 'anywhere-ai'), 'projects/anywhere-ai/config')
  assert.equal(projectConfigDocPath('projects/parent/sub', 'nested-sub'), 'projects/parent/sub/config')
  assert.equal(projectConfigDocPath('projects/parent/sub/index', 'nested-sub'), 'projects/parent/sub/config')
  assert.equal(docRoleOf('project-config'), 'subdoc')
})

test('renderProjectConfigDoc & parseProjectConfigDoc round-trip all config fields and preserve extra sections', () => {
  const existing = [
    '---',
    'type: project-config',
    'created: 2026-10-01',
    '---',
    '# Old Title',
    '',
    '## 路由指引',
    '旧指引',
    '',
    '## 自定义备注',
    '- 保留用户手写的额外章节内容',
    '',
  ].join('\n')

  const rendered = renderProjectConfigDoc({
    projectId: 'prj_demo_1',
    name: 'AnywhereAI',
    slug: 'anywhere-ai',
    description: 'Platform monorepo',
    status: 'active',
    deviceId: 'dev_local',
    rootPath: '/work/anywhere',
    defaultAgentId: 'acp-antigravity',
    defaultModel: 'gemini-3-pro',
    defaultEffort: 'high',
    defaultPermission: 'full',
    defaultModeId: 'turbo',
    autonomyMode: 'auto_low_risk',
    routingHint: '默认必须派给 Antigravity；仅当明确需要 Codex 时再切换。',
    updatedAt: '2026-11-30',
  }, existing)

  assert.ok(rendered.includes('created: 2026-10-01'), 'preserves original created date')
  assert.ok(rendered.includes('## 自定义备注'), 'preserves extra custom sections')
  assert.ok(rendered.includes('- 保留用户手写的额外章节内容'))

  const parsed = parseProjectConfigDoc(rendered)
  assert.ok(parsed)
  assert.equal(parsed.projectId, 'prj_demo_1')
  assert.equal(parsed.name, 'AnywhereAI')
  assert.equal(parsed.description, 'Platform monorepo')
  assert.equal(parsed.status, 'active')
  assert.equal(parsed.deviceId, 'dev_local')
  assert.equal(parsed.rootPath, '/work/anywhere')
  assert.equal(parsed.defaultAgentId, 'acp-antigravity')
  assert.equal(parsed.defaultModel, 'gemini-3-pro')
  assert.equal(parsed.defaultEffort, 'high')
  assert.equal(parsed.defaultPermission, 'full')
  assert.equal(parsed.defaultModeId, 'turbo')
  assert.equal(parsed.autonomyMode, 'auto_low_risk')
  assert.equal(parsed.routingHint, '默认必须派给 Antigravity；仅当明确需要 Codex 时再切换。')

  assert.deepEqual(validateProjectConfigDoc(rendered), [])
  const issues = validate(rendered, { path: 'projects/anywhere-ai/config' })
  assert.equal(issues.length, 0, JSON.stringify(issues))
})

test('validateProjectConfigDoc rejects invalid enum values via E_PROJ_CFG_VALUE', () => {
  const bad = [
    '---',
    'type: project-config',
    'created: 2026-11-30',
    'autonomy_mode: rogue_mode',
    'default_permission: god_mode',
    'status: exploded',
    '---',
    '# Broken',
    '',
    '## 路由指引',
    '',
  ].join('\n')

  const issues = validateProjectConfigDoc(bad)
  assert.equal(issues.length, 3)
  assert.ok(issues.every((i) => i.code === 'E_PROJ_CFG_VALUE'))

  const v = validate(bad, { path: 'projects/broken/config' })
  assert.ok(v.some((i) => i.code === 'E_PROJ_CFG_VALUE'))
})

test('project-config supports 3-tier code_write_policy with project_code default and strict validation', () => {
  const defaultRendered = renderProjectConfigDoc({
    projectId: 'prj_pol_1',
    name: 'PolicyDemo',
    slug: 'policy-demo',
    description: null,
    status: 'active',
    deviceId: 'dev_1',
    rootPath: '/repo/policy',
    defaultAgentId: null,
    defaultModel: null,
    defaultEffort: null,
    defaultPermission: 'full',
    defaultModeId: null,
    autonomyMode: 'auto_low_risk',
    routingHint: null,
    docPath: 'projects/policy-demo',
    updatedAt: '2026-12-10',
  })
  assert.ok(defaultRendered.includes('code_write_policy: project_code'))
  assert.equal(parseProjectConfigDoc(defaultRendered)?.codeWritePolicy, 'project_code')
  assert.deepEqual(validateProjectConfigDoc(defaultRendered), [])

  for (const policy of ['vault_only', 'repo_markdown', 'project_code']) {
    const rendered = renderProjectConfigDoc({
      projectId: 'prj_pol_2',
      name: 'PolicyDemo',
      slug: 'policy-demo',
      description: null,
      status: 'active',
      deviceId: 'dev_1',
      rootPath: '/repo/policy',
      defaultAgentId: null,
      defaultModel: null,
      defaultEffort: null,
      defaultPermission: 'full',
      defaultModeId: null,
      autonomyMode: 'auto_low_risk',
      codeWritePolicy: policy,
      routingHint: null,
      docPath: 'projects/policy-demo',
      updatedAt: '2026-12-10',
    })
    assert.equal(parseProjectConfigDoc(rendered)?.codeWritePolicy, policy)
    assert.deepEqual(validateProjectConfigDoc(rendered), [])
  }

  const invalid = [
    '---',
    'type: project-config',
    'created: 2026-12-10',
    'code_write_policy: yolo_write_everything',
    '---',
    '# Invalid Policy',
  ].join('\n')
  const errs = validateProjectConfigDoc(invalid)
  assert.equal(errs.length, 1)
  assert.equal(errs[0].code, 'E_PROJ_CFG_VALUE')
  assert.equal(errs[0].params.key, 'code_write_policy')
})
