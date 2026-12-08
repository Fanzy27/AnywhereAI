import test from 'node:test'
import assert from 'node:assert/strict'
import {
  compareSemver,
  evaluateReminderCadence,
  formatBytes,
  formatSpeed,
  hasVisibleUpdateBadge,
  isNewerVersion,
  nextSnoozePrefs,
  normalizeClientRelease,
  parseReleaseNotesBlocks,
  REMINDER_BACKOFF_MS,
} from '../src/features/update/updateModel.ts'

test('updateModel: semver comparison & badge visibility auto-clear once upgraded', () => {
  assert.equal(compareSemver('0.1.2', '0.1.1'), 1)
  assert.equal(compareSemver('v0.1.1', '0.1.1'), 0)
  assert.equal(isNewerVersion('0.2.0', '0.1.1'), true)
  assert.equal(isNewerVersion('0.1.1', '0.1.1'), false)
  assert.equal(isNewerVersion('0.1.0', '0.1.1'), false)

  assert.equal(hasVisibleUpdateBadge({ phase: 'available', currentVersion: '0.1.1', latestVersion: '0.1.2' }), true)
  assert.equal(hasVisibleUpdateBadge({ phase: 'downloaded', currentVersion: '0.1.1', latestVersion: '0.1.2' }), true)
  assert.equal(hasVisibleUpdateBadge({ phase: 'up-to-date', currentVersion: '0.1.2', latestVersion: '0.1.2' }), false)
  assert.equal(hasVisibleUpdateBadge({ phase: 'available', currentVersion: '0.1.2', latestVersion: '0.1.2' }), false)
})

test('updateModel: remind-only cadence backs off 24h -> 72h -> 7d without nagging and respects skippedVersion', () => {
  const t0 = 1_760_000_000_000
  assert.equal(evaluateReminderCadence({}, '0.1.2', '0.1.1', t0).shouldPrompt, true)

  const s1 = nextSnoozePrefs({}, 'later', '0.1.2', t0)
  assert.equal(s1.snoozeUntil, t0 + REMINDER_BACKOFF_MS[0])
  assert.equal(evaluateReminderCadence(s1, '0.1.2', '0.1.1', t0 + 60_000).shouldPrompt, false)
  assert.equal(evaluateReminderCadence(s1, '0.1.2', '0.1.1', t0 + REMINDER_BACKOFF_MS[0] + 1).shouldPrompt, true)

  const s2 = nextSnoozePrefs(s1, 'later', '0.1.2', t0 + REMINDER_BACKOFF_MS[0] + 10)
  assert.equal(s2.snoozeCount, 2)
  assert.equal(s2.snoozeUntil, t0 + REMINDER_BACKOFF_MS[0] + 10 + REMINDER_BACKOFF_MS[1])

  const sSkip = nextSnoozePrefs(s2, 'skip', '0.1.2', t0 + 999_999)
  assert.equal(evaluateReminderCadence(sSkip, '0.1.2', '0.1.1', t0 + 9_999_999_999).shouldPrompt, false)
  assert.equal(evaluateReminderCadence(sSkip, '0.1.3', '0.1.1', t0 + 9_999_999_999).shouldPrompt, true)
})

test('updateModel: normalizeClientRelease supports both update-manifest.json and GitHub Releases API for Android/iOS/Linux deb', () => {
  const fromManifest = normalizeClientRelease(
    {
      schemaVersion: 1,
      version: '0.2.0',
      tag: 'v0.2.0',
      publishedAt: '2026-12-07T00:00:00Z',
      releaseUrl: 'https://github.com/Fanzy27/AnywhereAI/releases/tag/v0.2.0',
      releaseNotes: '## v0.2.0\n- **Feature**: One-click update',
      platforms: {
        android: { filename: 'AnywhereAI-android.apk', url: 'https://example.com/AnywhereAI-android.apk', size: 12345 },
        ios: { url: 'https://testflight.apple.com/join/demo' },
      },
    },
    'android',
  )
  assert.ok(fromManifest)
  assert.equal(fromManifest.version, '0.2.0')
  assert.equal(fromManifest.downloadUrl, 'https://example.com/AnywhereAI-android.apk')

  const fromGh = normalizeClientRelease(
    {
      tag_name: 'v0.2.1',
      html_url: 'https://github.com/Fanzy27/AnywhereAI/releases/tag/v0.2.1',
      body: '### Highlights\n- **Fix**: Mobile update link\n\n---\n\n### Downloads\n| x |',
      assets: [
        { name: 'AnywhereAI-linux-x64.deb', browser_download_url: 'https://github.com/Fanzy27/AnywhereAI/releases/download/v0.2.1/AnywhereAI-linux-x64.deb', size: 99999 },
      ],
    },
    'linux-x64-deb',
  )
  assert.ok(fromGh)
  assert.equal(fromGh.version, '0.2.1')
  assert.equal(fromGh.downloadFilename, 'AnywhereAI-linux-x64.deb')
  assert.ok(!fromGh.releaseNotes.includes('### Downloads'))
})

test('updateModel: parseReleaseNotesBlocks parses headings, bold-lead bullets, and strips links safely', () => {
  const blocks = parseReleaseNotesBlocks('## What is new\n- **In-app update ([#25](https://github.com/a/b))**: Seamless upgrade\nPlain line')
  assert.deepEqual(blocks, [
    { kind: 'heading', text: 'What is new' },
    { kind: 'bullet', lead: 'In-app update (#25)', text: 'Seamless upgrade' },
    { kind: 'paragraph', text: 'Plain line' },
  ])
  assert.equal(formatBytes(1536), '1.5 KB')
  assert.equal(formatBytes(2 * 1024 * 1024), '2.0 MB')
  assert.equal(formatSpeed(512 * 1024), '512.0 KB/s')
})
