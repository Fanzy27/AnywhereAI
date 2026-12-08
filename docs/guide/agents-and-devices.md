# Multi-Agent & Multi-Device Federation

AnywhereAI turns all of your computers, remote Linux servers, and favorite AI coding/CLI agents into **one unified, calmly orchestrated team** — accessible from Desktop, Mobile, and Web.

---

## Supported Agents

AnywhereAI ships with **first-class native adapters** alongside a **declarative ACP (Agent Client Protocol) registry supporting 28+ CLI agents** — plus custom ACP definitions for any compatible tool.

### First-Class Native Adapters
| Agent / Runtime | Transport & Capabilities |
| --- | --- |
| **AnywhereAI Super Agent (Chief)** | Always-on server orchestrator (`@anywhereai/agents` + DSH runtime), mounted with Hub MCP tools, live team board, Vault overview, and structured delegation |
| **Claude Code** | `@anthropic-ai/claude-agent-sdk` + CLI stream-json adapter · live model/effort switching, native permission & plan mode restoration, JSONL session fork, strict `NEVER_AUTO_APPROVE_TOOLS` gating for user questions |
| **OpenAI Codex** | Shared refcounted `codex app-server` pool (idle reclaim + RSS cap) · native `permissionProfile/list`, `thread/fork`, 8 native RPC slash commands (`/model`, `/effort`, `/rename`, `/mcp`, `/status`, etc.) |
| **DeepSeek Harness (DSH)** | Native permission presets (`read-only` / `workspace-write` / `danger-full-access` + `plan`), subagent trees, and server bot hosting (Chief, Monitor Bot, Report Workers, Project Bots) |

### Built-In ACP CLI Agent Registry (28+)
Automatically discovered on connected desktop and SSH devices:

- **Major IDE & Lab CLIs**: Gemini CLI · Antigravity · Cursor Agent · GitHub Copilot · Grok · Devin CLI · Factory Droid · Augment Code · Kiro CLI · Junie · Cline · Goose
- **Open & Community Coding Agents**: OpenCode · OpenCode 2 · Hermes Agent · Oh My Pi (`omp`) · Kilo Code · Mistral Vibe
- **Chinese & Multilingual Coding CLIs**: Kimi CLI · Qwen Code · CodeBuddy · MiMo Code · Qoder CLI · MiniMax Code · GLM Agent · iFlow CLI
- **ACP Bridges**: Claude Code (ACP) · Codex (ACP) · **+ any custom ACP agent** configured in Settings

### Multi-Version CLI Profiles & Config-Only Adaptation (`agent-profiles.json`)

You can run multiple versions of the same agent CLI side-by-side or adapt to minor CLI flag, mode, auth-probe, or capability changes **without recompiling AnywhereAI** by placing an `agent-profiles.json` file at `~/.anywhereai/agent-profiles.json` (or setting `AA_AGENT_PROFILES=/path/to/agent-profiles.json`):

```json
{
  "version": 1,
  "profiles": [
    {
      "id": "antigravity",
      "versionRules": [
        {
          "whenVersion": ">=1.5.25",
          "capabilities": { "fork": "native" }
        },
        {
          "whenVersion": ">=1.6.0",
          "extraArgs": ["--experimental-flag"]
        }
      ]
    },
    {
      "id": "antigravity-canary",
      "name": "Antigravity Canary",
      "extends": "antigravity",
      "command": "/opt/agy-canary/agy",
      "env": { "AGY_APP_DATA_DIR": "antigravity-canary" },
      "loginCommand": "/opt/agy-canary/agy acp --login",
      "resumeCommand": "/opt/agy-canary/agy --conversation {{sessionId}}"
    }
  ]
}
```

- **`extends`**: inherits all built-in dialect hooks, model grouping, auth probing, and session cleanup (`antigravity`, `cursor`, `claude`, `codex`, or any built-in ACP id) so two CLI versions coexist cleanly with separate ids.
- **`versionRules[].whenVersion`**: supports semver ranges (`>=`, `<=`, `>`, `<`, `=`, `^`, `~`, `*`, space/comma AND, `||` OR) evaluated against the CLI's detected `--version` and ACP `initialize.agentInfo.version`.
- **Supported overrides**: `command`, `commands`, `args`, `extraArgs`, `fullModeArgs`, `env`, `authCheck` (`args`, `signedInPattern`, `signedOutPattern`, `transientErrorPattern`, `envKeys`, `timeoutMs`), `loginHint`, `loginCommand`, `resumeCommand`, `permissionModes`, `fullAccessMode`, `defaultModes`, `withheldCommands`, `compactCommand`, `clientCapabilities`, and `capabilities`.

---

## Multi-Device Session Model

```text
Device (MacBook Pro / Windows PC / Linux Server / SSH Host)
  └── Agent (Claude Code / Codex / Gemini CLI / …)
        └── Session (cwd, engineRef, state, workspace grant, taskId)
              └── Durable Timeline Events (seq, approvals, diffs, receipts)
```

