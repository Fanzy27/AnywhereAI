# 04 — Cross-Platform UI: Closed 16-Primitive `sdui/1` & Sandboxed Webview

AnywhereAI runs on **Web, Desktop (Electron), and Mobile (Capacitor iOS/Android)**. Plugin UIs are strictly split into two safe rendering tiers so plugins work everywhere—including iOS App Store compliance—without executing arbitrary JavaScript on the host origin.

## 1. Tier A: Closed 16-Primitive `sdui/1` (`@anywhereai/plugin-sdk/sdui`)

Every declarative view (`inspectorTabs`, `navItems`, `homeWidgets`, `settingsSections`, `mobileFallback`) is validated at install time and render time against the **closed 16 orthogonal primitives**:

| Category | Primitives |
|---|---|
| **Layout (4)** | `Stack`, `SplitPane`, `Tabs`, `Grid` |
| **Display (8)** | `Text`, `Markdown`, `Badge`, `KeyValueList`, `DataList`, `CodeDiffBlock`, `StatMetric`, `Image` |
| **Interactive (4)** | `Form`, `ActionButton`, `SelectFilter`, `EmptyState` |

Supported `SduiAction` kinds:
- `api`: `{ kind: 'api', method: 'POST' | 'PATCH' | 'DELETE', path: 'items/$.id/toggle', bodyTemplate, confirm }` — `path` is strictly scoped under `/api/v1/plugins/:id/api/*` and validated against path traversal both before and after `$.*` interpolation.
- `navigate`: `{ kind: 'navigate', route: '#/p/<pluginId>/...' }` — rejects `javascript:`, `data:`, `//`, and control characters.
- `open_viewer`: Opens a registered `workspaceViewers` 1:1 split-screen companion at an optional `locator` (e.g. `{ page: 4 }`).
- `chat_insert_ref`: Inserts a grounded citation/reference chip into the active Chat composer.
- `chat_send_prompt`: Sends a structured prompt to the active session or target Bot template.

### Example Using the Typed `sdui` Builder

```ts
import { sdui } from '@anywhereai/plugin-sdk/sdui'

const panel = sdui.view(
  sdui.stack('col', [
    sdui.grid(2, [
      sdui.statMetric({ zh: '条目总数', en: 'Total Items' }, '$.total', { tone: 'ok' }),
      sdui.statMetric({ zh: '待处理', en: 'Pending' }, '$.pending', { tone: 'warn' }),
    ]),
    sdui.dataList(
      '$.items',
      sdui.stack('row', [
        sdui.text('$.title', { variant: 'body', maxLines: 1 }),
        sdui.badge('$.status', 'info'),
      ], 'sm'),
      { searchable: true, emptyText: { zh: '暂无条目', en: 'No items yet' } },
    ),
  ], 'md'),
  { dataEndpoint: 'summary' },
)
```

## 2. Draft Session Options (`ui.draftSessionOptions`)

Plugins like `community.git-worktree` can inject structured controls directly into the new-session Draft composer (conditioned on `when.workspaceContains` or `when.hasProject`). Submitted options arrive in `POST /api/v1/sessions` under `pluginOptions[pluginId]`, with undeclared keys automatically pruned and reserved `kernel` keys stripped.

## 3. Tier B: Sandboxed Webview & 1:1 Workspace Viewers (`ui.workspaceViewers`)

When your plugin needs rich interactive rendering (such as a PDF reader with bounding-box highlights or a multi-file Git diff viewer), declare `tier: 'sandboxed-webview'` with a recommended `mobileFallback` `sdui/1` tree (optional in schema, strongly recommended for iOS/Android parity):

```json
"workspaceViewers": [
  {
    "id": "paper-reader",
    "title": { "zh": "论文伴读", "en": "Paper Reader" },
    "icon": "book-open",
    "resourceSchemes": ["paper"],
    "defaultSplitRatio": 0.5,
    "keepMounted": true,
    "view": {
      "tier": "sandboxed-webview",
      "entry": "paper-reader.html",
      "hostNativeViewer": "pdf",
      "mobileFallback": { "schemaVersion": "sdui/1", "dataEndpoint": "papers/:id", "root": { "type": "Text", "value": "$.title" } }
    }
  }
]
```

### Security Isolation Across Platforms

- **Desktop (Electron)**: Served from an isolated per-plugin, per-Hub origin **`aa-plugin://<slug>.<hubHash>.plugin.local`** with `sandbox="allow-scripts allow-same-origin allow-forms"`, strict CSP, same-origin CSRF token header, and full HTTP 206 Byte-Range streaming support for large PDFs/blobs (`/api/v1/plugins/:id/blobs/:blobId`).
- **Web**: Static assets fetched via `/api/v1/plugins/:id/web/*` (delivered with `Content-Security-Policy: default-src 'none'; sandbox` + `Content-Disposition: attachment` so plugin HTML/SVG can never execute on the host Web origin) and rendered in an isolated sandboxed iframe; binary ranges stream over `MessageChannel` (`PDFDataRangeTransport`).
- **Mobile (iOS/Android)**: Automatically renders `mobileFallback` (`sdui/1`) or delegates to the host's native viewer (`hostNativeViewer: 'pdf' | 'markdown' | 'code'`).

## 4. Custom Link Schemes & Selection ↔ Reveal Bidirectional Bus

Register `ui.linkSchemes` (e.g. `paper://vaswani2017#p=4`) so clicking links in Chat messages calls `view.revealTarget({ resourceId, locator })` inside the 1:1 split-screen companion without reloading the page. Conversely, selecting text or a region inside the companion emits `selection.changed`, and inserting a citation chip into the Chat composer emits `chat.insertReference(...)`.

## 5. Replacing Core Inspector Tabs Safely (`replacesCoreTab`)

A plugin may declare `replacesCoreTab: 'changes'` on a chat Inspector tab (as `community.git-worktree` does). When the plugin is disabled, uninstalled, or blocked in a `sensitive` session, the microkernel automatically restores the core `Changes` tab with zero dead UI states.
