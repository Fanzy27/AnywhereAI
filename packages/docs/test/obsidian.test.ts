import test from 'node:test'
import assert from 'node:assert/strict'
import { planObsidianImport } from '../src/obsidian.ts'
import { withBodyNodes } from '../src/allFiles.ts'

test('planObsidianImport filters system dirs, maps folders/types/sealed, converts Tasks/DayPlanner/Templater/.base/wikilinks', () => {
  const plan = planObsidianImport([
    { path: '.obsidian/workspace.json', content: '{}' },
    { path: '.trash/deleted.md', content: '# gone' },
    { path: '_private/secrets.md', content: '---\ntitle: API Keys\n---\nSecret token here\n' },
    {
      path: '20_Projects/Alpha.md',
      content: [
        '---',
        'aliases: [Project Alpha]',
        'created: 2026-11-20',
        '---',
        '<% tp.date.now() %>',
        '# Alpha',
        'See [[Bob]] and ![[diagram.png]]',
        '* [ ] Finish spec 🆔 t_alpha 📅 2026-11-25 ⏫',
        '',
        '```tasks',
        'not done',
        'due today',
        '```',
      ].join('\n'),
    },
    { path: 'People/Bob.md', content: '---\n---\n# Bob\nCollaborator on [[Project Alpha]].\n' },
    {
      path: 'Daily/2026-11-28.md',
      content: [
        '# 2026-11-28',
        '## Schedule',
        '- 09:30 - 10:30 Team Sync',
        '- [ ] 14:00-15:00 Deep Work',
      ].join('\n'),
    },
    { path: 'TasksView.base', content: 'source: tasks\nfilters:\n  - done == false\n' },
    { path: 'Complex.base', content: '{"views":[{"type":"table"}],"formulas":{"score":"a+b"}}' },
    { path: 'assets/diagram.png', sizeBytes: 1234 },
  ], {
    lang: 'en',
    importDate: '2026-11-28',
    attachmentMap: { 'diagram.png': 'att_123' },
  })

  assert.equal(plan.skipped.length, 2)
  assert.equal(plan.summary.attachmentCount, 1)
  assert.equal(plan.summary.sealedCount, 1)
  assert.equal(plan.summary.baseConvertedCount, 1)
  assert.equal(plan.summary.unconvertedBasesCount, 1)
  assert.equal(plan.summary.tasksConvertedCount, 1)
  assert.equal(plan.summary.dayPlannerCount, 2)
  assert.equal(plan.summary.calendarDocs, 1)
  assert.equal(plan.summary.invalidDocs, 0)

  const sealed = plan.docs.find((d) => d.sourcePath === '_private/secrets.md')!
  assert.equal(sealed.targetPath, 'sealed/secrets')
  assert.equal(sealed.zone, 'sealed')
  assert.equal(sealed.sealed, true)
  assert.equal(sealed.agentAccess, 'none')
  assert.match(sealed.body, /^zone: sealed$/m)

  const alpha = plan.docs.find((d) => d.sourcePath === '20_Projects/Alpha.md')!
  assert.equal(alpha.targetPath, 'projects/Alpha')
  assert.equal(alpha.mappedType, 'project')
  assert.doesNotMatch(alpha.body, /<%/)
  assert.match(alpha.body, /\[\[people\/Bob\]\]/)
  assert.match(alpha.body, /!\[diagram\.png\]\(\/api\/v1\/attachments\/att_123\)/)
  assert.match(alpha.body, /- \[ \] Finish spec @due\(2026-11-25\) @prio\(high\) <!-- todo:t_alpha -->/)
  assert.match(alpha.body, /```query\ntasks done=false due=today\n```/)
  assert.match(alpha.body, /^## Goal$/m)

  const bob = plan.docs.find((d) => d.sourcePath === 'People/Bob.md')!
  assert.equal(bob.targetPath, 'people/Bob')
  assert.match(bob.body, /\[\[projects\/Alpha\]\]/)

  const daily = plan.docs.find((d) => d.sourcePath === 'Daily/2026-11-28.md')!
  assert.equal(daily.targetPath, 'journal/2026/11/2026-11-28')
  assert.equal(daily.mappedType, 'daily')
  assert.match(daily.body, /09:30–10:30 Team Sync \(\[\[calendar\/2026-11\]\]\)/)

  assert.equal(plan.calendarDocs.length, 1)
  assert.equal(plan.calendarDocs[0]!.path, 'calendar/2026-11')
  assert.match(plan.calendarDocs[0]!.body, /- 2026-11-28 09:30-10:30 Team Sync <!-- event:ob_ev_/)
  assert.match(plan.calendarDocs[0]!.body, /- 2026-11-28 14:00-15:00 Deep Work <!-- event:ob_ev_/)

  const tasksBase = plan.docs.find((d) => d.sourcePath === 'TasksView.base')!
  assert.equal(tasksBase.baseConvertedCount, 1)
  assert.match(tasksBase.body, /```query\ntasks done=false\n```/)

  assert.equal(plan.unconvertedBases.length, 1)
  assert.equal(plan.unconvertedBases[0]!.sourcePath, 'Complex.base')
})

test('withBodyNodes assigns zone: sealed for sealed/ paths and frontmatter zone: sealed', () => {
  const bodies: Record<string, string> = {
    'sealed/keys': '---\ntype: note\ncreated: 2026-11-28\nzone: sealed\n---\n# Keys\n',
    'knowledge/open': '---\ntype: note\ncreated: 2026-11-28\n---\n# Open\n',
  }
  const tree = withBodyNodes([], Object.keys(bodies), (p) => bodies[p], 'en')
  const sealedFolder = tree.find((n) => n.path === 'sealed')!
  assert.equal(sealedFolder.zone, 'sealed')
  assert.equal(sealedFolder.children![0]!.zone, 'sealed')
  const openFolder = tree.find((n) => n.path === 'knowledge')!
  assert.equal(openFolder.zone, 'open')
})
