#!/usr/bin/env node
/**
 * Phase 0+ CI architecture boundary & release-safety gate for AnywhereAI 0.2.0.
 *
 * Checks:
 *  1. Relocated backend common base: forbids stale imports of moved modules (`sources/secrets`,
 *     `extract/inbox-bus`, `extract/structure`, `digest/scrub`, `extract/llm`, `proposals/model-select`,
 *     `mcp/ssrf`, cross-domain `sources/connectors/types`, `calendar-sync/http-guard`, pure time helpers
 *     from `digest/daily`, and Bot/Project identity constants from `@anywhereai/docs` in kernel dirs).
 *  2. Backend microkernel isolation: `kernel/**` & `util/**` must not reverse-depend on plugin business
 *     modules; `docs/**` must not import `extract/**`; `hub.ts` must not hard-couple to `proposals/service`
 *     (`markCardReworkingForDispatch`) or query `acceptances` inside `assertNotHumanStopped`;
 *     `extract/worker.ts` must not drive `proposals` sweeps (`dispatchPending`/`sweepAcceptances`).
 *  3. Frontend layer isolation: `web/src/{kernel,shell,lib}/` must not reverse-import `pages/*`
 *     (except router `pagePreload.ts` lazy glob); `web/src/{features,widgets,main.tsx,App.tsx}` must not
 *     reverse-import relocated `pages/settings/{prefs,quietHours}` or `pages/docs/{data,docMedia,markdown,validate,userDocs}`.
 *  4. SQL migration numbering guard: `0093–0099` reserved exclusively for `v0.1.x` hotfixes; `0.2.0`
 *     migrations start at `0100_` with no duplicate numeric prefixes and valid naming.
 *  5. Release workflow safety guard: `release.yml` marks prerelease tags with `prerelease` + `make_latest: false`,
 *     and keeps `AA_RELEASE_SIGN_KEY` and `AA_WEB_BUNDLE_SIGN_KEY` strictly separate.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(fileURLToPath(new URL('../', import.meta.url)))
const violations = []

function fail(category, file, detail) {
  violations.push({ category, file: relative(REPO_ROOT, file), detail })
}

function walkTs(dir, out = []) {
  if (!existsSync(dir)) return out
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    const st = statSync(full)
    if (st.isDirectory()) {
      if (name === 'dist' || name === 'node_modules') continue
      walkTs(full, out)
    } else if (name.endsWith('.ts') || name.endsWith('.tsx')) {
      out.push(full)
    }
  }
  return out
}

function stripCommentsPreserveNewlines(content) {
  let out = ''
  let i = 0
  const len = content.length
  while (i < len) {
    const ch = content[i]
    const next = content[i + 1]
    // Preserve string / template literals so URLs like 'http://...' are not treated as comments
    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch
      out += ch
      i++
      while (i < len) {
        const c = content[i]
        out += c
        if (c === '\\' && i + 1 < len) {
          i++
          out += content[i]
          i++
          continue
        }
        if (c === quote) {
          i++
          break
        }
        i++
      }
      continue
    }
    if (ch === '/' && next === '/') {
      i += 2
      while (i < len && content[i] !== '\n') i++
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < len && !(content[i] === '*' && content[i + 1] === '/')) {
        if (content[i] === '\n') out += '\n'
        i++
      }
      i += 2
      continue
    }
    out += ch
    i++
  }
  return out
}

function extractImports(content) {
  const clean = stripCommentsPreserveNewlines(content)
  const results = []
  // Match side-effect imports/exports and from-clause imports/exports without leaping across semicolons/newlines into unrelated lines
  const fromRe = /(?:^|[\n;])\s*(?:import|export)\s+(?:type\s+)?[\s\S]*?\s+from\s+['"]([^'"]+)['"]/g
  let m
  while ((m = fromRe.exec(clean)) !== null) {
    results.push({ full: m[0], spec: m[1] })
  }
  const sideEffectRe = /(?:^|[\n;])\s*import\s+['"]([^'"]+)['"]/g
  while ((m = sideEffectRe.exec(clean)) !== null) {
    results.push({ full: m[0], spec: m[1] })
  }
  const dynRe = /\bimport\(\s*['"`]([^'"`${}]+)['"`]\s*\)/g
  while ((m = dynRe.exec(clean)) !== null) {
    results.push({ full: m[0], spec: m[1] })
  }
  const reqRe = /\brequire\(\s*['"`]([^'"`${}]+)['"`]\s*\)/g
  while ((m = reqRe.exec(clean)) !== null) {
    results.push({ full: m[0], spec: m[1] })
  }
  return results
}

// =========================================================================
// 1 & 2. Backend boundary checks (`server/core`)
// =========================================================================
const CORE_SRC = join(REPO_ROOT, 'server/core/src')
const CORE_TEST = join(REPO_ROOT, 'server/core/test')

const REMOVED_LEGACY_MODULES = [
  { pattern: /(?:^|\/)sources\/secrets(?:\.ts)?$/, msg: 'Import SecretVault from kernel/secrets.ts instead of sources/secrets.ts' },
  { pattern: /(?:^|\/)extract\/inbox-bus(?:\.ts)?$/, msg: 'Import inboxBus from kernel/event-bus.ts instead of extract/inbox-bus.ts' },
  { pattern: /(?:^|\/)extract\/structure(?:\.ts)?$/, msg: 'Import Vault structure helpers from docs/structure.ts instead of extract/structure.ts' },
  { pattern: /(?:^|\/)digest\/scrub(?:\.ts)?$/, msg: 'Import scrubText from util/scrub.ts instead of digest/scrub.ts' },
  { pattern: /(?:^|\/)extract\/llm(?:\.ts)?$/, msg: 'Import LlmClient/extractJson from kernel/llm.ts instead of extract/llm.ts' },
  { pattern: /(?:^|\/)proposals\/model-select(?:\.ts)?$/, msg: 'Import model-select helpers from kernel/model-select.ts instead of proposals/model-select.ts' },
  { pattern: /(?:^|\/)mcp\/ssrf(?:\.ts)?$/, msg: 'Import SSRF helpers from util/ssrf.ts instead of mcp/ssrf.ts' },
]

const KERNEL_FORBIDDEN_PLUGIN_DOMAINS = [
  'sources',
  'extract',
  'proposals',
  'docs',
  'daily',
  'plugins',
  'calendar-sync',
  'reminders',
  'reports',
  'digest',
]

const PURE_TIME_SYMS = [
  'cachedDateTimeFormat', 'localParts', 'localDayStart', 'nextDate', 'prevDate',
  'isoWeekKey', 'isoWeekDates', 'monthKey', 'isLastDayOfMonth', 'monthRangeDates',
  'journalDayPath', 'journalWeekPath', 'journalMonthPath',
]

const KERNEL_BOT_IDENTITY_SYMS = [
  'CHIEF_BOT_ID', 'CHIEF_BOT_NAME', 'CHIEF_MEMORY_PATH', 'BOTS_DIR', 'BOT_ORG_PATH', 'BOT_GUIDE_PATH',
  'botDirSegment', 'botProfilePath', 'botMemoryPath', 'isBotDocPath', 'projectDirOf', 'projectConfigDocPath',
]

for (const file of [...walkTs(CORE_SRC), ...walkTs(CORE_TEST)]) {
  const rel = relative(join(REPO_ROOT, 'server/core'), file).split('\\').join('/')
  const content = readFileSync(file, 'utf8')
  const imports = extractImports(content)

  for (const imp of imports) {
    const spec = imp.spec

    // Check moved legacy paths anywhere in server/core/{src,test}
    for (const rule of REMOVED_LEGACY_MODULES) {
      if (rule.pattern.test(spec)) {
        fail('backend-relocation', file, `${rule.msg} (found: ${spec})`)
      }
    }

    // Check cross-domain imports of sources/connectors/types (only allowed inside sources/ or connector tests)
    if (/(?:^|\/)sources\/connectors\/types(?:\.ts)?$/.test(spec)) {
      if (!rel.startsWith('src/sources/') && !rel.startsWith('test/qa-connectors') && !rel.startsWith('test/sources')) {
        fail('backend-relocation', file, `Import HTTP/safeErrMsg helpers from util/http.ts instead of ${spec}`)
      }
    }

    // Check cross-domain imports of calendar-sync/http-guard (only allowed inside calendar-sync/ or calendar tests)
    if (/(?:^|\/)calendar-sync\/http-guard(?:\.ts)?$/.test(spec)) {
      if (!rel.startsWith('src/calendar-sync/') && !rel.includes('calendar-sync')) {
        fail('backend-relocation', file, `Import SSRF helpers from util/ssrf.ts instead of ${spec}`)
      }
    }

    // Pure time helpers from digest/daily outside digest/
    if (rel.startsWith('src/') && !rel.startsWith('src/digest/') && /(?:^|\/)digest\/daily(?:\.ts)?$/.test(spec)) {
      for (const sym of PURE_TIME_SYMS) {
        if (new RegExp(`\\b${sym}\\b`).test(imp.full)) {
          fail('backend-relocation', file, `Import pure time helper ${sym} from util/time.ts instead of digest/daily.ts`)
        }
      }
    }

    // Kernel dirs must not import Bot/Project identity constants from @anywhereai/docs
    if (
      (rel.startsWith('src/hub/') ||
        rel.startsWith('src/kernel/') ||
        rel.startsWith('src/util/') ||
        rel.startsWith('src/bots/') ||
        rel.startsWith('src/chief/') ||
        rel.startsWith('src/projects/')) &&
      spec === '@anywhereai/docs'
    ) {
      for (const sym of KERNEL_BOT_IDENTITY_SYMS) {
        if (new RegExp(`\\b${sym}\\b`).test(imp.full)) {
          fail('backend-relocation', file, `Import ${sym} from @anywhereai/protocol instead of @anywhereai/docs`)
        }
      }
    }

    // `kernel/**` and `util/**` MUST NEVER depend on plugin business modules or `@anywhereai/docs`
    if (rel.startsWith('src/kernel/') || rel.startsWith('src/util/')) {
      if (spec === '@anywhereai/docs' || spec.startsWith('@anywhereai/docs/')) {
        fail('kernel-isolation', file, `Kernel module must not import @anywhereai/docs (found: ${spec})`)
      }
      for (const domain of KERNEL_FORBIDDEN_PLUGIN_DOMAINS) {
        if (new RegExp(`(?:^|\\.\\./)${domain}(?:/|$)`).test(spec)) {
          fail('kernel-isolation', file, `Kernel module must not reverse-depend on plugin domain "${domain}" (found: ${spec})`)
        }
      }
    }

    // `docs/**` and `plugins/anywhere-docs/**` MUST NEVER import `extract/**`, `kernel/bot-kv-memory`, or sibling plugin domains
    if (rel.startsWith('src/docs/') || rel.startsWith('src/plugins/anywhere-docs/')) {
      if (/(?:^|\.\.\/)extract(?:\/|$)/.test(spec)) {
        fail('docs-extract-cycle', file, `docs/ must never import extract/ (found: ${spec})`)
      }
      if (/(?:^|\/)kernel\/bot-kv-memory(?:\.ts)?$/.test(spec)) {
        fail('docs-kv-isolation', file, `anywhere.docs must never depend on fallback kernel/bot-kv-memory (found: ${spec})`)
      }
      for (const sibling of ['daily', 'proposals', 'sources', 'reports', 'calendar-sync', 'reminders', 'digest']) {
        if (new RegExp(`(?:^|\\.\\./)${sibling}(?:/|$)`).test(spec)) {
          fail('docs-plugin-isolation', file, `anywhere.docs must not directly depend on sibling plugin domain "${sibling}" (found: ${spec})`)
        }
      }
    }

    // All 5 official Tier 0 built-in plugin packages MUST NEVER directly import each other (`../anywhere-*`)
    const builtinPluginMatch = /^src\/plugins\/(anywhere-[a-z-]+)\//.exec(rel)
    if (builtinPluginMatch) {
      const selfDir = builtinPluginMatch[1]
      const targetMatch = /(?:^|\/)(anywhere-[a-z-]+)(?:\/|$)/.exec(spec)
      if (targetMatch && targetMatch[1] !== selfDir) {
        fail('plugin-sibling-isolation', file, `Built-in plugin "${selfDir}" must not directly import sibling plugin "${targetMatch[1]}" (use kernel capabilities/outbox)`)
      }
    }
  }
}

// =========================================================================
// 2b. Plugin ecosystem packages MUST NEVER reverse-import `@anywhereai/core` or `@anywhereai/docs`
// =========================================================================
for (const pkgRelDir of [
  'packages/plugin-sdk/src',
  'packages/plugin-test-kit/src',
  'packages/plugin-template/src',
  'packages/create-plugin/src',
  'packages/plugin-cli/src',
]) {
  const fullDir = join(REPO_ROOT, pkgRelDir)
  if (!existsSync(fullDir)) continue
  for (const file of walkTs(fullDir)) {
    const content = readFileSync(file, 'utf8')
    for (const imp of extractImports(content)) {
      if (imp.spec === '@anywhereai/core' || imp.spec.startsWith('@anywhereai/core/') || imp.spec === '@anywhereai/docs' || imp.spec.startsWith('@anywhereai/docs/')) {
        fail('plugin-pkg-isolation', file, `Plugin ecosystem package must not reverse-import "${imp.spec}"`)
      }
    }
  }
}

// Specific Phase 0 decoupling invariants in hub.ts and extract/worker.ts
const hubPath = join(CORE_SRC, 'hub/hub.ts')
if (existsSync(hubPath)) {
  const hubSrc = readFileSync(hubPath, 'utf8')
  if (/from\s+['"]\.\.\/proposals\/service\.ts['"]/.test(hubSrc)) {
    fail('hub-decoupling', hubPath, 'hub.ts must not directly import ../proposals/service.ts; emit kernel outbox dispatch.created instead')
  }
  const stopFnMatch = /async\s+assertNotHumanStopped\([\s\S]*?\n  \}/.exec(hubSrc)
  if (stopFnMatch && /\bFROM\s+acceptances\b/i.test(stopFnMatch[0])) {
    fail('hub-decoupling', hubPath, 'hub.assertNotHumanStopped() must query kernel work_links instead of acceptances directly')
  }
}

const extractWorkerPath = join(CORE_SRC, 'extract/worker.ts')
if (existsSync(extractWorkerPath)) {
  const workerSrc = readFileSync(extractWorkerPath, 'utf8')
  if (/\bsweepAcceptances\s*\(/.test(workerSrc) || /\bdispatchPending\s*\(/.test(workerSrc)) {
    fail('extract-proposals-decoupling', extractWorkerPath, 'extract/worker.ts must not run proposals sweepAcceptances/dispatchPending; kernel scheduler drives them independently')
  }
}

// =========================================================================
// 3. Frontend reverse-import boundary checks (`web/src`)
// =========================================================================
const WEB_SRC = join(REPO_ROOT, 'web/src')
const RELOCATED_PAGE_SPECS = [
  /pages\/settings\/prefs(?:\.tsx?)?$/,
  /pages\/settings\/quietHours(?:\.tsx?)?$/,
  /pages\/docs\/data(?:\.tsx?)?$/,
  /pages\/docs\/docMedia(?:\.tsx?)?$/,
  /pages\/docs\/markdown(?:\.tsx?)?$/,
  /pages\/docs\/validate(?:\.tsx?)?$/,
  /pages\/docs\/userDocs(?:\.tsx?)?$/,
]

for (const file of walkTs(WEB_SRC)) {
  const rel = relative(WEB_SRC, file).split('\\').join('/')
  if (rel.startsWith('pages/')) continue
  const content = readFileSync(file, 'utf8')
  const imports = extractImports(content)

  // `web/src/kernel/**`, `web/src/shell/**`, `web/src/lib/**` must never reverse-import `pages/*`
  const isStrictKernelLayer =
    rel.startsWith('kernel/') ||
    rel.startsWith('shell/') ||
    (rel.startsWith('lib/') && rel !== 'lib/pagePreload.ts')

  for (const imp of imports) {
    const spec = imp.spec
    if (isStrictKernelLayer && /(?:^|\/)pages\//.test(spec)) {
      fail('web-reverse-import', file, `Lower layer ${rel} must not reverse-import pages/* (found: ${spec})`)
      continue
    }
    // Across all non-page files (features/, widgets/, App.tsx, main.tsx except lazy markdown loader in main.tsx):
    for (const pat of RELOCATED_PAGE_SPECS) {
      if (pat.test(spec)) {
        if (rel === 'main.tsx' && /registerMarkdownRendererLoader/.test(content) && spec === './pages/docs/markdown') {
          continue
        }
        fail('web-reverse-import', file, `Import from web/src/kernel/* instead of ${spec}`)
      }
    }
  }
}

// =========================================================================
// 4. SQL migration numbering isolation guard (`server/core/migrations`)
// =========================================================================
const MIG_DIR = join(REPO_ROOT, 'server/core/migrations')
if (existsSync(MIG_DIR)) {
  const files = readdirSync(MIG_DIR).filter((f) => f.endsWith('.sql')).sort()
  const seenNums = new Map()
  for (const f of files) {
    const m = /^(\d{4})_([a-z0-9_]+)\.sql$/.exec(f)
    if (!m) {
      fail('migration-guard', join(MIG_DIR, f), `Invalid migration filename format: ${f}`)
      continue
    }
    const num = Number(m[1])
    if (seenNums.has(num)) {
      fail('migration-guard', join(MIG_DIR, f), `Duplicate migration sequence number ${m[1]} (conflicts with ${seenNums.get(num)})`)
    }
    seenNums.set(num, f)
    // 0093–0099 are strictly reserved for v0.1.x stable hotfixes; 0.2.0 starts at 0100.
    if (num >= 93 && num <= 99) {
      fail('migration-guard', join(MIG_DIR, f), `Migration ${f} uses reserved v0.1.x hotfix range 0093-0099; 0.2.0 migrations must start at 0100`)
    }
  }
  const f100 = join(MIG_DIR, '0100_plugin_kernel_foundation.sql')
  if (!existsSync(f100)) {
    fail('migration-guard', f100, 'Missing 0.2.0 kernel foundation migration 0100_plugin_kernel_foundation.sql')
  } else {
    const sql = readFileSync(f100, 'utf8')
    for (const tbl of ['work_links', 'bot_handoffs', 'bot_kv_memory', 'project_bot_bindings', 'kernel_events', 'plugin_event_cursors']) {
      if (!new RegExp(`CREATE\\s+TABLE\\s+IF\\s+NOT\\s+EXISTS\\s+${tbl}\\b`, 'i').test(sql)) {
        fail('migration-guard', f100, `0100_plugin_kernel_foundation.sql missing idempotent table ${tbl}`)
      }
    }
  }
  const f101 = join(MIG_DIR, '0101_plugin_runtime_phase1.sql')
  if (!existsSync(f101)) {
    fail('migration-guard', f101, 'Missing 0.2.0 Phase 1 runtime migration 0101_plugin_runtime_phase1.sql')
  } else {
    const sql101 = readFileSync(f101, 'utf8')
    for (const tbl of ['installed_plugins', 'session_tool_epochs', 'plugin_context_snapshots', 'session_plugin_overrides', 'session_gateway_tokens', 'session_injection_audits']) {
      if (!new RegExp(`CREATE\\s+TABLE\\s+IF\\s+NOT\\s+EXISTS\\s+${tbl}\\b`, 'i').test(sql101)) {
        fail('migration-guard', f101, `0101_plugin_runtime_phase1.sql missing idempotent table ${tbl}`)
      }
    }
  }
  const f102 = join(MIG_DIR, '0102_plugin_sidecar_and_sdui_phase2a.sql')
  if (!existsSync(f102)) {
    fail('migration-guard', f102, 'Missing 0.2.0 Phase 2A sidecar & storage migration 0102_plugin_sidecar_and_sdui_phase2a.sql')
  } else {
    const sql102 = readFileSync(f102, 'utf8')
    for (const tbl of ['plugin_placements', 'plugin_kv_store', 'plugin_collections', 'plugin_blobs']) {
      if (!new RegExp(`CREATE\\s+TABLE\\s+IF\\s+NOT\\s+EXISTS\\s+${tbl}\\b`, 'i').test(sql102)) {
        fail('migration-guard', f102, `0102_plugin_sidecar_and_sdui_phase2a.sql missing idempotent table ${tbl}`)
      }
    }
  }
  const f103 = join(MIG_DIR, '0103_git_worktree_saga_phase2b.sql')
  if (!existsSync(f103)) {
    fail('migration-guard', f103, 'Missing 0.2.0 Phase 2B Git worktree saga migration 0103_git_worktree_saga_phase2b.sql')
  } else {
    const sql103 = readFileSync(f103, 'utf8')
    for (const tbl of ['workspace_allocations', 'session_workspace_bindings']) {
      if (!new RegExp(`CREATE\\s+TABLE\\s+IF\\s+NOT\\s+EXISTS\\s+${tbl}\\b`, 'i').test(sql103)) {
        fail('migration-guard', f103, `0103_git_worktree_saga_phase2b.sql missing idempotent table ${tbl}`)
      }
    }
  }
  const f104 = join(MIG_DIR, '0104_daily_sql_ssot_phase3.sql')
  if (!existsSync(f104)) {
    fail('migration-guard', f104, 'Missing 0.2.0 Phase 3 Daily SQL SSOT migration 0104_daily_sql_ssot_phase3.sql')
  } else {
    const sql104 = readFileSync(f104, 'utf8')
    for (const tbl of ['daily_todos', 'daily_todo_aliases', 'daily_events', 'daily_oauth_tokens', 'daily_migration_state']) {
      if (!new RegExp(`CREATE\\s+TABLE\\s+IF\\s+NOT\\s+EXISTS\\s+${tbl}\\b`, 'i').test(sql104)) {
        fail('migration-guard', f104, `0104_daily_sql_ssot_phase3.sql missing idempotent table ${tbl}`)
      }
    }
  }
  const f105 = join(MIG_DIR, '0105_phase4_bot_kv_memory_scope.sql')
  if (!existsSync(f105)) {
    fail('migration-guard', f105, 'Missing 0.2.0 Phase 4 bot_kv_memory scope migration 0105_phase4_bot_kv_memory_scope.sql')
  } else {
    const sql105 = readFileSync(f105, 'utf8')
    for (const col of ['project_id', 'privacy']) {
      if (!new RegExp(`ADD\\s+COLUMN\\s+IF\\s+NOT\\s+EXISTS\\s+${col}\\b`, 'i').test(sql105)) {
        fail('migration-guard', f105, `0105_phase4_bot_kv_memory_scope.sql missing column ${col} on bot_kv_memory`)
      }
    }
  }
  const f106 = join(MIG_DIR, '0106_plugin_marketplace_phase5.sql')
  if (!existsSync(f106)) {
    fail('migration-guard', f106, 'Missing 0.2.0 Phase 5 marketplace migration 0106_plugin_marketplace_phase5.sql')
  } else {
    const sql106 = readFileSync(f106, 'utf8')
    for (const tbl of ['plugin_registry_sources', 'plugin_provenance', 'plugin_revocation_state']) {
      if (!new RegExp(`CREATE\\s+TABLE\\s+IF\\s+NOT\\s+EXISTS\\s+${tbl}\\b`, 'i').test(sql106)) {
        fail('migration-guard', f106, `0106_plugin_marketplace_phase5.sql missing idempotent table ${tbl}`)
      }
    }
  }
}

// =========================================================================
// 5. Release workflow & updater key-isolation guard
// =========================================================================
const releaseYmlPath = join(REPO_ROOT, '.github/workflows/release.yml')
if (existsSync(releaseYmlPath)) {
  // Strip YAML full-line comments so commented-out guards cannot falsely satisfy security gates
  const yml = readFileSync(releaseYmlPath, 'utf8')
    .split(/\r?\n/)
    .filter((line) => !/^\s*#/.test(line))
    .join('\n')
  if (!yml.includes("prerelease: ${{ steps.tag.outputs.prerelease == 'true' }}")) {
    fail('release-gate', releaseYmlPath, 'release.yml must pass prerelease flag to softprops/action-gh-release')
  }
  if (!yml.includes('make_latest: ${{ steps.tag.outputs.make_latest }}')) {
    fail('release-gate', releaseYmlPath, 'release.yml must pass make_latest flag to prevent prereleases from hijacking /releases/latest')
  }
  if (yml.includes('secrets.AA_WEB_BUNDLE_SIGN_KEY || secrets.AA_RELEASE_SIGN_KEY') ||
      yml.includes('secrets.AA_RELEASE_SIGN_KEY || secrets.AA_WEB_BUNDLE_SIGN_KEY')) {
    fail('release-gate', releaseYmlPath, 'release.yml must keep AA_RELEASE_SIGN_KEY and AA_WEB_BUNDLE_SIGN_KEY strictly separate')
  }
}

const webHotUpdaterPath = join(REPO_ROOT, 'desktop/src/web-hot-updater.cjs')
if (existsSync(webHotUpdaterPath)) {
  const src = readFileSync(webHotUpdaterPath, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '')
  if (/\bAA_RELEASE_PUBLIC_KEY\b/.test(src) || /\bPINNED_RELEASE_PUBLIC_KEY_PEM\b/.test(src)) {
    fail('release-gate', webHotUpdaterPath, 'web-hot-updater.cjs must never fall back to AA_RELEASE_PUBLIC_KEY / PINNED_RELEASE_PUBLIC_KEY_PEM')
  }
}

// =========================================================================
// 6. Unified community plugin framework anti-hardcoding & SQL isolation guard
// =========================================================================
const LEGACY_SHOWCASE_COMMUNITY_IDS = new Set(['community.git-worktree', 'community.literature'])
const COMMUNITY_ID_LITERAL_RE = /['"`](community\.[a-z0-9][a-z0-9._-]{1,60})['"`]/g

for (const file of walkTs(CORE_SRC)) {
  const rel = relative(CORE_SRC, file).split('\\').join('/')
  const stripped = stripCommentsPreserveNewlines(readFileSync(file, 'utf8'))
  // Raw `FROM installed_plugins` queries belong exclusively inside `kernel/plugins/*`
  if (!rel.startsWith('kernel/plugins/') && /\bFROM\s+installed_plugins\b/i.test(stripped)) {
    fail('plugin-sql-leak', file, 'Use PluginManager or queryActivePluginsMap() instead of raw `FROM installed_plugins` SQL')
  }
  // Core kernel/business modules must never hardcode new `community.*` plugin IDs
  if (!rel.startsWith('plugins/')) {
    COMMUNITY_ID_LITERAL_RE.lastIndex = 0
    let m
    while ((m = COMMUNITY_ID_LITERAL_RE.exec(stripped)) !== null) {
      if (!LEGACY_SHOWCASE_COMMUNITY_IDS.has(m[1])) {
        fail('community-hardcode', file, `Core source must not hardcode community plugin ID "${m[1]}"`)
      }
    }
  }
}

for (const file of walkTs(WEB_SRC)) {
  const stripped = stripCommentsPreserveNewlines(readFileSync(file, 'utf8'))
  COMMUNITY_ID_LITERAL_RE.lastIndex = 0
  let m
  while ((m = COMMUNITY_ID_LITERAL_RE.exec(stripped)) !== null) {
    if (!LEGACY_SHOWCASE_COMMUNITY_IDS.has(m[1])) {
      fail('community-hardcode', file, `Web source must not hardcode community plugin ID "${m[1]}"`)
    }
  }
}

if (violations.length > 0) {
  console.error(`\n[check-plugin-boundaries] FAILED with ${violations.length} violation(s):\n`)
  for (const v of violations) {
    console.error(`  - [${v.category}] ${v.file}: ${v.detail}`)
  }
  console.error('')
  process.exit(1)
}

console.log('[check-plugin-boundaries] OK: all backend relocations, kernel isolation, web layer boundaries, migration range (0100+), and release safety gates passed.')
