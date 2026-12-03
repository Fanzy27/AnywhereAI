import test from 'node:test'
import assert from 'node:assert/strict'
import {
  PACKS,
  PACK_IDS,
  packById,
  packDocs,
  diffAgainstPack,
  resetPlan,
  applyResetPlan,
  ensurePackNodes,
  validateDocument,
  validateNav,
  parseTodos,
  parseEvents,
  planObsidianImport,
  sanitizeVaultPath,
  appendVaultPathSuffix,
  MAX_PATH_LEN,
  type DocNode,
} from '../src/index.ts'

const freshPackMap = (packId: string, lang: 'zh' | 'en'): Record<string, string> =>
  Object.fromEntries(packDocs(packId, lang).map((d) => [d.path, d.body]))

test('4a: all 4 packs x zh/en pass validateDocument with zero errors AND zero warnings, and nav dirs exist', () => {
  assert.deepEqual([...PACK_IDS].sort(), ['developer', 'general', 'researcher', 'student'])
  for (const pack of PACKS) {
    for (const lang of ['zh', 'en'] as const) {
      const docs = packDocs(pack.id, lang)
      const topDirs = new Set(docs.filter((d) => d.path.includes('/')).map((d) => d.path.split('/')[0]!))
      for (const d of docs) {
        const { errors, warnings } = validateDocument(d.body, {
          path: d.path,
          source: 'human',
          receipts: [],
          getBody: () => undefined,
          hasDir: (dir) => topDirs.has(dir),
        })
        assert.deepEqual(errors, [], `${pack.id}/${lang} ${d.path} must have 0 validation errors`)
        assert.deepEqual(warnings, [], `${pack.id}/${lang} ${d.path} must have 0 validation warnings`)
        assert.deepEqual(parseTodos(d.path, d.body), [], `${pack.id}/${lang} ${d.path} has 0 placeholder todos`)
        assert.deepEqual(parseEvents(d.path, d.body), [], `${pack.id}/${lang} ${d.path} has 0 placeholder events`)
      }
      if (pack.nav) {
        const navErrs = validateNav(pack.nav[lang], { hasDir: (dir) => topDirs.has(dir) })
        assert.deepEqual(navErrs, [], `${pack.id}/${lang} system/nav must reference only existing pack dirs`)
      }
    }
  }
})

test('4a: repeated pack & language switches preserve user notes, modified starters, and never duplicate/orphan nodes', () => {
  const userDocs: Record<string, string> = {
    'projects/my-custom-proj': '---\ntype: project\ncreated: 2026-11-10\nstatus: active\n---\n# My Custom\n\n## 目标\nReal\n\n## 下一步\n- Ship\n\n## 待办\n- [ ] Build\n\n## 近期日志\n- Init\n',
    'knowledge/personal-note': '---\ntype: note\ncreated: 2026-11-11\n---\n# Personal\n\nNever touch this.\n',
  }
  const vault: Record<string, string | undefined> = { ...freshPackMap('general', 'zh'), ...userDocs }
  // User customizes a starter doc
  vault['knowledge/start'] = '---\ntype: note\ncreated: 2026-11-18\n---\n# My customized start\n\nMy own edits.\n'
  vault['life/overview'] = '---\ntype: area\ncreated: 2026-11-18\n---\n# My customized life\n\nKeep me.\n'

  const apply = (packId: string, lang: 'zh' | 'en') => {
    const plan = resetPlan(packId, 'all-pack-docs', vault, lang)
    applyResetPlan(plan, vault, (p, b) => {
      if (b === undefined) delete vault[p]
      else vault[p] = b
    })
    return plan
  }

  // Switch twice in a row across packs and languages
  const p1 = apply('researcher', 'zh')
  assert.ok(p1.keptStarter.includes('life/overview'), 'modified shared starter must be preserved on switch 1')
  const p2 = apply('student', 'en')
  assert.ok(p2.keptStarter.includes('life/overview'), 'modified shared starter must be preserved on switch 2')
  const p3 = apply('general', 'zh')
  assert.ok(p3.keptStarter.includes('knowledge/start'), 'modified general starter must be preserved when switching back')
  assert.ok(p3.keptStarter.includes('life/overview'))

  // User-only notes untouched throughout all switches
  assert.equal(vault['projects/my-custom-proj'], userDocs['projects/my-custom-proj'])
  assert.equal(vault['knowledge/personal-note'], userDocs['knowledge/personal-note'])
  assert.equal(vault['knowledge/start'], '---\ntype: note\ncreated: 2026-11-18\n---\n# My customized start\n\nMy own edits.\n')
  assert.equal(vault['life/overview'], '---\ntype: area\ncreated: 2026-11-18\n---\n# My customized life\n\nKeep me.\n')

  // Diff accurately classifies unchanged / modified / missing and omits user-only files
  delete vault['life/routines']
  const diff = Object.fromEntries(diffAgainstPack('general', vault, 'zh').map((e) => [e.path, e.status]))
  assert.equal(diff['system/home'], 'same')
  assert.equal(diff['AGENTS.md'], 'same')
  assert.equal(diff['knowledge/start'], 'modified')
  assert.equal(diff['life/routines'], 'missing')
  assert.equal('projects/my-custom-proj' in diff, false)
  assert.equal('knowledge/personal-note' in diff, false)

  // ensurePackNodes across repeated switches never duplicates folders or leaf nodes
  let tree: DocNode[] = []
  for (const [id, lang] of [['general', 'zh'], ['researcher', 'zh'], ['student', 'en'], ['developer', 'zh'], ['general', 'en']] as const) {
    tree = ensurePackNodes(tree, Object.keys(vault).filter((k) => vault[k] !== undefined), lang)
    const flatPaths = (ns: DocNode[]): string[] => ns.flatMap((n) => [n.path, ...(n.children ? flatPaths(n.children) : [])])
    const all = flatPaths(tree)
    assert.equal(new Set(all).size, all.length, `no duplicate tree paths after ${id}/${lang}`)
    assert.ok(packById(id))
  }
})

