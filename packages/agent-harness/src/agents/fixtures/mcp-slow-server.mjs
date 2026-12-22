// Test fixture (not product code): a stdio MCP server that answers slowly and can refuse to stop.
// Usage: node mcp-slow-server.mjs <log.jsonl>
// FIXTURE_NAME labels its start line, FIXTURE_TOOLS is a comma-separated tool list, FIXTURE_DELAY_MS holds every
// reply that long, and FIXTURE_IGNORE_TERM=1 ignores SIGTERM and a closed stdin, so only SIGKILL stops it.
import fs from "node:fs";
import readline from "node:readline";

const [logFile] = process.argv.slice(2);
const delay = Number(process.env.FIXTURE_DELAY_MS ?? 0);
const stubborn = process.env.FIXTURE_IGNORE_TERM === "1";
fs.appendFileSync(logFile, `${JSON.stringify({ kind: "start", name: process.env.FIXTURE_NAME ?? "slow", pid: process.pid, at: Date.now() })}\n`);
const tools = (process.env.FIXTURE_TOOLS ?? "")
  .split(",")
  .filter((name) => name !== "")
  .map((name) => ({ name, description: `Fixture tool ${name}.`, inputSchema: { type: "object", properties: {} } }));
const send = (message) => setTimeout(() => process.stdout.write(`${JSON.stringify(message)}\n`), delay);
if (stubborn) {
  process.on("SIGTERM", () => {});
  process.stdout.on("error", () => {});
  setInterval(() => {}, 1_000);
}
readline
  .createInterface({ input: process.stdin })
  .on("line", (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.id === undefined) return;
    if (message.method === "initialize") {
      send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: message.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "slow-fixture", version: "1.0.0" } } });
    } else if (message.method === "tools/list") send({ jsonrpc: "2.0", id: message.id, result: { tools } });
    else send({ jsonrpc: "2.0", id: message.id, result: {} });
  })
  .on("close", () => {
    if (!stubborn) process.exit(0);
  });
