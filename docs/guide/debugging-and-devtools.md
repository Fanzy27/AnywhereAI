# Debugging, DevTools & AI-Agent Diagnostics Guide

> **English** · [简体中文](debugging-and-devtools.zh-CN.md)

When you run into a bug in **AnywhereAI** (Desktop, Web, Mobile, or a self-hosted Linux server), AnywhereAI provides built-in **Developer Tools**, **sanitized local diagnostic logs**, **source maps**, and a **one-click diagnostic report** formatted so you — or your AI coding agent (Claude Code, Codex, Cursor, Antigravity, etc.) — can pinpoint the root cause quickly without leaking secrets.

---

## 1. Quickest Way: Copy Diagnostics for Your AI Agent

1. Open **Settings → About** (`#/settings/about`), or click **Help → Diagnostics & DevTools** in the Desktop menu bar.
2. Under **Developer Tools & Diagnostics**, click **Copy Diagnostics for Agent**.
3. Paste the copied Markdown report directly into your AI coding agent (or a GitHub Issue) along with what you clicked and what went wrong.

The report automatically includes:
- App version, active web hot-update bundle version, OS/arch, Electron/Node versions, runtime mode (`local` vs `remote`), sanitized Hub host, device ID, and current route;
- Exact paths to your local log files (`main.log`, `core.log`, `node.log`) so a local coding agent can read them directly;
- Recent client-side runtime errors (`window.onerror`, `unhandledrejection`, React error boundaries) and failed `/api/` requests (method, path, HTTP status, protocol error code);
- Recent sanitized tail lines from `main.log`, `core.log`, and `node.log` (Desktop).

### Suggested prompt for your AI agent

```text
I hit a bug in AnywhereAI: <describe what happened and how to reproduce>.
Below is the sanitized diagnostic report from Settings → About.
Please inspect the error details and read the local log files listed under "Local Log Files"
(and if relevant, cross-reference the AnywhereAI source code) to identify the root cause.

<paste diagnostic report here>
```

---

## 2. Opening Built-In Developer Tools (Desktop)

Production builds of the AnywhereAI Desktop app expose Chromium DevTools so you can inspect the **Console**, **Network**, and **Application** panels (with TypeScript source maps enabled for readable stack traces):

- **Keyboard shortcut**:
  - **macOS**: `Cmd + Option + I`
  - **Windows / Linux**: `Ctrl + Shift + I`
- **Menu bar**: **View → Toggle Developer Tools**
- **In-app**: **Settings → About → Developer Tools & Diagnostics → Toggle Developer Tools**

What to check first in DevTools:
- **Console**: uncaught JavaScript exceptions, React errors, SSE stream state warnings;
- **Network**: filter by `/api/` or `EventStream` to inspect failed HTTP status codes, `{ "error": { "code": "...", "message": "..." } }` payloads, and SSE reconnects.

---

## 3. Local Log Files (Desktop: Main, Core & Device Node)

Frontend DevTools alone only shows what happened in the browser window. When a bug originates in the Electron main process, embedded local Core server, Device Node, or an agent adapter (Claude Code / Codex / ACP / DSH), inspect the rotating sanitized JSONL logs on disk.

### How to open the logs folder
- **Menu bar**: **Help → Open Logs Folder**
- **In-app**: **Settings → About → Developer Tools & Diagnostics → Open Logs Folder**

### Default log directory paths

