import test from 'node:test'
import assert from 'node:assert/strict'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')

async function loadSessionTitle() {
  const entry = resolve(webRoot, 'src/features/chat/sessionTitle.ts')
  const out = await build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64'))
}

test('web sessionTitle: untitled placeholders map to i18n label while existing historical titles stay verbatim', async () => {
  const mod = await loadSessionTitle()
  const t = (k: string) => (k === 'chat.new.untitled' ? '未命名会话' : k)
  for (const raw of ['', '   ', '...', '…', 'New session', 'new session', '(untitled)', 'untitled']) {
    assert.equal(mod.isUntitled(raw), true, `should be untitled: ${JSON.stringify(raw)}`)
    assert.equal(mod.sessionTitle(raw, t), '未命名会话')
  }
  const historical = '历史会话的非常长标题（绝不破坏性截断或改写已经保存的历史会话标题）'
  assert.equal(mod.isUntitled(historical), false)
  assert.equal(mod.sessionTitle(historical, t), historical)
})

test('web deriveDraftSessionTitle: cleans noise, bounds CJK/EN length, and gives clean attachment/empty fallbacks', async () => {
  const mod = await loadSessionTitle()

  assert.equal(
    mod.deriveDraftSessionTitle(
      '[Anywhere Pre-Turn Context]\nmeta\n[/Anywhere Pre-Turn Context]\n\n### 请帮我优化 /Users/alice/app/web/src/pages/chat/index.tsx 的默认标题，同时补齐单测。',
      { locale: 'zh', fallback: '未命名会话' },
    ),
    '请帮我优化 chat/index.tsx 的默认标题',
  )

  const longEn = mod.deriveDraftSessionTitle(
    'Investigate why newly created sessions display excessively long default titles in the sidebar',
    { locale: 'en', fallback: 'Untitled session' },
  )
  assert.ok(longEn.endsWith('…'))
  assert.ok(longEn.length <= 44)
  assert.ok(!/\bdisplaye…$|\bexcessivel…$/.test(longEn))

  assert.equal(
    mod.deriveDraftSessionTitle('', {
      attachments: [{ name: 'image.png', kind: 'image', mediaType: 'image/png' }],
      locale: 'zh',
      fallback: '未命名会话',
    }),
    '图片会话',
  )
  assert.equal(
    mod.deriveDraftSessionTitle('', {
      attachments: [{ name: 'Screenshot 2026-12-23.png', kind: 'image', mediaType: 'image/png' }],
      locale: 'en',
      fallback: 'Untitled session',
    }),
    'Image chat',
  )
  assert.equal(
    mod.deriveDraftSessionTitle('', {
      attachments: [{ name: 'architecture_v2.pdf', kind: 'file', mediaType: 'application/pdf' }],
      locale: 'zh',
      fallback: '未命名会话',
    }),
    '附件 · architecture v2.pdf',
  )
  assert.equal(
    mod.deriveDraftSessionTitle('   \n  ', { locale: 'zh', fallback: '未命名会话' }),
    '未命名会话',
  )
})
