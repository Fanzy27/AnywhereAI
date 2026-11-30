import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  MAX_BROWSER_TABS,
  activeBrowserTabCount,
  addBlankBrowserTab,
  browserTabLabel,
  closeBrowserTab,
  createInitialBrowserTabs,
  makeBrowserTabId,
  normalizeComparableUrl,
  openBrowserUrlTab,
  selectBrowserTab,
  updateBrowserTabState,
} from '../src/features/inspector/browserTabs.ts'
import { normalizeMarkdownBareUrls, splitTextUrls, trimBareUrlToken } from '../src/features/chat/urlLinks.ts'

describe('browserTabs multi-tab model', () => {
  it('generates host-safe tab IDs for arbitrary session IDs', () => {
    const id = makeBrowserTabId('dev:01/weird.session name#' + 'x'.repeat(80), 42)
    assert.match(id, /^[A-Za-z0-9_-]{1,100}$/)
  })

  it('reuses initial blank tab, opens new tabs for distinct URLs, and deduplicates normalized URLs', () => {
    let st = createInitialBrowserTabs('ses_1')
    assert.equal(st.tabs.length, 1)
    assert.equal(activeBrowserTabCount(st.tabs), 0)

    // First URL replaces the empty initial tab cleanly (no stray blank tab left behind).
    let res = openBrowserUrlTab(st, 'ses_1', 'https://example.com')
    assert.equal(res.limitReached, false)
    st = res.state
    assert.equal(st.tabs.length, 1)
    assert.equal(st.tabs[0]!.initialUrl, 'https://example.com')
    assert.equal(activeBrowserTabCount(st.tabs), 1)

    // Second distinct URL appends a second tab and activates it while preserving tab 1.
    res = openBrowserUrlTab(st, 'ses_1', 'https://docs.example.org/guide')
    st = res.state
    assert.equal(st.tabs.length, 2)
    assert.equal(st.activeId, st.tabs[1]!.id)
    assert.equal(activeBrowserTabCount(st.tabs), 2)

    // Clicking the first URL again (with trailing slash difference) activates tab 1 without duplicating.
    res = openBrowserUrlTab(st, 'ses_1', 'https://example.com/')
    st = res.state
    assert.equal(st.tabs.length, 2)
    assert.equal(st.activeId, st.tabs[0]!.id)
    assert.equal(normalizeComparableUrl('https://example.com'), normalizeComparableUrl('https://example.com/'))

    // Guest target=_blank (`reuseExisting: false`) still opens a new tab even for the same URL.
    res = openBrowserUrlTab(st, 'ses_1', 'https://example.com/', { reuseExisting: false })
    st = res.state
    assert.equal(st.tabs.length, 3)
    assert.equal(st.activeId, st.tabs[2]!.id)
  })

  it('enforces MAX_BROWSER_TABS and reuses blank tabs when full', () => {
    let st = createInitialBrowserTabs('ses_limit', 'https://site1.example.com')
    for (let i = 2; i <= MAX_BROWSER_TABS; i++) {
      const res = openBrowserUrlTab(st, 'ses_limit', `https://site${i}.example.com`)
      assert.equal(res.limitReached, false)
      st = res.state
    }
    assert.equal(st.tabs.length, MAX_BROWSER_TABS)

    const overflowAdd = addBlankBrowserTab(st, 'ses_limit')
    assert.equal(overflowAdd.limitReached, true)
    assert.equal(overflowAdd.state.tabs.length, MAX_BROWSER_TABS)

    const overflowUrl = openBrowserUrlTab(st, 'ses_limit', 'https://overflow.example.com')
    assert.equal(overflowUrl.limitReached, true)
    assert.equal(overflowUrl.state.tabs.length, MAX_BROWSER_TABS)

    // Closing one tab and adding a blank tab allows reusing that blank tab when full.
    st = closeBrowserTab(st, 'ses_limit', st.tabs[0]!.id)
    assert.equal(st.tabs.length, MAX_BROWSER_TABS - 1)
    st = addBlankBrowserTab(st, 'ses_limit').state
    assert.equal(st.tabs.length, MAX_BROWSER_TABS)
    st = selectBrowserTab(st, st.tabs[0]!.id)
    const reused = openBrowserUrlTab(st, 'ses_limit', 'https://reused.example.com')
    assert.equal(reused.limitReached, false)
    assert.equal(reused.state.tabs.length, MAX_BROWSER_TABS)
    assert.equal(reused.state.tabs.find((t) => t.id === reused.state.activeId)?.initialUrl, 'https://reused.example.com')
  })

  it('closes active tab by activating neighbor and replaces the last tab with a fresh blank tab', () => {
    let st = createInitialBrowserTabs('ses_close', 'https://a.example.com')
    st = openBrowserUrlTab(st, 'ses_close', 'https://b.example.com').state
    st = openBrowserUrlTab(st, 'ses_close', 'https://c.example.com').state
    const [a, b, c] = st.tabs

    // Select middle tab B, close B -> activates right neighbor C.
    st = selectBrowserTab(st, b!.id)
    st = closeBrowserTab(st, 'ses_close', b!.id)
    assert.deepEqual(st.tabs.map((t) => t.id), [a!.id, c!.id])
    assert.equal(st.activeId, c!.id)

    // Close rightmost tab C -> activates left neighbor A.
    st = closeBrowserTab(st, 'ses_close', c!.id)
    assert.deepEqual(st.tabs.map((t) => t.id), [a!.id])
    assert.equal(st.activeId, a!.id)

    // Close the final remaining tab -> replaces with one fresh blank tab.
    st = closeBrowserTab(st, 'ses_close', a!.id)
    assert.equal(st.tabs.length, 1)
    assert.notEqual(st.tabs[0]!.id, a!.id)
    assert.equal(st.tabs[0]!.initialUrl, '')
  })

  it('updates tab metadata and formats labels with title -> hostname -> empty fallback', () => {
    let st = createInitialBrowserTabs('ses_meta')
    const id = st.tabs[0]!.id
    assert.equal(browserTabLabel(st.tabs[0]!, 'New tab'), 'New tab')

    st = updateBrowserTabState(st, id, { url: 'https://docs.example.org/api', loading: true })
    assert.equal(browserTabLabel(st.tabs[0]!, 'New tab'), 'docs.example.org')

    st = updateBrowserTabState(st, id, { title: 'API Reference', loading: false })
    assert.equal(browserTabLabel(st.tabs[0]!, 'New tab'), 'API Reference')

    // No-op patch preserves reference identity.
    assert.equal(updateBrowserTabState(st, id, { title: 'API Reference', loading: false }), st)
  })
})

