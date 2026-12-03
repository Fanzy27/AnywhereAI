import test from 'node:test'
import assert from 'node:assert/strict'
import {
  validate,
  validateDocument,
  parseFrontmatter,
  shardWarningOf,
  type Issue,
} from '../src/validate.ts'
import { parseShardPath } from '../src/shard.ts'
import { requiredGuides, attachGuides, unreadGuides, guideIssue, isGuidePath } from '../src/guides.ts'
import { needsApproval } from '../src/approval.ts'
import { validateTodos, parseTodos } from '../src/mdTodos.ts'
import { validateEvents, parseEvents } from '../src/mdEvents.ts'
import { fenceOpen, fenceClose, scanLines } from '../src/mdCore.ts'
import { mergeMemoryAtlas, extractCuratedMemoryText, renderMemorySeedDoc } from '../src/docSchemas.ts'
import { buildIndex } from '../src/mdIndex.ts'
import { validateBotOrgDoc, renderBotOrgDoc } from '../src/botOrg.ts'

function assertStrictIssueShape(i: Issue, label: string): void {
  assert.match(i.code, /^E_[A-Z0-9_]+$/, `${label}: bad code ${i.code}`)
  assert.ok(Number.isInteger(i.line) && i.line >= 1, `${label}: line must be >= 1, got ${i.line}`)
  assert.equal(typeof i.params, 'object', `${label}: params object`)
  assert.ok(typeof i.expected === 'string' && i.expected.length > 0, `${label}: expected`)
  assert.ok(typeof i.fix === 'string' && i.fix.length > 0, `${label}: fix`)
}

test('CRLF + BOM documents parse frontmatter, fences, query blocks, bot-org, memory, and mdIndex cleanly with exact 1-based line numbers', () => {
  const validCrlf = [
    '\uFEFF---',
    'type: project',
    'created: 2026-11-28',
    'tags:',
    '  - alpha',
    '  - beta',
    '---',
    '# CRLF Project',
    '',
    '## Goal',
    'Ship cleanly.',
    '',
    '## Next steps',
    '- Verify CRLF',
    '',
    '## Open tasks',
    '- [ ] Top task @due(2026-12-05) @prio(high) <!-- todo:t_top -->',
    '  - [ ] Nested subtask <!-- todo:t_sub parent=t_top -->',
    '',
    '```ts',
    '- [X] invalid task inside CRLF fence is ignored',
    '@due(2026-99-99)',
    '```',
    '',
    '```query',
    'tasks project=self done=false',
    '```',
    '',
    '## Recent log',
    '- 2026-11-28 Init',
    '',
  ].join('\r\n')

  const fm = parseFrontmatter(validCrlf)
  assert.ok(fm && !('unclosed' in fm), 'CRLF + BOM frontmatter must parse')
  assert.equal(fm.fields.type, 'project')
  assert.equal(fm.fields.created, '2026-11-28')
  assert.equal(fm.lineOf.type, 2)
  assert.equal(fm.lineOf.created, 3)
  assert.equal(fm.end, 6)

  assert.deepEqual(validate(validCrlf), [])
  assert.deepEqual(fenceOpen('```ts\r'), { len: 3, info: 'ts', char: '`' })

  // Exact 1-based line numbers after multi-line CRLF frontmatter
  const badCrlf = [
    '\uFEFF---',
    'type: note',
    'created: 2026-11-28',
    'summary: |',
    '  multi line',
    '  summary',
    '---',
    '# Title',
    '',
    '- [ ] Bad date @due(2026-02-30) @prio(urgent) <!-- todo:t1 state=bogus -->',
    '```query',
    'notes all',
    '```',
    '```js',
    'unclosed fence',
  ].join('\r\n')

  const issues = validate(badCrlf)
  for (const i of issues) assertStrictIssueShape(i, i.code)
  assert.equal(issues.find((i) => i.code === 'E_DATE_FORMAT')?.line, 10)
  assert.equal(issues.find((i) => i.code === 'E_TODO_PRIO')?.line, 10)
  assert.equal(issues.find((i) => i.code === 'E_TODO_STATE')?.line, 10)
  assert.equal(issues.find((i) => i.code === 'E_QUERY_VERB')?.line, 12)
  assert.equal(issues.find((i) => i.code === 'E_FENCE_UNCLOSED')?.line, 14)

  // CRLF bot-org doc validates cleanly
  const orgCrlf = renderBotOrgDoc([], { lang: 'en', created: '2026-12-01' }).replace(/\n/g, '\r\n')
  assert.deepEqual(validateBotOrgDoc(orgCrlf), [])

  // BOM + CRLF memory atlas merge & curated extraction
  const memCrlf = '\uFEFF' + renderMemorySeedDoc('en', '2026-11-27', '- old').replace(/\n/g, '\r\n')
  const merged = mergeMemoryAtlas(memCrlf, '- updated atlas', 'en', '2026-12-01')
  assert.equal(merged.changed, true)
  assert.match(merged.body, /^updated: 2026-12-01/m)
  const curated = extractCuratedMemoryText('\uFEFF---\r\ntype: memory\r\ncreated: 2026-11-27\r\n---\r\n## About me\r\n- Engineer\r\n')
  assert.match(curated, /Engineer/)
  assert.doesNotMatch(curated, /type: memory/)

  // BOM project doc detected by mdIndex
  const idx = buildIndex(
    [{ path: 'projects/bom-proj' }],
    () => '\uFEFF---\r\ntype: project\r\ncreated: 2026-11-28\r\n---\r\n# BOM Proj\r\n\r\n- [ ] Task A\r\n',
  )
  assert.equal(idx.todos.length, 1)
  assert.equal(idx.todos[0]?.project, 'BOM Proj')
  assert.equal(idx.todos[0]?.projectPath, 'projects/bom-proj')
})

