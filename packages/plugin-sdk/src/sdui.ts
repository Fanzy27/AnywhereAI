/**
 * Strongly typed builder helpers for all 16 closed `sdui/v1` primitives (`@anywhereai/plugin-sdk/sdui`).
 */
import {
  SDUI_PRIMITIVES,
  SDUI_SCHEMA_VERSION,
  validateSduiNode,
  validateSduiViewSpec,
  type SduiAction,
  type SduiFormField,
  type SduiLocalizedText,
  type SduiNode,
  type SduiViewSpec,
} from '@anywhereai/protocol'

export { SDUI_PRIMITIVES, SDUI_SCHEMA_VERSION, validateSduiNode, validateSduiViewSpec }

export const sdui = {
  view(root: SduiNode, opts: { dataEndpoint?: string; refreshOnEvent?: string } = {}): SduiViewSpec {
    return {
      schemaVersion: SDUI_SCHEMA_VERSION,
      ...(opts.dataEndpoint ? { dataEndpoint: opts.dataEndpoint } : {}),
      ...(opts.refreshOnEvent ? { refreshOnEvent: opts.refreshOnEvent } : {}),
      root,
    }
  },
  // 4 Layout
  stack(direction: 'row' | 'col', children: SduiNode[], gap?: 'xs' | 'sm' | 'md' | 'lg'): Extract<SduiNode, { type: 'Stack' }> {
    return { type: 'Stack', direction, ...(gap ? { gap } : {}), children }
  },
  splitPane(left: SduiNode, right: SduiNode, ratio?: number): Extract<SduiNode, { type: 'SplitPane' }> {
    return { type: 'SplitPane', ...(ratio !== undefined ? { ratio } : {}), left, right }
  },
  tabs(tabs: Array<{ id: string; label: SduiLocalizedText; content: SduiNode }>): Extract<SduiNode, { type: 'Tabs' }> {
    return { type: 'Tabs', tabs }
  },
  grid(cols: 1 | 2 | 3, children: SduiNode[]): Extract<SduiNode, { type: 'Grid' }> {
    return { type: 'Grid', cols, children }
  },
  // 8 Display
  text(value: string, opts: { variant?: 'title' | 'body' | 'muted' | 'mono'; maxLines?: number } = {}): Extract<SduiNode, { type: 'Text' }> {
    return { type: 'Text', value, ...opts }
  },
  markdown(value: string, opts: { maxHeightPx?: number } = {}): Extract<SduiNode, { type: 'Markdown' }> {
    return { type: 'Markdown', value, ...opts }
  },
  badge(label: string, tone?: 'neutral' | 'info' | 'ok' | 'warn' | 'alert'): Extract<SduiNode, { type: 'Badge' }> {
    return { type: 'Badge', label, ...(tone ? { tone } : {}) }
  },
  keyValueList(items: Array<{ label: SduiLocalizedText; value: string; mono?: boolean }>): Extract<SduiNode, { type: 'KeyValueList' }> {
    return { type: 'KeyValueList', items }
  },
  dataList(
    itemsPath: string,
    itemTemplate: SduiNode,
    opts: { searchable?: boolean; groupBy?: string; itemAction?: SduiAction; emptyText?: SduiLocalizedText } = {},
  ): Extract<SduiNode, { type: 'DataList' }> {
    return { type: 'DataList', itemsPath, itemTemplate, ...opts }
  },
  codeDiffBlock(
    diffPath: string,
    opts: { language?: string; maxLines?: number; inlineAction?: SduiAction } = {},
  ): Extract<SduiNode, { type: 'CodeDiffBlock' }> {
    return { type: 'CodeDiffBlock', diffPath, ...opts }
  },
  statMetric(
    label: SduiLocalizedText,
    value: string,
    opts: { delta?: string; tone?: 'neutral' | 'ok' | 'warn' | 'alert' } = {},
  ): Extract<SduiNode, { type: 'StatMetric' }> {
    return { type: 'StatMetric', label, value, ...opts }
  },
  image(opts: { attachmentId?: string; blobPath?: string; alt?: string; maxHeightPx?: number }): Extract<SduiNode, { type: 'Image' }> {
    return { type: 'Image', ...opts }
  },
  // 4 Interactive
  form(
    fields: Record<string, SduiFormField>,
    submitLabel: SduiLocalizedText,
    submitAction: SduiAction,
  ): Extract<SduiNode, { type: 'Form' }> {
    return { type: 'Form', fields, submitLabel, submitAction }
  },
  actionButton(
    label: SduiLocalizedText,
    action: SduiAction,
    opts: { icon?: string; variant?: 'primary' | 'secondary' | 'ghost' | 'danger' } = {},
  ): Extract<SduiNode, { type: 'ActionButton' }> {
    return { type: 'ActionButton', label, action, ...opts }
  },
  selectFilter(
    paramKey: string,
    options: Array<{ value: string; label: SduiLocalizedText }>,
    defaultValue?: string,
  ): Extract<SduiNode, { type: 'SelectFilter' }> {
    return { type: 'SelectFilter', paramKey, options, ...(defaultValue !== undefined ? { defaultValue } : {}) }
  },
  emptyState(
    title: SduiLocalizedText,
    opts: { icon?: string; description?: SduiLocalizedText; primaryAction?: SduiAction } = {},
  ): Extract<SduiNode, { type: 'EmptyState' }> {
    return { type: 'EmptyState', title, ...opts }
  },
} as const
