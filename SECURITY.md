# Security Policy

This document describes how to report security vulnerabilities in **AnywhereAI**, defines our trust model and security boundaries, and clarifies what is in scope.

---

## 1. Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues, pull requests, or community chats.**

Instead, report privately via **[GitHub Security Advisories](https://github.com/Fanzy27/AnywhereAI/security/advisories/new)**.

Please include:
- Affected component and exact file path / line range (e.g., `server/core/src/mcp/ssrf.ts:40-90`)
- Version or commit SHA, OS, and deployment mode (Local Desktop vs. Remote Server)
- Clear reproduction steps or minimal proof-of-concept
- Which security boundary in §2 is violated and the practical impact

### Response Targets
- **Initial acknowledgment:** within **72 hours**
- **Triage & severity assessment:** within **7 days**
- **Coordinated disclosure:** we aim to ship a fix before public disclosure and will credit reporters in release notes unless anonymity is requested.

AnywhereAI is an independent open-source project and does not currently operate a paid bug bounty program.

---

## 2. Trust Model & Security Boundaries

AnywhereAI is a **single-tenant personal AI platform**: one Personal Hub (`server/core`) coordinates the user's own devices (`node/`), clients (`web/`, `desktop/`, `mobile/`), and server bots (`agents/`).

### Enforced Security Boundaries (In Scope)

We treat the following boundaries as security-critical:

1. **Authentication, Tokens & Scope Isolation**
   - Unauthenticated access to Hub APIs, SSE streams, or WebSocket endpoints.
   - Bypass of `read` / `write` / `full` device token scopes, `AA_ADMIN_TOKEN` privilege separation, single-use pairing codes, or immediate token revocation (`markRevoked` / socket & SSE termination).
2. **Network / SSRF Protection**
   - SSRF bypasses in cloud connectors, MCP HTTP/OAuth clients, Web Push endpoints, or CalDAV/ICS sync (loopback, RFC 1918/6598 private ranges, link-local metadata IPs, DNS rebinding, redirect bypasses).
3. **Filesystem, Vault & SSH Relay Isolation**
   - Path traversal or symlink escape out of allowed roots in `server/core/src/docs/` (Vault, Obsidian zip import, attachment storage) or `node/src/remote/ssh-remote-fs.ts` (including `~/.ssh` access denial).
   - Bypass of Vault write gates protecting `system/`, `sealed/` (`agent_access='none'`), and resident `AGENTS.md` files.
   - Shell injection in SSH relay commands, installer scripts (`ops/install-server.sh`), or local subprocess spawns.
4. **Bot Sandboxing & Client Webview Security**
   - Built-in read-only Monitor Bot executing write/shell tools outside its triple-fence allowlist.
   - XSS or sandbox escape in HTML document preview (`web/public/html-sandbox.html`, static HTML must never receive `allow-scripts`), Markdown/SVG rendering, or Electron IPC/preload bridges (`desktop/src/preload.cjs`).
5. **Credential & Secret Handling**
   - Exposure of encrypted credentials, model API keys, or bearer tokens in DOM attributes, logs, URLs, or unauthenticated endpoints.

### Out of Scope for Private Security Advisories

The following are inherent to a single-tenant personal agent platform or non-security bugs (welcome as regular GitHub Issues or PRs, not private advisories):

- An already-authorized local coding CLI (e.g., Claude Code / Codex running in `full` permission mode on the user's own machine) performing actions that the user's own OS account is allowed to perform.
- Prompt-injection behavior that does not cross one of the technical enforcement boundaries above (for example, an LLM choosing poor wording without bypassing tool policies or sandboxes).
- Self-hosted server misconfigurations outside AnywhereAI defaults (e.g., exposing `AA_ADMIN_TOKEN`, running without HTTPS on public networks, or weak OS SSH credentials).
- Denial-of-service reports requiring an already-authenticated admin token.

---

## 3. Supported Versions

Security fixes are applied to the latest `main` branch and shipped in the next release tag (`v0.x.y`). Please verify reproductions against the latest release or `main`.
