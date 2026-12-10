import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))

const loadTs = async <T = Record<string, unknown>>(rel: string): Promise<T> => {
  const entry = resolve(here, rel)
  const out = await build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    loader: { '.md': 'text', '.css': 'empty' },
    define: { 'import.meta.env': '{}' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<T>
}

const makeT = (dict: Record<string, string>) => (k: string, vars?: Record<string, string | number>): string => {
  const raw = dict[k] ?? k
  if (!vars) return raw
  return raw.replace(/\{(\w+)\}/g, (_, name: string) => String(vars[name] ?? `{${name}}`))
}

test('errText maps active-turn E_CONFLICT (structured, legacy field-only, and legacy message-only) clearly in zh & en', async () => {
  const errors = await loadTs<{
    errText: (t: ReturnType<typeof makeT>, code: string, details?: unknown, message?: string) => string
  }>('../src/features/live/errors.ts')
  const zhLive = (await loadTs<{ default: Record<string, string> }>('../src/i18n/zh/live.ts')).default
  const enLive = (await loadTs<{ default: Record<string, string> }>('../src/i18n/en/live.ts')).default
  const tz = makeT(zhLive)
  const te = makeT(enLive)

  const fields = ['permissionMode', 'model', 'effort', 'modeId', 'planMode', 'cwd'] as const
  for (const field of fields) {
    const zhMsg = errors.errText(tz, 'E_CONFLICT', { reason: 'turn_active', field })
    const enMsg = errors.errText(te, 'E_CONFLICT', { reason: 'turn_active', field })
    assert.notEqual(zhMsg, zhLive['live.err.E_CONFLICT'], `zh turn_active(${field}) must never show version conflict`)
    assert.notEqual(enMsg, enLive['live.err.E_CONFLICT'], `en turn_active(${field}) must never show version conflict`)
    assert.ok(zhMsg.includes(zhLive[`live.err.turnActive.field.${field}`]!), `zh message mentions ${field}: ${zhMsg}`)
    assert.ok(enMsg.includes(enLive[`live.err.turnActive.field.${field}`]!), `en message mentions ${field}: ${enMsg}`)

    // Legacy device error with `{ field }` only (no `reason`)
    assert.equal(errors.errText(tz, 'E_CONFLICT', { field }), zhMsg)
    assert.equal(errors.errText(te, 'E_CONFLICT', { field }), enMsg)
  }

  // Generic turn_active without field
  assert.equal(errors.errText(tz, 'E_CONFLICT', { reason: 'turn_active' }), zhLive['live.err.turnActive.generic'])
  assert.equal(errors.errText(te, 'E_CONFLICT', { reason: 'turn_active' }), enLive['live.err.turnActive.generic'])

  // Legacy Hub configureSession error (no details, message only)
  const legacyPermZh = errors.errText(tz, 'E_CONFLICT', undefined, 'finish the active turn before changing permissions')
  const legacyPermEn = errors.errText(te, 'E_CONFLICT', undefined, 'finish the active turn before changing permissions')
  assert.ok(legacyPermZh.includes('权限'), `expected permission label in zh: ${legacyPermZh}`)
  assert.ok(/permissions/i.test(legacyPermEn), `expected permission label in en: ${legacyPermEn}`)
  assert.notEqual(legacyPermZh, zhLive['live.err.E_CONFLICT'])

  // Legacy generic message match
  const legacyGenericZh = errors.errText(tz, 'E_CONFLICT', undefined, 'finish the active turn before changing model, effort, permissions, mode or directory')
  assert.equal(legacyGenericZh, zhLive['live.err.turnActive.generic'])

  // Archived session conflict
  assert.equal(errors.errText(tz, 'E_CONFLICT', { reason: 'session_archived' }), zhLive['live.err.E_SESSION_ARCHIVED'])
  assert.equal(errors.errText(te, 'E_CONFLICT', undefined, 'the session is archived'), enLive['live.err.E_SESSION_ARCHIVED'])

  // Unrelated E_CONFLICT cases remain intact
  assert.equal(errors.errText(tz, 'E_CONFLICT'), zhLive['live.err.E_CONFLICT'])
  assert.equal(errors.errText(te, 'E_CONFLICT'), enLive['live.err.E_CONFLICT'])
  assert.equal(
    errors.errText(te, 'E_CONFLICT', { reason: 'destination_changed', field: 'url' }),
    enLive['live.err.mcp.destinationChanged'],
  )
})

test('sessionConfigure helpers choose user-intended field, build deferred toasts, and preserve ApiError details/message', async () => {
  const cfg = await loadTs<{
    primarySessionConfigField: (p?: Record<string, unknown> | null) => string | undefined
    deferredConfigToastText: (t: ReturnType<typeof makeT>, req?: Record<string, unknown> | null, pend?: Record<string, unknown> | null) => string
    apiErrorText: (t: ReturnType<typeof makeT>, err: unknown) => string
  }>('../src/features/chat/sessionConfigure.ts')
  const client = await loadTs<{
    ApiError: new (code: string, message: string, status: number, details?: unknown) => Error
  }>('../src/lib/api/client.ts')
  const zhLive = (await loadTs<{ default: Record<string, string> }>('../src/i18n/zh/live.ts')).default
  const enLive = (await loadTs<{ default: Record<string, string> }>('../src/i18n/en/live.ts')).default
  const zhChat = (await loadTs<{ default: Record<string, string> }>('../src/i18n/zh/chat.ts')).default
  const enChat = (await loadTs<{ default: Record<string, string> }>('../src/i18n/en/chat.ts')).default
  const tz = makeT({ ...zhLive, ...zhChat })
  const te = makeT({ ...enLive, ...enChat })

  // Real Composer/Chat payloads pick the exact intended field
  assert.equal(cfg.primarySessionConfigField({ model: 'm2', effort: null }), 'model')
  assert.equal(cfg.primarySessionConfigField({ effort: 'high' }), 'effort')
  assert.equal(cfg.primarySessionConfigField({ modeId: 'ask', planMode: false }), 'modeId')
  assert.equal(cfg.primarySessionConfigField({ planMode: false, modeId: null }), 'planMode')
  assert.equal(cfg.primarySessionConfigField({ permissionMode: 'read' }), 'permissionMode')
  assert.equal(cfg.primarySessionConfigField({ cwd: '/work/a', noProject: false }), 'cwd')

  // Deferred toast text
  assert.equal(
    cfg.deferredConfigToastText(tz, { modeId: 'ask', planMode: false }, { modeId: 'ask', planMode: false }),
    '已预约在本轮结束后自动应用模式变更',
  )
  assert.equal(
    cfg.deferredConfigToastText(te, { permissionMode: 'read' }, { permissionMode: 'read' }),
    'Queued permissions change — will apply automatically when this turn finishes',
  )
  assert.equal(cfg.deferredConfigToastText(tz, {}, {}), zhChat['chat.config.deferred.generic'])

  // apiErrorText forwards ApiError.details and ApiError.message (fixing dropped details bug)
  const errWithDetails = new client.ApiError('E_CONFLICT', 'finish the active turn', 409, { reason: 'turn_active', field: 'modeId' })
  assert.equal(cfg.apiErrorText(tz, errWithDetails), '当前轮次运行中，结束后才能修改模式')
  assert.equal(cfg.apiErrorText(te, errWithDetails), 'Finish the active turn before changing mode')

  const legacyErr = new client.ApiError('E_CONFLICT', 'finish the active turn before changing permissions', 409)
  assert.equal(cfg.apiErrorText(tz, legacyErr), '当前轮次运行中，结束后才能修改权限')
  assert.equal(cfg.apiErrorText(tz, new Error('network down')), zhLive['live.err.E_NETWORK'])
})

test('chat page session configure handlers send whenIdle, handle deferred responses, and preserve ApiError details', () => {
  const src = readFileSync(resolve(here, '..', 'src/pages/chat/index.tsx'), 'utf8')
  assert.ok(src.includes('useDeferredSessionPatch'), 'chat/index.tsx uses useDeferredSessionPatch')
  assert.ok(src.includes('whenIdle: true'), 'chat/index.tsx requests deferred apply when turn is active')
  assert.ok(src.includes('deferredConfigToastText('), 'chat/index.tsx displays deferred apply toast')
  assert.ok(src.includes('apiErrorText(t, e)'), 'chat/index.tsx preserves ApiError details & message in errText')
})