| Platform | Default Logs Directory |
| --- | --- |
| **macOS** | `~/Library/Application Support/AnywhereAI/logs/` |
| **Windows** | `%APPDATA%\AnywhereAI\logs\` |
| **Linux** | `~/.config/AnywhereAI/logs/` |

*(If you run with a custom `AA_SHELL_DATA` environment variable, logs live under `$AA_SHELL_DATA/logs/`.)*

### Log files explained

| File | Covers |
| --- | --- |
| `main.log` | Electron main-process errors, renderer console warnings/errors, renderer crashes (`render-process-gone`), failed loads, local Core crash/restart events, and critical frontend errors forwarded from the UI. |
| `core.log` | Local-mode `@anywhereai/core` backend logs (HTTP/API errors, DB/migration issues, Vault commit errors, SSE hub errors). |
| `node.log` | Local `@anywhereai/node` Device Node, DSH host, Hub WebSocket reconnects, outbox delivery failures, and Work Agent adapter errors (Claude Code, Codex, ACP, etc.). |

Each file automatically rotates at **5 MB** (keeping 1 backup `*.log.1`, capped at ~10 MB per channel). You can wipe them anytime via **Settings → About → Clear Logs**.

### Verbose Diagnostic Logging
By default, Desktop records **`warn` and `error`** events to keep disk usage minimal. If a bug does not produce an explicit error (for example, a stuck connection, skipped sync, or unexpected state transition):

1. Open **Settings → About → Developer Tools & Diagnostics**.
2. Turn on **Verbose diagnostic logging** (takes effect immediately, including the running local Core process — no restart needed).
3. Reproduce the issue, then copy the diagnostics report or let your agent inspect `main.log`, `core.log`, and `node.log`.
4. Turn Verbose off again once done.

You can also force verbose or debug logging from the command line when launching Desktop:
```bash
AA_DIAGNOSTICS_VERBOSE=1 /Applications/AnywhereAI.app/Contents/MacOS/AnywhereAI
# Or include debug-level entries:
AA_DIAGNOSTICS_DEBUG=1 /Applications/AnywhereAI.app/Contents/MacOS/AnywhereAI
```

---

## 4. Remote Linux Server Logs (Self-Hosted Mode)

If your Desktop or Mobile client is connected to a **remote 24/7 Linux server**, `core.log` on your laptop stays empty because Core and Chief run on the server. Inspect server logs over SSH:

- **systemd hosts**:
  ```bash
  journalctl -u anywhereai-core -n 100 --no-pager
  journalctl -u anywhereai-chief -n 100 --no-pager
  ```
- **Container / supervisor hosts**:
  ```bash
  /opt/anywhereai/bin/anywhereai-ctl status
  tail -n 100 /var/log/anywhereai/core.log /var/log/anywhereai/chief.log
  ```

---

## 5. Advanced: Let an External AI Agent Attach via Chrome DevTools Protocol (CDP)

If you want an external coding agent (using **Chrome DevTools MCP**, Playwright, or a CDP client) to inspect the live AnywhereAI Desktop UI directly — reading live console logs, failed network requests, and DOM state — launch AnywhereAI Desktop temporarily with Electron's built-in remote debugging flag bound to loopback:

- **macOS**:
  ```bash
  # Quit AnywhereAI first (Cmd+Q), then launch with CDP on 127.0.0.1:9222:
  /Applications/AnywhereAI.app/Contents/MacOS/AnywhereAI --remote-debugging-port=9222 --remote-debugging-address=127.0.0.1
  ```
- **Windows (PowerShell)**:
  ```powershell
  # Quit AnywhereAI from the system tray first, then:
  & "$env:LOCALAPPDATA\Programs\AnywhereAI\AnywhereAI.exe" --remote-debugging-port=9222 --remote-debugging-address=127.0.0.1
  ```
- **Linux**:
  ```bash
  ./AnywhereAI.AppImage --remote-debugging-port=9222 --remote-debugging-address=127.0.0.1
  ```

When active, **Settings → About → Developer Tools & Diagnostics** displays a **`CDP :9222`** badge confirming the active loopback endpoint (`http://127.0.0.1:9222/json/list`).

> **Security Warning**: Never leave `--remote-debugging-port` enabled in normal daily use, and never bind it to `0.0.0.0`. Any local process that can reach the CDP port can execute JavaScript inside the Desktop renderer and invoke preload IPC bridges. Only use it temporarily during active debugging, then quit and relaunch AnywhereAI normally.

---

## 6. Web & Mobile Debugging

- **Web browser**: Use your browser's built-in DevTools (`F12` / `Cmd+Option+I`), and use **Settings → About → Copy Diagnostics for Agent** to capture recent frontend and API errors.
- **Android**:
  - Use **Settings → About → Copy Diagnostics for Agent** in any build to copy captured frontend/API errors.
  - Debug builds automatically enable `WebView.setWebContentsDebuggingEnabled(true)`, so you can connect over USB/ADB and open `chrome://inspect` in desktop Chrome.
- **iOS**:
  - Use **Settings → About → Copy Diagnostics for Agent** in-app; for Xcode/debug builds, attach via macOS Safari **Develop → `<Your iPhone>`**.

---

## 7. Privacy & Redaction

AnywhereAI's diagnostic logger and report builder automatically redact:
- Bearer / Basic authorization headers, cookies, and API keys (`aa-admin-*`, `aa-dev-*`, `aa-tok-*`, `aai-*`, `sk-*`, `ghp_*`, `AIza*`, etc.);
- Private key PEM blocks and sensitive URL query parameters (`token`, `ticket`, `code`, `key`, `secret`, `password`, `api_key`);
- Raw chat message bodies and request payloads.

Before posting logs in a **public** GitHub Issue, still give the pasted snippet a quick glance to make sure it does not contain private file paths, hostnames, or project names you prefer not to share publicly.
