/**
 * Adversarial regression tests for Area 2:
 * Adaptive slash commands (alias normalization, busy /compact alias blocking, Tab completion safety)
 * and Attachment lifecycle (blob: URL revocation on real sessions, DraftAttachmentChip broken preview recovery,
 * and unready live attachment send guard).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))

async function loadBundledTs<T = Record<string, unknown>>(rel: string): Promise<T> {
  const out = await build({
    entryPoints: [resolve(here, rel)],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    loader: { '.md': 'text' },
    define: { 'import.meta.env': '{}' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<T>
}

test('slashCommands normalizes leading "/" on aliases, detects compact aliases without modeAction, and Tab-completes safely', async () => {
  const sc = await loadBundledTs<typeof import('../src/features/chat/slashCommands.ts') & {
    findMatchingSlashCommand?: (
      commands: readonly { name: string; aliases?: readonly string[]; modeAction?: string }[] | undefined,
      commandName: string,
    ) => { name: string; aliases?: readonly string[]; modeAction?: string } | undefined
    isCompactSlashCommand?: (commandName: string, matched?: { name: string; modeAction?: string }) => boolean
    resolveSlashTabCompletion?: (entry: { key: string; isSkill?: boolean; hint?: string; requiresArg?: boolean }) => { text: string; execute: boolean }
  }>('../src/features/chat/slashCommands.ts')

  const cmds = [
    { name: '/compact', description: 'Compact history', source: 'native' as const, aliases: ['/summarize', 'shrink'] },
    { name: 'review', description: 'Review diff', source: 'native' as const, aliases: ['/code-review'] },
  ]

  // 1. buildSlashEntries matches aliases that carry a leading '/'
  const aliasHits = sc.buildSlashEntries({
    text: '/code-rev',
    runtime: true,
    cli: true,
    commands: cmds,
    includeDocsSkills: false,
    lang: 'en',
    allowCompact: true,
    allowNew: true,
    showPlanToggle: true,
    engineModels: [],
    engineEfforts: false,
  })
  assert.equal(aliasHits[0]?.key, 'review', 'alias with leading "/" must match prefix query')

  // 2. Busy /compact (allowCompact: false) omits compact even when queried via alias
  const busyCompactAlias = sc.buildSlashEntries({
    text: '/summarize',
    runtime: true,
    cli: true,
    commands: cmds,
    includeDocsSkills: false,
    lang: 'en',
    allowCompact: false,
    allowNew: true,
    showPlanToggle: true,
    engineModels: [],
    engineEfforts: false,
  })
  assert.equal(busyCompactAlias.length, 0, 'compact command must remain hidden when busy even via alias')

  // 3. findMatchingSlashCommand & isCompactSlashCommand handle aliases with or without leading '/' and without modeAction
  assert.equal(typeof sc.findMatchingSlashCommand, 'function', 'findMatchingSlashCommand must be exported')
  assert.equal(typeof sc.isCompactSlashCommand, 'function', 'isCompactSlashCommand must be exported')
  const matchedAlias = sc.findMatchingSlashCommand!(cmds, 'summarize')
  assert.equal(matchedAlias?.name, '/compact')
  assert.equal(sc.isCompactSlashCommand!('summarize', matchedAlias), true, 'alias of /compact without modeAction must still be recognized as compact')
  assert.equal(sc.isCompactSlashCommand!('compact', undefined), true)
  assert.equal(sc.isCompactSlashCommand!('review', sc.findMatchingSlashCommand!(cmds, 'code-review')), false)

  // 4. Tab completion NEVER executes destructive argless commands (/stop, /new); it completes into the input
  assert.equal(typeof sc.resolveSlashTabCompletion, 'function', 'resolveSlashTabCompletion must be exported')
  assert.deepEqual(sc.resolveSlashTabCompletion!({ key: 'stop' }), { text: '/stop', execute: false })
  assert.deepEqual(sc.resolveSlashTabCompletion!({ key: 'new' }), { text: '/new', execute: false })
  assert.deepEqual(sc.resolveSlashTabCompletion!({ key: 'rename', hint: '<title>', requiresArg: true }), { text: '/rename ', execute: false })
  assert.deepEqual(sc.resolveSlashTabCompletion!({ key: 'customize-docs', isSkill: true }), { text: '/customize-docs ', execute: false })
})

test('Composer revokes owned blob URLs on real session unmount, recovers broken previews, guards unready live attachments, and blocks compact aliases', () => {
  const composerSrc = readFileSync(new URL('../src/features/chat/Composer.tsx', import.meta.url), 'utf8')
  const draftSrc = readFileSync(new URL('../src/features/chat/DraftSession.tsx', import.meta.url), 'utf8')
  const chatSrc = readFileSync(new URL('../src/pages/chat/index.tsx', import.meta.url), 'utf8')

  // 1. Composer must NOT skip blob URL revocation on real sessions (`if (!activeSessionId && ...)`)
  assert.doesNotMatch(
    composerSrc,
    /if\s*\(\s*!activeSessionId\s*&&\s*typeof URL\.revokeObjectURL === 'function'\s*\)/,
    'Composer must revoke ownedBlobUrls on real session unmount/switch too',
  )

  // 2. DraftAttachmentChip falls back to fetchAttachmentBlobUrl / loadDraftBlob when att.preview breaks
  assert.match(composerSrc, /previewBroken/, 'DraftAttachmentChip must recover when a revoked blob: att.preview fails to load')

  // 3. Composer uses resolveSlashTabCompletion so Tab completes rather than running destructive commands
  assert.match(composerSrc, /resolveSlashTabCompletion\(/, 'Composer Tab handler must use resolveSlashTabCompletion')

  // 4. Composer, DraftSession, and Chat page all use shared slash command matching & compact detection
  assert.match(composerSrc, /isCompactSlashCommand\(/, 'Composer must use isCompactSlashCommand for busy /compact blocking')
  assert.match(chatSrc, /isCompactSlashCommand\(/, 'Chat executeCommand must use isCompactSlashCommand')
  assert.match(draftSrc, /findMatchingSlashCommand\(/, 'DraftSession must use findMatchingSlashCommand')

  // 5. Live mode send guards unready attachments (missing ref) instead of silently dropping them
  assert.match(composerSrc, /hasUnreadyAttachment/, 'Composer must guard against sending live attachments without an uploaded ref')
})
