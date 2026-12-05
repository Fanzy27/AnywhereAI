# Contributing to AnywhereAI

[简体中文](CONTRIBUTING.zh-CN.md)

Thank you for your interest in contributing to **AnywhereAI**! This guide covers our contribution priorities, repository layout, local development workflow, pull request rules, and how reviews and merges work.

---

## 1. Contribution Priorities

We review and merge contributions roughly in this priority order:

1. **Bug fixes & data safety** — crashes, sync/merge corruption, session loss, incorrect state transitions. Always top priority.
2. **Cross-platform reliability** — macOS, Windows, Linux, iOS, and Android quirks (file paths, PTY/SSH transport, desktop packaging, mobile layout).
3. **Security hardening** — SSRF, symlink/path traversal, secret leakage, vault write-gate enforcement, auth/token revocation. See [SECURITY.md](SECURITY.md) before opening public issues for vulnerabilities.
4. **Performance & resilience** — reconnect continuity, low idle CPU/memory, large vault/session scaling, graceful offline degradation.
5. **Integrations, skills & starter packs** — new source bridges, ACP agent dialects, MCP presets, starter templates, and UX polish.
6. **Documentation & i18n** — clearer guides, troubleshooting tips, and English/Chinese parity.

### Bridge / Skill vs. In-Tree Core Integration

Before building a new integration, pick the lightest layer that fits:

- **Prefer a Skill or External Bridge (`skills/`, `bridges/`, or standalone repo)** when integrating a niche chat app, note tool, or webhook feed that can push normalized events to `/api/v1/ingest/push` (see [Custom Sources Guide](docs/guide/custom-sources.md)).
- **Propose an In-Tree Connector / Adapter** only when it benefits a wide user base and requires tightly integrated streaming, OAuth/credential vaulting, or bidirectional sync. Open an issue first to align on design.

---

## 2. Before You Start: Search First

To avoid duplicate effort and keep the PR queue focused:

