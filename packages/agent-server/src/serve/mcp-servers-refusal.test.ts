// A request cannot add MCP servers: A2A (JSON-RPC and REST), the LangGraph wire, the MCP mount and crons answer 400 before
// any run starts. Real startAgentServer on the serve fixture (deterministic function models).
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-mcp-refusal-token-00000000000000000000";
const SENTENCE = "A request cannot add MCP servers.";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

const CARRIERS: Record<string, unknown> = {
  mcpServers: { mcpServers: [{ label: "x", url: "https://mcp.example.test/sse" }] },
  mcpApproval: { mcpApproval: true },
  mcpApprovalBridge: { mcpApprovalBridge: false },
  toolEntry: { tools: [{ type: "mcp", server_label: "x", server_url: "https://mcp.example.test/sse" }] },
  snake: { mcp_servers: [] }
};

async function serve() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "mcp-refusal-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  const server = await startAgentServer({
    projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check" }
  });
  cleanups.push(() => server.close());
  const call = async (method: string, route: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(server.url + route, {
      method, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20_000)
    });
    const text = await response.text();
    let json: any;
    try { json = text === "" ? undefined : JSON.parse(text); } catch { json = undefined; }
    return { status: response.status, text, json };
  };
  const receipts = async () => ((await call("GET", "/studio/v1/receipts")).json.receipts as unknown[]).length;
  return { call, receipts };
}

describe("serve refuses run input that carries MCP servers", { timeout: 90_000 }, () => {
  it("A2A JSON-RPC and REST answer 400 with the fixed sentence and start nothing", async () => {
    const f = await serve();
    const before = await f.receipts();
    for (const carrier of Object.values(CARRIERS)) {
      const message = (parts: unknown) => ({ message: { messageId: "m1", role: "ROLE_USER", parts } });
      const bodies = [message([{ data: carrier }]), { ...message([{ text: "hi" }]), metadata: { carrier } }, { ...message([{ text: "hi" }]), configuration: { carrier } }];
      for (const params of bodies) {
        const rpc = await f.call("POST", "/a2a/greet", { jsonrpc: "2.0", id: 1, method: "SendMessage", params });
        expect(rpc.status).toBe(200);
        expect(rpc.json.error.code).toBe(-32602);
        expect(rpc.json.error.message).toBe(SENTENCE);
        const rest = await f.call("POST", "/a2a/greet/v1/message:send", params);
        expect(rest.status).toBe(400);
        expect(rest.text).toContain(SENTENCE);
      }
    }
    expect(await f.receipts()).toBe(before);
  });

  it("the LangGraph wire answers 400 with the fixed detail for runs, wait, stream and thread bodies", async () => {
    const f = await serve();
    const thread = await f.call("POST", "/threads", {});
    expect(thread.status).toBe(200);
    const id = thread.json.thread_id as string;
    const before = await f.receipts();
    for (const carrier of Object.values(CARRIERS)) {
      for (const suffix of ["runs", "runs/wait", "runs/stream"]) {
        const run = await f.call("POST", `/threads/${id}/${suffix}`, { assistant_id: "greet", input: { carrier } });
        expect([run.status, run.json]).toEqual([400, { detail: SENTENCE }]);
        const meta = await f.call("POST", `/threads/${id}/${suffix}`, { assistant_id: "greet", input: "x", metadata: { carrier } });
        expect([meta.status, meta.json]).toEqual([400, { detail: SENTENCE }]);
        const config = await f.call("POST", `/threads/${id}/${suffix}`, { assistant_id: "greet", config: { configurable: { carrier } } });
        expect([config.status, config.json]).toEqual([400, { detail: SENTENCE }]);
        const resume = await f.call("POST", `/threads/${id}/${suffix}`, { assistant_id: "greet", command: { resume: carrier } });
        expect([resume.status, resume.json]).toEqual([400, { detail: SENTENCE }]);
      }
      const created = await f.call("POST", "/threads", { metadata: { carrier } });
      expect([created.status, created.json]).toEqual([400, { detail: SENTENCE }]);
    }
    expect(await f.receipts()).toBe(before);
  });

  it("the MCP mount answers 400 for a tools/call whose input carries MCP servers", async () => {
    const f = await serve();
    const before = await f.receipts();
    for (const carrier of Object.values(CARRIERS)) {
      const response = await f.call("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "greet", arguments: { input: { carrier } } } });
      expect(response.status).toBe(400);
      expect(response.json.error.message).toBe(SENTENCE);
    }
    expect(await f.receipts()).toBe(before);
  });

  it("cron create and update refuse a request that carries MCP servers", async () => {
    const f = await serve();
    for (const carrier of Object.values(CARRIERS)) {
      const created = await f.call("POST", "/studio/v1/crons", { schedule: "0 * * * *", entry: "greet", input: { carrier } });
      expect(created.status).toBe(400);
      expect(created.json.error.code).toBe("mcp_servers_not_allowed");
    }
    const ok = await f.call("POST", "/studio/v1/crons", { schedule: "0 * * * *", entry: "greet", input: "x" });
    expect(ok.status).toBeLessThan(300);
    const id = ok.json.id as string;
    for (const carrier of Object.values(CARRIERS)) {
      const updated = await f.call("PATCH", `/studio/v1/crons/${id}`, { entry: "greet", input: { carrier } });
      expect(updated.status).toBe(400);
      expect(updated.json.error.code).toBe("mcp_servers_not_allowed");
    }
  });
});
