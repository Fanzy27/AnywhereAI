// Self-check for the live document editor's pure helpers (src/pages/docs/liveEdit.ts) and block line ranges (markdown.tsx parseLines).
// Run: node scripts/live-edit.mjs. Bundles TS in memory with esbuild.
import { build } from 'esbuild'
import assert from 'node:assert/strict'

const load = async (rel) => {
  const out = await build({ entryPoints: [new URL(rel, import.meta.url).pathname], bundle: true, format: 'esm', write: false, platform: 'node', logLevel: 'silent', define: { 'import.meta.env': '{}' } })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64'))
}
const L = await load('../src/pages/docs/liveEdit.ts')
const T = await load('../../packages/docs/src/mdTodos.ts')
const LD = await load('../src/lib/api/docBackend.ts')
const M = await load('../src/pages/docs/docMedia.ts')

let n = 0
const ok = (name, fn) => { fn(); n++; console.log('✓ ' + name) }

const todoLine = '- [ ] 补交叉实验 @due(2026-11-20) <!-- todo:t1 state=running sessions=se_cc1 -->'
ok('machine comments are split off and put back byte-for-byte', () => {
  const h = L.splitHidden(todoLine)
  assert.equal(h.text, '- [ ] 补交叉实验 @due(2026-11-20)')
  assert.equal(h.text + h.tail, todoLine)
  assert.equal(L.joinHidden(h.text, h.tail), todoLine)
  assert.equal(L.joinHidden('- [ ] 补交叉实验和消融 @due(2026-11-20)', h.tail), '- [ ] 补交叉实验和消融 @due(2026-11-20) <!-- todo:t1 state=running sessions=se_cc1 -->')
  const agent = '一段话 <!-- agent:整理@35m -->'
  assert.deepEqual(L.splitHidden(agent), { text: '一段话', tail: ' <!-- agent:整理@35m -->' })
  // a comment in the middle of the text is prose, not a tail
  const mid = 'a <!-- todo:x --> b'
  assert.deepEqual(L.splitHidden(mid), { text: mid, tail: '' })
  // two trailing comments both hide; the text between them would not
  assert.equal(L.splitHidden('x <!-- event:e1 --> <!-- agent:a@1m -->').text, 'x')
  assert.equal(L.splitHidden('<!-- todo:x -->').tail, '')
})
ok('an edited todo keeps its id: mdTodos still parses the same todo', () => {
  const h = L.splitHidden(todoLine)
  const edited = L.joinHidden(h.text.replace('补交叉实验', '补交叉实验（第二轮）'), h.tail)
  const before = T.parseTodos('inbox/tasks', todoLine)[0], after = T.parseTodos('inbox/tasks', edited)[0]
  assert.equal(after.id, before.id)
  assert.equal(after.state, 'running')
  assert.deepEqual(after.sessionIds, ['se_cc1'])
  assert.equal(after.text, '补交叉实验（第二轮）')
})
ok('tails follow their lines across inserts, splits and deletes', () => {
  const prev = ['- [ ] a', '- [ ] b', '- [ ] c'], tails = [' <!-- todo:a -->', ' <!-- todo:b -->', ' <!-- todo:c -->']
  assert.deepEqual(L.remapTails(prev, tails, ['- [ ] a', '- [ ] new', '- [ ] b', '- [ ] c']), [tails[0], '', tails[1], tails[2]])
  assert.deepEqual(L.remapTails(prev, tails, ['- [ ] a', '- [ ] c']), [tails[0], tails[2]])
  assert.deepEqual(L.remapTails(['- [ ] ab'], [' <!-- todo:x -->'], ['- [ ] a', '- [ ] b']), [' <!-- todo:x -->', ''])
  assert.deepEqual(L.remapTails(['abc'], [' <!-- todo:x -->'], ['']), [' <!-- todo:x -->'])   // kept while the line is momentarily empty
  assert.equal(L.joinHidden('', ' <!-- todo:x -->'), '')                                 // … but not written
})
ok('three-way merge: edits on different lines both apply; the same line conflicts', () => {
  const base = 'a\nb\nc\nd'
  assert.equal(L.merge3(base, 'a\nB\nc\nd', 'a\nb\nc\nD'), 'a\nB\nc\nD')
  assert.equal(L.merge3(base, 'a\nb\nc\nD', 'A\nb\nc\nd'), 'A\nb\nc\nD')
  assert.equal(L.merge3(base, 'a\nB\nc\nd', 'a\nb2\nc\nd'), null)
  assert.equal(L.merge3(base, base, 'x'), 'x')
  assert.equal(L.merge3(base, 'x', base), 'x')
  assert.equal(L.merge3(base, 'a\nb\nc\nd\ne', 'a\nb\nc\nd\nf'), null)   // both appended: order unknown
  assert.equal(L.merge3(base, 'a\nB\nc\nd', 'a\nb\nc\nd\nz'), 'a\nB\nc\nd\nz')
})
ok('multi-hunk merge3: disjoint multi-hunk edits, convergent identical hunks, and overlap/insert conflicts', () => {
  const base = 'L1\nL2\nL3\nL4\nL5\nL6'
  // mine edits L2 & L5, theirs edits L3 in between (interleaved disjoint hunks)
  assert.equal(
    L.merge3(base, 'L1\nM2\nL3\nL4\nM5\nL6', 'L1\nL2\nT3\nL4\nL5\nL6'),
    'L1\nM2\nT3\nL4\nM5\nL6',
  )
  // both sides insert and delete in disjoint regions
  assert.equal(
    L.merge3(base, 'L1\nM_ins\nL2\nL3\nL4\nL5', 'L1\nL2\nL3\nT4\nL5\nL6\nT_end'),
    'L1\nM_ins\nL2\nL3\nT4\nL5\nT_end',
  )
  // convergent identical hunk on L2 + disjoint edit on L5
  assert.equal(
    L.merge3(base, 'L1\nSAME\nL3\nL4\nM5\nL6', 'L1\nSAME\nL3\nL4\nL5\nL6'),
    'L1\nSAME\nL3\nL4\nM5\nL6',
  )
  // convergent identical insertion at same line + disjoint edit
  assert.equal(
    L.merge3(base, 'L1\nINS\nL2\nL3\nL4\nL5\nL6', 'L1\nINS\nL2\nL3\nT4\nL5\nL6'),
    'L1\nINS\nL2\nL3\nT4\nL5\nL6',
  )
  // differing insertions at exact same line -> null
  assert.equal(
    L.merge3(base, 'L1\nINS_M\nL2\nL3\nL4\nL5\nL6', 'L1\nINS_T\nL2\nL3\nL4\nL5\nL6'),
    null,
  )
  // overlapping multi-line replacement vs inner insertion -> null
  assert.equal(
    L.merge3(base, 'L1\nL2\nINS\nL3\nL4\nL5\nL6', 'L1\nREPLACED_23\nL4\nL5\nL6'),
    null,
  )
  // one overlapping hunk among multiple disjoint hunks still returns null
  assert.equal(
    L.merge3(base, 'L1\nM2\nL3\nL4\nM5\nL6', 'L1\nT2\nL3\nL4\nL5\nL6'),
    null,
  )
})
ok('relocate finds the block nearest to where it was', () => {
  assert.equal(L.relocate(['x', 'p', 'y', 'p'], ['p'], 3), 3)
  assert.equal(L.relocate(['new', 'x', 'p'], ['p'], 1), 2)
  assert.equal(L.relocate(['x'], ['gone'], 0), -1)
})
ok('caret lands where the rendered text was clicked', () => {
  assert.equal(L.caretFromRendered('## 目标', ''), 3)
  assert.equal(L.caretFromRendered('## 项目目标', '项目'), 5)
  assert.equal(L.caretFromRendered('- [ ] 写 **周报** 草稿', '写 周报'), '- [ ] 写 **周报'.length)
  assert.equal(L.caretFromRendered('见 [[projects/alpha|Alpha]] 的说明', '见 Alpha'), '见 [[projects/alpha|Alpha'.length)
})
ok('Enter in a list item continues the list; Enter on an empty item ends it', () => {
  assert.deepEqual(L.splitListItem('- [x] 读论文后半', 7), { current: '- [x] 读', next: '- [ ] 论文后半', nextCaret: 6 })
  assert.deepEqual(L.splitListItem('3. 第三步', 6), { current: '3. 第三步', next: '4. ', nextCaret: 3 })
  assert.deepEqual(L.splitListItem('  - [ ] ', 8), { end: '  ' })
  assert.deepEqual(L.splitListItem('- [ ] 写回复 @due(2026-12-01)', 0), { above: '- [ ] ' })
  assert.deepEqual(L.splitListItem('- [ ] 写回复', 6), { above: '- [ ] ' })
})
ok('checkbox toggle flips only the box', () => {
  assert.equal(L.toggleTaskLine(todoLine), todoLine.replace('[ ]', '[x]'))
  assert.equal(L.toggleTaskLine(L.toggleTaskLine(todoLine)), todoLine)
  assert.equal(L.toggleTaskLine('普通一行 [ ]'), '普通一行 [ ]')
})
ok('only issues the edit introduced block autosave', () => {
  const base = [{ code: 'E_SECTION_MISSING', params: { zh: '目标' } }]
  assert.deepEqual(L.newIssues(base, base), [])
  assert.equal(L.newIssues([...base, { code: 'E_TASK_FORMAT', params: { found: '- [ ]' } }], base).length, 1)
})
ok('isConcreteTargetPath rejects template placeholders and accepts concrete shard paths', () => {
  assert.equal(LD.isConcreteTargetPath('journal/2026/11/2026-11-28', 'journal/2026-11-28'), true)
  assert.equal(LD.isConcreteTargetPath('calendar/YYYY-MM', 'calendar/bad'), false)
  assert.equal(LD.isConcreteTargetPath('journal/YYYY/YYYY-Www', 'journal/2026-W48'), false)
  assert.equal(LD.isConcreteTargetPath('journal/2026/11/2026-11-28', 'journal/2026/11/2026-11-28'), false)
  assert.equal(LD.isConcreteTargetPath('', 'journal/bad'), false)
  assert.equal(LD.isConcreteTargetPath(undefined, 'journal/bad'), false)
})
ok('docMedia parses standard Markdown and Obsidian image embeds', () => {
  assert.deepEqual(M.parseObsidianImageSpec('notes/assets/v3.png'), { target: 'notes/assets/v3.png' })
  assert.deepEqual(M.parseObsidianImageSpec('notes/assets/v3.png|500'), { target: 'notes/assets/v3.png', width: 500 })
  assert.deepEqual(M.parseObsidianImageSpec('notes/assets/v3.png|500x300'), { target: 'notes/assets/v3.png', width: 500, height: 300 })
  assert.deepEqual(M.parseObsidianImageSpec('notes/assets/v3.png|深色截图|640'), { target: 'notes/assets/v3.png', alias: '深色截图', width: 640 })

  const md = M.parseStandaloneImageLine('![v3 深色桌面截图|600](notes/assets/v3-dark-desktop-chat3.png "桌面端")')
  assert.deepEqual(md, { src: 'notes/assets/v3-dark-desktop-chat3.png', alt: 'v3 深色桌面截图', title: '桌面端', width: 600, wikilink: false })

  const wiki = M.parseStandaloneImageLine('![[notes/assets/v3-dark-desktop-chat3.png]]')
  assert.deepEqual(wiki, { src: 'notes/assets/v3-dark-desktop-chat3.png', alt: '', wikilink: true })

  // Non-image wikilink embeds must not be treated as standalone images
  assert.equal(M.parseStandaloneImageLine('![[projects/alpha#goal]]'), null)
  assert.equal(M.parseStandaloneImageLine('prefix ![a](x.png)'), null)
})
ok('docMedia classifies image sources and blocks unsafe schemes', () => {
  assert.deepEqual(M.classifyImageSource('notes/assets/v3.png', 'notes/test'), { kind: 'vault', path: 'notes/assets/v3.png', fromDoc: 'notes/test' })
  assert.deepEqual(M.classifyImageSource('./assets/v3.png', 'notes/test'), { kind: 'vault', path: 'notes/assets/v3.png', fromDoc: 'notes/test' })
  assert.deepEqual(M.classifyImageSource('../assets/v3.png', 'notes/sub/test'), { kind: 'vault', path: 'notes/assets/v3.png', fromDoc: 'notes/sub/test' })
  assert.equal(M.classifyImageSource('../../../etc/passwd', 'notes/test').kind, 'invalid')
  assert.deepEqual(M.classifyImageSource('/api/v1/attachments/att_123', 'notes/test'), { kind: 'attachment', id: 'att_123', ref: '/api/v1/attachments/att_123' })
  assert.deepEqual(M.classifyImageSource('/api/v1/docs/assets/notes/assets/v3.png', 'notes/test'), { kind: 'vault', path: 'notes/assets/v3.png', fromDoc: 'notes/test' })
  assert.deepEqual(M.classifyImageSource('https://example.com/a.png'), { kind: 'external', url: 'https://example.com/a.png' })
  assert.equal(M.classifyImageSource('data:image/png;base64,iVBORw0KGgo=').kind, 'data')
  assert.equal(M.classifyImageSource('data:image/svg+xml;base64,PHN2Zz4=').kind, 'invalid')
  assert.equal(M.classifyImageSource('data:text/html,<script>alert(1)</script>').kind, 'invalid')
  assert.equal(M.classifyImageSource('javascript:alert(1)').kind, 'invalid')
})
ok('docMedia rewrites external HTML links while preserving internal #anchor links and inlines local imgs', () => {
  const html = '<a href="#s11">TOC</a><a href="https://example.com">Ext</a><img src="notes/assets/a.png"><img src="https://cdn.example.com/b.png">'
  const linked = M.rewriteHtmlExternalLinks(html)
  assert.ok(linked.includes('<a href="#s11">TOC</a>'))
  assert.ok(linked.includes('href="https://example.com" target="_blank" rel="noopener noreferrer"'))
  assert.deepEqual(M.findHtmlLocalImgRefs(html, 'notes/plan.html'), ['notes/assets/a.png'])
  const inlined = M.inlineHtmlImgDataUrls(linked, new Map([['notes/assets/a.png', 'data:image/png;base64,AAAA']]))
  assert.ok(inlined.includes('<img src="data:image/png;base64,AAAA">'))
  assert.ok(inlined.includes('<img src="https://cdn.example.com/b.png">'))
})
ok('liveEdit plainMap handles inline images and wikilink embeds', () => {
  const p = L.plainMap('看图 ![截图](notes/assets/a.png) 和 ![[notes/assets/b.png|图B]] 结束')
  assert.equal(p.plain, '看图 截图 和 图B 结束')
})
console.log(`live-edit: ${n} checks passed`)
