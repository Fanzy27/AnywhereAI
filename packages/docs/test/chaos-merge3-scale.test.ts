import { test } from 'node:test'
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { merge3, shapeTree, buildIndex, parseTodos, planObsidianImport } from '../src/index.ts'
import type { DocNode } from '../src/types.ts'

test('merge3 chaos: concurrent todo toggles, pure insertions, CRLF, and disjoint multi-hunk edits preserve invariants', () => {
  const base = [
    '---',
    'type: project',
    'created: 2026-12-01',
    '---',
    '# Chaos Project',
    '',
    '## Summary',
    'Initial summary line.',
    '',
    '## Todos',
    '- [ ] Task 1 <!-- todo:t1 by=human -->',
    '- [ ] Task 2 <!-- todo:t2 by=human -->',
    '- [ ] Task 3 <!-- todo:t3 by=agent -->',
    '',
    '## Notes',
    'Note line A',
    'Note line B',
    '',
  ].join('\n')

  // Writer A toggles Task 1, Writer B toggles Task 3 and appends Task 4
  const mine = base.replace('- [ ] Task 1', '- [x] Task 1')
  const theirs = base
    .replace('- [ ] Task 3', '- [x] Task 3')
    .replace('- [x] Task 3 <!-- todo:t3 by=agent -->', '- [x] Task 3 <!-- todo:t3 by=agent -->\n- [ ] Task 4 <!-- todo:t4 by=human -->')

  const merged = merge3(base, mine, theirs, { mergePureInsertions: true })
  assert.ok(merged !== null, 'disjoint todo toggles + append must merge cleanly')
  const todos = parseTodos('projects/chaos', merged)
  assert.equal(todos.length, 4)
  assert.equal(todos.find((t) => t.id === 't1')?.done, true)
  assert.equal(todos.find((t) => t.id === 't2')?.done, false)
  assert.equal(todos.find((t) => t.id === 't3')?.done, true)
  assert.equal(todos.find((t) => t.id === 't4')?.done, false)

  // Both writers toggle the SAME todo identically + make disjoint edits elsewhere -> convergent merge
  const mineSame = base.replace('- [ ] Task 2', '- [x] Task 2').replace('Note line A', 'Note line A (mine)')
  const theirsSame = base.replace('- [ ] Task 2', '- [x] Task 2').replace('Note line B', 'Note line B (theirs)')
  const mergedSame = merge3(base, mineSame, theirsSame, { mergePureInsertions: true })
  assert.ok(mergedSame !== null)
  assert.ok(mergedSame.includes('- [x] Task 2'))
  assert.ok(mergedSame.includes('Note line A (mine)'))
  assert.ok(mergedSame.includes('Note line B (theirs)'))

  // Conflicting edits on the SAME todo line must strictly return null (never silently lose an edit)
  const conflictA = base.replace('- [ ] Task 2 <!-- todo:t2 by=human -->', '- [x] Task 2 edited A <!-- todo:t2 by=human -->')
  const conflictB = base.replace('- [ ] Task 2 <!-- todo:t2 by=human -->', '- [ ] Task 2 edited B <!-- todo:t2 by=human -->')
  assert.equal(merge3(base, conflictA, conflictB, { mergePureInsertions: true }), null)

  // CRLF preservation across merge
  const crlfBase = base.replace(/\n/g, '\r\n')
  const crlfMine = mine.replace(/\n/g, '\r\n')
  const crlfTheirs = theirs
  const crlfMerged = merge3(crlfBase, crlfMine, crlfTheirs, { mergePureInsertions: true })
  assert.ok(crlfMerged !== null && crlfMerged.includes('\r\n'))
  assert.equal(crlfMerged.replace(/\r\n/g, '\n'), merged)
})

test('merge3 deterministic fuzz: 100 random disjoint multi-hunk scenarios merge losslessly', () => {
  let seed = 42
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed / 0x100000000
  }

  for (let round = 0; round < 100; round++) {
    const lineCount = 40 + Math.floor(rand() * 80)
    const baseLines = Array.from({ length: lineCount }, (_, i) => `L${i}: base_${round}_${i}`)
    const mineLines = [...baseLines]
    const theirsLines = [...baseLines]
    const mineExpected: string[] = []
    const theirsExpected: string[] = []

    // Pick disjoint indices separated by at least 2 lines so hunks never touch
    for (let i = 1; i < lineCount - 1; i += 4) {
      const r = rand()
      if (r < 0.35) {
        const marker = `MINE_${round}_${i}`
        mineLines[i] = `L${i}: ${marker}`
        mineExpected.push(marker)
      } else if (r < 0.7) {
        const marker = `THEIRS_${round}_${i}`
        theirsLines[i] = `L${i}: ${marker}`
        theirsExpected.push(marker)
      }
    }

    const merged = merge3(baseLines.join('\n'), mineLines.join('\n'), theirsLines.join('\n'), { mergePureInsertions: true })
    assert.ok(merged !== null, `round ${round} disjoint edits must merge`)
    for (const m of mineExpected) assert.ok(merged.includes(m), `round ${round} missing mine edit ${m}`)
    for (const t of theirsExpected) assert.ok(merged.includes(t), `round ${round} missing theirs edit ${t}`)
  }
})

