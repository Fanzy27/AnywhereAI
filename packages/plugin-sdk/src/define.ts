/**
 * Single-entry strongly typed plugin definition builders (`@anywhereai/plugin-sdk`).
 */
import type {
  BotTemplateContribution,
  ContextProviderContribution,
  DefinedPlugin,
  PluginDefinition,
  PluginTrustTier,
  PromptContribution,
  ToolContribution,
} from './types.ts'
import { validatePluginManifest } from './validate.ts'

export function defineTool(tool: ToolContribution): ToolContribution {
  return Object.freeze({ ...tool })
}

export function definePrompt(prompt: PromptContribution): PromptContribution {
  return Object.freeze({ ...prompt })
}

export function defineBotTemplate(template: BotTemplateContribution): BotTemplateContribution {
  return Object.freeze({ ...template })
}

export function defineContextProvider(provider: ContextProviderContribution): ContextProviderContribution {
  return Object.freeze({ ...provider })
}

/**
 * Define and immediately validate an AnywhereAI plugin (manifest + handlers).
 * Enforces Spike S1 64-character wire tool names and closed 16-primitive `sdui/v1` trees at author time.
 */
export function definePlugin(def: PluginDefinition): DefinedPlugin {
  const trustTier: PluginTrustTier = def.trustTier ?? (def.manifest.distribution?.builtin ? 'official' : 'community_local')
  validatePluginManifest(def.manifest, { trustTier })
  const manifestCopy = structuredClone(def.manifest)
  return Object.freeze({
    manifest: manifestCopy,
    trustTier,
    tools: Object.freeze({ ...(def.tools ?? {}) }),
    routes: Object.freeze({ ...(def.routes ?? {}) }),
    capabilities: Object.freeze({ ...(def.capabilities ?? {}) }),
    ...(def.onEnable ? { onEnable: def.onEnable } : {}),
    ...(def.onDisable ? { onDisable: def.onDisable } : {}),
    toManifestJson(indent = 2): string {
      return JSON.stringify(manifestCopy, null, indent) + '\n'
    },
  })
}