### Key Guarantees
1. **Per-Session Multi-Writer Workspace Access Grants**: Multiple active sessions and agents can share the same `(device, working directory)` simultaneously, each holding its own independent V2 workspace access grant (with normalized `cwd` paths, Device Node as the authoritative arbiter, and Hub-side mirroring). Releasing, archiving, or expiring one session's grant is strictly isolated to that session without affecting sibling writers, and legacy V1 exclusive lease files migrate automatically without dropping existing permissions.
2. **Native Session Discovery & Interop**: Sessions you start directly in your laptop's terminal (e.g., Claude Code or Codex CLI) are automatically discovered and surfaced in AnywhereAI so you can monitor or continue them from your phone.
3. **Queue & Steer Without Breaking Turns**: Sending a message while an agent is mid-turn places it in the durable session queue (`QueueDock`), where you can edit, withdraw, or steer immediately without aborting in-progress work.
4. **Read-Only Side-Ask (`agent_ask`) & Billing Transparency**: Asking a side question never interrupts the running turn, never takes a workspace write grant, and never appends to the target session transcript. Support depends on whether the executor exposes a native read-only protocol channel:

| Executor | Live Side-Ask | Native Channel & Mode | Extra Cloud LLM Call / Billing |
| --- | --- | --- | --- |
| **Claude Code** | ✅ Yes (`snapshot`) | Native `side_question` control channel (`queryHandle.askSideQuestion` / stream-json `control_request`, same wire path as `/btw`; cold `--no-session-persistence --resume` fallback) | **Yes** — 1 extra read-only cloud LLM call (no tools, `skipCacheWrite`, reuses active prompt cache) |
| **OpenAI Codex** | ✅ Yes (`fork`, `snapshot`) | Ephemeral `codex app-server` `thread/fork` (`ephemeral: true`, read-only sandbox, `approvalPolicy: never`) / `thread/start` | **Yes** — 1 extra read-only cloud LLM call on an ephemeral thread |
| **DeepSeek Harness (DSH)** | ✅ Yes (`snapshot`) | Native in-memory session snapshot (`requestHeader` + `trimToolBoundary(deriveMessages)`) streamed via `ctx.get('llm').stream()` with zero tools and zero session writes | **Yes** — 1 extra read-only cloud LLM call (reuses prompt prefix cache) |
| **Antigravity (`agy`)** | ✅ Yes (`fork`, when CLI advertises ACP `session/fork`) | Native ACP `session/fork` read-only side-ask (verified on `agy >= 1.5.25`); older CLI builds without `session/fork` automatically degrade to Hub historical digest with explicit UI & response notice | **Yes** when `fork` is used (1 extra read-only cloud LLM call); **No** when degraded to digest |
| **Cursor (`cursor-agent`)** | ❌ Digest only (`digest`, unless CLI advertises ACP `session/fork`) | `/btw` is TUI-only (degrades to Hub historical digest unless the installed CLI advertises ACP `session/fork`) | **No** when degraded to digest |

Whenever side-ask degrades to `digest` (executor unsupported, device offline, native call failure, or timeout), the server returns `model_asked: false`, `degraded: true`, `degradation_reason`, and `degradation_notice`, and the chat transcript explicitly flags that no model was asked.
5. **Crash Recovery & Boot Reconciliation**: Every Device Node runs child agents under a POSIX process-group supervisor with an ownership journal and reconnect `bootId` reconciliation so restarts cleanly settle orphaned turns.

---

## Remote SSH Relays

Keep heavy experiments and coding agents running on remote Linux workstations, cloud VMs, or GPU clusters even when your laptop is asleep:

- Add any SSH host directly from **Settings → Devices** or the Chat workspace picker.
- Browse remote workspace files, view git diffs, attach local files (automatically staged to the remote host), and run interactive PTY terminals right inside AnywhereAI.

---

## Unified MCP Server Registry

Manage all Model Context Protocol (MCP) tools centrally from **Settings → MCP Servers**:

- Supports **`stdio`**, **SSE**, and **Streamable HTTP** transports.
- Credentials and OAuth tokens are encrypted at rest in Core's AES-256-GCM `SecretVault` with SSRF protection on remote endpoints.
- Bind specific MCP servers per Bot or Agent with real-time SSE `mcp_changed` synchronization across `Core`, `DeviceNode`, and `UnifiedMcpBridge`.

---

## Adaptive Slash Commands, Mode Picker & Inspector Workbench

- **Adaptive `/` Slash Commands**: Dynamically merges built-in platform skills (`/customize-docs`, `/restore-pack`) with each agent's live native commands, complete with parameter hints, alias matching, and `Tab` completion.
- **Unified Native Mode & Permission Picker**: Consolidates each agent's real permission presets and `Plan` mode into one crisp selector — never hardcoding fake tiers or duplicating plan buttons.
- **Orca-Inspired Right Inspector Workbench**: Toggle the right panel in any session to browse the lazy-loaded **Files** tree, review session **Changes** (git diffs), follow nested **Subagents** (with continuable sub-chats), open a live **Terminal** (`node-pty` + `xterm.js`), or inspect pages in the embedded **Browser** (Desktop).
