import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(here, '..')
const cacheRoot = join(webDir, 'node_modules', '.cache', 'review-comments-test')

async function loadBundled(entry: string, tag: string) {
  mkdirSync(cacheRoot, { recursive: true })
  const outFile = join(cacheRoot, `${tag}-${process.pid}.mjs`)
  await build({
    entryPoints: [resolve(webDir, entry)],
    bundle: true,
    format: 'esm',
    outfile: outFile,
    platform: 'node',
    external: ['react', 'react-dom', 'react-dom/*'],
    loader: { '.css': 'empty' },
    plugins: [{
      name: 'raw-md-stub',
      setup(b) {
        b.onResolve({ filter: /\.md\?raw$/ }, (args) => ({ path: args.path, namespace: 'raw-md-stub' }))
        b.onLoad({ filter: /.*/, namespace: 'raw-md-stub' }, () => ({ contents: 'export default ""', loader: 'js' }))
      },
    }],
    logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
  })
  return import(`${pathToFileURL(outFile).href}?t=${Date.now()}`)
}

test('reviewComments domain helpers: normalize, group by file, deduplicate quotes, and resolve Markdown source lines accurately', async () => {
  const mod = await loadBundled('src/features/chat/reviewComments.ts', 'review-comments')

  const comments = mod.normalizeReviewComments([
    { id: 'rc_1', path: 'docs/paper_outline.md', lineStart: 69, quote: '暂定题目', comment: '换一个标题' },
    { id: 'rc_2', path: 'src/rl/trainer.py', lineStart: 20, lineEnd: 18, quote: 'fork_count', comment: '检查边界' },
    { id: 'rc_1', path: 'docs/paper_outline.md', quote: 'dup', comment: 'ignored dup' },
    { id: 'rc_bad', path: 'docs/paper_outline.md', quote: 'x', comment: '   ' },
  ])
  assert.equal(comments.length, 2)
  assert.equal(comments[1].lineStart, 18)
  assert.equal(comments[1].lineEnd, 20)
  assert.equal(mod.formatAnnotationLocation(comments[0]), 'L69')
  assert.equal(mod.formatAnnotationLocation(comments[1]), 'L18-L20')
  assert.equal(mod.formatAnnotationLocation({ page: 3 }), 'P.3')
  assert.equal(mod.formatCommentCountLabel(1), '1 Comment')
  assert.equal(mod.formatCommentCountLabel(5), '5 Comments')

  const groups = mod.groupReviewCommentsByFile(comments)
  assert.equal(groups.length, 2)
  assert.equal(groups[0].fileName, 'paper_outline.md')
  assert.equal(groups[1].fileName, 'trainer.py')

  // Quote deduplication
  const q1 = { id: 'q1', path: 'docs/paper_outline.md', lineStart: 19, quote: '双重稀疏' }
  const after1 = mod.appendUniqueQuoteRef([], q1)
  const after2 = mod.appendUniqueQuoteRef(after1, { ...q1, id: 'q2' })
  assert.equal(after2.length, 1)

  // Markdown source line resolution
  const md = [
    '# 论文大纲',
    '',
    '- **P1 | 背景**',
    '  - 直接套用平面 RL 难以收敛。',
    '- **P2 | 核心矛盾**',
    '  - 使用标准轨迹级 RL（GRPO）训练自主上下文管理时，会面临严重的**双重稀疏（double sparsity）**。',
    '  - 终局标量对单次编辑动作的信噪比极低，',
    '    普通 GRPO 很难为上下文编辑分配低方差信用信号。',
    '> 暂定题目：Tree-SCL',
  ].join('\n')

  assert.deepEqual(mod.resolveMarkdownSourceLines(md, '平面 RL'), { lineStart: 4 })
  assert.deepEqual(mod.resolveMarkdownSourceLines(md, '训练自主上下文管理时'), { lineStart: 6 })
  assert.deepEqual(mod.resolveMarkdownSourceLines(md, '终局标量对单次编辑动作的信噪比极低， 普通 GRPO 很难'), { lineStart: 7, lineEnd: 8 })
  assert.deepEqual(mod.resolveMarkdownSourceLines(md, '暂定题目：Tree-SCL'), { lineStart: 9 })
})

test('Draft persistence and Transcript folding preserve reviewComments and quoteRefs cleanly', async () => {
  const runsMod = await loadBundled('src/features/chat/useChatRuns.ts', 'use-chat-runs')
  const evMod = await loadBundled('src/lib/agentEvents.ts', 'agent-events')

  const draft = {
    text: '根据我的评论，改一下大纲',
    attachments: [],
    reviewComments: [
      { id: 'rc_69', path: 'docs/paper_outline.md', fileName: 'paper_outline.md', lineStart: 69, quote: '暂定题目', comment: '换一个标题' },
    ],
    quoteRefs: [
      { id: 'qr_19', path: 'docs/paper_outline.md', fileName: 'paper_outline.md', lineStart: 19, lineEnd: 22, quote: '双重稀疏' },
    ],
  }
  const stored = runsMod.serializeDraftForStorage(draft)
  const restored = runsMod.normalizeLoadedDraft(stored)
  assert.equal(restored.reviewComments?.length, 1)
  assert.equal(restored.reviewComments?.[0]?.comment, '换一个标题')
  assert.equal(restored.quoteRefs?.length, 1)
  assert.equal(restored.quoteRefs?.[0]?.lineEnd, 22)

  // restoreDraftInRecord restores comment-only drafts even when text is empty
  const commentOnly = { text: '', attachments: [], reviewComments: draft.reviewComments }
  const nextRec = runsMod.restoreDraftInRecord({}, 'ses_1', commentOnly)
  assert.equal(nextRec.ses_1?.reviewComments?.length, 1)

  // foldEvents keeps reviewComments & quoteRefs on TNode(k='user')
  const folded = evMod.foldEvents([
    {
      t: 'user',
      id: 'u_1',
      text: '[Anywhere Pre-Turn Context]\n[File Review Comments]\n...\n[/Anywhere Pre-Turn Context]\n\n根据我的评论，改一下大纲',
      at: 1730000000000,
      reviewComments: draft.reviewComments,
      quoteRefs: draft.quoteRefs,
    },
  ])
  assert.equal(folded.nodes.length, 1)
  assert.equal(folded.nodes[0].k, 'user')
  assert.equal(folded.nodes[0].text, '根据我的评论，改一下大纲')
  assert.equal(folded.nodes[0].reviewComments?.length, 1)
  assert.equal(folded.nodes[0].quoteRefs?.length, 1)

  // Empty user text + reviewComments survives serialize/normalize/fold cleanly
  const emptyTextFolded = evMod.foldEvents([
    {
      t: 'user',
      id: 'u_2',
      text: '',
      at: 1730000000100,
      reviewComments: draft.reviewComments,
    },
  ])
  assert.equal(emptyTextFolded.nodes.length, 1)
  assert.equal(emptyTextFolded.nodes[0].text, '')
  assert.equal(emptyTextFolded.nodes[0].reviewComments?.length, 1)
})
