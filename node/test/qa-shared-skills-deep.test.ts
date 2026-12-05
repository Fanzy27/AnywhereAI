/**
 * Deep QA & bug-regression tests for per-device shared Markdown skills (`skills/` -> `$AA_SKILLS_DIR`).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  defaultDeviceSeedSkillDirs,
  discoverDeviceSkills,
  ensureSharedSkillsDir,
  resolveSharedSkillsDir,
} from '../src/skills.ts'

const QA_SKILLS_TMP = '/tmp/aa-qa-sources/skills'
mkdirSync(QA_SKILLS_TMP, { recursive: true })

test('shared skills: non-destructive seeding into AA_SKILLS_DIR, preserves user edits, custom .md & subdirs, and parses frontmatter', (t) => {
  const runDir = mkdtempSync(join(QA_SKILLS_TMP, 'run-'))
  const skillsDir = join(runDir, 'public-skills')
  t.after(() => rmSync(runDir, { recursive: true, force: true }))

  // Env override AA_SKILLS_DIR takes precedence over AA_HOME/skills
  const resolved = resolveSharedSkillsDir(
    { home: { path: join(runDir, 'aa-home'), source: 'env' } },
    { AA_SKILLS_DIR: skillsDir },
  )
  assert.equal(resolved, skillsDir)

  // Seed from repo skills/ directory
  const seedDirs = defaultDeviceSeedSkillDirs()
  assert.ok(seedDirs.length >= 1, 'repo skills/ directory must be discovered')

  const first = ensureSharedSkillsDir({ skillsDir: resolved, seedDirs })
  assert.ok(first.seeded.includes('custom-source'), `expected custom-source in ${JSON.stringify(first.seeded)}`)
  assert.ok(first.seeded.includes('scheduled-wake'), `expected scheduled-wake in ${JSON.stringify(first.seeded)}`)
  assert.ok(existsSync(join(resolved, 'custom-source', 'SKILL.md')))
  assert.ok(existsSync(join(resolved, 'scheduled-wake', 'SKILL.md')))
  assert.equal(existsSync(join(resolved, 'README.md')), false, 'README.md must NOT be seeded as a skill')

  // Verify frontmatter of all seeded repo skills parses cleanly
  const initialDiscovered = discoverDeviceSkills(resolved)
  const customSkill = initialDiscovered.find((s) => s.name === 'custom-source')
  const wakeSkill = initialDiscovered.find((s) => s.name === 'scheduled-wake')
  assert.ok(customSkill && customSkill.description.length > 5 && customSkill.whenToUse.length > 10)
  assert.ok(wakeSkill && wakeSkill.description.length > 5 && wakeSkill.whenToUse.length > 10)

  // User modifies existing custom-source/SKILL.md + adds standalone .md + adds custom subdir skill + adds skill without frontmatter + hidden dir
  const customPath = join(resolved, 'custom-source', 'SKILL.md')
  const editedContent = '---\nname: custom-source\ndescription: "My Local Override"\nwhenToUse: \'Always check local rules\'\n---\n# Custom Override\n'
  writeFileSync(customPath, editedContent, 'utf8')
  writeFileSync(
    join(resolved, 'standalone-sop.md'),
    '---\nname: standalone-sop\nsummary: Standalone summary fallback\nwhen: On release day\n---\n# Release SOP\n',
    'utf8',
  )
  mkdirSync(join(resolved, 'team-subdir-skill'), { recursive: true })
  writeFileSync(join(resolved, 'team-subdir-skill', 'SKILL.md'), '# No Frontmatter Skill\nPlain markdown body.\n', 'utf8')
  mkdirSync(join(resolved, '.hidden-skill'), { recursive: true })
  writeFileSync(join(resolved, '.hidden-skill', 'SKILL.md'), '---\nname: hidden\n---\n', 'utf8')

  // Re-seeding MUST be strictly non-destructive
  const second = ensureSharedSkillsDir({ skillsDir: resolved, seedDirs })
  assert.deepEqual(second.seeded, [])
  assert.equal(readFileSync(customPath, 'utf8'), editedContent)

  // Delete one seeded skill -> re-seeding restores ONLY the missing skill while preserving everything else
  rmSync(join(resolved, 'scheduled-wake'), { recursive: true, force: true })
  const third = ensureSharedSkillsDir({ skillsDir: resolved, seedDirs })
  assert.deepEqual(third.seeded, ['scheduled-wake'])
  assert.equal(readFileSync(customPath, 'utf8'), editedContent)

  // Verify discovery across all layouts & frontmatter fallbacks
  const discovered = discoverDeviceSkills(resolved)
  assert.equal(discovered.find((s) => s.name === 'custom-source')?.description, 'My Local Override')
  assert.equal(discovered.find((s) => s.name === 'custom-source')?.whenToUse, 'Always check local rules')
  assert.equal(discovered.find((s) => s.name === 'standalone-sop')?.description, 'Standalone summary fallback')
  assert.equal(discovered.find((s) => s.name === 'standalone-sop')?.whenToUse, 'On release day')
  assert.equal(discovered.find((s) => s.name === 'team-subdir-skill')?.description, 'team-subdir-skill')
  assert.equal(discovered.some((s) => s.name === 'hidden'), false, 'hidden directories must be skipped')
})