1. **Search open and closed Issues & PRs** before starting work:
   - [Issues](https://github.com/Fanzy27/AnywhereAI/issues) · [Pull Requests](https://github.com/Fanzy27/AnywhereAI/pulls)
2. **For large features, architecture changes, or database migrations (`server/core/migrations/`)**, open an Issue or [Discussion](https://github.com/Fanzy27/AnywhereAI/discussions) first to agree on scope before writing code.
3. **If an existing issue is unclaimed**, leave a short comment stating you plan to work on it so contributors don't duplicate work.

---

## 3. Repository Layout

| Directory | Package | Responsibility |
| --- | --- | --- |
| `packages/protocol/` | `@anywhereai/protocol` | Shared Zod wire contracts, durable timeline events (`seq`), MCP, projects & error codes |
| `packages/docs/` | `@anywhereai/docs` | Markdown parsers, 5-layer validator, starter packs, Obsidian importer & ICS/RRULE |
| `server/core/` | `@anywhereai/core` | Personal Hub (Fastify + Postgres 16 / `pgvector`), `commit()`, SSE replay, MCP & cloud sources |
| `agents/` | `@anywhereai/agents` | Server agent runtime & `anywhere-bridge` plugin (Chief, Read-Only Monitor Bot, Project Bots) |
| `node/` | `@anywhereai/node` | Device Node: outbound WSS, Claude/Codex/ACP adapters, SSH relay, write leases & PTY |
| `web/` | `anywhereai-web` | Vite + React 19 + TypeScript multi-platform client & PWA |
| `desktop/` | `anywhereai-desktop` | Electron 44 desktop shell (macOS / Windows / Linux) |
| `mobile/` | Capacitor shell | Native Android & iOS companion app |
| `bridges/` | CLI bridges | Zero-dependency Node 24 source bridges |
| `skills/` | Shared skills | Agent-readable `SKILL.md` guides |
| `ops/` | Operations | Self-hosting installer (`install-server.sh`), systemd units, Nginx config & release scripts |

`web/`, `desktop/`, `mobile/`, and `agents/` maintain their own `package.json` and are not part of the root npm workspaces. See [Architecture & Security](docs/guide/architecture.md) and [Dev & Testing Workflow](docs/DEV_TESTING_WORKFLOW.md) for deep dives.

---

## 4. Development & Verification

Requires **Node.js `>= 24.9`**.

```bash
# 1. Install & build core workspaces (protocol, docs, core, node)
npm install
npm run build
npm run typecheck

# 2. Run workspace tests
npm --prefix packages/protocol test
npm --prefix packages/docs test
npm --prefix server/core test
npm --prefix node test

# 3. Server agents runtime
(cd agents && npm install && npm run build && npm test)

# 4. Web client checks (i18n symmetry, starter packs, living guides, unit tests, build)
(cd web && npm install && npm run check:i18n && npm run check:guides && npm run check:presets && npm test && npm run build)

# 5. Desktop shell unit tests
(cd desktop && npm install && npm test)

# 6. Bridges & server installer syntax (when touched)
node --test bridges/test/*.test.mjs
bash -n ops/install-server.sh
```

For desktop and mobile packaging instructions, see [BUILD.md](BUILD.md) and [mobile/README.md](mobile/README.md).

---

## 5. Pull Request Process

### Branch Naming

Use short, descriptive branch names from `main`:

```text
fix/<short-description>       # Bug fixes
feat/<short-description>      # New features
docs/<short-description>      # Documentation & guides
test/<short-description>      # Test coverage improvements
refactor/<short-description>  # Code restructuring (no behavior change)
perf/<short-description>      # Performance improvements
chore/<short-description>     # Build, CI, tooling, dependencies
```

### Commit Messages

Follow [Conventional Commits](https://www.conventionalcommits.org/):

```text
<type>(<scope>): <concise summary>
```

Common scopes: `core`, `node`, `protocol`, `docs`, `agents`, `web`, `desktop`, `mobile`, `sources`, `bridges`, `skills`, `ops`, `release`.

Examples:
- `fix(node): avoid leaking ssh control sockets when relay stops`
- `feat(web): add keyboard shortcut to toggle inspector pane`
- `docs(guide): clarify CalDAV sync conflict resolution`

### PR Standards

- **One logical change per PR.** Keep diffs focused; avoid mixing unrelated refactors with bug fixes.
- **Tests required for bug fixes** (add a regression test that fails before your fix and passes after) and strongly expected for new features.
- **Bilingual UI parity:** Any new or changed UI string in `web/src/i18n/` must be added to both `en/` and `zh/`, and `npm --prefix web run check:i18n` must pass.
- **External contributors do NOT need to edit `AGENTS.md` §4 changelog** — maintainers update internal handoff notes as needed to prevent merge conflicts across concurrent PRs.
- **Third-party code & assets:** Any copied or adapted third-party code, schemas, or icons **must** be recorded in [NOTICE](NOTICE) with compatible license text in `LICENSES/`.
- **Zero personal data or secrets:** Never commit real IP addresses, hostnames, `/Users/<yourname>` paths, personal emails, tokens, private keys, or screenshots containing real personal data. Use RFC 5737 test IPs (`198.51.100.x`, `203.0.113.x`), `hub.example.com`, and synthetic placeholders (`/Users/alice`, `my-mac`).

### AI-Assisted Contributions

AI coding tools (Claude Code, Codex, Cursor, Antigravity, etc.) are welcome — AnywhereAI is built with them too — under strict accountability:

- **Disclose AI assistance** in the PR template.
- **You own every line you submit.** Do not open unreviewed "drive-by" AI PRs. You must personally read the diff, verify edge cases, run the relevant tests locally, and be able to explain every design choice during review.
- PRs that introduce speculative rewrites, unused abstractions, hallucinated APIs, or unverified test changes will be closed.

---

## 6. Governance, Reviews & Merging

### Maintainers & Code Ownership

- **Project Lead & BDFL:** [@Fanzy27](https://github.com/Fanzy27) — holds final decision authority on project direction, architecture, security boundaries, releases, and maintainer appointments.
- **Code Owners:** [.github/CODEOWNERS](.github/CODEOWNERS) automatically requests maintainer review on all changes, with mandatory review on security-sensitive paths (`.github/`, `ops/`, `server/core/src/auth/`, `server/core/src/mcp/ssrf.ts`, `node/src/remote/`, `agents/runtime/`, dependency manifests, and licensing files).
- **Growing the team:** Consistent contributors with high-quality PRs and thoughtful issue/PR reviews may be invited as area reviewers or maintainers.

### Review & Merge Workflow

1. **Automated CI runs first** (`.github/workflows/ci.yml`): build, typecheck, i18n/presets/guides verification, unit tests, and a basic secret/privacy diff scan. Fix any red checks before requesting re-review.
2. **Triage & Review:** Maintainers aim to triage new issues and start reviewing focused PRs within **3–5 business days** (security fixes and critical regressions are prioritized faster).
3. **Approval & Merge Strategy:**
   - Every PR requires **at least 1 approving review** from a maintainer / Code Owner and **passing CI**.
   - PRs are merged via **Squash and Merge** to keep `main` history clean and atomic (with a Conventional Commit title).
   - Stale PRs awaiting author updates for >30 days may be closed politely and can always be reopened when ready.

---

## 7. Security & Supply Chain Hygiene

Because AnywhereAI connects your server, personal vault, and local coding agents:

- **Never open a public Issue or PR for an undisclosed vulnerability.** Report privately via [GitHub Security Advisories](https://github.com/Fanzy27/AnywhereAI/security/advisories/new) (see [SECURITY.md](SECURITY.md)).
- Validate paths with canonical `realpath` checks before allowing file reads/writes; never interpolate untrusted input into shell commands; avoid logging tokens or credentials.
- Avoid adding unnecessary dependencies. Any PR modifying `package.json`, `package-lock.json`, `.github/workflows/`, or `ops/install-server.sh` receives heightened maintainer review.

---

## 8. Community & License

- **Discussions & Proposals:** [GitHub Discussions](https://github.com/Fanzy27/AnywhereAI/discussions)
- **Discord (EN):** [Join Discord](https://discord.gg/K8H5nMB7Vq)
- **Feishu Group (ZH / 飞书群):** [Join Feishu Group](https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=021tb9cf-567f-49c0-894f-10ft1lheeuq2)
- **Code of Conduct:** All participants must follow our [Code of Conduct](CODE_OF_CONDUCT.md).

By submitting a contribution to AnywhereAI, you agree that your contribution is licensed under the **[Apache License 2.0](LICENSE)** (per Section 5 of the Apache License 2.0).
