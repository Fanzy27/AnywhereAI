// Own E2E harness. See README.md for sources, isolation and controls.
const write = process.stdout.write.bind(process.stdout);
let slowTurn = false;
process.stdout.write = (chunk, ...args) => {
  let line;
  try {
    line = JSON.parse(String(chunk));
  } catch {
    return write(chunk, ...args);
  }
  if (line.type === 'assistant' && line.message?.content?.some(b => b.type === 'text' && b.text?.startsWith('echo:SLOW'))) slowTurn = true;
  // Keep a real in-flight CLI turn long enough for a WAN round trip and socket drop.
  if (line.type === 'result' && slowTurn) { slowTurn = false; setTimeout(() => write(chunk, ...args), 1200); return true; }
  const result = write(chunk, ...args);
  if (line.type === "user" && line.message?.content?.some((b) => b.type === "tool_result")) {
    write(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "final:approved" }] } }) + "\n");
  }
  return result;
};
await import("../node/test/fake/fake-claude.mjs");