describe('chat URL extraction and CJK-safe Markdown bare URL normalization', () => {
  it('splits plain text URLs while stripping trailing CJK/ASCII punctuation and keeping balanced parens', () => {
    assert.deepEqual(trimBareUrlToken('https://en.wikipedia.org/wiki/Foo_(bar)).'), {
      url: 'https://en.wikipedia.org/wiki/Foo_(bar)',
      trailing: ').',
    })
    assert.deepEqual(splitTextUrls('请查看 https://example.com/docs，以及 https://en.wikipedia.org/wiki/Test_(unit)。'), [
      { kind: 'text', value: '请查看 ' },
      { kind: 'url', href: 'https://example.com/docs', label: 'https://example.com/docs' },
      { kind: 'text', value: '，以及 ' },
      { kind: 'url', href: 'https://en.wikipedia.org/wiki/Test_(unit)', label: 'https://en.wikipedia.org/wiki/Test_(unit)' },
      { kind: 'text', value: '。' },
    ])
    assert.deepEqual(splitTextUrls('No links here'), [{ kind: 'text', value: 'No links here' }])
  })

  it('wraps CJK-adjacent bare Markdown URLs without touching code blocks, inline code, or existing links', () => {
    assert.equal(
      normalizeMarkdownBareUrls('文档地址：https://example.com/docs。'),
      '文档地址：<https://example.com/docs>。',
    )
    assert.equal(
      normalizeMarkdownBareUrls('查看 https://example.com/docs，然后继续'),
      '查看 <https://example.com/docs>，然后继续',
    )
    assert.equal(
      normalizeMarkdownBareUrls('（https://example.com/a）'),
      '（<https://example.com/a>）',
    )
    // Existing Markdown links, angle autolinks, inline code, and fenced code stay verbatim.
    const preserved = [
      '参考 [https://example.com/label](https://example.com/dest) 和 <https://example.com/angle>',
      '行内代码 `https://example.com/code` 不改动',
      '```txt\n中文 https://example.com/fence。\n```',
    ].join('\n')
    assert.equal(normalizeMarkdownBareUrls(preserved), preserved)
    // Pure ASCII text is untouched.
    assert.equal(normalizeMarkdownBareUrls('See https://example.com/docs.'), 'See https://example.com/docs.')
  })
})
