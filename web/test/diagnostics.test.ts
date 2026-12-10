import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildAgentDiagnosticReport,
  clearClientErrors,
  getRecentClientErrors,
  recordApiError,
  recordRenderError,
  sanitizeApiPath,
  sanitizeDiagnosticText,
  sanitizeHubUrlForReport,
} from '../src/lib/diagnostics.ts'

test('web diagnostics: sanitizes tokens, query secrets, private keys, and hub URLs', () => {
  const dirty = 'Bearer secretToken987654 | aa-admin-1234567890abcdef | ?ticket=secretTicket&code=12345&foo=bar'
  const clean = sanitizeDiagnosticText(dirty)
  assert.ok(!clean.includes('secretToken987654'))
  assert.ok(!clean.includes('aa-admin-1234567890abcdef'))
  assert.ok(!clean.includes('secretTicket'))
  assert.ok(!clean.includes('12345'))
  assert.ok(clean.includes('foo=bar'))

  assert.equal(sanitizeApiPath('/api/v1/sessions/s1/stream?ticket=abc123&after=seq:9'), '/api/v1/sessions/s1/stream')
  assert.equal(sanitizeHubUrlForReport('https://user:pass@hub.example.com:8787/sub?token=xyz'), 'https://hub.example.com:8787/sub')
  assert.equal(sanitizeHubUrlForReport(null), '(not connected)')
})

test('web diagnostics: records API/render errors, ignores E_ABORTED, and builds Agent-ready Markdown report', () => {
  clearClientErrors()

  recordApiError({ method: 'GET', path: '/api/v1/sessions', code: 'E_ABORTED', message: 'aborted' })
  assert.equal(getRecentClientErrors().length, 0)

  recordApiError({ method: 'POST', path: '/api/v1/chat?token=leak123', status: 500, code: 'E_INTERNAL', message: 'Bearer secretValue123456 failed' })
  recordRenderError(new Error('Boom render aa-dev-998877665544'), '\n    at ChatView')

  const captured = getRecentClientErrors()
  assert.equal(captured.length, 2)
  assert.equal(captured[0]!.level, 'error')
  assert.equal(captured[0]!.path, '/api/v1/chat')
  assert.ok(!captured[0]!.message.includes('secretValue123456'))
  assert.ok(!captured[1]!.message.includes('aa-dev-998877665544'))

  const report = buildAgentDiagnosticReport({
    appVersion: '0.1.2',
    activeWebVersion: '0.1.3',
    usingHotBundle: true,
    runtimeLabel: 'Desktop app (all-in-one local mode)',
    mode: 'local',
    hubUrl: 'http://127.0.0.1:43210/?token=shouldnotappear',
    deviceId: 'dev_abc',
    route: '#/chat/s1',
    desktopInfo: {
      logDir: '/Users/demo/Library/Application Support/AnywhereAI/logs',
      files: [
        { name: 'main.log', path: '/Users/demo/Library/Application Support/AnywhereAI/logs/main.log', sizeBytes: 1200, updatedAt: '2026-12-10T15:00:00.000Z' },
        { name: 'core.log', path: '/Users/demo/Library/Application Support/AnywhereAI/logs/core.log', sizeBytes: 0, updatedAt: null },
        { name: 'node.log', path: '/Users/demo/Library/Application Support/AnywhereAI/logs/node.log', sizeBytes: 512, updatedAt: '2026-12-10T15:00:01.000Z' },
      ],
      verbose: false,
      devToolsOpen: false,
      platform: 'darwin',
      arch: 'arm64',
      appVersion: '0.1.2',
      electronVersion: '44.7.0',
      nodeVersion: '24.0.0',
      remoteDebuggingPort: 9222,
    },
    recentDesktopLogs: {
      logDir: '/Users/demo/Library/Application Support/AnywhereAI/logs',
      channels: {
        main: ['{"level":"error","event":"renderer.error","msg":"Bearer topsecret999999"}'],
        core: [],
        node: ['{"level":"warn","event":"node.reconnect"}'],
      },
    },
  })

  assert.ok(report.includes('# AnywhereAI Diagnostic Report (Sanitized)'))
  assert.ok(report.includes('v0.1.2 (web hot-bundle v0.1.3)'))
  assert.ok(report.includes('http://127.0.0.1:9222'))
  assert.ok(report.includes('## Local Log Files (Agent can read these directly)'))
  assert.ok(report.includes('main.log'))
  assert.ok(report.includes('## Recent Client / API Errors (2)'))
  assert.ok(report.includes('POST /api/v1/chat HTTP 500 (E_INTERNAL)'))
  assert.ok(report.includes('## Recent main.log Tail (1 lines)'))
  assert.ok(!report.includes('shouldnotappear'))
  assert.ok(!report.includes('topsecret999999'))

  clearClientErrors()
  assert.equal(getRecentClientErrors().length, 0)
})
