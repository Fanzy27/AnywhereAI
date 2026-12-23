## AnywhereAI v0.1.10

Personal, self-hosted AI chief of staff for work and life — across macOS, Windows, Linux, Android, iOS, and 24/7 Linux servers.

---

### What's New in v0.1.10 / 更新内容

- **Session File Artifacts Interaction, Right-Click Context Menus & `+` New Tab Artifacts List**:
  - Left-clicking any file artifact across Assistant replies (Markdown links, `<file://...>`, inline-code file mentions), tool rows/details, turn diff rollups, inline & inbox acceptance cards, `Files`, `Changes`, and the workspace launcher opens the preview directly; right-clicking opens a unified context menu with **Copy absolute path** first, Open, Open in new tab, and OS-adaptive **Reveal in Finder / Show in File Explorer / Show in File Manager** (strictly fail-closed across remote devices, SSH relays, UNC/device-namespace paths, and sensitive paths).
  - Right-sidebar workspace tabs and the file preview header (`⋯`) now support context menus (Copy absolute/workspace path, Reveal in OS file manager, Open in new tab, Close, Close other tabs).
  - Opening a `+` New Tab in the right sidebar now displays a complete **Session Output Artifacts** list by default (aggregating delivered, created, modified, and cited files with type, source badge, diff stats, size, turn, and timestamp while filtering plain `Read` noise), keeping Recent Open Files below.
- **Crisp Default Session Titles Without Touching Manual Renames**:
  - Distills overly long default session titles end-to-end across `@anywhereai/protocol`, Core, DeviceNode, DSH projector, and Web: strips `[Anywhere Pre-Turn Context]` envelopes, system/IDE XML tags, Markdown syntax, and fenced code blocks; compacts long URLs and deep file paths; truncates cleanly by CJK-aware display width and English word boundaries; provides clean fallbacks for image-only/attachment-only prompts; prevents raw `firstUser` disk scrapes from blocking LLM title refinement; and preserves user manual renames (`titleSource = 'user'`) and historical titles verbatim.
- **Eliminated False "Capability Unsupported" Errors When Creating or Running Bots**:
  - Resolved six root causes across Desktop, DeviceNode, Core, and Web: fixed `codex-acp` / `claude-acp` and custom profile engine classification and canonical ACP `dialect` declarations; accurately labeled SSH relays, rebound-Chief pseudo-DSH, standby `awaitingModel` DSH, and `mcpServers: false` entries in the Bot creation picker; stripped `<deviceId>:` prefixes, tolerated omitted `mcpServers` on audited isolated engines, added on-demand `node.agent.recheck` for stale `needs_login`, and used `persistedCapabilities` on `GET /capabilities`; hardened Desktop `claude auth status --json` & local credential fast-paths without 60s timeout cache poisoning; added Codex cold-start MCP polling, Claude SDK 12s deadline & unenumerated `tools[]` probe population, and MCP prefix alias normalization; and surfaced specific bilingual remediation messages per `rejectedReasons`.
- **Accurate Device `lastSeenAt` & Online Device Card Display (#45)**:
  - Exposed durable `device_presence.last_seen_at` and offline `offline_since` from `GET /api/v1/devices`, prioritized `lastSeenAt` in `mapDevice`, hid contradictory "Last seen: N days ago" labels on online Console device cards, and relabeled online activity timestamps in Settings to "Last active" / "上次使用".
- **Restored Active Project Keeper Discovery After Desktop Cold Restart (#48)**:
  - Restored `role: 'AnywhereAI Bot'` (preserving human-readable duty in `brief`) strictly on outbound `runtime-state` and `ready` snapshots for exact-ID registry-confirmed active project keepers (`kind === 'project'`, `status === 'active'`, non-empty `projectId`), eliminating false `409 dsh_bot_binding_unavailable` errors when switching project keepers back from ACP/Antigravity to built-in DSH after a cold restart while keeping persisted DS-Bot files and #46 ownership checks intact.

---

### Downloads / 安装包下载

| Platform | File | Notes |
|---|---|---|
| **macOS (Apple Silicon / M1–M4)** | `AnywhereAI-mac-arm64.dmg` | Signed & Apple notarized; includes embedded local server |
| **macOS (Intel)** | `AnywhereAI-mac-x64.dmg` | Signed & Apple notarized; includes embedded local server |
| **Windows (x64)** | `AnywhereAI-win-x64.exe` | NSIS installer; includes embedded local server |
| **Linux Desktop (x64)** | `AnywhereAI-linux-x64.AppImage` / `.deb` | Includes embedded local server |
| **Android** | `AnywhereAI-android.apk` | Direct install; pairs via QR code or connection code |
| **iOS** | **TestFlight** (or Safari PWA) | Uploaded automatically to TestFlight; or open your server HTTPS URL in Safari → Add to Home Screen |
| **Linux 24/7 Server (x64 / arm64)** | `anywhereai-server-linux-{x64,arm64}.tar.gz` | Prebuilt self-contained bundle (Core + Web + 24/7 Chief + embedded PostgreSQL) |

---

### 1-Line 24/7 Linux Server Install & Upgrade / 一键部署或升级 7×24 服务端

```bash
# Public VPS without a domain (auto-issues trusted Let's Encrypt shortlived IP HTTPS for mobile & desktop):
curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh | sudo bash

# With your own domain:
curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh \
  | sudo bash -s -- --domain hub.example.com --email you@example.com

# Behind Nginx reverse proxy:
curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh \
  | sudo bash -s -- --behind-nginx

# Behind NAT / firewall blocking ports 80/443 (Tailscale HTTPS):
curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh \
  | sudo bash -s -- --tunnel tailscale
```

SHA-256 checksums for all artifacts are published in `SHA256SUMS.txt`.
