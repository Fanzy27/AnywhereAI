/**
 * Static Plugin Manifest, Tool Wire-Name (Spike S1 64-char limit), & SDUI/v1 Validators (`@anywhereai/plugin-sdk`).
 *
 * Delegates directly to `@anywhereai/protocol`'s canonical manifest validator so author-time SDK
 * checks and Core install-time checks share a single implementation.
 */
import { createHash } from 'node:crypto'
import {
  AA_GATEWAY_WIRE_PREFIX,
  ALLOWED_PLUGIN_API_VERSIONS,
  MAX_WIRE_TOOL_NAME_LEN,
  PLUGIN_ID_RE,
  PLUGIN_SLUG_RE,
  PLUGIN_TOOL_NAME_RE,
  PLUGIN_VERSION_SEMVER_RE,
  RESERVED_SETTINGS_WORKBENCH_PAGE_IDS,
  buildMigrationChecksumCanonicalJson,
  deriveBotTemplateSecurityFloor,
  isAllowedPluginEventTopic,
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
  validatePluginManifestCanonical,
  validatePluginMigrationContract,
  validatePluginNavItems,
  validatePluginPermissions,
  validatePluginViewRef,
  validateSduiViewSpec,
  validateSessionBeforeOpenResult,
  validateStarterPromptContribution,
  validateToolWireName,
  validateWorkspaceViewerContribution,
  type MigrationChecksumEnvelope,
} from '@anywhereai/protocol'
import type { PluginManifest, PluginTrustTier } from './types.ts'

export {
  AA_GATEWAY_WIRE_PREFIX,
  ALLOWED_PLUGIN_API_VERSIONS,
  MAX_WIRE_TOOL_NAME_LEN,
  PLUGIN_ID_RE,
  PLUGIN_SLUG_RE,
  PLUGIN_TOOL_NAME_RE,
  PLUGIN_VERSION_SEMVER_RE,
  RESERVED_SETTINGS_WORKBENCH_PAGE_IDS,
  deriveBotTemplateSecurityFloor,
  isAllowedPluginEventTopic,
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
  validateSessionBeforeOpenResult,
  validateStarterPromptContribution,
  validateToolWireName,
  validateWorkspaceViewerContribution,
}

/** Compute canonical SHA-256 digest over an authenticated migration bundle envelope. */
export function computeMigrationEnvelopeChecksum(envelope: MigrationChecksumEnvelope): string {
  return createHash('sha256').update(buildMigrationChecksumCanonicalJson(envelope)).digest('hex')
}

export function validatePluginManifest(
  manifest: PluginManifest,
  opts: { trustTier?: PluginTrustTier } = {},
): { ok: true; wireToolNames: string[] } {
  // Security: NEVER infer `official` from untrusted `manifest.distribution.builtin`.
  const trustTier: PluginTrustTier = opts.trustTier ?? 'community_local'
  return validatePluginManifestCanonical(manifest, trustTier)
}
