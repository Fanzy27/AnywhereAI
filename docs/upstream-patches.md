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
