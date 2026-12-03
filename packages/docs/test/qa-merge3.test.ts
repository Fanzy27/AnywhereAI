import { test } from 'node:test'
import assert from 'node:assert/strict'
import { diffHunks, merge3 } from '../src/merge3.ts'

test('qa-merge3: interleaved multi-hunk edits, insertions, and deletions by both human and agent merge cleanly', () => {
  const base = [
    '---',
    'type: project',
    'created: 2026-12-01',
    'status: active',
    '---',
    '# Alpha',
    '',
    '## 目标',
    '初版目标',
    '',
    '## 下一步',
    '- 第一步',
    '- 废弃步骤',
    '',
    '## 待办',
    '- [ ] 任务一 <!-- todo:td_1 -->',
    '',
    '## 近期日志',
    '- 2026-12-01 开始',
    '',
  ].join('\n')

  // Human edits goal, deletes obsolete step, toggles task 1
  const human = [
    '---',
    'type: project',
    'created: 2026-12-01',
    'status: active',
    '---',
    '# Alpha',
    '',
    '## 目标',
    '修订后目标（含指标）',
    '',
    '## 下一步',
    '- 第一步',
    '',
    '## 待办',
    '- [x] 任务一 <!-- todo:td_1 -->',
    '',
    '## 近期日志',
    '- 2026-12-01 开始',
    '',
  ].join('\n')

  // Agent updates frontmatter status, appends a new todo, and appends a log entry
  const agent = [
    '---',
    'type: project',
    'created: 2026-12-01',
    'status: in-progress',
    '---',
    '# Alpha',
    '',
    '## 目标',
    '初版目标',
    '',
    '## 下一步',
    '- 第一步',
    '- 废弃步骤',
    '',
    '## 待办',
    '- [ ] 任务一 <!-- todo:td_1 -->',
    '- [ ] 任务二 <!-- todo:td_2 by=agent -->',
    '',
    '## 近期日志',
    '- 2026-12-01 开始',
    '- 2026-12-04 自动记录 <!-- agent:总管@0m -->',
    '',
  ].join('\n')

  const merged = merge3(base, human, agent)
  assert.ok(merged !== null, 'disjoint multi-hunk edits must merge cleanly')
  assert.equal(
    merged,
    [
      '---',
      'type: project',
      'created: 2026-12-01',
      'status: in-progress',
      '---',
      '# Alpha',
      '',
      '## 目标',
      '修订后目标（含指标）',
      '',
      '## 下一步',
      '- 第一步',
      '',
      '## 待办',
      '- [x] 任务一 <!-- todo:td_1 -->',
      '- [ ] 任务二 <!-- todo:td_2 by=agent -->',
      '',
      '## 近期日志',
      '- 2026-12-01 开始',
      '- 2026-12-04 自动记录 <!-- agent:总管@0m -->',
      '',
    ].join('\n'),
  )
})

test('qa-merge3: convergent identical edits, deletions, and boundary insertions merge without duplication', () => {
  const base = 'L1\nL2\nL3\nL4\nL5\nL6\n'
  // Identical edit on L2 (adjacent to mine's L1 edit!), identical deletion of L4, plus disjoint edit on L6 (theirs)
  const mine = 'M1\nSAME2\nL3\nL5\nL6\n'
  const theirs = 'L1\nSAME2\nL3\nL5\nT6\n'
  assert.equal(merge3(base, mine, theirs), 'M1\nSAME2\nL3\nL5\nT6\n')

  // Identical insertion at top (line 0) + disjoint edit at bottom
  const topMine = 'HEADER\nL1\nL2\nL3\nL4\nL5\nL6\n'
  const topTheirs = 'HEADER\nL1\nL2\nL3\nL4\nL5\nT6\n'
  assert.equal(merge3(base, topMine, topTheirs), 'HEADER\nL1\nL2\nL3\nL4\nL5\nT6\n')
})

