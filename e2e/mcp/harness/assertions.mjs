import assert from 'node:assert/strict'
import {
  McpCachedToolSchema,
  McpServerCredentialsViewSchema,
  McpServerSummarySchema,
  McpServerViewSchema,
  publicMcpToolName,
} from '@anywhereai/protocol'

export const TOTAL_FEATURES = 25

export const THRESHOLDS = {
  1: { perFeature: 5, total: 125 },
  2: { perFeature: 5, total: 125 },
  3: { total: 25 },
  4: { total: 13 },
}

const FORBIDDEN_SECRET_KEYS = new Set([
  'value',
  'apiKey',
  'bearerToken',
  'token',
  'accessToken',
  'refreshToken',
  'clientSecret',
  'oauthClientSecret',
  'secret',
])

const RAW_CREDENTIAL_PATTERNS = [
  { label: 'raw admin bearer', re: /Bearer\s+aa-admin-[A-Za-z0-9_-]{8,}/ },
  { label: 'raw aat token', re: /\baat_[A-Za-z0-9_-]{12,}\b/ },
  { label: 'raw postgres password', re: /postgres(?:ql)?:\/\/[^:\s]+:([^@\s<]{6,})@/ },
]

export function createSecretTracker() {
  const secrets = new Set()

  const sortedSecrets = () => [...secrets].sort((a, b) => b.length - a.length)

  return {
    track(value) {
      if (typeof value === 'string' && value.length >= 6) {
        secrets.add(value)
      }
      return value
    },
    has(value) {
      return secrets.has(value)
    },
    list() {
      return [...secrets]
    },
    redact(text) {
      let out = String(text ?? '')
      for (const s of sortedSecrets()) {
        out = out.replaceAll(s, '<secret>')
      }
      return out
    },
    assertNoSecretLeaks(linesOrText, contextLabel = 'output') {
      const lines = Array.isArray(linesOrText)
        ? linesOrText.map((l) => String(l ?? ''))
        : String(linesOrText ?? '').split(/\r?\n/)
      const tracked = sortedSecrets()

      for (let idx = 0; idx < lines.length; idx++) {
        const line = lines[idx]
        for (const s of tracked) {
          if (line.includes(s)) {
            const prefix = s.slice(0, Math.min(4, s.length))
            assert.fail(
              `Secret leak detected in ${contextLabel} at line ${idx + 1}: matched tracked secret "${prefix}..." (len=${s.length})`,
            )
          }
        }
        for (const pat of RAW_CREDENTIAL_PATTERNS) {
          const m = pat.re.exec(line)
          if (m) {
            // Allow placeholder '<secret>'
            if (m[0].includes('<secret>')) continue
            assert.fail(`Secret leak detected in ${contextLabel} at line ${idx + 1}: matched ${pat.label}`)
          }
        }
      }
    },
  }
}

export function assertMaskedCredentialsView(creds, expected) {
  assert.ok(creds && typeof creds === 'object', 'credentials must be an object')
  const parsed = McpServerCredentialsViewSchema.parse(creds)

  for (const key of Object.keys(creds)) {
    assert.ok(!FORBIDDEN_SECRET_KEYS.has(key), `Forbidden plaintext secret key "${key}" on credentials view`)
  }
  for (const row of [...(creds.headers ?? []), ...(creds.env ?? [])]) {
    assert.ok(row && typeof row === 'object', 'secret row must be an object')
    for (const k of Object.keys(row)) {
      assert.ok(!FORBIDDEN_SECRET_KEYS.has(k), `Forbidden plaintext secret key "${k}" on secret row "${row.key}"`)
    }
  }

  if (expected && typeof expected === 'object') {
    for (const [k, v] of Object.entries(expected)) {
      assert.deepEqual(parsed[k], v, `Expected credentials.${k} to match`)
    }
  }
  return parsed
}

