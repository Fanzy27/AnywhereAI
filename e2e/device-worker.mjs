// Own E2E harness. See README.md for sources, isolation and controls.
import { DeviceNode } from "../node/src/node.ts";
import { buildDeviceTools } from "../node/src/tools.ts";
import { createClaudeAdapter } from "../node/src/adapters/claude.ts";
import { fileTokenStore } from "../node/src/link/token-store.ts";
import { resolveLocations } from "../node/src/locations/resolve.ts";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
let node, options, observed = [];
const send = (message) => process.send?.(message);
const attach = () => {
  node = new DeviceNode(options);
  const emit = node.link.emit.bind(node.link);
  node.link.emit = (draft) => {
    observed.push(draft);
    send({ event: "draft", draft });
    return emit(draft);
  };
  const open = node.link.open.bind(node.link);
  node.link.open = async () => {
    const ws = await open();
    ws.on("message", (bytes) => {
      let frame;
      try {
        frame = JSON.parse(bytes.toString());
      } catch {
        return;
      }
      if (frame.type === "request" || frame.type === "notification" || frame.id === "oversized") send({ event: "wire", frame });
    });
    return ws;
  };
};
process.on("message", async ({ id, command, payload }) => {
  try {
    let result;
    if (command === "init") {
      const { root, hubUrl } = payload;
      const locations = resolveLocations({ homeDir: process.env.HOME, userDataDir: join(root, "shell"), args: { home: join(root, "aa-home"), vault: join(root, "vault"), workspace: join(root, "workspace"), shellData: join(root, "shell") } });
      options = {
        hubUrl,
        homeDir: process.env.HOME,
        stateDir: join(root, "node-state"),
        locations,
        tools: buildDeviceTools({ locations, homeDir: process.env.HOME, env: {} }),
        store: fileTokenStore(join(root, "node-state", "token.json")),
        device: { name: "E2E Device", platform: "linux", os: { name: "test" }, app: { name: "e2e", version: "0.1.0" } },
        agents: [{ id: "claude-e2e", name: "Fake Claude", adapter: createClaudeAdapter({ command: process.execPath, args: [fileURLToPath(new URL("./fake-cli.mjs", import.meta.url))], env: { HOME: process.env.HOME, DSH_HOME: process.env.DSH_HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, CODEX_HOME: process.env.CODEX_HOME } }, { idleReclaimMs: 6e5 }) }],
        discovery: { claude: process.env.CLAUDE_CONFIG_DIR, codex: process.env.CODEX_HOME },
        discoveryIntervalMs: 0,
        backoff: { baseMs: 3e3, capMs: 3e3 },
        random: () => 0.9,
        log: (level, msg, fields) => send({ event: "log", line: JSON.stringify({ level, msg, fields }) })
      };
      attach();
      result = await node.link.pair(payload.code);
      await node.start();
    } else if (command === "status") {
      result = { state: node.link.state(), outbox: node.link.outbox.size(), entries: node.digest.forSession(payload.sessionId), lease: node.leases.get(payload.cwd), credentials: !!options.store.load(), meta: node.sessionMeta(payload.sessionId) };
    } else if (command === "stop") {
      await node.stop();
      result = true;
    } else if (command === "restart") {
      observed = [];
      attach();
      await node.start();
      result = true;
    } else if (command === "ledger-only") {
      result = node.digest.record(payload);
    } else if (command === "raw-frame") {
      node.link.ws.send(payload);
      result = true;
    } else if (command === "disconnect") {
      node.link.forceDisconnect();
      result = true;
    } else if (command === "shutdown") {
      await node?.stop();
      send({ id, result: true });
      process.disconnect();
      return;
    } else throw new Error("unknown harness command");
    send({ id, result });
  } catch (error) {
    send({ id, error: { message: error.message, code: error.code } });
  }
});
process.on("disconnect", () => {
  void node?.stop().finally(() => process.exit(0));
});