test('frontmatter handles quoted scalars, inline comments, duplicate keys, and malformed YAML syntax metadata', () => {
  const quoted = [
    '---',
    'type: "note"',
    "created: '2026-11-28'",
    'updated: 2026-11-29 # trailing comment',
    'summary: "contains # hash inside quotes"',
    '---',
    '# Quoted OK',
    '',
  ].join('\n')
  assert.deepEqual(validate(quoted), [])

  // Duplicate keys: first wins in fields, duplicates recorded, AND invalid date in first duplicate is still caught
  const dup = [
    '---',
    'type: note',
    'created: 2026-02-30',
    'created: 2026-11-28',
    'type: project',
    '---',
    '# Dup',
    '',
  ].join('\n')
  const fmDup = parseFrontmatter(dup)
  assert.ok(fmDup && !('unclosed' in fmDup))
  assert.equal(fmDup.fields.type, 'note', 'first occurrence wins')
  assert.equal(fmDup.duplicates?.length, 2)
  assert.deepEqual(fmDup.duplicates?.map((d) => [d.key, d.first, d.line]), [['created', 3, 4], ['type', 2, 5]])
  const dupIssues = validate(dup)
  assert.ok(dupIssues.some((i) => i.code === 'E_DATE_FORMAT' && i.line === 3), 'bad date in first duplicate must still be caught')

  // Malformed YAML lines recorded accurately with 1-based line numbers
  const malformed = [
    '---',
    'type: note',
    'created: 2026-11-28',
    'not a valid yaml line',
    'summary: "unclosed double quote',
    ': missing key',
    '---',
    '# Bad YAML',
    '',
  ].join('\n')
  const fmBad = parseFrontmatter(malformed)
  assert.ok(fmBad && !('unclosed' in fmBad))
  assert.deepEqual(fmBad.syntaxErrors?.map((e) => e.line), [4, 5, 6])
})

test('mdEvents rejects invalid overnight end dates and bogus multi-day timed ranges; mdTodos/mdEvents ignore inline code', () => {
  // Invalid overnight end date (2026-02-30) must fail validation AND not parse
  const badOvernight = [
    '---',
    'type: calendar',
    'created: 2026-11-01',
    'month: 2026-11',
    '---',
    '# Nov',
    '- 2026-02-28 23:00-2026-02-30 01:00 Midnight <!-- event:e1 status=confirmed by=human -->',
    '- 2026-11-25..2026-11-20 09:00-10:00 BadTimedRange <!-- event:e2 status=confirmed by=human -->',
    '',
  ].join('\n')
  const evIssues = validateEvents(badOvernight, true)
  for (const i of evIssues) assertStrictIssueShape(i, i.code)
  assert.ok(evIssues.some((i) => i.code === 'E_DATE_FORMAT' && i.line === 7), `expected E_DATE_FORMAT on line 7, got ${JSON.stringify(evIssues)}`)
  assert.ok(evIssues.some((i) => i.code === 'E_EVENT_FORMAT' && i.line === 8), `expected E_EVENT_FORMAT on line 8, got ${JSON.stringify(evIssues)}`)
  assert.equal(parseEvents('calendar/2026-11', badOvernight).length, 0)

  // Inline code containing todo/event syntax must NOT produce false positives
  const inlineCodeDoc = [
    '---',
    'type: note',
    'created: 2026-11-28',
    '---',
    '# Docs on syntax',
    'Use `<!-- todo: -->` or `<!-- event:e1 -->` carefully.',
    '- [ ] Document `@prio(urgent)` rejection in validator',
    '',
  ].join('\n')
  assert.deepEqual(validate(inlineCodeDoc), [])
  assert.deepEqual(validateTodos(inlineCodeDoc), [])
  assert.deepEqual(validateEvents(inlineCodeDoc, false), [])
  assert.equal(parseTodos('notes/doc', inlineCodeDoc).length, 1)
})

