/**
 * Single-entry strongly typed plugin definition builders (`@anywhereai/plugin-sdk`).
 */
import type {
  BotTemplateContribution,
  ContextProviderContribution,
  DefinedPlugin,
  PluginDefinition,
  PluginMigrationContract,
  PluginTrustTier,
  PromptContribution,
  StarterPromptContribution,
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

export function defineMigration(migration: PluginMigrationContract): PluginMigrationContract {
  return Object.freeze({ ...migration })
}

export function defineStarterPrompt(prompt: StarterPromptContribution): StarterPromptContribution {
  return Object.freeze({ ...prompt })
}

/**
 * Define and immediately validate an AnywhereAI plugin (manifest + handlers).
 * Enforces Spike S1 64-character wire tool names and closed 16-primitive `sdui/v1` trees at author time.
 */
export function definePlugin(def: PluginDefinition): DefinedPlugin {
  // Security: default to `community_local`; official tier must be explicitly supplied by the kernel.
  const trustTier: PluginTrustTier = def.trustTier ?? 'community_local'
  validatePluginManifest(def.manifest, { trustTier })
  const manifestCopy = structuredClone(def.manifest)
  return Object.freeze({
    manifest: manifestCopy,
    trustTier,
    tools: Object.freeze({ ...(def.tools ?? {}) }),
    routes: Object.freeze({ ...(def.routes ?? {}) }),
    capabilities: Object.freeze({ ...(def.capabilities ?? {}) }),
    jobs: Object.freeze({ ...(def.jobs ?? {}) }),
    promptBuilders: Object.freeze({ ...(def.promptBuilders ?? {}) }),
    contextProviders: Object.freeze({ ...(def.contextProviders ?? {}) }),
    mobileWidgets: Object.freeze({ ...(def.mobileWidgets ?? {}) }),
    ...(def.sessionHooks ? { sessionHooks: Object.freeze({ ...def.sessionHooks }) } : {}),
    ...(def.migration ? { migration: Object.freeze({ ...def.migration }) } : {}),
    ...(def.onEvent ? { onEvent: def.onEvent } : {}),
    ...(def.onEnable ? { onEnable: def.onEnable } : {}),
    ...(def.onDisable ? { onDisable: def.onDisable } : {}),
    ...(def.onConfigUpdated ? { onConfigUpdated: def.onConfigUpdated } : {}),
    toManifestJson(indent = 2): string {
      return JSON.stringify(manifestCopy, null, indent) + '\n'
    },
  })
}
