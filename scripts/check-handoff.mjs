#!/usr/bin/env node
// Pre-commit check: every commit must update the hand-over / progress document (AGENTS.md).
// - fails when AGENTS.md is not part of the staged change set;
// - fails when the "最后更新" status line is not a valid date;
// - fails when §4 (最近变更) has no row for the date of the commit.
// Escape hatch for humans only: `git commit --no-verify` (note why in AGENTS.md §4). Agents must not use it.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
const fail = (msg) => { console.error(`\n✗ handoff check: ${msg}\n  Update AGENTS.md (§1 状态行、§3 看板、§4 最近变更) and stage it, then commit again.\n`); process.exit(1) }

const staged = git('diff', '--cached', '--name-only').split('\n').filter(Boolean)
if (staged.length === 0) process.exit(0)                      // nothing staged (e.g. amend/merge edge cases): let git handle it
if (!staged.includes('AGENTS.md')) fail('AGENTS.md is not part of this commit.')

const text = readFileSync(join(root, 'AGENTS.md'), 'utf8')
const m = /\*\*最后更新\*\*：(\d{4}-\d{2}-\d{2})/.exec(text)
if (!m) fail('AGENTS.md §1 is missing the "**最后更新**：YYYY-MM-DD" line.')
const d = new Date(`${m[1]}T00:00:00Z`)
if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== m[1]) fail(`"最后更新" is not a real date: ${m[1]}`)

const section = /## 4\. 最近变更[\s\S]*?(?=\n## |\s*$)/.exec(text)
if (!section) fail('AGENTS.md has no "## 4. 最近变更" section.')
const rows = section[0].split('\n').filter((l) => /^\|\s*\d{4}-\d{2}-\d{2}\s*\|/.test(l))
if (rows.length === 0) fail('AGENTS.md §4 has no change rows.')
if (!rows[0].includes(m[1])) fail(`the newest row in §4 (${rows[0].slice(0, 40)}…) does not match "最后更新" (${m[1]}). Put the newest row first.`)
process.exit(0)
