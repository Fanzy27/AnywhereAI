import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  cleanSessionTitle,
  DEFAULT_SESSION_TITLE_MAX_WIDTH,
  deriveSessionTitle,
  displayWidthOf,
  isUntitledPlaceholder,
  stripTitleNoise,
} from '../src/session-title.ts'

const DANGLING_END_RE = /[，,、；;：:\-–—~～·•/\\|([【「『《<（"'“‘`]$/

describe('session-title distillation', () => {
  test('long Chinese paragraph: picks semantic clause or trims to crisp single-line width (16-24 CJK chars)', () => {
    const withClauses = '新创建 session，默认显示的 session 名称过长，可以想办法优化一下，不过我每次都是手动重命名，就是个小建议。顺便看下测试是否都通过。'
    const t1 = deriveSessionTitle(withClauses)
    assert.equal(t1, '新创建 session，默认显示的 session 名称过长')
    assert.ok(displayWidthOf(t1) <= DEFAULT_SESSION_TITLE_MAX_WIDTH, `width=${displayWidthOf(t1)}`)
    assert.ok(!DANGLING_END_RE.test(t1), `no dangling punct: ${t1}`)

    const noPunct = '请帮我全面排查一下新建会话时默认标题在左侧边栏里显示过长而且经常把一整段用户提示词全部塞进去导致看不到重点的问题'
    const t2 = deriveSessionTitle(noPunct)
    assert.ok(t2.endsWith('…'), `expected ellipsis: ${t2}`)
    const cjkLen = Array.from(t2.replace(/…$/, '')).length
    assert.ok(cjkLen >= 16 && cjkLen <= 24, `expected 16-24 CJK chars, got ${cjkLen}: ${t2}`)
    assert.ok(displayWidthOf(t2) <= DEFAULT_SESSION_TITLE_MAX_WIDTH)

    const withGreeting = '你好！\n请帮我重构用户认证模块的刷新令牌逻辑，解决并发请求下偶尔返回 401 错误的问题，并补齐单元测试。'
    const t3 = deriveSessionTitle(withGreeting)
    assert.equal(t3, '请帮我重构用户认证模块的刷新令牌逻辑')
    assert.ok(displayWidthOf(t3) <= DEFAULT_SESSION_TITLE_MAX_WIDTH)

    const withFillerLeadin = '你好，麻烦帮我看一下：\n- 1. 为什么切换设备后工作区路径没有同步更新？\n- 2. 另外顺便检查下日志'
    assert.equal(deriveSessionTitle(withFillerLeadin), '为什么切换设备后工作区路径没有同步更新？')
  })

  test('long English sentence: truncates cleanly at word boundary without splitting words or leaving dangling connectors', () => {
    const input = 'Investigate why newly created sessions display excessively long default titles in the sidebar instead of concise summaries.'
    const title = deriveSessionTitle(input)
    assert.ok(title.endsWith('…'), `expected ellipsis: ${title}`)
    assert.ok(displayWidthOf(title) <= DEFAULT_SESSION_TITLE_MAX_WIDTH, `width=${displayWidthOf(title)}`)
    assert.ok(!DANGLING_END_RE.test(title.replace(/…$/, '')), `no dangling punct: ${title}`)
    // Every word in the truncated title must be a complete word from the input (never cut in half).
    const originalWords = new Set(input.replace(/[.,!?]/g, '').split(/\s+/))
    for (const w of title.replace(/…$/, '').split(/\s+/)) {
      assert.ok(originalWords.has(w), `word "${w}" was split in "${title}"`)
    }

    const connectorCase = 'Refactor the authentication middleware to support OAuth2 PKCE refresh tokens without breaking legacy sessions'
    const t2 = deriveSessionTitle(connectorCase)
    assert.equal(t2, 'Refactor the authentication middleware…')
    assert.ok(!/\bto…$/.test(t2), 'trailing dangling connector "to" stripped')
  })

  test('strips [Anywhere Pre-Turn Context] envelopes (closed, repeated, and unclosed) and system XML tags', () => {
    const wrapped = [
      '[Anywhere Pre-Turn Context]',
      '[Mentioned Document: docs/architecture.md]',
      'Lots of injected context lines here...',
      '[/Anywhere Pre-Turn Context]',
      '',
      '请帮我优化 WebSocket 重连退避策略，避免弱网下频繁重连。',
    ].join('\n')
    assert.equal(deriveSessionTitle(wrapped), '请帮我优化 WebSocket 重连退避策略')

    const withSysTags = [
      '<system-reminder>Internal instructions should never appear in titles</system-reminder>',
      '<ide_opened_file>/Users/alice/repo/src/index.ts</ide_opened_file>',
      '<environment_context>cwd=/tmp</environment_context>',
      'Fix duplicate SSE replay frames after reconnect',
    ].join('\n')
    assert.equal(deriveSessionTitle(withSysTags), 'Fix duplicate SSE replay frames after…')

    const unclosed = '[Anywhere Pre-Turn Context]\nTruncated mid-envelope without closing tag'
    assert.equal(deriveSessionTitle(unclosed), '')
    assert.equal(deriveSessionTitle(unclosed, { fallback: '未命名会话' }), '未命名会话')
  })

  test('strips Markdown headings, lists, blockquotes, links, emphasis, and fenced code blocks', () => {
    const md = [
      '---',
      '> - [ ] ### **修复** [会话标题逻辑](https://github.com/org/repo/issues/999) 的 `溢出` 问题',
      '> - 补充单元测试',
    ].join('\n')
    assert.equal(deriveSessionTitle(md), '修复 会话标题逻辑 的 溢出 问题')

    const withCodeAfter = [
      '这段 SQL 查询很慢，帮我加索引优化一下：',
      '```sql',
      'SELECT * FROM session_events WHERE session_id = $1 ORDER BY seq DESC LIMIT 200;',
      '```',
    ].join('\n')
    assert.equal(deriveSessionTitle(withCodeAfter), '这段 SQL 查询很慢，帮我加索引优化一下')

    const withCodeBefore = [
      '```ts',
      'const x = foo.bar()',
      '```',
      '为什么这里会报 TypeError？',
    ].join('\n')
    assert.equal(deriveSessionTitle(withCodeBefore), '为什么这里会报 TypeError？')

    const codeOnly = [
      '```python',
      'def compute_embedding(text: str) -> list[float]:',
      '    return model.encode(text)',
      '```',
    ].join('\n')
    const codeTitle = deriveSessionTitle(codeOnly)
    assert.ok(codeTitle.startsWith('def compute_embedding'), `got: ${codeTitle}`)
    assert.ok(displayWidthOf(codeTitle) <= DEFAULT_SESSION_TITLE_MAX_WIDTH)
    assert.ok(!codeTitle.includes('```'))
  })

  test('compacts overly long URLs and Unix/Windows absolute file paths cleanly', () => {
    const withUrl = '帮我排查 https://github.com/org/repo/pull/12345/files#diff-abcdef123456 这个 PR 的内存泄漏'
    const tUrl = deriveSessionTitle(withUrl)
    assert.ok(tUrl.includes('github.com'), `expected compacted host: ${tUrl}`)
    assert.ok(!tUrl.includes('diff-abcdef'), `raw URL hash must be compacted: ${tUrl}`)
    assert.ok(displayWidthOf(tUrl) <= DEFAULT_SESSION_TITLE_MAX_WIDTH)

    const urlOnly = 'https://github.com/anthropics/claude-code/issues/4521?tab=comments#issuecomment-999'
    assert.equal(deriveSessionTitle(urlOnly), 'github.com/issues/4521')

    const unixPath = '帮我修改 /Users/alice/workspace/anywhereai/server/core/src/store/sessions.ts 里的标题逻辑'
    assert.equal(deriveSessionTitle(unixPath), '帮我修改 sessions.ts 里的标题逻辑')

    const genericIndexPath = '检查 /Users/alice/workspace/anywhereai/web/src/pages/chat/index.tsx 的重命名逻辑'
    assert.equal(deriveSessionTitle(genericIndexPath), '检查 chat/index.tsx 的重命名逻辑')

    const winPath = 'Debug C:\\Users\\alice\\Documents\\workspace\\app\\src\\auth\\TokenService.ts timeout'
    assert.equal(deriveSessionTitle(winPath), 'Debug TokenService.ts timeout')

    const withLine = '排查 /Users/alice/work/repo/server/core/src/hub/hub.ts:2843 的竞态问题'
    assert.equal(deriveSessionTitle(withLine), '排查 hub.ts:2843 的竞态问题')

    // Non-path slashes like CI/CD or version dots like v0.2.0 must remain intact.
    assert.equal(deriveSessionTitle('修复 CI/CD 发布 v0.2.0-dev.1 的签名问题'), '修复 CI/CD 发布 v0.2.0-dev.1 的签名问题')
  })

  test('handles multiline text, unclosed brackets, dangling punctuation, and emoji safely', () => {
    const paren = '优化新建会话的默认标题生成规则（包含中英文截断、上下文清理和路径压缩等场景）'
    const tParen = deriveSessionTitle(paren)
    assert.equal(tParen, '优化新建会话的默认标题生成规则')
    assert.ok(!tParen.includes('（'), 'unclosed bracket dropped cleanly')

    const punctOnly = '。。。！！！？？？---   \n***'
    assert.equal(deriveSessionTitle(punctOnly), '')
    assert.equal(deriveSessionTitle(punctOnly, { fallback: '未命名会话' }), '未命名会话')

    const withEmoji = '🚀🔥 帮我排查一下高并发场景下 Redis 分布式锁偶发超时续期失败导致任务重复执行的问题'
    const tEmoji = deriveSessionTitle(withEmoji)
    assert.ok(!/[\uD800-\uDFFF]/.test(tEmoji.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, '')), 'no lone UTF-16 surrogates')
    assert.ok(displayWidthOf(tEmoji) <= DEFAULT_SESSION_TITLE_MAX_WIDTH)
  })

  test('clean fallback titles for empty messages, pure images, and pure file attachments', () => {
    assert.equal(deriveSessionTitle(''), '')
    assert.equal(deriveSessionTitle('   \n\t  ', { fallback: '未命名会话' }), '未命名会话')

    // Generic single & multiple images
    assert.equal(
      deriveSessionTitle('', { attachments: [{ name: 'image.png', kind: 'image', mediaType: 'image/png' }] }),
      '图片会话',
    )
    assert.equal(
      deriveSessionTitle('', { attachments: [{ name: 'Screenshot 2026-12-23 at 10.30.00.png', kind: 'image' }], locale: 'en' }),
      'Image chat',
    )
    assert.equal(
      deriveSessionTitle('', {
        attachments: [
          { name: 'image.png', kind: 'image' },
          { name: 'pasted-image-2.png', kind: 'image' },
        ],
      }),
      '图片会话 (2)',
    )
    // Descriptive image name
    assert.equal(
      deriveSessionTitle('', { attachments: [{ name: '系统架构图.png', kind: 'image' }] }),
      '图片 · 系统架构图',
    )

    // File attachments
    assert.equal(
      deriveSessionTitle('', { attachments: [{ name: '2026_Q4_营收复盘报告.pdf', kind: 'file' }] }),
      '附件 · 2026 Q4 营收复盘报告.pdf',
    )
    assert.equal(
      deriveSessionTitle('', {
        attachments: [
          { name: 'report.pdf', kind: 'file' },
          { name: 'metrics.csv', kind: 'file' },
        ],
        locale: 'en',
      }),
      'File · report.pdf (+1)',
    )
    // Noise-only text + attachment falls back cleanly to attachment title
    assert.equal(
      deriveSessionTitle('[Anywhere Pre-Turn Context]\nctx\n[/Anywhere Pre-Turn Context]\n', {
        attachments: [{ name: 'image.png', kind: 'image' }],
      }),
      '图片会话',
    )
    // Unnamed / blank attachment name
    assert.equal(
      deriveSessionTitle('', { attachments: [{ name: '   ', kind: 'file' }] }),
      '附件会话',
    )
  })

  test('cleanSessionTitle cleans model/engine prefixes, quotes, and rejects placeholders', () => {
    assert.equal(cleanSessionTitle(''), undefined)
    assert.equal(cleanSessionTitle('(untitled)'), undefined)
    assert.equal(cleanSessionTitle('New session'), undefined)
    assert.equal(cleanSessionTitle('...'), undefined)
    assert.equal(isUntitledPlaceholder('(untitled)'), true)
    assert.equal(isUntitledPlaceholder('Fix login bug'), false)

    assert.equal(cleanSessionTitle('"标题：修复 WebSocket 断线重连问题。"'), '修复 WebSocket 断线重连问题')
    assert.equal(cleanSessionTitle('Title: "Weekly review workflow"'), 'Weekly review workflow')
    assert.equal(cleanSessionTitle('Engine Named It'), 'Engine Named It')
    assert.equal(cleanSessionTitle('Quarterly report plan'), 'Quarterly report plan')
    assert.equal(stripTitleNoise('`hello`'), 'hello')
  })

  test('bounds multi-megabyte log pastes without stalling event loop or UI thread', () => {
    const bigCtx = `[Anywhere Pre-Turn Context]\n${'context-line '.repeat(20_000)}\n[/Anywhere Pre-Turn Context]\n`
    const bigBody = `排查线上 OOM 崩溃日志并定位根因\n${'2026-12-23T11:00:00Z INFO worker heartbeat ok /var/log/app/worker.log\n'.repeat(15_000)}`
    const t0 = performance.now()
    const title = deriveSessionTitle(bigCtx + bigBody)
    const elapsedMs = performance.now() - t0
    assert.equal(title, '排查线上 OOM 崩溃日志并定位根因')
    assert.ok(elapsedMs < 150, `expected fast bounded scan (<150ms), took ${elapsedMs.toFixed(1)}ms`)
  })
})
