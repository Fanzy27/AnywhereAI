import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const loadTs = async <T = Record<string, unknown>>(rel: string): Promise<T> => {
  const entry = resolve(here, rel)
  const out = await build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    alias: { zod: resolve(here, '../node_modules/zod') },
    define: { 'import.meta.env': '{}' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<T>
}

test('buildMcpPatchCredentials preserves keep:true on unchanged destination and drops it on destination change', async () => {
  const mcp = await loadTs<typeof import('../src/lib/api/mcp.ts')>('../src/lib/api/mcp.ts')

  // Unchanged destination in edit mode keeps saved credentials
  const kept = mcp.buildMcpPatchCredentials({
    isEdit: true,
    destinationChanged: false,
    transport: 'streamable-http',
    authType: 'headers',
    headers: [
      { id: '1', key: 'Authorization', value: '', configured: true, dirty: false },
      { id: '2', key: 'X-Extra', value: 'new-val', configured: true, dirty: true },
    ],
  })
  assert.deepEqual(kept, {
    headers: [
      { key: 'Authorization', keep: true },
      { key: 'X-Extra', value: 'new-val' },
    ],
  })

  // Changed destination drops keep: true so caller must re-enter secrets
  const destChanged = mcp.hasMcpDestinationChanged(
    { transport: 'streamable-http', url: 'https://api.example.com/mcp' },
    { transport: 'streamable-http', url: 'https://evil.example.com/mcp' },
  )
  assert.equal(destChanged, true)
  const sameOriginPathChange = mcp.hasMcpDestinationChanged(
    { transport: 'streamable-http', url: 'https://api.example.com:443/v1/mcp' },
    { transport: 'streamable-http', url: 'https://API.EXAMPLE.COM/v2/mcp' },
  )
  assert.equal(sameOriginPathChange, false)

  const dropped = mcp.buildMcpPatchCredentials({
    isEdit: true,
    destinationChanged: true,
    transport: 'streamable-http',
    authType: 'bearer',
    bearerToken: { value: '', keep: true },
  })
  assert.equal(dropped, undefined)

  assert.equal(
    mcp.countLostKeptSecretsOnDestinationChange({
      transport: 'streamable-http',
      authType: 'bearer',
      bearerKeep: true,
      bearerValue: '',
    }),
    1,
  )

  // Stdio env rows: dirty empty string sends explicit value '', untouched configured sends keep:true
  const stdioEnv = mcp.buildMcpPatchCredentials({
    isEdit: true,
    destinationChanged: false,
    transport: 'stdio',
    authType: 'none',
    env: [
      { id: '1', key: 'API_KEY', value: '', configured: true, dirty: false },
      { id: '2', key: 'EMPTY_OK', value: '', configured: false, dirty: true },
    ],
  })
  assert.deepEqual(stdioEnv, {
    env: [
      { key: 'API_KEY', keep: true },
      { key: 'EMPTY_OK', value: '' },
    ],
  })
})

test('MCP catalog, slugify deduplication, allowedTools toggle, and BotCreate draft helpers', async () => {
  const mcp = await loadTs<typeof import('../src/lib/api/mcp.ts')>('../src/lib/api/mcp.ts')

  // Reserved slug & deduplication
  assert.equal(mcp.slugifyMcpName('anywhere'), 'mcp-server')
  assert.equal(mcp.slugifyMcpName('GitHub', new Set(['github'])), 'github-2')
  assert.equal(mcp.slugifyMcpName('GitHub', new Set(['github', 'github-2'])), 'github-3')

  // Variable URL & stdio args substitution
  const gitlab = mcp.MCP_CATALOG.find((p) => p.id === 'gitlab')!
  assert.equal(mcp.mcpCatalogUrl(gitlab), 'https://gitlab.com/api/v4/mcp')
  assert.equal(mcp.mcpCatalogUrl(gitlab, 'git.corp.local'), 'https://git.corp.local/api/v4/mcp')
  assert.equal(mcp.isCatalogEntryAdded(gitlab, [{ slug: 'gitlab', url: 'https://gitlab.com/api/v4/mcp', command: null }]), true)

  const obsidian = mcp.MCP_CATALOG.find((p) => p.id === 'obsidian')!
  assert.deepEqual(mcp.mcpCatalogArgs(obsidian, '/Users/demo/Vault'), ['-y', 'obsidian-mcp', '/Users/demo/Vault'])
  assert.deepEqual(mcp.mcpCatalogArgs(obsidian), ['-y', 'obsidian-mcp', '.'])

  // Every catalog preset has unique id/slug, valid category, valid description key in both zh and en, and a resolved brand icon
  const { default: zhMcp } = await loadTs<{ default: Record<string, string> }>('../src/i18n/zh/mcp.ts')
  const { default: enMcp } = await loadTs<{ default: Record<string, string> }>('../src/i18n/en/mcp.ts')
  const iconMod = await loadTs<typeof import('../src/components/mcp/McpAppIcon.tsx')>('../src/components/mcp/McpAppIcon.tsx')
  assert.ok(mcp.MCP_CATALOG.length >= 55, `expected rich catalog (>=55), got ${mcp.MCP_CATALOG.length}`)
  const ids = new Set<string>()
  const slugs = new Set<string>()
  for (const preset of mcp.MCP_CATALOG) {
    assert.ok(!ids.has(preset.id), `duplicate preset id ${preset.id}`)
    assert.ok(!slugs.has(preset.slug), `duplicate preset slug ${preset.slug}`)
    ids.add(preset.id)
    slugs.add(preset.slug)
    assert.ok(mcp.MCP_CATALOG_CATEGORIES.includes(preset.category), `invalid category ${preset.category}`)
    assert.ok(zhMcp[preset.descKey], `missing zh descKey ${preset.descKey}`)
    assert.ok(enMcp[preset.descKey], `missing en descKey ${preset.descKey}`)
    assert.ok(iconMod.resolveMcpIconId(preset), `preset ${preset.id} must resolve to a dedicated brand icon`)
    if (preset.variable) {
      assert.ok(zhMcp[preset.variable.labelKey], `missing zh var labelKey ${preset.variable.labelKey}`)
      assert.ok(enMcp[preset.variable.labelKey], `missing en var labelKey ${preset.variable.labelKey}`)
    }
  }
  // Host/command fallback icon detection for custom-added servers
  assert.equal(iconMod.resolveMcpIconId({ slug: 'my-work-figma', url: 'https://mcp.figma.com/mcp' }), 'figma')
  assert.equal(iconMod.resolveMcpIconId({ slug: 'my-notes', command: 'npx', args: ['-y', 'obsidian-mcp', '/vault'] }), 'obsidian')
  assert.equal(iconMod.resolveMcpIconId({ slug: 'custom-internal', url: 'https://mcp.internal.corp/v1' }), null)

  // allowedTools toggle: null -> subset -> back to null when all selected
  const tools = ['read_issue', 'create_issue', 'list_repos']
  const afterUncheck = mcp.toggleAllowedTool(null, tools, 'create_issue')
  assert.deepEqual(afterUncheck, ['read_issue', 'list_repos'])
  const afterRecheck = mcp.toggleAllowedTool(afterUncheck, tools, 'create_issue')
  assert.equal(afterRecheck, null)

  // BotCreate draft selection toggle
  assert.deepEqual(mcp.toggleBotDraftServer([], 'srv_1'), ['srv_1'])
  assert.deepEqual(mcp.toggleBotDraftServer(['srv_1', 'srv_2'], 'srv_1'), ['srv_2'])
})

test('zh and en i18n keys for mcp.ts, settings.ts, and live.ts are 1:1 symmetric and non-empty', async () => {
  const pairs: [string, string][] = [
    ['../src/i18n/zh/mcp.ts', '../src/i18n/en/mcp.ts'],
    ['../src/i18n/zh/settings.ts', '../src/i18n/en/settings.ts'],
    ['../src/i18n/zh/live.ts', '../src/i18n/en/live.ts'],
  ]
  for (const [zhPath, enPath] of pairs) {
    const { default: zh } = await loadTs<{ default: Record<string, string> }>(zhPath)
    const { default: en } = await loadTs<{ default: Record<string, string> }>(enPath)
    const zhKeys = Object.keys(zh).sort()
    const enKeys = Object.keys(en).sort()
    assert.deepEqual(zhKeys, enKeys, `key mismatch between ${zhPath} and ${enPath}`)
    for (const k of zhKeys) {
      assert.ok(typeof zh[k] === 'string' && zh[k]!.trim().length > 0, `empty zh value for ${k}`)
      assert.ok(typeof en[k] === 'string' && en[k]!.trim().length > 0, `empty en value for ${k}`)
    }
  }
})