test('qa-merge3: insertions at top and bottom simultaneously merge cleanly', () => {
  const base = 'only'
  const mine = 'top\nonly'
  const theirs = 'only\nbottom'
  assert.equal(merge3(base, mine, theirs), 'top\nonly\nbottom')
})

test('qa-merge3: concurrent human checkbox toggle on last line while agent appends next todo (with and without trailing newline)', () => {
  for (const nl of ['', '\n']) {
    const base = `## 待办\n- [ ] 既有任务 <!-- todo:td_1 -->${nl}`
    const human = `## 待办\n- [x] 既有任务 <!-- todo:td_1 -->${nl}`
    const agent = `## 待办\n- [ ] 既有任务 <!-- todo:td_1 -->\n- [ ] 新增任务 <!-- todo:td_2 by=agent -->${nl}`
    const merged = merge3(base, human, agent)
    assert.equal(
      merged,
      `## 待办\n- [x] 既有任务 <!-- todo:td_1 -->\n- [ ] 新增任务 <!-- todo:td_2 by=agent -->${nl}`,
      `failed for trailing newline=${JSON.stringify(nl)}`,
    )
  }
})

test('qa-merge3 [REGRESSION M1a]: identical convergent EOF append with differing trailing newline must NOT duplicate the appended line', () => {
  const base = '# Doc\n\n- [ ] old\n'
  const mine = '# Doc\n\n- [ ] old\n- [ ] same'
  const theirs = '# Doc\n\n- [ ] old\n- [ ] same\n'
  for (const mergePureInsertions of [false, true]) {
    const merged = merge3(base, mine, theirs, { mergePureInsertions })
    assert.ok(merged !== null, `convergent EOF append should not conflict (mergePureInsertions=${mergePureInsertions})`)
    const matches = merged.match(/- \[ \] same/g) ?? []
    assert.equal(matches.length, 1, `duplicated line in merged output (mergePureInsertions=${mergePureInsertions}):\n${merged}`)
  }
})

test('qa-merge3 [REGRESSION M1b]: differing concurrent EOF appends with asymmetric trailing newlines conflict in strict mode and combine in mergePureInsertions mode', () => {
  const base = '# Doc\n\n- [ ] old\n'
  const mine = '# Doc\n\n- [ ] old\n- [ ] human'
  const theirs = '# Doc\n\n- [ ] old\n- [ ] agent\n'
  assert.equal(merge3(base, mine, theirs, { mergePureInsertions: false }), null, 'strict mode must flag differing EOF appends even when one omits trailing newline')
  const combined = merge3(base, mine, theirs, { mergePureInsertions: true })
  assert.ok(combined !== null)
  assert.ok(combined.includes('- [ ] agent') && combined.includes('- [ ] human'))
})

test('qa-merge3 [REGRESSION M1c]: section-local todo appended without trailing newline stays BEFORE concurrently appended heading with trailing newline', () => {
  const base = '---\ntype: project\n---\n# P\n\n## 待办\n- [ ] t0\n'
  const mineTodoNoNl = base + '- [ ] t1 <!-- todo:td_1 -->'
  for (const theirsHeading of [base + '\n## 风险\n- 风险项\n', base + '## 风险\n- 风险项\n']) {
    const merged = merge3(base, mineTodoNoNl, theirsHeading, { mergePureInsertions: true })
    assert.ok(merged !== null)
    assert.ok(
      merged.indexOf('td_1') < merged.indexOf('## 风险'),
      `todo must stay under ## 待办 before ## 风险, got:\n${merged}`,
    )
  }
})

test('qa-merge3 [REGRESSION M1d]: adding only a trailing newline on one side while the other appends a line does not falsely conflict', () => {
  const base = 'a\nb'
  const mine = 'a\nb\n'
  const theirs = 'a\nb\nc\n'
  assert.equal(merge3(base, mine, theirs, { mergePureInsertions: false }), 'a\nb\nc\n')
  assert.equal(merge3(base, theirs, mine, { mergePureInsertions: false }), 'a\nb\nc\n')
})