export function assertMaskedServerDto(dto, trackedSecrets) {
  assert.ok(dto && typeof dto === 'object', 'server DTO must be an object')
  const parsed =
    'toolCount' in dto || 'bindingCount' in dto
      ? McpServerSummarySchema.parse(dto)
      : McpServerViewSchema.parse(dto)

  assertMaskedCredentialsView(dto.credentials)

  if (dto.url) {
    const u = new URL(dto.url)
    assert.equal(u.username, '', 'server DTO url must not contain username')
    assert.equal(u.password, '', 'server DTO url must not contain password')
  }

  if (trackedSecrets) {
    const serialized = JSON.stringify(dto)
    if (typeof trackedSecrets.assertNoSecretLeaks === 'function') {
      trackedSecrets.assertNoSecretLeaks(serialized, 'server DTO')
    } else {
      for (const s of trackedSecrets) {
        if (typeof s === 'string' && s.length >= 6) {
          assert.ok(!serialized.includes(s), `Server DTO leaked tracked secret "${s.slice(0, 4)}..."`)
        }
      }
    }
  }

  return parsed
}

export function assertPublicMcpToolName(publicName, slug, rawName) {
  assert.equal(typeof publicName, 'string', 'publicName must be a string')
  assert.ok(publicName.length >= 1 && publicName.length <= 64, `publicName length out of range: ${publicName.length}`)
  assert.match(publicName, /^[A-Za-z0-9_-]+$/, `publicName contains invalid chars: ${publicName}`)
  const prefix = slug ? `mcp__${slug}__` : 'mcp__'
  assert.ok(publicName.startsWith(prefix), `publicName "${publicName}" must start with "${prefix}"`)
  if (slug && rawName) {
    assert.equal(
      publicName,
      publicMcpToolName(slug, rawName),
      `publicName "${publicName}" did not match protocol publicMcpToolName("${slug}", "${rawName}")`,
    )
  }
}

export function assertCachedTool(tool, slug) {
  const parsed = McpCachedToolSchema.parse(tool)
  assertPublicMcpToolName(parsed.publicName, slug, parsed.name)
  return parsed
}

export function auditInventory(tests) {
  const seenIds = new Set()
  const byTier = { 1: 0, 2: 0, 3: 0, 4: 0 }
  const byFeatureTier = {}
  for (let f = 1; f <= TOTAL_FEATURES; f++) {
    byFeatureTier[f] = { 1: 0, 2: 0, 3: 0, 4: 0 }
  }

  for (const t of tests) {
    assert.ok(t && typeof t === 'object', 'test definition must be an object')
    assert.ok(typeof t.id === 'string' && t.id.length > 0, 'test.id must be a non-empty string')
    assert.ok(!seenIds.has(t.id), `Duplicate test id: ${t.id}`)
    seenIds.add(t.id)
    assert.ok([1, 2, 3, 4].includes(t.tier), `Invalid tier ${t.tier} on test ${t.id}`)
    assert.ok(Array.isArray(t.features) && t.features.length > 0, `test ${t.id} must declare >= 1 feature`)
    assert.equal(typeof t.title, 'string', `test ${t.id} must have title`)
    assert.equal(typeof t.run, 'function', `test ${t.id} must have run function`)

    byTier[t.tier] += 1
    for (const f of t.features) {
      assert.ok(Number.isInteger(f) && f >= 1 && f <= TOTAL_FEATURES, `Invalid feature ${f} on test ${t.id}`)
      byFeatureTier[f][t.tier] += 1
    }
  }

  const gaps = []
  for (const tier of [1, 2]) {
    const req = THRESHOLDS[tier]
    if (byTier[tier] < req.total) {
      gaps.push(`Tier ${tier} total ${byTier[tier]} < required ${req.total}`)
    }
    for (let f = 1; f <= TOTAL_FEATURES; f++) {
      if (byFeatureTier[f][tier] < req.perFeature) {
        gaps.push(`Feature ${f} Tier ${tier} count ${byFeatureTier[f][tier]} < required ${req.perFeature}`)
      }
    }
  }
  if (byTier[3] < THRESHOLDS[3].total) {
    gaps.push(`Tier 3 total ${byTier[3]} < required ${THRESHOLDS[3].total}`)
  }
  if (byTier[4] < THRESHOLDS[4].total) {
    gaps.push(`Tier 4 total ${byTier[4]} < required ${THRESHOLDS[4].total}`)
  }

  return {
    total: tests.length,
    byTier,
    byFeatureTier,
    gaps,
    ok: gaps.length === 0,
  }
}

export function assertCoverageThresholds(tests) {
  const inv = auditInventory(tests)
  if (!inv.ok) {
    assert.fail(`Coverage thresholds not met:\n- ${inv.gaps.join('\n- ')}`)
  }
  return inv
}
