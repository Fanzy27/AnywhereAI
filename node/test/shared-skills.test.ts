import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  defaultDeviceSeedSkillDirs,
  discoverDeviceSkills,
  ensureSharedSkillsDir,
  resolveSharedSkillsDir,
} from '../src/skills.ts'
import { discoverClaudeFilesystemCommands } from '../src/adapters/claude-commands.ts'

test('per-device shared Markdown skills directory seeds non-destructively, preserves user edits, and exposes skills to local agents', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-shared-skills-'))
  try {
    const locations = { home: { path: join(root, 'aa-home'), source: 'env' as const } }
    const resolved = resolveSharedSkillsDir(locations, {})
    assert.equal(resolved, join(root, 'aa-home', 'skills'))
    assert.equal(
      resolveSharedSkillsDir(locations, { AA_SKILLS_DIR: join(root, 'custom-public-skills') }),
      join(root, 'custom-public-skills'),
    )

    // Repo plain-Markdown skills dir is discoverable without bundling into JS
    const seeds = defaultDeviceSeedSkillDirs()
    assert.ok(seeds.length >= 1, 'expected repo platform/skills seed dir')

    const first = ensureSharedSkillsDir({ skillsDir: resolved, seedDirs: seeds })
    assert.ok(first.seeded.includes('custom-source'), `expected custom-source seeded, got ${JSON.stringify(first.seeded)}`)
    const skillPath = join(resolved, 'custom-source', 'SKILL.md')
    const initialBody = readFileSync(skillPath, 'utf8')
    assert.ok(initialBody.includes('bridges/folder-bridge.mjs'))
    assert.ok(initialBody.includes('/api/v1/ingest/push'))

    // User/Agent edits in the shared directory must NEVER be overwritten on subsequent startup
    writeFileSync(skillPath, '---\nname: custom-source\ndescription: User customized skill\n---\n# Custom body\n', 'utf8')
    // User drops a brand-new standalone Markdown skill file into the shared directory
    writeFileSync(
      join(resolved, 'my-meeting-sop.md'),
      '---\nname: my-meeting-sop\ndescription: Local team meeting checklist\n---\n# Team SOP\n',
      'utf8',
    )
    const second = ensureSharedSkillsDir({ skillsDir: resolved, seedDirs: seeds })
    assert.equal(second.seeded.length, 0)
    assert.ok(readFileSync(skillPath, 'utf8').includes('User customized skill'))

    const discovered = discoverDeviceSkills(resolved)
    assert.ok(discovered.some((s) => s.name === 'custom-source' && s.description === 'User customized skill'))
    assert.ok(discovered.some((s) => s.name === 'my-meeting-sop' && s.file === 'my-meeting-sop.md'))

    // Claude Code filesystem command/skill discovery also sees shared device skills
    const fakeClaudeCfg = join(root, 'claude-cfg')
    mkdirSync(fakeClaudeCfg, { recursive: true })
    const cmds = await discoverClaudeFilesystemCommands({
      claudeConfigDir: fakeClaudeCfg,
      sharedSkillsDir: resolved,
    })
    assert.ok(
      cmds.some((c) => c.name === 'custom-source' && c.source === 'skill'),
      'expected Claude command discovery to include shared device skill custom-source',
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
