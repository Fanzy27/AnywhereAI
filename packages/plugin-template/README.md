# AnywhereAI Official Plugin Template (`anywhereai-plugin-template`)

A complete, runnable reference plugin targeting **`@anywhereai/plugin-sdk@^1.0.0`** and **`pluginApiVersion: "1.0"`**.

Includes:
- Strongly typed `definePlugin(...)` entrypoint (`src/index.ts`) & canonical `manifest.json`
- Read & Act MCP tools (`list_bookmarks`, `add_bookmark`) passing Spike S1 ≤64-char wire naming
- Closed 16-primitive `sdui/1` Chat Inspector tab (`bookmarks`) + Starter Prompt
- Symmetric `migration` (`export` / `import` / `fullResync`) handlers
- In-memory unit tests powered by `@anywhereai/plugin-test-kit` (`test/template.test.ts`)

## Quick Commands

```bash
npm test
npx @anywhereai/plugin-cli validate .
npx @anywhereai/plugin-cli pack . --out dist/starter-1.0.0.aaplug
```
