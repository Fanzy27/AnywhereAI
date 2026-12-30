/**
 * Unit tests for inline session reference parsing, Markdown/plain-text normalization,
 * XSS/injection escaping, privacy masking, hub-scoped deduplicated caching, and click routing.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfm } from 'micromark-extension-gfm'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { math } from 'micromark-extension-math'
import { mathFromMarkdown } from 'mdast-util-math'
import {
  escapeMarkdownLinkLabel,
  extractSessionRefIds,
  formatSessionRefLabel,
  isValidSessionRefId,
  normalizeMarkdownSessionRefs,
  resolveSessionRefPresentation,
  shortSessionRefId,
  splitFencedCodeSegments,
  splitPlainTextTokensWithSessionRefs,
} from '../src/features/chat/sessionRefs.ts'
import {
  decideSessionRefClick,
  SessionRefRegistry,
  type SessionRefFetchResult,
} from '../src/features/chat/sessionRefCache.ts'
import { encodeInternalMarkdownLinks, linkifyDocRefs, sessionIdFromHref } from '../src/features/chat/wikilinks.ts'
import { IncrementalMarkdownBlocks } from '../src/features/chat/engine/markdownBlocks.ts'
import zhChat from '../src/i18n/zh/chat.ts'
import enChat from '../src/i18n/en/chat.ts'
import type { Session } from '../src/data/types.ts'

const makeT = (dict: Record<string, string>) => (key: string, vars?: Record<string, string | number>): string => {
  let out = dict[key] ?? key
  if (vars) {
    for (const [k, v] of Object.entries(vars)) out = out.replaceAll(`{${k}}`, String(v))
  }
  return out
}

const tZh = makeT(zhChat)
const tEn = makeT(enChat)

function makeSession(overrides: Partial<Session> & { id: string }): Session {
  return {
    agentId: 'dev_1:antigravity',
    title: 'Default Title',
    state: 'idle',
    startedBy: 'you',
    writes: true,
    lastAt: '2026-12-30T10:00:00.000Z',
    ...overrides,
  }
}

describe('sessionRefs: detection, boundaries, fences, and URLs', () => {
  it('validates canonical ses_* IDs and rejects short placeholders', () => {
    assert.equal(isValidSessionRefId('ses_B0pVStujwJDPCh1U'), true)
    assert.equal(isValidSessionRefId('ses_4_sBhgg2dJcl2DAp'), true)
    assert.equal(isValidSessionRefId('ses_7gGq-gH4qvF_Ipuo'), true)
    assert.equal(isValidSessionRefId('ses_mig_0123456789abcdef'), true)
    assert.equal(isValidSessionRefId('ses_xxx'), false)
    assert.equal(isValidSessionRefId('ses_1234567'), false)
    assert.equal(isValidSessionRefId('ses_<id>'), false)
    assert.equal(isValidSessionRefId('acc_wyUNyDdnLZ7lxuCI'), false)
    assert.equal(isValidSessionRefId('se_chief'), false)
  })

  it('keeps 20-char nanoid IDs intact and truncates long 36-char UUID IDs cleanly', () => {
    assert.equal(shortSessionRefId('ses_B0pVStujwJDPCh1U'), 'ses_B0pVStujwJDPCh1U')
    assert.equal(
      shortSessionRefId('ses_1234567890abcdef1234567890abcdef'),
      'ses_12345678…cdef',
    )
  })

  it('rewrites inline-code, bare, and session:// refs while preserving fences, URLs, paths, and fragments', () => {
    const titles: Record<string, string> = {
      ses_B0pVStujwJDPCh1U: 'AI-Native 安装前影响预览重设计',
      ses_4_sBhgg2dJcl2DAp: '总管主会话',
      ses_7gGq_gH4qvF_Ipuo: '跨项目调研',
    }
    const md = [
      '你在 `ses_B0pVStujwJDPCh1U` 里选定了 **方案 A**，后续在 ses_4_sBhgg2dJcl2DAp. 以及 (ses_7gGq_gH4qvF_Ipuo) 跟进。',
      '也可直达 session://ses_B0pVStujwJDPCh1U 或 `session://ses_4_sBhgg2dJcl2DAp`。',
      '不要误伤 URL https://example.com/sessions/ses_B0pVStujwJDPCh1U 和 https://host?sid=ses_B0pVStujwJDPCh1U',
      '不要误伤路径 /tmp/ses_B0pVStujwJDPCh1U/log.txt、ses_B0pVStujwJDPCh1U.json、ses_B0pVStujwJDPCh1U:42',
      '不要误伤词片段 foo_ses_B0pVStujwJDPCh1U、my-ses_B0pVStujwJDPCh1U、id=ses_B0pVStujwJDPCh1U',
      '不要误伤命令代码 `curl /api/v1/sessions/ses_B0pVStujwJDPCh1U`、`ses_xxx`、`[[session:ses_B0pVStujwJDPCh1U|raw]]`',
      '不要误伤已有外链 [`ses_B0pVStujwJDPCh1U`](https://example.com/ok) 和 [自定义](aa-session:ses_B0pVStujwJDPCh1U)',
      '```ts',
      'const sid = "ses_B0pVStujwJDPCh1U"',
      '// `ses_4_sBhgg2dJcl2DAp`',
      '```',
      '~~~bash',
      'echo ses_7gGq_gH4qvF_Ipuo',
      '~~~',
    ].join('\n')

    const out = normalizeMarkdownSessionRefs(md, (id) => titles[id] ?? id)
    assert.ok(out.includes('你在 [AI-Native 安装前影响预览重设计](aa-session:ses_B0pVStujwJDPCh1U) 里选定了'))
    assert.ok(out.includes('后续在 [总管主会话](aa-session:ses_4_sBhgg2dJcl2DAp). 以及 ([跨项目调研](aa-session:ses_7gGq_gH4qvF_Ipuo)) 跟进'))
    assert.ok(out.includes('也可直达 [AI-Native 安装前影响预览重设计](aa-session:ses_B0pVStujwJDPCh1U) 或 [总管主会话](aa-session:ses_4_sBhgg2dJcl2DAp)。'))
    // Preserved untouched:
    assert.ok(out.includes('https://example.com/sessions/ses_B0pVStujwJDPCh1U'))
    assert.ok(out.includes('https://host?sid=ses_B0pVStujwJDPCh1U'))
    assert.ok(out.includes('/tmp/ses_B0pVStujwJDPCh1U/log.txt'))
    assert.ok(out.includes('ses_B0pVStujwJDPCh1U.json'))
    assert.ok(out.includes('ses_B0pVStujwJDPCh1U:42'))
    assert.ok(out.includes('foo_ses_B0pVStujwJDPCh1U'))
    assert.ok(out.includes('my-ses_B0pVStujwJDPCh1U'))
    assert.ok(out.includes('id=ses_B0pVStujwJDPCh1U'))
    assert.ok(out.includes('`curl /api/v1/sessions/ses_B0pVStujwJDPCh1U`'))
    assert.ok(out.includes('`ses_xxx`'))
    assert.ok(out.includes('[`ses_B0pVStujwJDPCh1U`](https://example.com/ok)'))
    assert.ok(out.includes('[自定义](aa-session:ses_B0pVStujwJDPCh1U)'))
    assert.ok(out.includes('const sid = "ses_B0pVStujwJDPCh1U"'))
    assert.ok(out.includes('// `ses_4_sBhgg2dJcl2DAp`'))
    assert.ok(out.includes('echo ses_7gGq_gH4qvF_Ipuo'))
  })

  it('protects unclosed streaming code fences and defers half-streamed trailing IDs', () => {
    const unclosedFence = 'Prefix `ses_ValidDone12345`\n```json\n{"sessionId": "ses_InsideStream123"'
    assert.deepEqual(extractSessionRefIds(unclosedFence, { streaming: true }), ['ses_ValidDone12345'])
    const outFence = normalizeMarkdownSessionRefs(unclosedFence, () => 'Resolved', { streaming: true })
    assert.ok(outFence.includes('[Resolved](aa-session:ses_ValidDone12345)'))
    assert.ok(outFence.includes('"ses_InsideStream123"'))

    // Bare ID still being typed at the very tail of a streaming message must not fire premature lookups.
    const halfToken = '请看 ses_HalfStrea'
    assert.deepEqual(extractSessionRefIds(halfToken, { streaming: true }), [])
    assert.equal(normalizeMarkdownSessionRefs(halfToken, () => 'Wrong', { streaming: true }), halfToken)
    // Once terminated by space/punctuation or streaming finishes, it resolves immediately.
    assert.deepEqual(extractSessionRefIds('请看 ses_HalfStrea ', { streaming: true }), ['ses_HalfStrea'])
    assert.deepEqual(extractSessionRefIds(halfToken, { streaming: false }), ['ses_HalfStrea'])
  })

  it('handles CommonMark backtick info-string rule (single-line triple-backtick inline code is not a fence)', () => {
    const segs = splitFencedCodeSegments('```ses_B0pVStujwJDPCh1U``` and `ses_4_sBhgg2dJcl2DAp`')
    assert.equal(segs.length, 1)
    assert.equal(segs[0]!.fenced, false)
    assert.deepEqual(
      extractSessionRefIds('```ses_B0pVStujwJDPCh1U``` and `ses_4_sBhgg2dJcl2DAp`'),
      ['ses_B0pVStujwJDPCh1U', 'ses_4_sBhgg2dJcl2DAp'],
    )
  })

  it('splits plain-text user messages with inline code and bare session IDs while keeping fences & URLs safe', () => {
    const input = [
      '请继续 `ses_B0pVStujwJDPCh1U` 和 ses_4_sBhgg2dJcl2DAp',
      '链接 https://example.com/ses_IgnoreUrl12345',
      '[[session:ses_Explicit123456|显式标签]]',
      '```',
      'ses_IgnoreFence123',
      '```',
    ].join('\n')
    const tokens = splitPlainTextTokensWithSessionRefs(input)
    const sessionToks = tokens.filter((tok) => tok.kind === 'session')
    assert.deepEqual(
      sessionToks.map((t) => ({ id: t.sessionId, explicit: Boolean(t.explicitLabel), label: t.label })),
      [
        { id: 'ses_B0pVStujwJDPCh1U', explicit: false, label: 'ses_B0pVStujwJDPCh1U' },
        { id: 'ses_4_sBhgg2dJcl2DAp', explicit: false, label: 'ses_4_sBhgg2dJcl2DAp' },
        { id: 'ses_Explicit123456', explicit: true, label: '显式标签' },
      ],
    )
    const urlToks = tokens.filter((tok) => tok.kind === 'url')
    assert.equal(urlToks.length, 1)
    assert.equal(urlToks[0]!.href, 'https://example.com/ses_IgnoreUrl12345')
    assert.ok(tokens.some((tok) => tok.kind === 'text' && tok.value.includes('ses_IgnoreFence123')))
  })

  it('supports wikilinks session:// normalization, optional session label resolution, and raw-ID link upgrades', () => {
    assert.equal(sessionIdFromHref('session://ses_B0pVStujwJDPCh1U'), 'ses_B0pVStujwJDPCh1U')
    assert.equal(sessionIdFromHref('session:ses_B0pVStujwJDPCh1U'), 'ses_B0pVStujwJDPCh1U')
    assert.equal(
      encodeInternalMarkdownLinks('[open](session://ses_B0pVStujwJDPCh1U)'),
      '[open](aa-session:ses_B0pVStujwJDPCh1U)',
    )
    assert.equal(
      linkifyDocRefs('[[session:ses_B0pVStujwJDPCh1U]]', { resolveSessionLabel: () => '自定义解析标题' }),
      '[自定义解析标题](#/session/ses_B0pVStujwJDPCh1U)',
    )
    // Explicit label in wikilink always takes precedence.
    assert.equal(
      linkifyDocRefs('[[session:ses_B0pVStujwJDPCh1U|原样保留]]', { resolveSessionLabel: () => '其他标题' }),
      '[原样保留](#/session/ses_B0pVStujwJDPCh1U)',
    )
    // `[[session://ses_...]]` and `[label](session:ses_...)` are extracted for lookup/tooltip enrichment.
    assert.deepEqual(
      extractSessionRefIds('参考 [[session://ses_WikiUri123456]] 与 [详情](session:ses_ColonLink12345)'),
      ['ses_WikiUri123456', 'ses_ColonLink12345'],
    )
    // Existing Markdown links whose visible label is literally the raw ID upgrade to resolved title,
    // while links with custom explicit labels keep their custom label verbatim.
    const rawIdLinks = [
      '[ses_B0pVStujwJDPCh1U](aa-session:ses_B0pVStujwJDPCh1U)',
      '[`ses_4_sBhgg2dJcl2DAp`](#/session/ses_4_sBhgg2dJcl2DAp)',
      '[自定义说明](aa-session:ses_B0pVStujwJDPCh1U)',
    ].join(' / ')
    const upgraded = normalizeMarkdownSessionRefs(rawIdLinks, (id) => (
      id === 'ses_B0pVStujwJDPCh1U' ? '安装前影响预览' : '总管主会话'
    ))
    assert.equal(
      upgraded,
      '[安装前影响预览](aa-session:ses_B0pVStujwJDPCh1U) / [总管主会话](aa-session:ses_4_sBhgg2dJcl2DAp) / [自定义说明](aa-session:ses_B0pVStujwJDPCh1U)',
    )
  })

  it('protects multi-backtick code spans, reference links, and math while still matching prose near unpaired currency', () => {
    const md = [
      'Double backtick: ``code with `ses_InsideDouble12` inside`` end.',
      'Reference link: [ses_InsideRefLnk1][ref] and [ref]: https://example.com',
      'Math spans: $ses_InlineMath12$, $$ses_DisplayMath1$$, and \\(ses_TexInline123\\) stay untouched.',
      'Single currency prose: 预算 $50，详见 ses_NearCurrency12 报告。',
      'Context transfer tag: [ses_TagBracket123 T0] 应正常渲染。',
    ].join('\n')

    assert.deepEqual(extractSessionRefIds(md), ['ses_NearCurrency12', 'ses_TagBracket123'])
    const out = normalizeMarkdownSessionRefs(md, (id) => (id === 'ses_NearCurrency12' ? '预算评估 (v2)' : '会话标签'))
    assert.ok(out.includes('``code with `ses_InsideDouble12` inside``'))
    assert.ok(out.includes('[ses_InsideRefLnk1][ref]'))
    assert.ok(out.includes('$ses_InlineMath12$'))
    assert.ok(out.includes('$$ses_DisplayMath1$$'))
    assert.ok(out.includes('\\(ses_TexInline123\\)'))
    // Parentheses inside link labels must NOT be backslash-escaped (avoids KaTeX `\(...\)` math corruption).
    assert.ok(out.includes('预算 $50，详见 [预算评估 (v2)](aa-session:ses_NearCurrency12) 报告。'))
    assert.ok(!out.includes('\\(v2\\)'))
    assert.ok(out.includes('[[会话标签](aa-session:ses_TagBracket123) T0]'))

    // Multi-backtick code span is also protected in plain-text user bubbles.
    const plainToks = splitPlainTextTokensWithSessionRefs('查看 ``code `ses_PlainDouble12` end`` 和 ses_PlainReal1234')
    const plainSessions = plainToks.filter((tok) => tok.kind === 'session')
    assert.deepEqual(plainSessions.map((s) => s.sessionId), ['ses_PlainReal1234'])
  })

  it('does not corrupt brackets/backslashes in wikilink resolved titles and handles settled streaming chunks', () => {
    const bracketTitle = 'Fix [UI] (v2) & *bold* `tag`](javascript:alert(1))'
    const wikiMd = encodeInternalMarkdownLinks(
      linkifyDocRefs('[[session:ses_Hostile1234567]]', { resolveSessionLabel: () => bracketTitle }),
    )
    assert.ok(!wikiMd.includes('\\('), 'must not emit \\( which triggers KaTeX inline math')
    assert.ok(!wikiMd.includes('\\)'), 'must not emit \\) which triggers KaTeX inline math')
    const tree = fromMarkdown(wikiMd, {
      extensions: [gfm(), math()],
      mdastExtensions: [gfmFromMarkdown(), mathFromMarkdown()],
    })
    const para = tree.children[0]!
    assert.equal(para.type, 'paragraph')
    assert.equal(para.children.length, 1)
    const link = para.children[0]!
    assert.equal(link.type, 'link')
    assert.equal(link.url, 'aa-session:ses_Hostile1234567')
    const renderedText = link.children.map((c) => ('value' in c ? c.value : '')).join('')
    assert.equal(renderedText, bracketTitle)

    // IncrementalMarkdownBlocks passes `streamingTail=false` for settled blocks so a trailing bare session ID
    // at the end of a settled paragraph resolves immediately while the active tail still defers half-streamed IDs.
    const splitter = new IncrementalMarkdownBlocks()
    const transform = (chunk: string, streamingTail = false) =>
      normalizeMarkdownSessionRefs(chunk, (id) => (id === 'ses_SettledEnd123' ? '已完结段落标题' : '未完结'), { streaming: streamingTail })
    const streamDoc = '第一段结尾 ses_SettledEnd123\n\n第二段正在流式输出 ses_HalfTail12'
    const segs = splitter.update(streamDoc, true, transform)
    assert.equal(segs.length, 2)
    assert.equal(segs[0]!.settled, true)
    assert.ok(segs[0]!.content.includes('[已完结段落标题](aa-session:ses_SettledEnd123)'))
    assert.equal(segs[1]!.settled, false)
    assert.ok(segs[1]!.content.includes('ses_HalfTail12'))
    assert.ok(!segs[1]!.content.includes('aa-session:ses_HalfTail12'))
  })
})

describe('sessionRefs: XSS, Markdown/GFM injection, and Unicode safety', () => {
  it('escapes hostile titles so mdast always produces a single literal aa-session link (paragraphs & tables)', () => {
    const hostileTitles = [
      'foo](javascript:alert(1))',
      '<img src=x onerror=alert(1)>',
      'a [b] (c) *bold* _it_ ~del~ `code` $x+y$',
      '&lt; | col | !img \\ end',
      'Check https://evil.example/phish',
      'Nested ses_Nested12345678 ref',
    ]
    for (const hostile of hostileTitles) {
      const safeLabel = formatSessionRefLabel(hostile)
      const paraMd = normalizeMarkdownSessionRefs('See `ses_B0pVStujwJDPCh1U` now.', () => safeLabel)
      const tableMd = `| ${normalizeMarkdownSessionRefs('`ses_B0pVStujwJDPCh1U`', () => safeLabel)} | ok |\n| --- | --- |`

      for (const md of [paraMd, tableMd]) {
        const tree = fromMarkdown(md, {
          extensions: [gfm(), math()],
          mdastExtensions: [gfmFromMarkdown(), mathFromMarkdown()],
        })
        const rootChild = tree.children[0]!
        const link = rootChild.type === 'table'
          ? rootChild.children[0]!.children[0]!.children[0]!
          : (rootChild.type === 'paragraph' ? rootChild.children[1]! : undefined)
        assert.equal(link?.type, 'link', `expected link node for title: ${hostile}`)
        assert.equal(link.url, 'aa-session:ses_B0pVStujwJDPCh1U')
        const literal = link.children.map((c) => ('value' in c ? c.value : '')).join('')
        assert.equal(literal, safeLabel)
      }
    }
  })

  it('strips control chars, bidi overrides, newlines, and truncates emoji without breaking surrogate pairs', () => {
    const dirty = 'Line1\nLine2\r\t\u202eHidden\u0000Tail'
    assert.equal(formatSessionRefLabel(dirty), 'Line1 Line2 Hidden Tail')
    const emojis = '🚀'.repeat(20)
    const truncated = formatSessionRefLabel(emojis, 10)
    assert.equal(Array.from(truncated).length, 10)
    assert.ok(truncated.endsWith('…'))
    assert.equal(escapeMarkdownLinkLabel('[a|b]'), '\\[a\\|b\\]')
  })
})

describe('sessionRefs: privacy masking and presentation states', () => {
  it('masks private and sensitive session titles so cross-session references never leak them', () => {
    const priv = resolveSessionRefPresentation(
      'ses_Secret12345678',
      { id: 'ses_Secret12345678', status: 'found', title: 'Top Secret Salary', privacy: 'private', state: 'idle', updatedAt: 1 },
      tZh,
    )
    assert.equal(priv.state, 'private')
    assert.equal(priv.navigable, true)
    assert.ok(!priv.label.includes('Secret Salary'))
    assert.ok(!priv.tooltip.includes('Secret Salary'))
    assert.ok(priv.label.includes('私密会话'))

    const sens = resolveSessionRefPresentation(
      'ses_Sensit12345678',
      { id: 'ses_Sensit12345678', status: 'found', title: 'API Key Rotation', privacy: 'sensitive', state: 'idle', updatedAt: 1 },
      tEn,
    )
    assert.equal(sens.state, 'private')
    assert.ok(!sens.label.includes('API Key'))
    assert.ok(!sens.tooltip.includes('API Key'))
  })

  it('formats resolved, untitled, archived, worker, loading, missing, forbidden, and unavailable states', () => {
    const resolved = resolveSessionRefPresentation(
      'ses_B0pVStujwJDPCh1U',
      { id: 'ses_B0pVStujwJDPCh1U', status: 'found', title: '方案 A 落地', state: 'running', projectName: 'AnywhereAI', updatedAt: 1 },
      tZh,
    )
    assert.equal(resolved.state, 'resolved')
    assert.equal(resolved.label, '方案 A 落地')
    assert.equal(resolved.navigable, true)
    assert.ok(resolved.tooltip.includes('AnywhereAI'))
    assert.ok(resolved.tooltip.includes('运行中'))
    assert.ok(resolved.tooltip.includes('ses_B0pVStujwJDPCh1U'))

    const untitled = resolveSessionRefPresentation(
      'ses_B0pVStujwJDPCh1U',
      { id: 'ses_B0pVStujwJDPCh1U', status: 'found', title: 'New session', state: 'idle', updatedAt: 1 },
      tZh,
    )
    assert.equal(untitled.state, 'resolved')
    assert.equal(untitled.label, '未命名会话 · PCh1U')

    const archived = resolveSessionRefPresentation(
      'ses_Archiv12345678',
      { id: 'ses_Archiv12345678', status: 'found', title: '旧版评测', state: 'archived', updatedAt: 1 },
      tZh,
    )
    assert.equal(archived.state, 'archived')
    assert.equal(archived.navigable, true)
    assert.ok(archived.tooltip.includes('已归档'))

    const worker = resolveSessionRefPresentation(
      'ses_Worker12345678',
      { id: 'ses_Worker12345678', status: 'found', title: '周报汇总', worker: true, state: 'idle', updatedAt: 1 },
      tZh,
    )
    assert.equal(worker.state, 'worker')
    assert.equal(worker.isWorker, true)

    const missing = resolveSessionRefPresentation('ses_Missing1234567', { id: 'ses_Missing1234567', status: 'missing', updatedAt: 1 }, tZh)
    assert.equal(missing.state, 'missing')
    assert.equal(missing.navigable, false)
    assert.equal(missing.label, 'ses_Missing1234567')

    const forbidden = resolveSessionRefPresentation('ses_Forbid12345678', { id: 'ses_Forbid12345678', status: 'forbidden', updatedAt: 1 }, tEn)
    assert.equal(forbidden.state, 'forbidden')
    assert.equal(forbidden.navigable, false)

    const askFork = resolveSessionRefPresentation('ses_AskFrk12345678', { id: 'ses_AskFrk12345678', status: 'unavailable', kind: 'ask-fork', updatedAt: 1 }, tZh)
    assert.equal(askFork.state, 'unavailable')
    assert.equal(askFork.navigable, false)
  })
})

describe('SessionRefRegistry: memory-first, dedup, bounded concurrency, TTL, hub isolation, and SSE sync', () => {
  it('resolves catalog hits synchronously in 0ms with zero network requests and notifies only changed IDs', () => {
    let fetches = 0
    const reg = new SessionRefRegistry({
      fetcher: async () => { fetches++; return { kind: 'missing' } },
    })
    let hitsA = 0
    let hitsB = 0
    reg.subscribe('hub1', 'ses_Alpha12345678', () => { hitsA++ })
    reg.subscribe('hub1', 'ses_Beta123456789', () => { hitsB++ })

    reg.syncCatalog(
      'hub1',
      [
        makeSession({ id: 'ses_Alpha12345678', title: 'Alpha', projectId: 'prj_1' }),
        makeSession({ id: 'ses_Beta123456789', title: 'Beta' }),
      ],
      [{ id: 'prj_1', name: 'Core' }],
    )
    assert.equal(hitsA, 1)
    assert.equal(hitsB, 1)
    assert.equal(reg.get('hub1', 'ses_Alpha12345678')?.title, 'Alpha')
    assert.equal(reg.get('hub1', 'ses_Alpha12345678')?.projectName, 'Core')

    // Requesting catalog sessions triggers 0 network fetches.
    reg.request('hub1', ['ses_Alpha12345678', 'ses_Beta123456789'])
    assert.equal(fetches, 0)

    // Updating only Alpha must NOT notify Beta's subscriber.
    reg.syncCatalog(
      'hub1',
      [
        makeSession({ id: 'ses_Alpha12345678', title: 'Alpha Renamed', projectId: 'prj_1' }),
        makeSession({ id: 'ses_Beta123456789', title: 'Beta' }),
      ],
      [{ id: 'prj_1', name: 'Core' }],
    )
    assert.equal(hitsA, 2)
    assert.equal(hitsB, 1)
  })

  it('deduplicates concurrent lookups, enforces bounded concurrency, and caches 404/403 with TTL', async () => {
    let clock = 1_000
    let active = 0
    let peakActive = 0
    const calls = new Map<string, number>()

    const reg = new SessionRefRegistry({
      now: () => clock,
      maxConcurrency: 3,
      negativeTtlMs: 60_000,
      fetcher: async (_scope, id): Promise<SessionRefFetchResult> => {
        active++
        peakActive = Math.max(peakActive, active)
        calls.set(id, (calls.get(id) ?? 0) + 1)
        await new Promise((r) => setTimeout(r, 15))
        active--
        if (id.startsWith('ses_Missing')) return { kind: 'missing' }
        if (id.startsWith('ses_Forbid')) return { kind: 'forbidden' }
        return { kind: 'found', title: `Title ${id.slice(-3)}`, state: 'archived' }
      },
    })

    const ids = [
      'ses_Arch00000001',
      'ses_Arch00000002',
      'ses_Arch00000003',
      'ses_Arch00000004',
      'ses_Arch00000005',
      'ses_Missing00001',
      'ses_Forbid000001',
    ]
    // Burst duplicate requests simultaneously.
    reg.request('hub1', ids)
    reg.request('hub1', ids)
    reg.request('hub1', ids)
    // Wait for microtask pump + bounded fetches.
    await new Promise((r) => setTimeout(r, 100))

    assert.ok(peakActive <= 3, `expected peak concurrency <= 3, got ${peakActive}`)
    for (const id of ids) {
      assert.equal(calls.get(id), 1, `expected exactly 1 fetch for ${id}`)
    }
    assert.equal(reg.get('hub1', 'ses_Arch00000001')?.title, 'Title 001')
    assert.equal(reg.get('hub1', 'ses_Missing00001')?.status, 'missing')
    assert.equal(reg.get('hub1', 'ses_Forbid000001')?.status, 'forbidden')

    // Re-requesting within TTL must NOT refetch missing/forbidden IDs.
    clock += 10_000
    reg.request('hub1', ['ses_Missing00001', 'ses_Forbid000001'])
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(calls.get('ses_Missing00001'), 1)
    assert.equal(calls.get('ses_Forbid000001'), 1)

    // After negative TTL expires, re-requesting retries cleanly.
    clock += 60_000
    reg.request('hub1', ['ses_Missing00001'])
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(calls.get('ses_Missing00001'), 2)
  })

  it('isolates hubs, respects offline state, handles SSE meta/delete, and never marks aged-out sessions deleted', async () => {
    let online = false
    let fetches = 0
    const reg = new SessionRefRegistry({
      isOnline: () => online,
      fetcher: async () => { fetches++; return { kind: 'found', title: 'Remote' } },
    })

    // Offline guard prevents requests and sets error state instead of infinite loading.
    reg.request('hubA', ['ses_Offline123456'])
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(fetches, 0)
    assert.equal(reg.get('hubA', 'ses_Offline123456')?.status, 'error')

    // Hub isolation: hubA catalog never leaks into hubB.
    reg.syncCatalog('hubA', [makeSession({ id: 'ses_SharedId12345', title: 'Hub A Private Title' })])
    assert.equal(reg.get('hubA', 'ses_SharedId12345')?.title, 'Hub A Private Title')
    assert.equal(reg.get('hubB', 'ses_SharedId12345'), undefined)

    // Live SSE meta updates title and archive state immediately.
    let notified = 0
    reg.subscribe('hubA', 'ses_SharedId12345', () => { notified++ })
    reg.applyMeta('hubA', { id: 'ses_SharedId12345', title: 'Renamed Live', state: 'archived' })
    assert.equal(notified, 1)
    assert.equal(reg.get('hubA', 'ses_SharedId12345')?.title, 'Renamed Live')
    assert.equal(reg.get('hubA', 'ses_SharedId12345')?.state, 'archived')

    // Aging out of top-100 catalog keeps resolved metadata intact (not falsely deleted or stuck in loading),
    // even for a session that had ONLY ever lived in `catalog` (never fetched on demand or updated by SSE).
    reg.syncCatalog('hubA', [makeSession({ id: 'ses_CatalogOnly123', title: 'Catalog Only Title' })])
    reg.syncCatalog('hubA', [])
    assert.equal(reg.get('hubA', 'ses_SharedId12345')?.status, 'found')
    assert.equal(reg.get('hubA', 'ses_CatalogOnly123')?.status, 'found')
    assert.equal(reg.get('hubA', 'ses_CatalogOnly123')?.title, 'Catalog Only Title')

    // Explicit SSE session_deleted immediately marks it missing.
    reg.markDeleted('hubA', 'ses_SharedId12345')
    assert.equal(reg.get('hubA', 'ses_SharedId12345')?.status, 'missing')
    assert.equal(notified, 2)

    // Explicit forbidden mark turns a known session non-navigable immediately.
    reg.markForbidden('hubA', 'ses_CatalogOnly123')
    assert.equal(reg.get('hubA', 'ses_CatalogOnly123')?.status, 'forbidden')

    // Reconnecting online retries actively subscribed `error` entries automatically.
    let retryHits = 0
    reg.subscribe('hubA', 'ses_Offline123456', () => { retryHits++ })
    online = true
    reg.retryErrors('hubA', { canFetch: true })
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(fetches, 1)
    assert.equal(reg.get('hubA', 'ses_Offline123456')?.status, 'found')
    assert.equal(reg.get('hubA', 'ses_Offline123456')?.title, 'Remote')
    assert.ok(retryHits >= 1)

    // Demo/non-fetch mode immediately marks unknown IDs missing instead of spinning.
    reg.request('demo', ['ses_NotInDemo1234'], { canFetch: false })
    assert.equal(reg.get('demo', 'ses_NotInDemo1234')?.status, 'missing')
  })
})

describe('decideSessionRefClick: safe routing and non-navigation guards', () => {
  it('blocks mis-navigation for missing, forbidden, unavailable, error, and current session, and routes worker/valid sessions', () => {
    assert.deepEqual(
      decideSessionRefClick('ses_Missing1234567', { id: 'ses_Missing1234567', status: 'missing', updatedAt: 1 }),
      { action: 'toast', i18nKey: 'chat.sessionRef.notFound' },
    )
    assert.deepEqual(
      decideSessionRefClick('ses_Forbid12345678', { id: 'ses_Forbid12345678', status: 'forbidden', updatedAt: 1 }),
      { action: 'toast', i18nKey: 'chat.sessionRef.forbidden', tone: 'danger' },
    )
    assert.deepEqual(
      decideSessionRefClick('ses_AskFrk12345678', { id: 'ses_AskFrk12345678', status: 'unavailable', kind: 'ask-fork', updatedAt: 1 }),
      { action: 'toast', i18nKey: 'chat.sessionRef.unavailable' },
    )
    assert.deepEqual(
      decideSessionRefClick('ses_ErrNet12345678', { id: 'ses_ErrNet12345678', status: 'error', updatedAt: 1 }),
      { action: 'toast', i18nKey: 'chat.sessionRef.loadError' },
    )
    assert.deepEqual(
      decideSessionRefClick('ses_Worker12345678', { id: 'ses_Worker12345678', status: 'found', title: '周报', worker: true, updatedAt: 1 }),
      { action: 'open_worker', sessionId: 'ses_Worker12345678', title: '周报' },
    )
    assert.deepEqual(
      decideSessionRefClick(
        'ses_Current1234567',
        { id: 'ses_Current1234567', status: 'found', title: 'Now', updatedAt: 1 },
        { currentSessionId: 'ses_Current1234567' },
      ),
      { action: 'toast', i18nKey: 'chat.sessionRef.alreadyHere' },
    )
    const hydrated = makeSession({ id: 'ses_CrossProj12345', title: 'Other Project', projectId: 'prj_2', state: 'archived' })
    assert.deepEqual(
      decideSessionRefClick(
        'ses_CrossProj12345',
        { id: 'ses_CrossProj12345', status: 'found', title: 'Other Project', projectId: 'prj_2', state: 'archived', session: hydrated, updatedAt: 1 },
        { currentSessionId: 'ses_Current1234567' },
      ),
      { action: 'navigate', sessionId: 'ses_CrossProj12345', session: hydrated },
    )
  })
})
