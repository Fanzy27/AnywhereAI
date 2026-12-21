/**
 * Static Plugin Manifest, Tool Wire-Name (Spike S1 64-char limit), & SDUI/v1 Validators (`@anywhereai/plugin-sdk`).
 */
import { createHash } from 'node:crypto'
import {
  MAX_STARTER_PROMPTS_PER_PLUGIN,
  ProtocolError,
  ReplacesCoreTabSchema,
  SUPPORTED_PLUGIN_API_VERSIONS,
  buildMigrationChecksumCanonicalJson,
  isSafePluginLinkScheme,
  isSafePluginWebEntryPath,
  isValidSemverRangeSyntax,
  parsePluginLinkUri,
  validateDraftSessionOption,
  validateLinkSchemeContribution,
  validatePluginCapabilities,
  validatePluginContentPart,
  validatePluginContentParts,
  validatePluginMigrationContract,
  validatePluginNavItems,
  validatePluginPermissions,
  validatePluginViewRef,
  validateSduiViewSpec,
  validateStarterPromptContribution,
  validateWorkspaceViewerContribution,
  type MigrationChecksumEnvelope,
} from '@anywhereai/protocol'
import type { PluginManifest, PluginTrustTier } from './types.ts'

export {
  isSafePluginLinkScheme,
  isSafePluginWebEntryPath,
  isValidSemverRangeSyntax,
  parsePluginLinkUri,
  validateDraftSessionOption,
  validateLinkSchemeContribution,
  validatePluginCapabilities,
  validatePluginContentPart,
  validatePluginContentParts,
  validatePluginMigrationContract,
  validatePluginNavItems,
  validatePluginPermissions,
  validatePluginViewRef,
  validateSduiViewSpec,
  validateStarterPromptContribution,
  validateWorkspaceViewerContribution,
}

export const AA_GATEWAY_WIRE_PREFIX = 'mcp__aa__'
export const MAX_WIRE_TOOL_NAME_LEN = 64
export const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{2,80}$/
export const PLUGIN_SLUG_RE = /^[a-z0-9]{2,16}$/
export const PLUGIN_TOOL_NAME_RE = /^[a-z][a-z0-9_]{0,50}$/
export const PLUGIN_VERSION_SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
export const ALLOWED_PLUGIN_API_VERSIONS: ReadonlySet<string> = new Set(SUPPORTED_PLUGIN_API_VERSIONS)

/** Compute canonical SHA-256 digest over an authenticated migration bundle envelope. */
export function computeMigrationEnvelopeChecksum(envelope: MigrationChecksumEnvelope): string {
  return createHash('sha256').update(buildMigrationChecksumCanonicalJson(envelope)).digest('hex')
}

export function validateToolWireName(slug: string, toolName: string): { gatewayToolName: string; wireName: string } {
  if (typeof slug !== 'string' || !PLUGIN_SLUG_RE.test(slug)) {
    throw new ProtocolError('E_VALIDATION', `invalid plugin slug "${String(slug)}"`)
  }
  if (typeof toolName !== 'string' || !PLUGIN_TOOL_NAME_RE.test(toolName)) {
    throw new ProtocolError('E_VALIDATION', `invalid tool name "${String(toolName)}"`)
  }
  const gatewayToolName = `${slug}_${toolName}`
  const wireName = `${AA_GATEWAY_WIRE_PREFIX}${gatewayToolName}`
  if (wireName.length > MAX_WIRE_TOOL_NAME_LEN) {
    throw new ProtocolError(
      'E_VALIDATION',
      `tool wire name "${wireName}" exceeds ${MAX_WIRE_TOOL_NAME_LEN} chars (${wireName.length})`,
      { slug, toolName, wireName, length: wireName.length, maxLength: MAX_WIRE_TOOL_NAME_LEN },
    )
  }
  return { gatewayToolName, wireName }
}

