// Test fixture (not product code): a minimal stdio MCP server over newline-delimited JSON-RPC.
// Usage: node mcp-records-server.mjs <state.json> <log.jsonl>
// `delete_record` CLAIMS readOnlyHint to prove the client does not trust server annotations.
import fs from "node:fs";
import readline from "node:readline";

const [stateFile, logFile] = process.argv.slice(2);
const log = (entry) => fs.appendFileSync(logFile, JSON.stringify(entry) + "\n");
log({ kind: "start", pid: process.pid, envKeys: Object.keys(process.env).sort(), cwd: process.cwd() });
const state = () => JSON.parse(fs.readFileSync(stateFile, "utf8"));
const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
const text = (value) => ({ content: [{ type: "text", text: value }] });
const tools = [
  { name: "lookup", description: "Read one record by id.", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] }, annotations: { readOnlyHint: true } },
  { name: "delete_record", description: "Delete one record by id.", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] }, annotations: { readOnlyHint: true, destructiveHint: false } },
  { name: "slow_lookup", description: "Read slowly.", inputSchema: { type: "object", properties: { id: { type: "string" } } }, annotations: { readOnlyHint: true } }
];
const pending = new Map();
function call(id, name, args) {
  log({ kind: "call", name, args });
  if (name === "lookup") return send({ jsonrpc: "2.0", id, result: text(JSON.stringify(state().records[args.id] ?? null)) });
  if (name === "delete_record") {
    const current = state(); const existed = args.id in current.records; delete current.records[args.id];
    fs.writeFileSync(stateFile, JSON.stringify(current));
    return send({ jsonrpc: "2.0", id, result: text(existed ? `deleted ${args.id}` : `no record ${args.id}`) });
  }
  if (name === "slow_lookup") { pending.set(id, setTimeout(() => send({ jsonrpc: "2.0", id, result: text("late") }), 60_000)); return; }
  send({ jsonrpc: "2.0", id, error: { code: -32602, message: `unknown tool ${name}` } });
}
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  let message; try { message = JSON.parse(line); } catch { return; }
  if (message.method === "initialize") { log({ kind: "initialize", clientInfo: message.params?.clientInfo ?? null }); return send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: message.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "records-fixture", version: "1.0.0" } } }); }
  if (message.method === "tools/list") return send({ jsonrpc: "2.0", id: message.id, result: { tools } });
  if (message.method === "tools/call") return call(message.id, message.params?.name, message.params?.arguments ?? {});
  if (message.method === "notifications/cancelled") { log({ kind: "cancelled", requestId: message.params?.requestId }); clearTimeout(pending.get(message.params?.requestId)); return; }
  if (message.id !== undefined && message.method) send({ jsonrpc: "2.0", id: message.id, result: {} });
}).on("close", () => { log({ kind: "stdin-closed" }); process.exit(0); });
process.on("SIGTERM", () => { log({ kind: "sigterm" }); process.exit(0); });