test('shard.ts and shardWarningOf handle invalid ISO weeks, CRLF daily docs, and non-sharded paths accurately', () => {
  // Invalid ISO week (W99 and 2025-W53) must NOT suggest moving to itself
  const w99 = parseShardPath('journal/2026/2026-W99')
  assert.ok(w99)
  assert.equal(w99.ok, false)
  assert.notEqual(w99.expected, 'journal/2026/2026-W99')
  assert.match(w99.expected, /^journal\/2026\/2026-W01\.\.W53$/)

  const w53_2025 = parseShardPath('journal/2025/2025-W53')
  assert.ok(w53_2025)
  assert.equal(w53_2025.ok, false)
  assert.notEqual(w53_2025.expected, 'journal/2025/2025-W53')
  assert.match(w53_2025.expected, /^journal\/2025\/2025-W01\.\.W52$/)

  // 2026 genuinely has 53 ISO weeks
  const w53_2026 = parseShardPath('journal/2026/2026-W53')
  assert.ok(w53_2026 && w53_2026.ok === true)

  // CRLF daily doc under non-sharded journal path emits W_SHARD_PATH
  const crlfDaily = '---\r\ntype: daily\r\ncreated: 2026-11-28\r\n---\r\n# Day\r\n\r\n## Focus\r\n\r\n## Notes\r\n'
  const w = shardWarningOf('journal/my-day', crlfDaily)
  assert.ok(w)
  assert.equal(w.code, 'W_SHARD_PATH')
  assert.equal(w.params.expected, 'journal/2026/11/2026-11-28')

  // No false positives on custom docs or valid sharded paths
  assert.equal(shardWarningOf('notes/my-idea', '---\ntype: note\ncreated: 2026-11-28\n---\n# Idea\n'), null)
  assert.equal(shardWarningOf('journal/2026/11/2026-11-28', crlfDaily), null)
  assert.equal(shardWarningOf('calendar/2026-11'), null)
  assert.equal(shardWarningOf('calendar/recurring'), null)

  // validateDocument returns both errors and warnings simultaneously
  const badDailyFlat = '---\ntype: daily\ncreated: 2026-11-28\n---\n# Missing sections\n'
  const res = validateDocument(badDailyFlat, { path: 'journal/2026-11-28', source: 'human', receipts: [], getBody: () => undefined })
  assert.ok(res.errors.some((e) => e.code === 'E_SECTION_MISSING'))
  assert.equal(res.warnings.length, 1)
  assert.equal(res.warnings[0]?.code, 'W_SHARD_PATH')
})

test('guides.ts normalizes traversal/dot/double-slash/backslash paths and enforces nested 3-level chains + stale hashes', () => {
  // Normalization prevents skipping ancestor guides
  assert.deepEqual(requiredGuides('./projects/foo'), ['AGENTS.md', 'projects/AGENTS.md'])
  assert.deepEqual(requiredGuides('projects//foo'), ['AGENTS.md', 'projects/AGENTS.md'])
  assert.deepEqual(requiredGuides('projects/sub/../foo'), ['AGENTS.md', 'projects/AGENTS.md'])
  assert.deepEqual(requiredGuides('projects\\foo\\bar'), ['AGENTS.md', 'projects/AGENTS.md', 'projects/foo/AGENTS.md'])
  assert.equal(isGuidePath('./projects/AGENTS.md'), true)
  assert.equal(isGuidePath('projects//AGENTS.md'), true)

  // 3-level nested guide chain + stale hash invalidation
  const guides: Record<string, string> = {
    'AGENTS.md': 'root v1',
    'projects/AGENTS.md': 'projects v1',
    'projects/foo/AGENTS.md': 'foo v1',
  }
  const getBody = (p: string) => guides[p]
  const bundle = attachGuides('projects/foo/spec', getBody, 1000)
  assert.deepEqual(bundle.guides.map((g) => g.path), ['AGENTS.md', 'projects/AGENTS.md', 'projects/foo/AGENTS.md'])
  assert.deepEqual(unreadGuides('projects/foo/spec', bundle.receipts, getBody), [])
  assert.equal(guideIssue('projects/foo/spec', 'agent', bundle.receipts, getBody), null)

  // Human edits the middle guide -> stale receipt triggers E_GUIDE_UNREAD
  guides['projects/AGENTS.md'] = 'projects v2'
  assert.deepEqual(unreadGuides('projects/foo/spec', bundle.receipts, getBody), ['projects/AGENTS.md'])
  const gi = guideIssue('./projects/foo/spec', 'agent', bundle.receipts, getBody)
  assert.ok(gi)
  assertStrictIssueShape(gi, 'stale guide')
  assert.equal(gi.params.paths, 'projects/AGENTS.md')
})