test('4b regression [BUG P1]: nested _private/, private/, and sealed/ directories map to sealed/ with agentAccess=none', () => {
  const plan = planObsidianImport([
    { path: 'projects/alpha/_private/api-keys.md', content: '# Keys\n\nNested private secret.\n' },
    { path: 'notes/_private/diary.md', content: '# Diary\n\nPersonal diary.\n' },
    { path: 'areas/finance/private/taxes.md', content: '# Taxes\n\nTax ID.\n' },
    { path: 'projects/alpha/_private/secret-view.base', content: 'source: tasks\n' },
    { path: 'projects/alpha/public-note.md', content: '# Public\n\nNormal project note.\n' },
  ], { lang: 'en', importDate: '2026-12-01' })

  const nestedKey = plan.docs.find((d) => d.sourcePath === 'projects/alpha/_private/api-keys.md')!
  assert.equal(nestedKey.zone, 'sealed', 'nested _private/ doc must be sealed')
  assert.equal(nestedKey.sealed, true)
  assert.equal(nestedKey.agentAccess, 'none')
  assert.ok(nestedKey.targetPath.startsWith('sealed/'), `expected sealed/ prefix, got ${nestedKey.targetPath}`)
  assert.match(nestedKey.body, /^zone: sealed$/m)

  const nestedDiary = plan.docs.find((d) => d.sourcePath === 'notes/_private/diary.md')!
  assert.equal(nestedDiary.zone, 'sealed')
  assert.equal(nestedDiary.agentAccess, 'none')
  assert.ok(nestedDiary.targetPath.startsWith('sealed/'))

  const nestedTaxes = plan.docs.find((d) => d.sourcePath === 'areas/finance/private/taxes.md')!
  assert.equal(nestedTaxes.zone, 'sealed')
  assert.equal(nestedTaxes.agentAccess, 'none')
  assert.ok(nestedTaxes.targetPath.startsWith('sealed/'))

  const nestedBase = plan.docs.find((d) => d.sourcePath === 'projects/alpha/_private/secret-view.base')!
  assert.equal(nestedBase.zone, 'sealed')
  assert.equal(nestedBase.sealed, true)
  assert.equal(nestedBase.agentAccess, 'none')
  assert.ok(nestedBase.targetPath.startsWith('sealed/'))

  // Public sibling remains open
  const pub = plan.docs.find((d) => d.sourcePath === 'projects/alpha/public-note.md')!
  assert.equal(pub.zone, 'open')
  assert.equal(pub.sealed, false)
  assert.equal(pub.agentAccess, 'open')
})

