# @anywhereai/node

Device node: hub link, agent adapters (Claude Code / Codex / ACP / OAR / DSH), CLI-session discovery, write leases,
device-side ask / transcript / digest. See `docs/backend/architecture.md` §7-§9 and `AGENTS.md`.

## Tests

```bash
export PATH=<repo>/data/spike/dsh-host/node24/node_modules/.bin:$PATH   # Node 24
npm test                              # all node tests (fake CLIs, no network, no real ~/.claude / ~/.codex)
AA_DSH_SPIKE=<spike dir> npm test     # also runs the DSH host test
npx tsc -p tsconfig.json --noEmit
```

## Real-CLI verification status

| Engine | Verified against the real binary | How |
|---|---|---|
| Codex (`codex app-server`) | handshake, `thread/list`, `thread/start`, `thread/fork` (ephemeral) plumbing, `model/list`, request/decision schemas | `generate-ts` fixtures in `test/fixtures/codex-real/` + `scripts/codex-smoke.mjs` |
| Claude Code (`claude`) | **nothing** (no binary on the dev machine) | `test/claude-dialect.test.ts` pins our assumptions, marked `UNVERIFIED-AGAINST-REAL-CLI` |

## Codex smoke (no login, no model call)

```bash
CODEX_BIN=$(command -v codex) node scripts/codex-smoke.mjs
```

Runs in a fresh temp `HOME`/`CODEX_HOME` with an empty environment (nothing of yours is forwarded), calls only `initialize`,
`thread/list`, `model/list`, `thread/start` (ephemeral) and the error paths of `thread/fork`, then deletes the temp dir.
It never sends `turn/start`, so no credentials are needed and no model request is made. If `codex` is a wrapper script that
sets its own `CODEX_HOME`, point `CODEX_BIN` at the real binary instead.

## Claude conformance (when a real `claude` is installed)

`test/claude-dialect.test.ts` pins the stream-json dialect `src/adapters/claude.ts` depends on (launch flags, the
`user` stdin message, `control_request` / `can_use_tool` in, `control_response` out, `interrupt`, result handling). Every
expectation there is **UNVERIFIED-AGAINST-REAL-CLI**. To check the same assumptions against a real binary:

```bash
CLAUDE_BIN=$(command -v claude) node scripts/claude-smoke.mjs                       # --version/--help flag checks only; no model call
CLAUDE_BIN=$(command -v claude) CLAUDE_SMOKE_TURN=1 node scripts/claude-smoke.mjs   # + one tiny stream-json turn
```

Isolation: it refuses to run without `CLAUDE_BIN`; `HOME`, `XDG_*` and `CLAUDE_CONFIG_DIR` are a fresh temp dir (never
`~/.claude`); the parent environment is **not** forwarded (no API keys/tokens leak in); nothing is written outside the temp
dir, which is removed at the end. The optional turn needs credentials, which must be put INSIDE the temp HOME by you; without
them the result line reports the auth failure and the script says so. When the real CLI disagrees with the pack, fix both the
adapter and the pack, then drop the `UNVERIFIED` marker of the confirmed item. Also check `--fork-session` (the script lists
whether `--help` mentions it); until that is confirmed the adapter advertises `fork: 'none'`, `forkProbe: 'unverified'`.

## Device-side ask / fork / digest

* `node.session.ask` (`mode: fork | snapshot`) is served only when the adapter implements `askSide` (Codex today). Otherwise
  `E_FORK_UNSUPPORTED` with `details.hint = [..., 'digest']` so the hub falls back to its digest. A side question never
  gets tools, never touches the target's lease/queue/event stream, and runs on an ephemeral thread that is reclaimed.
* `node.session.transcript` is a bounded view of the device-captured (query, final reply) pairs.
* `node.session.digest_pull` reads the on-disk ledger `<stateDir>/digest.jsonl` (written on the device for every turn, also while
  the hub is away). `sinceSeq` is the node-local ledger cursor (the `throughSeq` of the previous pull).
* `node.hello` capabilities carry `forkProbe`: `schema_confirmed_turn_unverified` (Codex), `unverified` (Claude),
  `advertised_not_implemented` / `not_advertised` (ACP, probed from `initialize`), `unsupported` (OAR).