test('qa-merge3 [REGRESSION M1e]: CRLF vs LF edits merge cleanly and preserve CRLF consistently', () => {
  const base = '---\r\ntype: note\r\n---\r\n# T\r\n\r\nLine A\r\nLine B\r\n'
  // Browser textarea normalizes CRLF to LF while editing Line A
  const mineLf = '---\ntype: note\n---\n# T\n\nLine A edited\nLine B\n'
  // Remote vault edits Line B keeping CRLF
  const theirsCrlf = '---\r\ntype: note\r\n---\r\n# T\r\n\r\nLine A\r\nLine B agent\r\n'
  const merged = merge3(base, mineLf, theirsCrlf)
  assert.equal(merged, '---\r\ntype: note\r\n---\r\n# T\r\n\r\nLine A edited\r\nLine B agent\r\n')

  // Convergent identical edit with different EOLs keeps CRLF when base/theirs are CRLF
  const sameCrlf = '---\r\ntype: note\r\n---\r\n# T\r\n\r\nLine A edited\r\nLine B\r\n'
  assert.equal(merge3(base, mineLf, sameCrlf), sameCrlf)
})

test('qa-merge3: true conflicts return null (delete vs edit, overlapping edits, overlapping deletes, same frontmatter key)', () => {
  const base = '---\ntype: note\nstatus: draft\n---\nL1\nL2\nL3\n'
  // Agent deletes L2 while human edits L2
  assert.equal(merge3(base, base.replace('L2', 'L2-human'), base.replace('L2\n', '')), null)
  // Human deletes L2 while agent edits L2
  assert.equal(merge3(base, base.replace('L2\n', ''), base.replace('L2', 'L2-agent')), null)
  // Overlapping multi-line deletion
  assert.equal(merge3('a\nb\nc\nd\n', 'a\nd\n', 'a\nb\n'), null)
  // Same frontmatter field edited differently
  assert.equal(
    merge3(base, base.replace('status: draft', 'status: review'), base.replace('status: draft', 'status: done')),
    null,
  )
})

test('qa-merge3: empty file and single-line file edge cases', () => {
  assert.equal(merge3('', '', 'hello\n'), 'hello\n')
  assert.equal(merge3('', 'hello\n', ''), 'hello\n')
  assert.equal(merge3('', 'same\n', 'same\n'), 'same\n')
  assert.equal(merge3('', 'a\n', 'b\n'), null)
  assert.equal(merge3('', 'a\n', 'b\n', { mergePureInsertions: true }), 'b\na\n')
  assert.equal(merge3('x\n', '', 'X\n'), null)
  assert.equal(merge3('x\n', 'x\n', ''), '')
  assert.equal(merge3('only', 'mine', 'theirs'), null)
})

test('qa-merge3: large document with small disjoint edits merges fast and giant rewrite exceeds budget without crashing', () => {
  const lines = Array.from({ length: 2500 }, (_, i) => `line-${i}`)
  const base = lines.join('\n') + '\n'
  const mineLines = [...lines]; mineLines[5] = 'human-5'; mineLines[2400] = 'human-2400'
  const theirLines = [...lines]; theirLines[100] = 'agent-100'; theirLines[2490] = 'agent-2490'
  const merged = merge3(base, mineLines.join('\n') + '\n', theirLines.join('\n') + '\n')
  assert.ok(merged !== null)
  assert.ok(merged.includes('human-5') && merged.includes('human-2400'))
  assert.ok(merged.includes('agent-100') && merged.includes('agent-2490'))

  // Exceed MAX_MYERS_DISTANCE: diffHunks falls back to single coarse hunk rather than OOMing
  const hugeA = Array.from({ length: 1200 }, (_, i) => `a-${i}`)
  const hugeB = Array.from({ length: 1200 }, (_, i) => `b-${i}`)
  const hunks = diffHunks(hugeA, hugeB)
  assert.equal(hunks.length, 1)
  assert.equal(hunks[0]!.start, 0)
  assert.equal(hunks[0]!.end, 1200)
})
