import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { build } from 'esbuild'
import type { HubAgent, HubDevice } from '../src/lib/api/mappers.ts'
import { errText } from '../src/features/live/errors.ts'
import { formatFriendlyNotice, friendlyNoticeKey } from '../src/features/chat/wikilinks.ts'
import { TranscriptFolder, foldEvents } from '../src/lib/agentEvents.ts'
import { resolveCliCompatNotice, formatCliCompatTooltip, isProbeFailureStatus, probeStatusLabelKey } from '../src/features/live/cliCompatUi.ts'
import { buildEqualExecutorGroups } from '../src/features/bots/botExecutorPickerModel.ts'
import { toAgentEvents } from '../../packages/protocol/src/web-bridge.ts'
import { FAILURE_CLASSES, FAILURE_INFO, failureInfoOf, type SessionEvent } from '../../packages/protocol/src/index.ts'
import zhLive from '../src/i18n/zh/live.ts'
import enLive from '../src/i18n/en/live.ts'
import zhChat from '../src/i18n/zh/chat.ts'
import enChat from '../src/i18n/en/chat.ts'
import type { Agent, CliDiagnostic } from '../src/data/types.ts'
import type { ScanAgent } from '../src/lib/setup.ts'

const here = dirname(fileURLToPath(import.meta.url))
const loadTs = async <T = Record<string, any>>(rel: string): Promise<T> => {
  const out = await build({
    entryPoints: [resolve(here, rel)],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<T>
}

function makeT(dict: Record<string, string>) {
  return (key: string, vars?: Record<string, string | number>): string => {
    let text = dict[key] ?? key
    if (vars) {
      for (const [k, v] of Object.entries(vars)) {
        text = text.replaceAll(`{${k}}`, String(v))
      }
    }
    return text
  }
}

const tEn = makeT({ ...enChat, ...enLive })
const tZh = makeT({ ...zhChat, ...zhLive })

test('mapAgent preserves cliVersion, compatStatus, minimumVersion, compatWarning, upgradeHint, probeStatus, and cliDiagnostics', async () => {
  const { mapAgent: mapAgentBundled } = await loadTs<{ mapAgent: (a: HubAgent) => Agent }>('../src/lib/api/mappers.ts')
  const diagnostics: CliDiagnostic[] = [
    {
      code: 'E_CLAUDE_SDK_FALLBACK',
      level: 'warn',
      message: 'Claude SDK incompatible; fell back to CLI stream-json',
      at: 1_735_600_000_000,
      detail: { installedVersion: '1.0.9' },
    },
  ]
  const raw: HubAgent = {
    id: 'claude',
    deviceId: 'dev_workstation',
    deviceName: 'Workstation',
    deviceOnline: true,
    kind: 'cli',
    name: 'Claude Code',
    state: 'ready',
    engine: {
      runtime: 'claude',
      version: '1.0.9',
      model: 'claude-sonnet-4-5',
      compatStatus: 'too_old',
      minimumVersion: '2.0.0',
      compatWarning: 'Claude Code 1.0.9 is below minimum 2.0.0',
      upgradeHint: 'npm install -g @anthropic-ai/claude-code',
      probeStatus: 'ok',
      diagnostics,
    },
    capabilities: {
      fork: 'native',
      ask: ['fork', 'digest'],
      steer: true,
      queue: { supported: true, durable: false },
      mcpServers: true,
      transport: 'cli',
    },
  }

  const mapped = mapAgentBundled(raw)
  assert.equal(mapped.cliVersion, '1.0.9')
  assert.equal(mapped.compatStatus, 'too_old')
  assert.equal(mapped.minimumVersion, '2.0.0')
  assert.equal(mapped.compatWarning, 'Claude Code 1.0.9 is below minimum 2.0.0')
  assert.equal(mapped.upgradeHint, 'npm install -g @anthropic-ai/claude-code')
  assert.equal(mapped.probeStatus, 'ok')
  assert.deepEqual(mapped.cliDiagnostics, diagnostics)

  // Open-vocabulary resilience: unknown compatStatus/probeStatus degrade cleanly instead of crashing
  const unknownMapped = mapAgentBundled({
    ...raw,
    engine: {
      runtime: 'claude',
      compatStatus: 'future_status' as any,
      probeStatus: 'future_probe' as any,
      diagnostics: [{ code: 'W_CLI_DEGRADED', level: 'info', message: 'fallback' }],
    },
  })
  assert.equal(unknownMapped.compatStatus, 'unknown')
  assert.equal(unknownMapped.probeStatus, 'unprobed')
  assert.equal(unknownMapped.cliDiagnostics?.length, 1)
})

test('errText formats E_CLI_VERSION_UNSUPPORTED, E_CLI_FLAG_UNSUPPORTED, E_CLI_PROTOCOL_INCOMPATIBLE, and E_CAPABILITY_UNSUPPORTED(cli_version_too_old) in en & zh', () => {
  // 1. E_CLI_VERSION_UNSUPPORTED with installedVersion + minimumVersion + upgradeHint
  const verFullEn = errText(tEn, 'E_CLI_VERSION_UNSUPPORTED', {
    installedVersion: '0.41.0',
    minimumVersion: '0.95.0',
    upgradeHint: 'npm install -g @openai/codex',
  })
  const verFullZh = errText(tZh, 'E_CLI_VERSION_UNSUPPORTED', {
    installedVersion: '0.41.0',
    minimumVersion: '0.95.0',
    upgradeHint: 'npm install -g @openai/codex',
  })
  assert.match(verFullEn, /0\.41\.0/)
  assert.match(verFullEn, /0\.95\.0/)
  assert.match(verFullEn, /npm install -g @openai\/codex/)
  assert.match(verFullZh, /0\.41\.0/)
  assert.match(verFullZh, /0\.95\.0/)
  assert.match(verFullZh, /npm install -g @openai\/codex/)

  // 2. E_CLI_VERSION_UNSUPPORTED with model + installedVersion + upgradeHint
  const verModelEn = errText(tEn, 'E_CLI_VERSION_UNSUPPORTED', {
    model: 'gpt-5.4',
    installedVersion: '0.98.0',
    upgradeHint: 'npm install -g @openai/codex',
  })
  const verModelZh = errText(tZh, 'E_CLI_VERSION_UNSUPPORTED', {
    model: 'gpt-5.4',
    installedVersion: '0.98.0',
    upgradeHint: 'npm install -g @openai/codex',
  })
  assert.match(verModelEn, /gpt-5\.4/)
  assert.match(verModelEn, /0\.98\.0/)
  assert.match(verModelZh, /gpt-5\.4/)
  assert.match(verModelZh, /0\.98\.0/)

  // 3. E_CLI_VERSION_UNSUPPORTED without details -> localized fallback (no raw key leak)
  const verFallbackEn = errText(tEn, 'E_CLI_VERSION_UNSUPPORTED')
  const verFallbackZh = errText(tZh, 'E_CLI_VERSION_UNSUPPORTED')
  assert.ok(!verFallbackEn.includes('live.err.'))
  assert.ok(!verFallbackZh.includes('live.err.'))
  assert.match(verFallbackEn, /CLI version/i)
  assert.match(verFallbackZh, /CLI 版本/)

  // 4. E_CLI_FLAG_UNSUPPORTED with and without details
  const flagEn = errText(tEn, 'E_CLI_FLAG_UNSUPPORTED', {
    flag: '--include-partial-messages',
    upgradeHint: 'npm install -g @anthropic-ai/claude-code',
  })
  const flagZh = errText(tZh, 'E_CLI_FLAG_UNSUPPORTED', {
    flag: '--include-partial-messages',
    upgradeHint: 'npm install -g @anthropic-ai/claude-code',
  })
  assert.match(flagEn, /--include-partial-messages/)
  assert.match(flagEn, /npm install -g @anthropic-ai\/claude-code/)
  assert.match(flagZh, /--include-partial-messages/)
  assert.match(flagZh, /npm install -g @anthropic-ai\/claude-code/)
  assert.ok(!errText(tEn, 'E_CLI_FLAG_UNSUPPORTED').includes('live.err.'))
  assert.ok(!errText(tZh, 'E_CLI_FLAG_UNSUPPORTED').includes('live.err.'))

  // 5. E_CLI_PROTOCOL_INCOMPATIBLE with and without details
  const protoEn = errText(tEn, 'E_CLI_PROTOCOL_INCOMPATIBLE', {
    protocolVersion: '0.1',
    minimumVersion: '2.0.0',
    upgradeHint: 'brew upgrade claude-code',
  })
  const protoZh = errText(tZh, 'E_CLI_PROTOCOL_INCOMPATIBLE', {
    protocolVersion: '0.1',
    minimumVersion: '2.0.0',
    upgradeHint: 'brew upgrade claude-code',
  })
  assert.match(protoEn, /0\.1/)
  assert.match(protoEn, /2\.0\.0/)
  assert.match(protoEn, /brew upgrade claude-code/)
  assert.match(protoZh, /0\.1/)
  assert.match(protoZh, /2\.0\.0/)
  assert.match(protoZh, /brew upgrade claude-code/)
  assert.ok(!errText(tEn, 'E_CLI_PROTOCOL_INCOMPATIBLE').includes('live.err.'))
  assert.ok(!errText(tZh, 'E_CLI_PROTOCOL_INCOMPATIBLE').includes('live.err.'))

  // 6. E_CAPABILITY_UNSUPPORTED with cli_version_too_old reason
  const capEn = errText(tEn, 'E_CAPABILITY_UNSUPPORTED', {
    capabilityParity: {
      rejectedReasons: ['cli_version_too_old: installed 0.40.0 < minimum 0.95.0 — upgrade: npm i -g @openai/codex'],
    },
  })
  const capZh = errText(tZh, 'E_CAPABILITY_UNSUPPORTED', {
    capabilityParity: {
      rejectedReasons: ['cli_version_too_old: installed 0.40.0 < minimum 0.95.0 — upgrade: npm i -g @openai/codex'],
    },
  })
  assert.match(capEn, /too old/i)
  assert.match(capEn, /0\.40\.0/)
  assert.match(capZh, /版本过旧/)
  assert.match(capZh, /0\.40\.0/)

  // 7. Protocol FAILURE_INFO.cli_version i18n key exists in both en and zh
  assert.ok(FAILURE_CLASSES.includes('cli_version'))
  assert.equal(FAILURE_INFO.cli_version.i18nKey, 'failure.cli_version')
  assert.equal(failureInfoOf('cli_version').userAction, 'upgrade_cli')
  assert.ok(enLive['failure.cli_version'], 'en live.ts must define failure.cli_version')
  assert.ok(zhLive['failure.cli_version'], 'zh live.ts must define failure.cli_version')
})

test('web-bridge toAgentEvents & TranscriptFolder preserve notice.details and friendlyNoticeKey maps all CLI degradation codes', () => {
  const rawNotice: SessionEvent = {
    sessionId: 'ses_cli_test',
    agentPath: [],
    receivedAt: 1_735_600_000_000,
    seq: 7,
    kind: 'notice',
    tone: 'error',
    code: 'E_CLI_VERSION_UNSUPPORTED',
    text: 'Codex CLI 0.80.0 does not support gpt-5.4',
    details: {
      model: 'gpt-5.4',
      installedVersion: '0.80.0',
      upgradeHint: 'npm install -g @openai/codex',
    },
  }

  const projected = toAgentEvents([rawNotice])
  assert.equal(projected.length, 1)
  const ev = projected[0]!
  assert.equal(ev.t, 'notice')
  assert.deepEqual((ev as any).details, rawNotice.details)

  const folder = new TranscriptFolder()
  folder.push(ev as any)
  const transcript = folder.snapshot()
  assert.equal(transcript.nodes.length, 1)
  const node = transcript.nodes[0]!
  assert.equal(node.k, 'notice')
  assert.deepEqual((node as any).details, rawNotice.details)

  // formatFriendlyNotice uses details when present on hard CLI error notices
  const formattedEn = formatFriendlyNotice(tEn, (node as any).code, (node as any).text, (node as any).details)
  const formattedZh = formatFriendlyNotice(tZh, (node as any).code, (node as any).text, (node as any).details)
  assert.ok(formattedEn && formattedEn.isFriendly === false)
  assert.match(formattedEn.text, /gpt-5\.4/)
  assert.match(formattedEn.text, /npm install -g @openai\/codex/)
  assert.ok(formattedZh && formattedZh.isFriendly === false)
  assert.match(formattedZh.text, /gpt-5\.4/)
  assert.match(formattedZh.text, /npm install -g @openai\/codex/)

  // Every required CLI degradation/error notice code maps cleanly to an existing i18n key in BOTH en and zh
  const noticeCodes = [
    'E_CLI_VERSION_UNSUPPORTED',
    'E_CLI_FLAG_UNSUPPORTED',
    'E_CLI_PROTOCOL_INCOMPATIBLE',
    'E_CLAUDE_SDK_FALLBACK',
    'E_CLAUDE_ROOT_BYPASS_DEGRADED',
    'E_CLAUDE_MODE_REJECTED',
    'E_CLAUDE_CONTROL_REJECTED',
    'E_ACP_FULL_MODE_UNSUPPORTED',
    'E_ACP_MODE_UNSUPPORTED',
    'W_CODEX_THREAD_MCP_FALLBACK',
    'W_CLI_DEGRADED',
  ] as const

  for (const code of noticeCodes) {
    const key = friendlyNoticeKey(code)
    assert.ok(key, `friendlyNoticeKey must map ${code}`)
    assert.ok(enLive[key], `enLive must define ${key} for ${code}`)
    assert.ok(zhLive[key], `zhLive must define ${key} for ${code}`)
    const fEn = formatFriendlyNotice(tEn, code)
    const fZh = formatFriendlyNotice(tZh, code)
    assert.ok(fEn && fEn.text !== key, `en formatted text missing for ${code}`)
    assert.ok(fZh && fZh.text !== key, `zh formatted text missing for ${code}`)
  }
})

test('too_old CLI is never treated as ready in Onboarding or selectable in BotCreate executor picker', async () => {
  const { partitionOnboardingAgents, findReadyChiefLocalOptions } = await loadTs<{
    partitionOnboardingAgents: (agents: readonly ScanAgent[]) => { chiefCandidates: ScanAgent[]; readyChiefCandidates: ScanAgent[] }
    findReadyChiefLocalOptions: (input: Record<string, unknown>) => Array<{ agentId: string }>
  }>('../src/pages/settings/onboardingChief.ts')
  const scanned: ScanAgent[] = [
    {
      id: 'claude',
      name: 'Claude Code',
      installed: true,
      version: '0.9.0',
      readiness: 'ready',
      compatStatus: 'too_old',
      minimumVersion: '2.0.0',
      compatWarning: 'Claude Code 0.9.0 is below minimum 2.0.0',
      upgradeHint: 'npm install -g @anthropic-ai/claude-code',
    },
    {
      id: 'codex',
      name: 'Codex',
      installed: true,
      version: '0.118.0',
      readiness: 'ready',
      compatStatus: 'supported',
    },
  ]

  const part = partitionOnboardingAgents(scanned)
  assert.deepEqual(part.readyChiefCandidates.map((a) => a.id), ['codex'])
  assert.equal(part.chiefCandidates[0]?.id, 'codex')
  assert.equal(part.chiefCandidates[1]?.id, 'claude')

  const devices: HubDevice[] = [
    {
      id: 'dev_mac',
      name: 'My Mac',
      platform: 'macos',
      createdAt: 1_700_000_000_000,
      revoked: false,
      online: true,
      role: 'device',
      agents: [{ id: 'claude' }, { id: 'codex' }],
    },
  ]
  const agents: Agent[] = [
    {
      id: 'dev_mac:claude',
      deviceId: 'dev_mac',
      kind: 'cli',
      name: 'Claude Code',
      role: '',
      state: 'idle',
      runtime: 'claude',
      model: 'claude-sonnet-4-5',
      tokensToday: 0,
      docScope: { read: '*', write: '' },
      mcpServers: true,
      cliVersion: '0.9.0',
      compatStatus: 'too_old',
      minimumVersion: '2.0.0',
      compatWarning: 'Claude Code 0.9.0 is too old',
      upgradeHint: 'npm install -g @anthropic-ai/claude-code',
    },
    {
      id: 'dev_mac:codex',
      deviceId: 'dev_mac',
      kind: 'cli',
      name: 'Codex',
      role: '',
      state: 'idle',
      runtime: 'codex',
      model: 'gpt-5',
      tokensToday: 0,
      docScope: { read: '*', write: '' },
      mcpServers: true,
      cliVersion: '0.118.0',
      compatStatus: 'supported',
    },
  ]

  const picker = buildEqualExecutorGroups({ devices, agents })
  const macDev = picker.devices.find((d) => d.deviceId === 'dev_mac')!
  const claudeOpt = macDev.agents.find((a) => a.agentId === 'claude')!
  const codexOpt = macDev.agents.find((a) => a.agentId === 'codex')!
  assert.equal(claudeOpt.selectable, false)
  assert.equal(claudeOpt.unavailableReason, 'cli_too_old')
  assert.equal(codexOpt.selectable, true)

  const liveChiefOpts = findReadyChiefLocalOptions({
    agents,
    devices: [{ id: 'dev_mac', name: 'My Mac', platform: 'macos', state: 'online', active: true, lastSeen: new Date().toISOString(), tools: [] }],
    rawDevices: devices,
  })
  assert.deepEqual(liveChiefOpts.map((o) => o.agentId), ['codex'])
})

test('formatFriendlyNotice & foldEvents safely handle non-object notice.details (null, array, string) and non-string detail values without crashing', () => {
  const badDetailsValues: unknown[] = [null, [], ['x'], 'raw-string', 42, true]
  for (const code of ['E_CLI_VERSION_UNSUPPORTED', 'E_CLI_FLAG_UNSUPPORTED', 'E_CLI_PROTOCOL_INCOMPATIBLE'] as const) {
    for (const bad of badDetailsValues) {
      const formattedEn = formatFriendlyNotice(tEn, code, 'fallback text', bad as any)
      const formattedZh = formatFriendlyNotice(tZh, code, 'fallback text', bad as any)
      assert.ok(formattedEn && formattedEn.isFriendly === false && formattedEn.text.length > 0)
      assert.ok(formattedZh && formattedZh.isFriendly === false && formattedZh.text.length > 0)
      assert.ok(!formattedEn.text.includes('live.notice.'))
      assert.ok(!formattedZh.text.includes('live.notice.'))
    }
  }

  // Non-string detail values (e.g. numeric or nested-object minimumVersion) must never throw or leak `[object Object]`
  for (const nonStringDetail of [{ minimumVersion: 2 }, { minimumVersion: { major: 2 } }, { installedVersion: 1, minimumVersion: 2 }]) {
    for (const rawText of ['fallback text', undefined]) {
      const fEn = formatFriendlyNotice(tEn, 'E_CLI_VERSION_UNSUPPORTED', rawText, nonStringDetail)
      const fZh = formatFriendlyNotice(tZh, 'E_CLI_VERSION_UNSUPPORTED', rawText, nonStringDetail)
      assert.ok(fEn && fEn.isFriendly === false && fEn.text.length > 0)
      assert.ok(fZh && fZh.isFriendly === false && fZh.text.length > 0)
      assert.ok(!fEn.text.includes('[object Object]'), `unexpected [object Object] in en: ${fEn.text}`)
      assert.ok(!fZh.text.includes('[object Object]'), `unexpected [object Object] in zh: ${fZh.text}`)
      assert.ok(!fEn.text.includes('live.err.') && !fEn.text.includes('live.notice.'))
      assert.ok(!fZh.text.includes('live.err.') && !fZh.text.includes('live.notice.'))
    }
  }

  // foldEvents strips non-plain-object notice.details (e.g. null, array, string) while keeping plain objects
  const transcript = foldEvents([
    { t: 'notice', seq: 1, at: 1000, tone: 'error', code: 'E_CLI_VERSION_UNSUPPORTED', text: 'bad null', details: null as any },
    { t: 'notice', seq: 2, at: 1001, tone: 'error', code: 'E_CLI_FLAG_UNSUPPORTED', text: 'bad array', details: ['a'] as any },
    { t: 'notice', seq: 3, at: 1002, tone: 'error', code: 'E_CLI_PROTOCOL_INCOMPATIBLE', text: 'bad str', details: 'oops' as any },
    { t: 'notice', seq: 4, at: 1003, tone: 'error', code: 'E_CLI_VERSION_UNSUPPORTED', text: 'good obj', details: { installedVersion: '1.0.0', minimumVersion: '2.0.0' } },
  ] as any)

  assert.equal(transcript.nodes.length, 4)
  assert.equal((transcript.nodes[0] as any).details, undefined)
  assert.equal((transcript.nodes[1] as any).details, undefined)
  assert.equal((transcript.nodes[2] as any).details, undefined)
  assert.deepEqual((transcript.nodes[3] as any).details, { installedVersion: '1.0.0', minimumVersion: '2.0.0' })
})

test('resolveCliCompatNotice hides upgradeHint on supported/unknown CLIs and deduplicates upgradeHint on outdated/too_old CLIs', () => {
  const hint = 'npm install -g @anthropic-ai/claude-code'

  // 1. Healthy `supported` or `unknown` CLIs MUST NOT leak upgradeHint or compatWarning
  assert.equal(
    resolveCliCompatNotice({ compatStatus: 'supported', upgradeHint: hint, compatWarning: 'stale warning', minVersionText: 'Requires >= 2.0.0' }),
    null,
  )
  assert.equal(
    resolveCliCompatNotice({ compatStatus: 'unknown', upgradeHint: hint }),
    null,
  )
  assert.equal(
    resolveCliCompatNotice({ compatStatus: undefined, upgradeHint: hint }),
    null,
  )
  assert.equal(formatCliCompatTooltip('supported', 'stale warning', hint), undefined)

  // 2. `too_old` / `outdated` displays both warningText and upgradeHint when distinct
  const distinct = resolveCliCompatNotice({
    compatStatus: 'too_old',
    compatWarning: 'Claude Code 1.0.9 is below minimum 2.0.0',
    upgradeHint: hint,
  })
  assert.deepEqual(distinct, {
    warningText: 'Claude Code 1.0.9 is below minimum 2.0.0',
    upgradeHint: hint,
  })
  assert.equal(
    formatCliCompatTooltip('too_old', 'Claude Code 1.0.9 is below minimum 2.0.0', hint),
    `Claude Code 1.0.9 is below minimum 2.0.0 · ${hint}`,
  )

  // 3. `outdated` / `too_old` MUST NOT duplicate upgradeHint when compatWarning already embeds it
  const embeddedWarning = `Claude Code 2.0.1 is outdated; run ${hint} to upgrade`
  const deduped = resolveCliCompatNotice({
    compatStatus: 'outdated',
    compatWarning: embeddedWarning,
    upgradeHint: hint,
  })
  assert.deepEqual(deduped, { warningText: embeddedWarning })
  assert.equal(deduped?.upgradeHint, undefined)
  assert.equal(formatCliCompatTooltip('outdated', embeddedWarning, hint), embeddedWarning)

  // 4. Fallback to minVersionText when compatWarning is absent on too_old/outdated
  const fallbackMin = resolveCliCompatNotice({
    compatStatus: 'too_old',
    minVersionText: 'Requires >= 2.0.0',
    upgradeHint: hint,
  })
  assert.deepEqual(fallbackMin, {
    warningText: 'Requires >= 2.0.0',
    upgradeHint: hint,
  })
})

test('CliCompatNoticeText & CliDiagnosticsToggle render cleanly without leaking upgradeHint on supported CLIs', async () => {
  const webDir = resolve(here, '..')
  const cacheRoot = join(webDir, 'node_modules', '.cache', 'cli-multiversion-ui-test')
  mkdirSync(cacheRoot, { recursive: true })
  const tmpDir = mkdtempSync(join(cacheRoot, 'render-'))
  const outFile = join(tmpDir, 'bundle.mjs')
  try {
    await build({
      stdin: {
        contents: `
          import React from 'react'
          import { renderToStaticMarkup } from 'react-dom/server'
          import { CliCompatNoticeText, CliDiagnosticsToggle } from './src/features/live/CliCompatBadges.tsx'
          export function renderSamples() {
            const hint = 'npm install -g @anthropic-ai/claude-code'
            return {
              supportedHtml: renderToStaticMarkup(
                <CliCompatNoticeText compatStatus="supported" compatWarning="stale" upgradeHint={hint} />
              ),
              outdatedDistinctHtml: renderToStaticMarkup(
                <CliCompatNoticeText compatStatus="outdated" compatWarning="Claude Code 2.0.1 is outdated" upgradeHint={hint} />
              ),
              tooOldDedupHtml: renderToStaticMarkup(
                <CliCompatNoticeText compatStatus="too_old" compatWarning={\`Run \${hint} to upgrade\`} upgradeHint={hint} />
              ),
              diagHtml: renderToStaticMarkup(
                <CliDiagnosticsToggle
                  diagnostics={[{ code: 'E_CLAUDE_SDK_FALLBACK', level: 'warn', message: 'Fell back to CLI' }]}
                  label="1 runtime notice(s)"
                />
              ),
            }
          }
        `,
        resolveDir: webDir,
        loader: 'tsx',
      },
      outfile: outFile,
      bundle: true,
      format: 'esm',
      platform: 'node',
      external: ['react', 'react-dom', 'react-dom/*', 'lucide-react'],
      jsx: 'automatic',
      logLevel: 'silent',
      define: { 'import.meta.env': '{}' },
    })
    const mod = await import(pathToFileURL(outFile).href) as {
      renderSamples: () => { supportedHtml: string; outdatedDistinctHtml: string; tooOldDedupHtml: string; diagHtml: string }
    }
    const res = mod.renderSamples()
    assert.equal(res.supportedHtml, '', 'supported CLI must render empty string (no upgradeHint leak)')
    assert.match(res.outdatedDistinctHtml, /Claude Code 2\.0\.1 is outdated/)
    assert.match(res.outdatedDistinctHtml, /<code>npm install -g @anthropic-ai\/claude-code<\/code>/)
    assert.equal(
      (res.tooOldDedupHtml.match(/npm install -g @anthropic-ai\/claude-code/g) ?? []).length,
      1,
      'too_old notice must not duplicate upgradeHint when compatWarning already contains it',
    )
    assert.ok(!res.tooOldDedupHtml.includes('<code>'), 'deduplicated upgradeHint must not render trailing <code>')
    assert.match(res.diagHtml, /<button[^>]*type="button"/)
    assert.match(res.diagHtml, /<button[^>]*aria-expanded="false"/)
    assert.match(res.diagHtml, /1 runtime notice\(s\)/)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('recheckAgentAuth syncs agents cache via persistKey (snapshot/put) and invalidates catalog for both Bot ID and resolved host CLI', async () => {
  const webDir = resolve(here, '..')
  const cacheRoot = join(webDir, 'node_modules', '.cache', 'cli-multiversion-ui-test')
  mkdirSync(cacheRoot, { recursive: true })
  const tmpDir = mkdtempSync(join(cacheRoot, 'recheck-'))
  const outFile = join(tmpDir, 'bundle.mjs')
  const catalogFile = resolve(webDir, 'src/lib/api/catalog.ts')

  try {
    await build({
      stdin: {
        contents: `
          export { recheckAgentAuth } from './src/features/live/useLive.ts'
          export { setHub, getHub, hubKey, stableHubKey } from './src/lib/api/hub.ts'
          export { snapshot } from './src/lib/cache.ts'
          export { __catalogInvalidations } from 'virtual:catalog-spy'
        `,
        resolveDir: webDir,
        loader: 'ts',
      },
      outfile: outFile,
      bundle: true,
      format: 'esm',
      platform: 'node',
      external: ['react', 'react-dom', 'react-dom/*', 'lucide-react'],
      logLevel: 'silent',
      define: { 'import.meta.env': '{}' },
      plugins: [
        {
          name: 'catalog-invalidate-spy',
          setup(b) {
            b.onResolve({ filter: /^virtual:catalog-spy$/ }, () => ({ path: 'virtual:catalog-spy', namespace: 'catalog-spy' }))
            b.onResolve({ filter: /\/catalog(?:\.ts)?$/ }, (args) => {
              if (args.importer.endsWith('useLive.ts')) {
                return { path: 'virtual:catalog-spy', namespace: 'catalog-spy' }
              }
              return null
            })
            b.onLoad({ filter: /.*/, namespace: 'catalog-spy' }, () => ({
              contents: `
                import * as realCatalog from ${JSON.stringify(catalogFile)}
                export const __catalogInvalidations = []
                export * from ${JSON.stringify(catalogFile)}
                export function invalidateAgentCatalog(agentId, deviceId) {
                  __catalogInvalidations.push({ agentId, deviceId })
                  return realCatalog.invalidateAgentCatalog(agentId, deviceId)
                }
              `,
              resolveDir: webDir,
              loader: 'js',
            }))
          },
        },
      ],
    })

    const lsMap = new Map<string, string>()
    const listeners = new Map<string, Set<(ev: Event) => void>>()
    const origLS = (globalThis as any).localStorage
    const origWin = (globalThis as any).window
    const origFetch = globalThis.fetch

    const fakeLS = {
      getItem: (k: string) => (lsMap.has(k) ? lsMap.get(k)! : null),
      setItem: (k: string, v: string) => { lsMap.set(k, String(v)) },
      removeItem: (k: string) => { lsMap.delete(k) },
      clear: () => { lsMap.clear() },
      key: (i: number) => Array.from(lsMap.keys())[i] ?? null,
      get length() { return lsMap.size },
    }
    const fakeWin = {
      addEventListener: (type: string, fn: (ev: Event) => void) => {
        let s = listeners.get(type)
        if (!s) { s = new Set(); listeners.set(type, s) }
        s.add(fn)
      },
      removeEventListener: (type: string, fn: (ev: Event) => void) => {
        listeners.get(type)?.delete(fn)
      },
      dispatchEvent: (ev: Event) => {
        for (const fn of listeners.get(ev.type) ?? []) fn(ev)
        return true
      },
      setInterval,
      clearInterval,
      setTimeout,
      clearTimeout,
    }

    const fetchCalls: Array<{ url: string; method?: string; body?: string }> = []
    ;(globalThis as any).localStorage = fakeLS
    ;(globalThis as any).window = fakeWin
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      fetchCalls.push({ url, method: init?.method, body: typeof init?.body === 'string' ? init.body : undefined })
      return new Response(
        JSON.stringify({
          deviceId: 'dev_mac',
          agentId: 'claude',
          changed: true,
          agent: {
            id: 'claude',
            state: 'ready',
            engine: {
              runtime: 'claude',
              version: '2.2.0',
              compatStatus: 'supported',
              model: 'claude-sonnet-4-5',
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as typeof fetch

    try {
      const mod = await import(pathToFileURL(outFile).href) as {
        recheckAgentAuth: (agentId: string, deviceId?: string | null, opts?: { force?: boolean }) => Promise<any>
        setHub: (cfg: { url: string; token: string }) => void
        getHub: () => { url: string; token: string } | null
        hubKey: (h: { url: string; token: string } | null) => string
        stableHubKey: (h: { url: string; token: string } | null) => string
        snapshot: <T>(key: string, persistKey?: string) => { value: T; at: number } | null
        __catalogInvalidations: Array<{ agentId: string; deviceId: string | null | undefined }>
      }

      mod.setHub({ url: 'http://127.0.0.1:4199', token: 'tok_recheck_persist' })
      const hub = mod.getHub()
      assert.ok(hub, 'hub config should be set')
      const key = `live:${mod.hubKey(hub)}:agents`
      const persistKey = `live:${mod.stableHubKey(hub)}:agents`
      assert.notEqual(key, persistKey, 'in-memory hubKey and stable persistKey must differ so test exercises persistKey')

      // Seed ONLY persisted localStorage under `persistKey` (cold in-memory map) to verify snapshot(key, persistKey)
      const initialAgents: HubAgent[] = [
        {
          id: 'bot_cli_1',
          botId: 'bot_cli_1',
          deviceId: 'dev_mac',
          deviceName: 'My Mac',
          deviceOnline: true,
          kind: 'server-bot',
          name: 'CLI Worker Bot',
          state: 'needs_login',
          executorKind: 'local-cli',
          hostAgentId: 'claude',
          engine: { runtime: 'claude', model: 'claude-opus-4-6', version: '1.0.9', compatStatus: 'too_old' },
        },
        {
          id: 'claude',
          deviceId: 'dev_mac',
          deviceName: 'My Mac',
          deviceOnline: true,
          kind: 'cli',
          name: 'Claude Code',
          state: 'needs_login',
          engine: { runtime: 'claude', model: 'claude-sonnet-4-5', version: '1.0.9', compatStatus: 'too_old' },
        },
      ]
      lsMap.set(`aa.cache.${persistKey}`, JSON.stringify({ value: initialAgents, at: Date.now() - 1_000 }))

      const res = await mod.recheckAgentAuth('dev_mac:bot_cli_1', 'dev_mac', { force: true })
      assert.equal(res.deviceId, 'dev_mac')
      assert.equal(res.agentId, 'claude')
      assert.equal(res.changed, true)

      assert.equal(fetchCalls.length, 1)
      assert.equal(fetchCalls[0]!.method, 'POST')
      assert.equal(fetchCalls[0]!.url, 'http://127.0.0.1:4199/api/v1/agents/bot_cli_1/recheck?deviceId=dev_mac')
      assert.equal(fetchCalls[0]!.body, JSON.stringify({ force: true }))

      // Must invalidate catalog for BOTH the requested Bot wire ID AND the resolved host CLI agentId
      assert.deepEqual(mod.__catalogInvalidations, [
        { agentId: 'bot_cli_1', deviceId: 'dev_mac' },
        { agentId: 'claude', deviceId: 'dev_mac' },
      ])

      // Verify in-memory snapshot was updated via snapshot(key, persistKey) + put(key, next, persistKey)
      const after = mod.snapshot<HubAgent[]>(key, persistKey)
      assert.ok(after, 'updated agents snapshot should exist')
      const updatedBot = after.value.find((a) => a.id === 'bot_cli_1')!
      const updatedHost = after.value.find((a) => a.id === 'claude')!
      assert.equal(updatedBot.state, 'ready')
      assert.equal(updatedBot.engine?.version, '2.2.0')
      assert.equal(updatedBot.engine?.compatStatus, 'supported')
      assert.equal(updatedBot.engine?.model, 'claude-opus-4-6', 'bound Bot must keep its configured model')
      assert.equal(updatedHost.state, 'ready')
      assert.equal(updatedHost.engine?.version, '2.2.0')
      assert.equal(updatedHost.engine?.compatStatus, 'supported')

      // Flush debounced persist via pagehide and verify persistence landed under `persistKey` (not `key`)
      fakeWin.dispatchEvent(new Event('pagehide'))
      const persistedRaw = lsMap.get(`aa.cache.${persistKey}`)
      assert.ok(persistedRaw, 'put() must persist updated agents under persistKey')
      const persisted = JSON.parse(persistedRaw) as { value: HubAgent[] }
      assert.equal(persisted.value.find((a) => a.id === 'bot_cli_1')?.engine?.version, '2.2.0')
      assert.equal(persisted.value.find((a) => a.id === 'claude')?.state, 'ready')
      assert.equal(lsMap.get(`aa.cache.${key}`), undefined, 'must not write under ephemeral hubKey')
    } finally {
      ;(globalThis as any).localStorage = origLS
      ;(globalThis as any).window = origWin
      globalThis.fetch = origFetch
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('[Final Audit] probeStatus helpers map all probe failure statuses with symmetric en/zh i18n keys', () => {
  assert.equal(isProbeFailureStatus('ok'), false)
  assert.equal(isProbeFailureStatus('missing'), false)
  assert.equal(isProbeFailureStatus('unprobed'), false)
  assert.equal(isProbeFailureStatus(undefined), false)
  assert.equal(probeStatusLabelKey('ok'), undefined)
  assert.equal(probeStatusLabelKey('missing'), undefined)
  assert.equal(probeStatusLabelKey(undefined), undefined)
  assert.equal(probeStatusLabelKey('unprobed'), 'live.cliCompat.probeUnprobed')

  for (const status of ['timeout', 'refused', 'cwd_access_denied', 'output_limit'] as const) {
    assert.equal(isProbeFailureStatus(status), true, `${status} must be treated as probe failure`)
    const key = probeStatusLabelKey(status)
    assert.ok(key, `probeStatusLabelKey must return i18n key for ${status}`)
    assert.ok(enLive[key], `enLive must define ${key}`)
    assert.ok(zhLive[key], `zhLive must define ${key}`)
  }

  for (const extraKey of [
    'live.cliCompat.recheckUnavailable',
    'live.cliCompat.probeUnprobed',
    'live.cliCompat.draftTooOldTitle',
    'live.cliCompat.draftOutdatedTitle',
  ]) {
    assert.ok(enLive[extraKey], `enLive must define ${extraKey}`)
    assert.ok(zhLive[extraKey], `zhLive must define ${extraKey}`)
  }
})
