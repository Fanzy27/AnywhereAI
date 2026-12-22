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
  isSafeSduiApiPath,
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
  isSafeSduiApiPath,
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
export const RESERVED_SETTINGS_WORKBENCH_PAGE_IDS: ReadonlySet<string> = new Set(['manage', 'more-preferences'])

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
  const isValidLocalizedText = (val: unknown, maxLen = 1000): boolean => {
    if (typeof val === 'string') return val.trim().length > 0 && val.length <= maxLen
    if (!val || typeof val !== 'object' || Array.isArray(val)) return false
    const rec = val as Record<string, unknown>
    const zh = rec['zh']
    const en = rec['en']
    if (typeof zh !== 'string' || typeof en !== 'string') return false
    return zh.trim().length > 0 && en.trim().length > 0 && zh.length <= maxLen && en.length <= maxLen
  }
  if (manifest.dependencies !== undefined) {
    const deps = manifest.dependencies
    if (!deps || typeof deps !== 'object' || Array.isArray(deps)) {
      throw new ProtocolError('E_VALIDATION', `invalid dependencies in plugin "${manifest.id}"`)
    }
    for (const key of ['required', 'recommended'] as const) {
      const arr = deps[key]
      if (arr === undefined) continue
      if (!Array.isArray(arr) || arr.length > 16) {
        throw new ProtocolError('E_VALIDATION', `dependencies.${key} in plugin "${manifest.id}" must be an array of <= 16 plugin IDs`)
      }
      const seenDeps = new Set<string>()
      for (const depId of arr) {
        if (typeof depId !== 'string' || !PLUGIN_ID_RE.test(depId) || depId === manifest.id || depId.includes('..')) {
          throw new ProtocolError('E_VALIDATION', `invalid dependency "${String(depId)}" in plugin "${manifest.id}"`)
        }
        if (seenDeps.has(depId)) {
          throw new ProtocolError('E_VALIDATION', `duplicate dependency "${depId}" in dependencies.${key} of plugin "${manifest.id}"`)
        }
        seenDeps.add(depId)
      }
    }
  }
  if (manifest.presentation !== undefined) {
    const pres = manifest.presentation
    if (!pres || typeof pres !== 'object' || Array.isArray(pres)) {
      throw new ProtocolError('E_VALIDATION', `invalid presentation in plugin "${manifest.id}"`)
    }
    if (pres.tagline !== undefined && !isValidLocalizedText(pres.tagline, 300)) {
      throw new ProtocolError('E_VALIDATION', `invalid presentation.tagline in plugin "${manifest.id}"`)
    }
    if (pres.overview !== undefined && !isValidLocalizedText(pres.overview, 2000)) {
      throw new ProtocolError('E_VALIDATION', `invalid presentation.overview in plugin "${manifest.id}"`)
    }
    if (pres.accentColor !== undefined && (typeof pres.accentColor !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(pres.accentColor))) {
      throw new ProtocolError('E_VALIDATION', `invalid presentation.accentColor in plugin "${manifest.id}"`)
    }
    if (pres.highlights !== undefined) {
      if (!Array.isArray(pres.highlights) || pres.highlights.length > 12) {
        throw new ProtocolError('E_VALIDATION', `presentation.highlights in plugin "${manifest.id}" must be an array of <= 12 items`)
      }
      for (const hl of pres.highlights) {
        if (!hl || typeof hl !== 'object' || Array.isArray(hl) || !isValidLocalizedText(hl.title, 160) || !isValidLocalizedText(hl.description, 400)) {
          throw new ProtocolError('E_VALIDATION', `invalid presentation.highlights entry in plugin "${manifest.id}"`)
        }
      }
    }
    if (pres.preview !== undefined) {
      const pv = pres.preview
      if (!pv || typeof pv !== 'object' || Array.isArray(pv) || !isValidLocalizedText(pv.title, 200) || !Array.isArray(pv.lines) || pv.lines.length > 20) {
        throw new ProtocolError('E_VALIDATION', `invalid presentation.preview in plugin "${manifest.id}"`)
      }
      for (const line of pv.lines) {
        if (!isValidLocalizedText(line, 400)) {
          throw new ProtocolError('E_VALIDATION', `invalid presentation.preview.lines entry in plugin "${manifest.id}"`)
        }
      }
    }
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
    if (tool.requiresHumanApproval !== undefined && typeof tool.requiresHumanApproval !== 'boolean') {
      throw new ProtocolError('E_VALIDATION', `requiresHumanApproval on tool "${tool.name}" must be a boolean`)
    }
    if (tool.requiresHumanApproval === true && tool.taintPolicy === 'safe_scoped_sink') {
      throw new ProtocolError('E_VALIDATION', `tool "${tool.name}" with requiresHumanApproval=true must use taintPolicy="strict_confirm"`)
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
    const navRes = validatePluginNavItems(ui.navItems, { isOfficial: trustTier === 'official', slug: manifest.slug })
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
    if (ui.settingsWorkbench !== undefined) {
      const wb = ui.settingsWorkbench
      const forbiddenKeys = new Set(['__proto__', 'constructor', 'prototype'])
      const isSafeRelEndpoint = (ep: unknown): ep is string =>
        typeof ep === 'string'
        && ep.length > 0
        && ep.length <= 160
        && !/\s/.test(ep)
        && isSafeSduiApiPath(ep)
      if (!wb || typeof wb !== 'object' || Array.isArray(wb) || !Array.isArray(wb.pages) || wb.pages.length === 0 || wb.pages.length > 16) {
        throw new ProtocolError('E_VALIDATION', `plugin "${manifest.id}" settingsWorkbench.pages must be an array of 1..16 entries`)
      }
      if (wb.sidebarHeaderCard !== undefined) check('settingsWorkbench.sidebarHeaderCard', wb.sidebarHeaderCard)
      const seenPages = new Set<string>()
      for (const page of wb.pages) {
        if (
          !page
          || typeof page !== 'object'
          || Array.isArray(page)
          || typeof page.id !== 'string'
          || !/^[a-z0-9][a-z0-9._-]{0,48}$/i.test(page.id)
          || !isValidLocalizedText(page.title, 120)
          || (page.subtitle !== undefined && !isValidLocalizedText(page.subtitle, 240))
          || (page.groupLabel !== undefined && !isValidLocalizedText(page.groupLabel, 120))
          || (page.icon !== undefined && (typeof page.icon !== 'string' || !page.icon.trim() || page.icon.length > 48))
          || !['schema-subset', 'sdui', 'builtin-view'].includes(page.mode)
        ) {
          throw new ProtocolError('E_VALIDATION', `invalid settingsWorkbench page in plugin "${manifest.id}"`)
        }
        const lowerPageId = page.id.toLowerCase()
        if (RESERVED_SETTINGS_WORKBENCH_PAGE_IDS.has(lowerPageId) || lowerPageId.startsWith('dyn:') || lowerPageId.startsWith('dyn-new:')) {
          throw new ProtocolError('E_VALIDATION', `reserved settingsWorkbench page id "${page.id}" in plugin "${manifest.id}"`)
        }
        if (seenPages.has(lowerPageId)) {
          throw new ProtocolError('E_VALIDATION', `duplicate settingsWorkbench page id "${page.id}" in plugin "${manifest.id}"`)
        }
        seenPages.add(lowerPageId)
        if (page.mode === 'builtin-view' && trustTier !== 'official') {
          throw new ProtocolError('E_FORBIDDEN', `non-official plugin "${manifest.id}" may not use settingsWorkbench mode "builtin-view"`)
        }
        if (page.mode === 'builtin-view' && (typeof page.builtinViewKey !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,64}$/i.test(page.builtinViewKey))) {
          throw new ProtocolError('E_VALIDATION', `invalid builtinViewKey on settingsWorkbench page "${page.id}" in plugin "${manifest.id}"`)
        }
        if (page.mode === 'sdui') {
          if (!page.sdui) throw new ProtocolError('E_VALIDATION', `settingsWorkbench page "${page.id}" with mode "sdui" must provide sdui spec`)
          check(`settingsWorkbench.pages:${page.id}`, page.sdui)
        }
        if (page.schemaKeys !== undefined) {
          if (!Array.isArray(page.schemaKeys) || page.schemaKeys.length > 32) {
            throw new ProtocolError('E_VALIDATION', `invalid schemaKeys on settingsWorkbench page "${page.id}" in plugin "${manifest.id}"`)
          }
          for (const k of page.schemaKeys) {
            if (typeof k !== 'string' || !/^[a-zA-Z0-9_.-]{1,64}$/.test(k) || forbiddenKeys.has(k)) {
              throw new ProtocolError('E_VALIDATION', `invalid schemaKey "${String(k)}" in settingsWorkbench page "${page.id}"`)
            }
          }
        }
      }
      if (wb.defaultPageId !== undefined && (typeof wb.defaultPageId !== 'string' || !seenPages.has(wb.defaultPageId.toLowerCase()))) {
        throw new ProtocolError('E_VALIDATION', `settingsWorkbench.defaultPageId "${String(wb.defaultPageId)}" must reference a declared page in plugin "${manifest.id}"`)
      }
      if (wb.dynamicLists !== undefined) {
        if (!Array.isArray(wb.dynamicLists) || wb.dynamicLists.length > 4) {
          throw new ProtocolError('E_VALIDATION', `settingsWorkbench.dynamicLists in plugin "${manifest.id}" must have at most 4 entries`)
        }
        const seenLists = new Set<string>()
        for (const dl of wb.dynamicLists) {
          if (
            !dl
            || typeof dl !== 'object'
            || Array.isArray(dl)
            || typeof dl.id !== 'string'
            || !/^[a-z0-9][a-z0-9._-]{0,48}$/i.test(dl.id)
            || !isValidLocalizedText(dl.sectionLabel, 120)
            || !isSafeRelEndpoint(dl.listEndpoint)
            || !isSafeRelEndpoint(dl.detailSduiEndpoint)
          ) {
            throw new ProtocolError('E_VALIDATION', `invalid settingsWorkbench dynamicList entry in plugin "${manifest.id}"`)
          }
          if (seenLists.has(dl.id)) {
            throw new ProtocolError('E_VALIDATION', `duplicate settingsWorkbench dynamicList id "${dl.id}" in plugin "${manifest.id}"`)
          }
          seenLists.add(dl.id)
          if (dl.createAction !== undefined) {
            if (
              !dl.createAction
              || typeof dl.createAction !== 'object'
              || !isValidLocalizedText(dl.createAction.label, 80)
              || !isSafeRelEndpoint(dl.createAction.sduiEndpoint)
            ) {
              throw new ProtocolError('E_VALIDATION', `invalid createAction on dynamicList "${dl.id}" in plugin "${manifest.id}"`)
            }
          }
        }
      }
    }
    if (ui.quickSettings !== undefined) {
      if (!Array.isArray(ui.quickSettings) || ui.quickSettings.length > 4) {
        throw new ProtocolError('E_VALIDATION', `plugin "${manifest.id}" quickSettings must be an array of at most 4 entries`)
      }
      const seenQs = new Set<string>()
      const forbiddenConfigKeys = new Set(['__proto__', 'constructor', 'prototype'])
      for (const qs of ui.quickSettings) {
        if (
          !qs
          || typeof qs !== 'object'
          || Array.isArray(qs)
          || typeof qs.id !== 'string'
          || !/^[a-z0-9][a-z0-9._-]{0,48}$/i.test(qs.id)
          || !['tile', 'row', 'toggle'].includes(qs.kind)
          || !isValidLocalizedText(qs.title, 120)
          || (qs.subtitle !== undefined && !isValidLocalizedText(qs.subtitle, 200))
          || typeof qs.icon !== 'string'
          || !qs.icon.trim()
          || qs.icon.length > 48
        ) {
          throw new ProtocolError('E_VALIDATION', `invalid quickSettings entry in plugin "${manifest.id}"`)
        }
        if (seenQs.has(qs.id)) {
          throw new ProtocolError('E_VALIDATION', `duplicate quickSettings id "${qs.id}" in plugin "${manifest.id}"`)
        }
        seenQs.add(qs.id)
        if (qs.order !== undefined && (typeof qs.order !== 'number' || !Number.isFinite(qs.order))) {
          throw new ProtocolError('E_VALIDATION', `invalid quickSettings order in plugin "${manifest.id}"`)
        }
        if (qs.accentColor !== undefined && (typeof qs.accentColor !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(qs.accentColor))) {
          throw new ProtocolError('E_VALIDATION', `invalid quickSettings accentColor in plugin "${manifest.id}"`)
        }
        if (qs.targetSection !== undefined && (typeof qs.targetSection !== 'string' || !/^[a-z0-9][a-z0-9.:_-]{0,96}$/i.test(qs.targetSection))) {
          throw new ProtocolError('E_VALIDATION', `invalid quickSettings targetSection in plugin "${manifest.id}"`)
        }
        if (
          qs.configToggleKey !== undefined
          && (
            typeof qs.configToggleKey !== 'string'
            || !/^[a-zA-Z0-9_.-]{1,64}$/.test(qs.configToggleKey)
            || forbiddenConfigKeys.has(qs.configToggleKey)
          )
        ) {
          throw new ProtocolError('E_VALIDATION', `invalid quickSettings configToggleKey in plugin "${manifest.id}"`)
        }
      }
    }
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
