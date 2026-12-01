import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  isHtmlDocPath,
  isImageAssetPath,
  imageMimeFromPath,
  vaultDiskPathOf,
  extractHtmlTitle,
  replaceHtmlTitle,
  extractHtmlHeadings,
  stripHtmlToText,
  htmlHasScripts,
  normalizeExternalPath,
  withBodyNodes,
  buildIndex,
  validate,
} from '../dist/index.js'

test('isHtmlDocPath / isImageAssetPath / vaultDiskPathOf', () => {
  assert.equal(isHtmlDocPath('notes/plan.html'), true)
  assert.equal(isHtmlDocPath('notes/PLAN.HTM'), true)
  assert.equal(isHtmlDocPath('notes/plan'), false)
  assert.equal(isHtmlDocPath('notes/plan.md'), false)

  assert.equal(isImageAssetPath('notes/assets/v3-dark-desktop-chat3.png'), true)
  assert.equal(isImageAssetPath('assets/pic.WEBP'), true)
  assert.equal(isImageAssetPath('assets/logo.svg'), true)
  assert.equal(isImageAssetPath('notes/plan.html'), false)
  assert.equal(imageMimeFromPath('a/b/c.jpg'), 'image/jpeg')

  assert.equal(vaultDiskPathOf('notes/hello'), 'notes/hello.md')
  assert.equal(vaultDiskPathOf('AGENTS.md'), 'AGENTS.md')
  assert.equal(vaultDiskPathOf('projects/AGENTS.md'), 'projects/AGENTS.md')
  assert.equal(vaultDiskPathOf('notes/plan.html'), 'notes/plan.html')
})

test('extractHtmlTitle, replaceHtmlTitle, extractHtmlHeadings, stripHtmlToText, htmlHasScripts', () => {
  const html = `<!DOCTYPE html>
<html><head><title>AnywhereAI 平台方案 v1.3</title>
<style>body { color: #333; } /* comment */</style>
</head><body>
<h1>Ignored for title</h1>
<h2 id="s1">1. 总体架构</h2>
<p>核心结论 &amp; 亮点。</p>
<h3 id="s1-1">1.1 模块划分</h3>
<script>console.log("hi")</script>
</body></html>`

  assert.equal(extractHtmlTitle(html, 'notes/plan.html'), 'AnywhereAI 平台方案 v1.3')
  assert.equal(extractHtmlTitle('<h1>只有 H1</h1>', 'notes/only-h1.html'), '只有 H1')
  assert.equal(extractHtmlTitle('<p>No title</p>', 'notes/demo-page.html'), 'demo-page')

  const renamed = replaceHtmlTitle(html, '新方案 <v2>')
  assert.ok(renamed.includes('<title>新方案 &lt;v2&gt;</title>'))

  const headings = extractHtmlHeadings(html)
  assert.deepEqual(headings, [
    { level: 2, text: '1. 总体架构', id: 's1' },
    { level: 3, text: '1.1 模块划分', id: 's1-1' },
  ])

  const plain = stripHtmlToText(html)
  assert.ok(plain.includes('核心结论 & 亮点'))
  assert.ok(!plain.includes('color: #333'))
  assert.ok(!plain.includes('console.log'))

  assert.equal(htmlHasScripts(html), true)
  assert.equal(htmlHasScripts('<!doctype html><html><body><p>Static</p></body></html>'), false)
  assert.equal(htmlHasScripts('<button onclick="alert(1)">x</button>'), true)
})

test('allFiles, mdIndex, and validate handle HTML documents cleanly', () => {
  assert.equal(normalizeExternalPath('notes/report.html'), 'notes/report.html')
  assert.equal(normalizeExternalPath('notes/report.md'), 'notes/report')

  const html = '<!doctype html><html><head><title>报告</title></head><body><p>- [ ] not a markdown todo</p></body></html>'
  const tree = withBodyNodes([], ['notes/report.html'], () => html, 'zh')
  const folder = tree.find((n) => n.path === 'notes')
  assert.ok(folder)
  const doc = folder.children?.find((n) => n.path === 'notes/report.html')
  assert.equal(doc?.type, 'html')
  assert.equal(doc?.title, '报告')

  const idx = buildIndex([{ path: 'notes/report.html', type: 'html', title: '报告' }], () => html)
  assert.equal(idx.todos.length, 0)
  assert.equal(idx.events.length, 0)

  const issues = validate(html, { path: 'notes/report.html', source: 'human', receipts: [], getBody: () => undefined })
  assert.equal(issues.length, 0)
})
