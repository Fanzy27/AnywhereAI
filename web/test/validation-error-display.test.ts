/**
 * Regression tests ensuring E_VALIDATION errors from workspace, cwd, proxy/WAF, and session open/send flows
 * always render clear, actionable Chinese & English messages instead of bare "中枢拒绝了这个请求".
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { errText } from '../src/features/live/errors.ts'
import zhLive from '../src/i18n/zh/live.ts'
import enLive from '../src/i18n/en/live.ts'

const webRoot = fileURLToPath(new URL('..', import.meta.url))

test('errText maps all workspace/cwd/proxy E_VALIDATION reasons and legacy raw messages in zh & en', () => {

  const makeT = (dict: Record<string, string>) => (k: string, vars?: Record<string, string | number>) => {
    let v = dict[k] ?? k
    if (vars) for (const [vk, vv] of Object.entries(vars)) v = v.replaceAll(`{${vk}}`, String(vv))
    return v
  }
  const tZh = makeT(zhLive)
  const tEn = makeT(enLive)

  const genericZh = zhLive['live.err.E_VALIDATION']!
  const genericEn = enLive['live.err.E_VALIDATION']!

  // 1. Structured working_dir_not_found with path
  const missingWithPathZh = errText(tZh, 'E_VALIDATION', { reason: 'working_dir_not_found', path: '/Users/alice/AnywhereAI Workspace' }, 'working directory does not exist')
  const missingWithPathEn = errText(tEn, 'E_VALIDATION', { reason: 'working_dir_not_found', path: '/Users/alice/AnywhereAI Workspace' }, 'working directory does not exist')
  assert.ok(missingWithPathZh.includes('工作目录不存在') && missingWithPathZh.includes('/Users/alice/AnywhereAI Workspace'))
  assert.ok(missingWithPathEn.includes('Working directory does not exist') && missingWithPathEn.includes('/Users/alice/AnywhereAI Workspace'))
  assert.notEqual(missingWithPathZh, genericZh)
  assert.notEqual(missingWithPathEn, genericEn)

  // 2. Legacy node (no details, only raw message) still renders localized workspace guidance
  const legacyMissingZh = errText(tZh, 'E_VALIDATION', undefined, 'working directory does not exist')
  const legacyMissingEn = errText(tEn, 'E_VALIDATION', undefined, 'remote working directory does not exist')
  assert.ok(legacyMissingZh.includes('工作目录不存在'))
  assert.ok(legacyMissingEn.includes('Working directory does not exist'))

  // 3. Regular file blocking directory path
  const notDirZh = errText(tZh, 'E_VALIDATION', { reason: 'working_dir_not_directory', path: '/Users/alice/AnywhereAI Workspace' })
  const notDirEn = errText(tEn, 'E_VALIDATION', undefined, 'not a directory')
  assert.ok(notDirZh.includes('不是文件夹') && notDirZh.includes('/Users/alice/AnywhereAI Workspace'))
  assert.ok(notDirEn.includes('not a directory'))

  // 4. Invalid path & missing_cwd
  assert.ok(errText(tZh, 'E_VALIDATION', { reason: 'invalid_working_dir' }).includes('工作目录路径无效'))
  assert.ok(errText(tEn, 'E_VALIDATION', undefined, 'an absolute working directory is required').includes('Invalid working directory'))
  assert.ok(errText(tZh, 'E_VALIDATION', { reason: 'missing_cwd' }).includes('需要有效的工作目录'))
  assert.ok(errText(tEn, 'E_VALIDATION', undefined, 'a write session needs a cwd').includes('working directory is required'))

  // 5. Invalid folder name
  assert.ok(errText(tZh, 'E_VALIDATION', { reason: 'invalid_project_name' }).includes('文件夹名称无效'))
  assert.ok(errText(tEn, 'E_VALIDATION', undefined, 'invalid project name').includes('Invalid folder name'))

  // 6. Reverse proxy / WAF non-JSON 4xx
  const proxyZh = errText(tZh, 'E_VALIDATION', undefined, 'HTTP 405')
  const proxyEn = errText(tEn, 'E_VALIDATION', undefined, 'HTTP 400')
  assert.ok(proxyZh.includes('HTTP 405') && proxyZh.includes('代理'))
  assert.ok(proxyEn.includes('HTTP 400') && proxyEn.includes('proxy'))

  // 7. Bare E_VALIDATION with zero details/message keeps generic fallback
  assert.equal(errText(tZh, 'E_VALIDATION'), genericZh)
  assert.equal(errText(tEn, 'E_VALIDATION'), genericEn)
})

test('chat & workspace UI never drop ApiError details/message when calling errText', () => {
  const files = [
    'src/pages/chat/index.tsx',
    'src/features/chat/DirectoryBrowser.tsx',
    'src/features/chat/WorkspaceControl.tsx',
    'src/features/chat/DraftSession.tsx',
    'src/features/chat/ImportSession.tsx',
    'src/features/chat/AgentLoginModal.tsx',
  ]
  const barePattern = /errText\(\s*t\s*,\s*isApiError\([^)]+\)\s*\?\s*[^,)]+\.code\s*:\s*[^,)]+\)/g
  for (const rel of files) {
    const src = readFileSync(join(webRoot, rel), 'utf8')
    const hits = src.match(barePattern) ?? []
    assert.deepEqual(
      hits,
      [],
      `${rel} must pass e.details and e.message (or use apiErrorText) instead of bare errText(t, isApiError(e) ? e.code : ...): found ${JSON.stringify(hits)}`,
    )
  }
})