test('4b regression [BUG P2]: Day Planner lines in sealed/_private docs NEVER leak into open calendar/YYYY-MM', () => {
  const plan = planObsidianImport([
    {
      path: '_private/2026-11-28.md',
      content: '# Private Day\n\n- 09:00 - 10:30 Confidential Medical Appointment\n',
    },
    {
      path: 'projects/alpha/_private/schedule.md',
      content: '# Secret Schedule\n\n- 14:00 - 15:00 Secret Interview\n',
    },
  ], { lang: 'en', importDate: '2026-11-28' })

  assert.equal(plan.calendarDocs.length, 0, 'sealed docs must never emit public calendar docs')
  assert.deepEqual(plan.calendarEvents, {}, 'sealed docs must never emit calendar events')
  assert.equal(plan.summary.dayPlannerCount, 0)
  for (const d of plan.docs) {
    assert.equal(d.sealed, true)
    assert.equal(d.agentAccess, 'none')
    assert.doesNotMatch(d.body, /\[\[calendar\//, 'sealed doc must not link to extracted public calendar')
  }
})

test('4b regression [BUG P3]: path traversal, absolute paths, Windows drive paths, and __MACOSX/ are rejected/skipped', () => {
  const plan = planObsidianImport([
    { path: '../evil.md', content: '# Evil traversal\n' },
    { path: 'notes/../../escape.md', content: '# Deep traversal\n' },
    { path: '/etc/passwd.md', content: '# Root absolute path\n' },
    { path: '\\\\server\\share\\leak.md', content: '# UNC path\n' },
    { path: 'C:\\Windows\\system.md', content: '# Drive absolute path\n' },
    { path: '__MACOSX/MyVault/note.md', content: '# macOS resource fork dir\n' },
    { path: 'MyVault/.DS_Store', content: 'binary' },
    { path: 'Notes/valid.md', content: '# Valid Note\n\nSafe body.\n' },
  ], { lang: 'en', importDate: '2026-12-01' })

  assert.deepEqual(plan.docs.map((d) => d.sourcePath), ['Notes/valid.md'])
  assert.equal(plan.skipped.length, 7)
})

test('4b regression [BUG P4]: case-insensitive path collisions and MAX_PATH_LEN collisions (incl. >=MAX_PATH_LEN directories) resolve deterministically without hanging', () => {
  const longBase = 'a'.repeat(MAX_PATH_LEN + 20)
  const longDir = 'd'.repeat(MAX_PATH_LEN + 10)
  const plan = planObsidianImport([
    { path: 'Notes/Alpha.md', content: '# Alpha Upper\n' },
    { path: 'notes/alpha.md', content: '# Alpha Lower\n' },
    { path: 'Notes/Foo:Bar.md', content: '# Colon\n' },
    { path: 'Notes/Foo?Bar.md', content: '# Question\n' },
    { path: `Notes/${longBase}.md`, content: '# Long 1\n' },
    { path: `Knowledge/${longBase}.md`, content: '# Long 2\n' },
    { path: `Notes/${longDir}/Alpha.md`, content: '# Long Dir Upper\n' },
    { path: `notes/${longDir}/alpha.md`, content: '# Long Dir Lower\n' },
    { path: `_private/${longDir}/Secret.md`, content: '# Sealed Long Dir 1\n' },
    { path: `_private/${longDir}/secret.md`, content: '# Sealed Long Dir 2\n' },
    { path: 'Notes/Empty.md', content: '' },
  ], { lang: 'en', importDate: '2026-12-01' })

  assert.equal(plan.docs.length, 11)
  const lowerTargets = plan.docs.map((d) => d.targetPath.toLowerCase())
  assert.equal(new Set(lowerTargets).size, plan.docs.length, `all target paths must be case-insensitively unique: ${JSON.stringify(plan.docs.map((d) => d.targetPath))}`)
  for (const d of plan.docs) {
    assert.ok(d.targetPath.length <= MAX_PATH_LEN, `targetPath exceeds MAX_PATH_LEN: ${d.targetPath.length}`)
    assert.equal(d.issues.length, 0, `generated doc ${d.targetPath} must validate cleanly: ${JSON.stringify(d.issues)}`)
  }
  const sealedLongDocs = plan.docs.filter((d) => d.sourcePath.startsWith('_private/'))
  assert.equal(sealedLongDocs.length, 2)
  for (const d of sealedLongDocs) {
    assert.ok(d.targetPath.startsWith('sealed/'), `long dir trim must preserve sealed/ root prefix: ${d.targetPath}`)
    assert.equal(d.agentAccess, 'none')
  }

  // Direct unit check on sanitizeVaultPath & appendVaultPathSuffix with >= MAX_PATH_LEN directory prefix
  const nearMaxDir = `knowledge/${'x'.repeat(MAX_PATH_LEN - 12)}/n`
  assert.ok(sanitizeVaultPath(`knowledge/${longDir}/note`).length <= MAX_PATH_LEN)
  const s2 = appendVaultPathSuffix(nearMaxDir, '-2')
  const s3 = appendVaultPathSuffix(nearMaxDir, '-3')
  const s10 = appendVaultPathSuffix(nearMaxDir, '-10')
  assert.ok(s2.length <= MAX_PATH_LEN && s2.endsWith('-2'), `suffix -2 lost: ${s2}`)
  assert.ok(s3.length <= MAX_PATH_LEN && s3.endsWith('-3'), `suffix -3 lost: ${s3}`)
  assert.ok(s10.length <= MAX_PATH_LEN && s10.endsWith('-10'), `suffix -10 lost: ${s10}`)
  assert.equal(new Set([s2, s3, s10]).size, 3)
})