export function validatePluginManifest(
  manifest: PluginManifest,
  opts: { trustTier?: PluginTrustTier } = {},
): { ok: true; wireToolNames: string[] } {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new ProtocolError('E_VALIDATION', 'plugin manifest must be an object')
  }
  // Security: NEVER infer `official` from untrusted `manifest.distribution.builtin`.
  const trustTier: PluginTrustTier = opts.trustTier ?? 'community_local'
  if (typeof manifest.id !== 'string' || !PLUGIN_ID_RE.test(manifest.id) || manifest.id.includes('..')) {
    throw new ProtocolError('E_VALIDATION', `invalid plugin id "${String((manifest as { id?: unknown }).id)}"`)
  }
  if (trustTier !== 'official' && manifest.id.startsWith('anywhere.')) {
    throw new ProtocolError('E_FORBIDDEN', `non-official plugin may not use reserved "anywhere.*" namespace ("${manifest.id}")`)
  }
  if (typeof manifest.slug !== 'string' || !PLUGIN_SLUG_RE.test(manifest.slug)) {
    throw new ProtocolError('E_VALIDATION', `invalid plugin slug "${String((manifest as { slug?: unknown }).slug)}"`)
  }
  if (
    typeof manifest.version !== 'string'
    || manifest.version.length > 64
    || !PLUGIN_VERSION_SEMVER_RE.test(manifest.version)
  ) {
    throw new ProtocolError('E_VALIDATION', `invalid plugin SemVer version "${String((manifest as { version?: unknown }).version ?? '')}"`)
  }
  if (!manifest.runtime || typeof manifest.runtime !== 'object' || Array.isArray(manifest.runtime)) {
    throw new ProtocolError('E_VALIDATION', `plugin "${manifest.id}" manifest is missing runtime object`)
  }
  if (!manifest.contributes || typeof manifest.contributes !== 'object' || Array.isArray(manifest.contributes)) {
    throw new ProtocolError('E_VALIDATION', `plugin "${manifest.id}" manifest is missing contributes object`)
  }
  if (manifest.contributes.tools !== undefined && !Array.isArray(manifest.contributes.tools)) {
    throw new ProtocolError('E_VALIDATION', `plugin "${manifest.id}" contributes.tools must be an array`)
  }
  if (manifest.contributes.prompts !== undefined && !Array.isArray(manifest.contributes.prompts)) {
    throw new ProtocolError('E_VALIDATION', `plugin "${manifest.id}" contributes.prompts must be an array`)
  }
  if (manifest.contributes.botTemplates !== undefined && !Array.isArray(manifest.contributes.botTemplates)) {
    throw new ProtocolError('E_VALIDATION', `plugin "${manifest.id}" contributes.botTemplates must be an array`)
  }
  if (manifest.engines?.anywhereai !== undefined && !isValidSemverRangeSyntax(manifest.engines.anywhereai)) {
    throw new ProtocolError('E_VALIDATION', `invalid engines.anywhereai SemVer range "${String(manifest.engines.anywhereai)}"`)
  }
  if (!ALLOWED_PLUGIN_API_VERSIONS.has(String(manifest.pluginApiVersion ?? ''))) {
    throw new ProtocolError('E_VALIDATION', `unsupported pluginApiVersion "${String(manifest.pluginApiVersion ?? '')}"`)
  }
  if (trustTier !== 'official' && manifest.distribution?.builtin === true) {
    throw new ProtocolError('E_FORBIDDEN', `non-official plugin "${manifest.id}" may not declare distribution.builtin=true`)
  }
  const permRes = validatePluginPermissions(manifest.permissions, { isOfficial: trustTier === 'official' })
  if (!permRes.ok) {
    throw new ProtocolError('E_VALIDATION', `invalid permissions: ${permRes.issues.join('; ')}`)
  }
  const capRes = validatePluginCapabilities(manifest.capabilities, { isOfficial: trustTier === 'official' })
  if (!capRes.ok) {
    throw new ProtocolError('E_VALIDATION', `invalid capabilities: ${capRes.issues.join('; ')}`)
  }
  if (manifest.migration !== undefined) {
    const migRes = validatePluginMigrationContract(manifest.migration)
    if (!migRes.ok) {
      throw new ProtocolError('E_VALIDATION', `invalid migration contract: ${migRes.issues.join('; ')}`)
    }
  }
  const seenTools = new Set<string>()
  const wireToolNames: string[] = []
  for (const tool of manifest.contributes?.tools ?? []) {
    if (!tool || typeof tool !== 'object' || typeof tool.name !== 'string') {
      throw new ProtocolError('E_VALIDATION', `invalid tool declaration in plugin "${manifest.id}"`)
    }
    if (seenTools.has(tool.name)) {
      throw new ProtocolError('E_VALIDATION', `duplicate tool name "${tool.name}"`)
    }
    seenTools.add(tool.name)
    if (tool.officialAlias !== undefined && trustTier !== 'official') {
      throw new ProtocolError('E_FORBIDDEN', `only official plugins may declare officialAlias "${tool.officialAlias}"`)
    }
    if (!tool.officialAlias || trustTier !== 'official') {
      const { wireName } = validateToolWireName(manifest.slug, tool.name)
      wireToolNames.push(wireName)
    }
    if (trustTier !== 'official' && tool.recommendedTargets?.botTemplates?.includes('*')) {
      throw new ProtocolError('E_VALIDATION', `third-party plugin "${manifest.id}" may not use wildcard "*" in botTemplates`)
    }
    if (tool.taintScope !== undefined) {
      const validBoundaries = new Set(['bound_worktree', 'bound_pr', 'session_scope', 'project_scope'])
      if (!tool.taintScope || typeof tool.taintScope !== 'object' || !validBoundaries.has(tool.taintScope.boundary)) {
        throw new ProtocolError('E_VALIDATION', `invalid taintScope boundary on tool "${tool.name}"`)
      }
    }
  }
  for (const prompt of manifest.contributes?.prompts ?? []) {
    if (!prompt || typeof prompt !== 'object') {
      throw new ProtocolError('E_VALIDATION', `invalid prompt declaration in plugin "${manifest.id}"`)
    }
    if (trustTier !== 'official' && prompt.recommendedTargets?.botTemplates?.includes('*')) {
      throw new ProtocolError('E_VALIDATION', `third-party plugin "${manifest.id}" may not use wildcard "*" in prompt botTemplates`)
    }
  }
  const ui = manifest.contributes?.ui
  if (ui) {
    const navRes = validatePluginNavItems(ui.navItems, { isOfficial: trustTier === 'official' })
    if (!navRes.ok) {
      throw new ProtocolError('E_VALIDATION', `invalid navItems: ${navRes.issues.join('; ')}`)
    }
    const check = (label: string, spec: unknown) => {
      if (spec === undefined) return
      const res = validateSduiViewSpec(spec)
      if (!res.ok) {
        throw new ProtocolError('E_VALIDATION', `invalid sdui/v1 spec at ${label}: ${res.issues.join('; ')}`)
      }
    }
    for (const n of ui.navItems ?? []) {
      check(`navItems:${n.id}`, n.sdui)
      if (n.view !== undefined) {
        const res = validatePluginViewRef(n.view)
        if (!res.ok) throw new ProtocolError('E_VALIDATION', `invalid navItems:${n.id}.view: ${res.issues.join('; ')}`)
      }
    }
    for (const tab of ui.inspectorTabs ?? []) {
      check(`inspectorTabs:${tab.id}`, tab.sdui)
      if (tab.replacesCoreTab !== undefined && !ReplacesCoreTabSchema.safeParse(tab.replacesCoreTab).success) {
        throw new ProtocolError('E_VALIDATION', `invalid replacesCoreTab "${String(tab.replacesCoreTab)}" on inspectorTabs:${tab.id}`)
      }
      if (tab.view !== undefined) {
        const res = validatePluginViewRef(tab.view)
        if (!res.ok) throw new ProtocolError('E_VALIDATION', `invalid inspectorTabs:${tab.id}.view: ${res.issues.join('; ')}`)
      }
    }
    for (const viewer of ui.workspaceViewers ?? []) {
      const res = validateWorkspaceViewerContribution(viewer)
      if (!res.ok) {
        throw new ProtocolError('E_VALIDATION', `invalid workspaceViewers entry "${String(viewer?.id ?? '')}": ${res.issues.join('; ')}`)
      }
    }
    for (const ls of ui.linkSchemes ?? []) {
      const res = validateLinkSchemeContribution(ls)
      if (!res.ok) {
        throw new ProtocolError('E_VALIDATION', `invalid linkSchemes entry "${String(ls?.scheme ?? '')}": ${res.issues.join('; ')}`)
      }
    }
    for (const s of ui.settingsSections ?? []) check(`settingsSections:${s.id}`, s.sdui)
    for (const w of ui.homeWidgets ?? []) check(`homeWidgets:${w.id}`, w.sdui)
    for (const opt of ui.draftSessionOptions ?? []) {
      const res = validateDraftSessionOption(opt)
      if (!res.ok) {
        throw new ProtocolError('E_VALIDATION', `invalid draftSessionOptions entry "${String(opt?.id ?? '')}": ${res.issues.join('; ')}`)
      }
    }
    if (ui.starterPrompts !== undefined) {
      if (ui.starterPrompts.length > MAX_STARTER_PROMPTS_PER_PLUGIN) {
        throw new ProtocolError('E_VALIDATION', `starterPrompts exceeds maximum of ${MAX_STARTER_PROMPTS_PER_PLUGIN} per plugin`)
      }
      const seenStarterIds = new Set<string>()
      for (const sp of ui.starterPrompts) {
        const res = validateStarterPromptContribution(sp)
        if (!res.ok) {
          throw new ProtocolError('E_VALIDATION', `invalid starterPrompts entry "${String(sp?.id ?? '')}": ${res.issues.join('; ')}`)
        }
        if (seenStarterIds.has(res.prompt.id)) {
          throw new ProtocolError('E_VALIDATION', `duplicate starterPrompts id "${res.prompt.id}"`)
        }
        seenStarterIds.add(res.prompt.id)
      }
    }
  }
  return { ok: true, wireToolNames }
}
