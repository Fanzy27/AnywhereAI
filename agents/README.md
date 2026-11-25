# @anywhereai/agents

Runtime-side bridge for the Super Agent (Chief, running in a dsh + ds-bot process on the server). Contains the
`anywhere-bridge` DSH plugin. Design: `docs/backend/super-agent-tools.md` §9; verified integration facts:
`INTEGRATION.md`.

What the plugin does (all of it from outside ds-bot; no ds-bot patch):
- mounts the hub MCP server (`{hub}/api/v1/mcp`, `Authorization: Bearer <agent token>`) on the Chief's agent scope only;
  tools show up as `mcp__anywhere__<tool>`;
- before the first step of every Chief turn, appends the board from `GET /api/v1/chief/board` (cut to 2.5k characters)
  as a user message of kind `anywhere-digest`, only when its text changed; hub unreachable gives one one-line notice per
  outage and never blocks the turn (1.5 s timeout);
- subscribes to `GET /api/v1/chief/events` (SSE, backoff reconnect, `Last-Event-ID`) and delivers only explicitly routed dispatch completion receipts to the
  Chief with `agent.followup`;
- exposes an optional per-turn digest callback (`onTurnEnd`) built on `session/event`;
- reads ds-bot's `state.json` read-only to find the Chief's sessions; writes nothing.

Receipt wake-up requires `turn_done`, `receipt:true`, `replyTo:'chief'`, a request id, and a recipient in the host-supplied `ownSessionIds`. Ordinary activity remains queryable through the Core digest/board. The queue deduplicates receipts by Core ledger intent id, with request/recipient/worker identity as the legacy fallback, including recovery events with a new feed id.

Configuration (environment, never logged): `ANYWHERE_HUB_URL`, `ANYWHERE_AGENT_TOKEN`; optional `ANYWHERE_CHIEF_NAME`
(default `Chief`), `ANYWHERE_DSBOT_STATE` (default `<DSH_HOME>/bot/state.json`). Without the two required variables the
plugin stays inert.

Install into a profile: add `@anywhereai/agents` to the profile's `dsh.profile.bundles` after `ds-bot`
(its `cordis.patch.yml` inserts the plugin row).

Commands (Node >= 24.9; on this machine prepend `<repo>/data/spike/dsh-host/node24/node_modules/.bin` to PATH):

    npm test            # node:test, no dsh needed (fake host + fake hub)
    npm run typecheck
    npm run build
    node demo/run.mjs   # real dsh 0.2.2-rc.1 + ds-bot + mock model + fake hub, in a temp dir (needs network for npm install,
                        # or DEMO_DIR=<dir with host/node_modules> to reuse an install)
