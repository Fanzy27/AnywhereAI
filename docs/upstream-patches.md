# Upstream patches log

Every change we make to a third-party project that we vendor, fork or patch lives here, one entry per patch, so that
upstream updates can be merged and our changes audited. Policy (dev-standards.md §2): ds-bot gets **at most four additive
patches** (the `anywhere-bridge` set in `backend/super-agent-tools.md` §9.2 B). Everything else we need goes through
configuration, MCP, or our own code — not through edits of upstream files.

The log is **empty**: no upstream project has been patched yet.

## Format

Copy this block to the end of the file for each patch (newest last). Never edit an entry after it is merged; add a
follow-up entry instead.

```
### P-<nnn> <short title>

| Field | Value |
|---|---|
| Upstream | project + repo URL |
| Upstream version / commit | exact version or commit the patch applies to |
| Licence | upstream licence (must be Apache-2.0 / MIT) |
| Our location | path of the patch file / fork branch / vendored directory |
| Kind | additive (new file/hook, no behaviour change) · behavioural (changes existing behaviour) |
| Why | the requirement (link to design doc section) and why config/MCP/own code could not do it |
| What changed | files and functions touched, in one paragraph |
| Risk to upstream merges | files likely to conflict; how the patch is isolated (e.g. lives under `anywhere/`) |
| Tests | how it is verified (command + result) |
| Upstreamable | yes/no; link to the PR or issue if proposed |
| Status | proposed · applied · merged-upstream · dropped |
| Date / author | YYYY-MM-DD, who |
```

## Patches

_(none yet)_

### Assessment 2026-11-19 (task G4): no ds-bot patch is needed for the Super Agent bridge

The four candidate patches of `backend/super-agent-tools.md` §9.2 B were checked against ds-bot 0.3.8 / DSH 0.2.2-rc.1
source; each is achievable from the external `anywhere-bridge` plugin (`platform/agents`), so **zero patches are applied
and `platform/agents/patches/` is empty**. Evidence with file:line is in `platform/agents/INTEGRATION.md` §2.

| Candidate | Why it is not needed |
|---|---|
| 1 tool allow-list/rename | hub tools arrive through MCP into each agent scope (`mcp__anywhere__*`), never through `rt.teamTools`; `message_bot`/`list_bots` stay as they are |
| 2 turn-start/turn-end hook | DSH `agent/pre-step` and `session/event` (`turn/start`, `assistant/message`, `turn/end`) are public hooks |
| 3 digest report hook | same events; `TurnCollector` in the plugin emits one digest per turn |
| 4 side-ask without UI | `POST /api/bot` already serves `side-new` / `side-ask` (`channel.js:732-748`, `side.js`) |

If a later need appears (for example a Chief-only tool filter), add the entry below in the format above and keep the
`.patch` file under `platform/agents/patches/`, produced against a temp copy of the pinned ds-bot.