test('approval.ts covers system/home.mobile, case-insensitive system paths, and unique/int validating modules', () => {
  assert.deepEqual(needsApproval('system/home.mobile', { before: 'a', after: 'b' }), { needed: true, kind: 'home' })
  assert.deepEqual(needsApproval('System/home', { before: 'a', after: 'b' }), { needed: true, kind: 'home' })
  assert.deepEqual(needsApproval('SYSTEM/nav', { before: 'a', after: 'b' }), { needed: true, kind: 'nav' })
  assert.deepEqual(needsApproval('books/_module.md', { after: '## fields\n- isbn: string {unique}\n' }), { needed: true, kind: 'module' })
  assert.deepEqual(needsApproval('books/_module.md', { after: '## fields\n- pages: number {int}\n' }), { needed: true, kind: 'module' })
  assert.equal(needsApproval('system/home.mobile', { before: 'a\r\n', after: 'a\n' }).needed, false)
})

test('mdCore CommonMark tilde (~~~) and backtick fences match char & length across scanLines, validate, validateTodos, and validateEvents', () => {
  // Direct fenceOpen / fenceClose checks (matching char and length >= openLen)
  assert.deepEqual(fenceOpen('~~~md'), { len: 3, info: 'md', char: '~' })
  assert.deepEqual(fenceOpen('~~~~md `backtick ok in tilde info`\r'), { len: 4, info: 'md `backtick ok in tilde info`', char: '~' })
  assert.equal(fenceClose('```', 3, '~'), false, 'backticks must NOT close a tilde fence')
  assert.equal(fenceClose('~~~', 4, '~'), false, 'shorter tilde line must NOT close a 4-tilde fence')
  assert.equal(fenceClose('~~~~', 4, '~'), true)
  assert.equal(fenceClose('~~~~~', 4, '~'), true)
  assert.equal(fenceClose('~~~', 3, '`'), false, 'tildes must NOT close a backtick fence')

  // Todos, events, @due, provenance marks, and nested backtick fences inside a ~~~ block are all ignored
  const tildeDoc = [
    '---',
    'type: calendar',
    'created: 2026-12-01',
    'month: 2026-12',
    '---',
    '# Tilde Fence Test',
    '',
    '~~~~md',
    '```',
    '- [X] invalid task @due(2026-99-99) @prio(urgent) <!-- todo:bad state=bogus -->',
    '- 2026-12-01 25:00-26:00 Bad Event <!-- event:bad status=bogus -->',
    'hello <!-- agent:bad -->',
    '~~~',
    '- [ ] still inside 4-tilde fence',
    '~~~~',
    '',
    '~~~query',
    '~~~',
    '',
    '- 2026-12-01 09:00-10:00 Real Meeting <!-- event:e_real status=confirmed by=human -->',
    '- [ ] Real Todo <!-- todo:t_real -->',
    '',
  ].join('\n')

  const scanned = scanLines(tildeDoc)
  assert.equal(scanned[7]?.inFence, true, 'opening ~~~~ line is inFence')
  assert.equal(scanned[13]?.inFence, true, 'line after shorter ~~~ is still inFence')
  assert.equal(scanned[14]?.inFence, true, 'closing ~~~~ line is inFence')
  assert.equal(scanned[19]?.inFence, false, 'real event after fence is outside fence')

  assert.deepEqual(validate(tildeDoc), [])
  assert.deepEqual(validateTodos(tildeDoc), [])
  assert.deepEqual(validateEvents(tildeDoc, true), [])
  assert.deepEqual(parseTodos('calendar/2026-12', tildeDoc).map((t) => t.id), ['t_real'])
  assert.deepEqual(parseEvents('calendar/2026-12', tildeDoc).map((e) => e.id), ['e_real'])

  // Unclosed tilde fence is reported with E_FENCE_UNCLOSED suggesting matching tildes
  const unclosedTilde = [
    '---',
    'type: note',
    'created: 2026-12-01',
    '---',
    '~~~~ts',
    '```',
    'const x = 1',
  ].join('\n')
  const unclosedIssues = validate(unclosedTilde)
  const uf = unclosedIssues.find((i) => i.code === 'E_FENCE_UNCLOSED')
  assert.ok(uf, `expected E_FENCE_UNCLOSED, got ${JSON.stringify(unclosedIssues)}`)
  assertStrictIssueShape(uf, 'unclosed tilde fence')
  assert.equal(uf.line, 5)
  assert.match(uf.fix ?? '', /~~~~/)
})
