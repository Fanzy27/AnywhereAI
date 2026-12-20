/**
 * Static Plugin Manifest, Tool Wire-Name (Spike S1 64-char limit), & SDUI/v1 Validators (`@anywhereai/plugin-sdk`).
 */
import { ProtocolError, validateDraftSessionOption, validateSduiViewSpec } from '@anywhereai/protocol'
import type { PluginManifest, PluginTrustTier } from './types.ts'

export const AA_GATEWAY_WIRE_PREFIX = 'mcp__aa__'
export const MAX_WIRE_TOOL_NAME_LEN = 64
export const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{2,80}$/
export const PLUGIN_SLUG_RE = /^[a-z0-9]{2,16}$/
export const PLUGIN_TOOL_NAME_RE = /^[a-z][a-z0-9_]{0,50}$/

export function validateToolWireName(slug: string, toolName: string): { gatewayToolName: string; wireName: string } {
  if (!PLUGIN_SLUG_RE.test(slug)) {
    throw new ProtocolError('E_VALIDATION', `invalid plugin slug "${slug}"`)
  }
  if (!PLUGIN_TOOL_NAME_RE.test(toolName)) {
    throw new ProtocolError('E_VALIDATION', `invalid tool name "${toolName}"`)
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
  const trustTier: PluginTrustTier = opts.trustTier ?? (manifest.distribution?.builtin ? 'official' : 'community_local')
  if (!PLUGIN_ID_RE.test(manifest.id)) {
    throw new ProtocolError('E_VALIDATION', `invalid plugin id "${manifest.id}"`)
  }
  if (!PLUGIN_SLUG_RE.test(manifest.slug)) {
    throw new ProtocolError('E_VALIDATION', `invalid plugin slug "${manifest.slug}"`)
  }
  if (!manifest.version || manifest.version.length > 64) {
    throw new ProtocolError('E_VALIDATION', 'plugin version is required')
  }
  const seenTools = new Set<string>()
  const wireToolNames: string[] = []
  for (const tool of manifest.contributes?.tools ?? []) {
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
    if (trustTier !== 'official' && prompt.recommendedTargets?.botTemplates?.includes('*')) {
      throw new ProtocolError('E_VALIDATION', `third-party plugin "${manifest.id}" may not use wildcard "*" in prompt botTemplates`)
    }
  }
  const ui = manifest.contributes?.ui
  if (ui) {
    const check = (label: string, spec: unknown) => {
      if (spec === undefined) return
      const res = validateSduiViewSpec(spec)
      if (!res.ok) {
        throw new ProtocolError('E_VALIDATION', `invalid sdui/v1 spec at ${label}: ${res.issues.join('; ')}`)
      }
    }
    for (const n of ui.navItems ?? []) check(`navItems:${n.id}`, n.sdui)
    for (const tab of ui.inspectorTabs ?? []) check(`inspectorTabs:${tab.id}`, tab.sdui)
    for (const s of ui.settingsSections ?? []) check(`settingsSections:${s.id}`, s.sdui)
    for (const w of ui.homeWidgets ?? []) check(`homeWidgets:${w.id}`, w.sdui)
    for (const opt of ui.draftSessionOptions ?? []) {
      const res = validateDraftSessionOption(opt)
      if (!res.ok) {
        throw new ProtocolError('E_VALIDATION', `invalid draftSessionOptions entry "${String(opt?.id ?? '')}": ${res.issues.join('; ')}`)
      }
    }
  }
  return { ok: true, wireToolNames }
}
