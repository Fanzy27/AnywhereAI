import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(__dirname, '..')

async function loadLocale(lang: 'zh' | 'en') {
  const [live, chat] = await Promise.all([
    import(pathToFileURL(resolve(webRoot, `src/i18n/${lang}/live.ts`)).href) as Promise<{ default: Record<string, string> }>,
    import(pathToFileURL(resolve(webRoot, `src/i18n/${lang}/chat.ts`)).href) as Promise<{ default: Record<string, string> }>,
  ])
  const dict: Record<string, string> = { ...live.default, ...chat.default }
  return (key: string, params?: Record<string, string | number>) => {
    let s = dict[key] ?? key
    if (params) {
      for (const [k, v] of Object.entries(params)) s = s.replaceAll(`{${k}}`, String(v))
    }
    return s
  }
}

test('fileReadErrorText clearly separates offline, unpaired, revoked, sensitive path, OS EACCES, token scope, and missing file in zh and en', async () => {
  const { fileReadErrorText, errText } = await import(
    pathToFileURL(resolve(webRoot, 'src/features/live/errors.ts')).href,
  ) as typeof import('../src/features/live/errors.ts')

  const tZh = await loadLocale('zh')
  const tEn = await loadLocale('en')

  const cases = [
    ['offline', 'E_DEVICE_OFFLINE', { deviceId: 'dev_1', reason: 'device_offline' }, 'device is not connected'],
    ['unpaired', 'E_NOT_FOUND', { deviceId: 'dev_missing', reason: 'device_not_found' }, 'device not found'],
    ['revoked', 'E_FORBIDDEN', { deviceId: 'dev_old', reason: 'device_revoked' }, 'device is revoked'],
    ['sensitive', 'E_FORBIDDEN', { path: '/home/u/.ssh/id_rsa', reason: 'sensitive_home_path' }, 'access to sensitive path .ssh is forbidden'],
    ['os_denied', 'E_FORBIDDEN', { path: '/root/locked.md', reason: 'permission_denied' }, 'permission denied'],
    ['token_scope', 'E_FORBIDDEN', { reason: 'device_scope_forbidden' }, 'forbidden'],
    ['file_missing', 'E_NOT_FOUND', { path: '/home/u/missing.md', reason: 'file_not_found' }, 'file does not exist'],
  ] as const

  const zhOut = new Map<string, string>()
  const enOut = new Map<string, string>()

  for (const [label, code, details, msg] of cases) {
    const zh = fileReadErrorText(tZh, code, details, msg)
    const en = fileReadErrorText(tEn, code, details, msg)
    assert.ok(!zh.includes('设备离线或路径不可读'), `zh ${label} must not conflate offline and path: ${zh}`)
    assert.ok(!en.includes('device offline or path not readable'), `en ${label} must not conflate offline and path: ${en}`)
    assert.ok(!zh.includes('live.err.'), `zh ${label} missing translation: ${zh}`)
    assert.ok(!en.includes('live.err.'), `en ${label} missing translation: ${en}`)
    zhOut.set(label, zh)
    enOut.set(label, en)
  }

  // Every single root-cause category must produce a distinct message in both languages
  assert.equal(new Set(zhOut.values()).size, cases.length, `zh messages collided: ${JSON.stringify([...zhOut])}`)
  assert.equal(new Set(enOut.values()).size, cases.length, `en messages collided: ${JSON.stringify([...enOut])}`)

  // Specific semantic checks
  assert.match(zhOut.get('offline')!, /离线/)
  assert.match(zhOut.get('unpaired')!, /未配对|不存在/)
  assert.match(zhOut.get('revoked')!, /取消配对|移除/)
  assert.match(zhOut.get('sensitive')!, /敏感|受保护/)
  assert.match(zhOut.get('os_denied')!, /权限不足/)
  assert.match(zhOut.get('token_scope')!, /令牌|身份/)
  assert.match(zhOut.get('file_missing')!, /文件不存在/)

  // Generic errText also respects the new structured reasons without breaking existing callers
  assert.equal(errText(tZh, 'E_FORBIDDEN', { reason: 'device_revoked' }), zhOut.get('revoked'))
  assert.equal(errText(tZh, 'E_NOT_FOUND', { path: '/tmp/x.md', reason: 'file_not_found' }), zhOut.get('file_missing'))
  assert.equal(errText(tEn, 'E_FORBIDDEN', { reason: 'sensitive_path' }), enOut.get('sensitive'))
})

test('FilesTab renders single-cause fileReadErrorText instead of concatenating insp.files.unreadable with errText', () => {
  const src = readFileSync(resolve(webRoot, 'src/features/inspector/FilesTab.tsx'), 'utf8')
  assert.ok(src.includes('fileReadErrorText('), 'FilesTab must use fileReadErrorText')
  assert.ok(!src.includes("`${t('insp.files.unreadable')}（${errText("), 'FilesTab must not concatenate unreadable + errText')
  const zhChat = readFileSync(resolve(webRoot, 'src/i18n/zh/chat.ts'), 'utf8')
  const enChat = readFileSync(resolve(webRoot, 'src/i18n/en/chat.ts'), 'utf8')
  assert.ok(!zhChat.includes('设备离线或路径不可读'), 'zh insp.files.unreadable must no longer conflate offline and unreadable path')
  assert.ok(!enChat.includes('device offline or path not readable'), 'en insp.files.unreadable must no longer conflate offline and unreadable path')
})
