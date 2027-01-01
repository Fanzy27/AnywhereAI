/**
 * First-Class Top-Level Plugin Store Page (`#/plugins`, `#/plugins/:pluginId`, `#/plugins/:pluginId?tab=config`).
 * Promoted out of Settings so plugins, curated bundles, detail pages, and in-place plugin configuration
 * live directly inside the Store without ever jumping out to `#/settings`.
 */
import type { PageProps } from '../../App'
import { PluginsMarketplace } from '../settings/Plugins'

export default function Page({ param, query, go }: PageProps) {
  return (
    <div className="page ps-page-wrap" data-testid="plugins-store-page">
      <PluginsMarketplace mode="store" selectedPluginId={param} query={query} go={go} />
    </div>
  )
}
