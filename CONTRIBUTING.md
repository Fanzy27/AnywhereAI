# Contributing to AnywhereAI

Thanks for helping. Bug reports, ideas and pull requests are all welcome in [Issues](https://github.com/Fanzy27/AnywhereAI/issues).

## Repository layout

| Directory | Package | Responsibility |
| --- | --- | --- |
| `packages/protocol/` | `@anywhereai/protocol` | Shared Zod wire contracts, durable timeline events (`seq`), MCP, projects &amp; error codes |
| `packages/docs/` | `@anywhereai/docs` | Markdown parsers, 5-layer validator, starter packs, Obsidian importer &amp; ICS/RRULE |
| `server/core/` | `@anywhereai/core` | Personal Hub (Fastify + Postgres 16 / `pgvector`), `commit()`, SSE replay, MCP &amp; cloud sources |
| `agents/` | `@anywhereai/agents` | Server agent runtime &amp; `anywhere-bridge` plugin (Chief, Read-Only Monitor Bot, Project Bots) |
| `node/` | `@anywhereai/node` | Device Node: outbound WSS, Claude/Codex/28+ ACP adapters, SSH relay, write leases &amp; PTY |
| `web/` | `anywhereai-web` | Vite + React 19 + TypeScript multi-platform client &amp; PWA |
| `desktop/` | `anywhereai-desktop` | Electron 44 desktop shell (macOS / Windows / Linux) |
| `mobile/` | Capacitor shell | Native Android &amp; iOS companion app |
| `bridges/` | CLI bridges | Zero-dependency Node 24 source bridges |
| `ops/` | Operations | Self-hosting installer, systemd units, Nginx config &amp; release scripts |

`web/` and `desktop/` keep their own `package.json` and lockfile and are not npm workspaces. More detail is in [Architecture &amp; Security](docs/guide/architecture.md).

## Development & testing

Requires Node.js `>= 24.9`.

```bash
npm install
npm run build         # Build protocol, docs, core, and node workspaces
npm run typecheck     # Type-check all workspaces
npm test              # Run unit & integration suites

# Web client verification
cd web
npm run check:i18n    # Verify EN / ZH key parity
npm run check:guides  # Verify AGENTS.md living guides
npm run check:presets # Verify all 4 starter packs across EN / ZH
npm test
```

For desktop and mobile packaging, see [BUILD.md](BUILD.md) and [mobile/README.md](mobile/README.md).

## Pull requests

- Keep each pull request to one change, and describe how you verified it.
- UI text needs both English and Chinese strings; `npm run check:i18n` must pass.
- Third-party code you copy or adapt must be recorded in [NOTICE](NOTICE) with its license.
- Never commit real personal data, credentials, server addresses or private paths. Use the fictional demo data and placeholders such as `hub.example.com`.

By contributing, you agree that your contributions are licensed under the [Apache License 2.0](LICENSE).