test('shapeTree scale & correctness: 1,500 docs with owner nesting stay fast (O(N * depth), not O(N^2))', () => {
  const children: DocNode[] = []
  for (let i = 0; i < 150; i++) {
    const p = `projects/p-${String(i).padStart(3, '0')}`
    children.push({ id: p, title: `P ${i}`, path: p, type: 'project', zone: 'open' })
    for (let j = 0; j < 9; j++) {
      const sub = `${p}/doc-${j}`
      children.push({ id: sub, title: `Doc ${j}`, path: sub, type: 'note', zone: 'open' })
    }
  }
  const tree: DocNode[] = [{ id: 'projects', title: 'Projects', path: 'projects', type: 'folder', zone: 'open', children }]

  const t0 = performance.now()
  const shaped = shapeTree(tree, 'zh')
  const elapsedMs = performance.now() - t0

  assert.equal(shaped.length, 1)
  assert.equal(shaped[0]!.children?.length, 150)
  assert.equal(shaped[0]!.children?.[0]?.children?.length, 9)
  assert.ok(elapsedMs < 200, `shapeTree on 1,500 nodes took ${elapsedMs.toFixed(1)}ms (expected <200ms)`)
})

test('buildIndex scale: >2,000 docs must not thrash docParseCache on single-doc update', () => {
  const bodies = new Map<string, string>()
  const docs: { path: string }[] = []
  for (let i = 0; i < 2200; i++) {
    const p = `notes/doc-${String(i).padStart(4, '0')}`
    bodies.set(p, `---\ntype: note\ncreated: 2026-06-01\n---\n# Note ${i}\n- [ ] Task ${i} <!-- todo:td_${i} by=human -->\n`)
    docs.push({ path: p })
  }

  // Cold build populates cache
  const cold = buildIndex(docs, (p) => bodies.get(p))
  assert.equal(cold.todos.length, 2200)

  // Mutate 1 doc and rebuild — must hit cache for the other 2,199 docs instead of clearing entire cache!
  bodies.set('notes/doc-2199', `---\ntype: note\ncreated: 2026-06-01\n---\n# Note 2199 updated\n- [ ] Task 2199 updated <!-- todo:td_2199 by=human -->\n`)
  const t0 = performance.now()
  const warm = buildIndex(docs, (p) => bodies.get(p))
  const warmMs = performance.now() - t0

  assert.equal(warm.todos.length, 2200)
  assert.equal(warm.todos.find((t) => t.id === 'td_2199')?.text, 'Task 2199 updated')
  assert.ok(warmMs < 40, `warm buildIndex on 2,200 docs with 1 edit took ${warmMs.toFixed(1)}ms (cache thrash suspected; expected <40ms)`)
})

test('planObsidianImport scale: 500 interlinked Obsidian notes plan accurately and quickly', () => {
  const files = Array.from({ length: 500 }, (_, i) => {
    const id = String(i + 1).padStart(4, '0')
    const prev = String(i > 0 ? i : 500).padStart(4, '0')
    return {
      path: `30_Research/Note-${id}.md`,
      content: `---\ncreated: 2026-05-01\ntags: [bench]\n---\n# Note ${id}\n\nLink [[Note-${prev}]].\n- [ ] Follow up ${id} 📅 2026-12-01 ⏫\n`,
    }
  })
  const t0 = performance.now()
  const plan = planObsidianImport(files, { lang: 'en' })
  const ms = performance.now() - t0
  assert.equal(plan.docs.length, 500)
  assert.equal(plan.summary.tasksConvertedCount, 500)
  assert.equal(plan.summary.invalidDocs, 0)
  assert.ok(plan.docs[1]!.body.includes('[[knowledge/Note-0001]]'))
  assert.ok(ms < 1500, `planObsidianImport 500 docs took ${ms.toFixed(1)}ms`)
})
