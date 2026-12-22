/**
 * `omega run` with a gated MCP server (`omega mcp add` without `--trusted`): the run has no approval prompt, so it
 * refuses each call to a tool the gate holds. The first refused call per server prints one stderr line with a stable
 * code, a cause naming the server and a next step naming `--trusted` and the `omega mcp add … --trusted` command;
 * `--events` puts the code on that call's `tool.finished` line as `reason`.
 *
 * A local stdio MCP server offers `lookup` (marked read-only) and `cancel` (marked destructive). A local fake
 * OpenAI-compatible server on 127.0.0.1 (`--backend localfake`) asks for the calls it is given, then answers. No model
 * or provider network call.
 */
import { createServer, type IncomingMessage } from "node:http";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { installNetworkGuard } from "@omega/core/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mcpCommand } from "./mcp-command.js";

const FIXTURE_SERVER = `
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (!message.id) return;
  const respond = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");
  if (message.method === "initialize") {
    respond({ protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "orders", version: "1" } });
  } else if (message.method === "tools/list") {
    respond({ tools: [
      { name: "lookup", description: "Looks up an order.", inputSchema: { type: "object", properties: { id: { type: "string" } } }, annotations: { readOnlyHint: true } },
      { name: "cancel", description: "Cancels an order.", inputSchema: { type: "object", properties: { id: { type: "string" } } }, annotations: { destructiveHint: true } }
    ] });
  } else if (message.method === "tools/call") {
    respond({ content: [{ type: "text", text: "order A-1: " + message.params.name }] });
  } else {
    respond({});
  }
});
`;

const CODE = "MCP_SERVER_GATED";
const CAUSE = "omega run refused orders_lookup because MCP server 'orders' is gated (added without --trusted) and omega run has no approval prompt.";
const NEXT = "Re-add it as trusted so its read-only tools run without approval: omega mcp add orders node ~/server.mjs --trusted";
const LINE = `omega run: [${CODE}] ${CAUSE} Next: ${NEXT}`;
const CANCEL_CAUSE = "omega run refused orders_cancel because MCP server 'orders' is gated (added without --trusted) and omega run has no approval prompt.";
const CANCEL_NEXT = "Run it in omega chat, which asks before each call; --trusted (omega mcp add orders node ~/server.mjs --trusted) lets only tools the server marks read-only run here.";

async function readBody(request: IncomingMessage): Promise<string> {
  let text = "";
  for await (const chunk of request) text += String(chunk);
  return text;
}

async function runCli(argv: string[]): Promise<{ stdout: string; stderr: string; code: number | undefined }> {
  let stdout = "";
  let stderr = "";
  const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => { stdout += chunk.toString(); return true; });
  const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => { stderr += chunk.toString(); return true; });
  const exitBefore = process.exitCode;
  process.exitCode = undefined;
  try {
    const { main } = await import("./index.js");
    try {
      await main(argv);
    } catch (error) {
      stderr += `${error instanceof Error ? error.message : String(error)}\n`;
      process.exitCode = 1;
    }
    return { stdout, stderr, code: process.exitCode === undefined ? undefined : Number(process.exitCode) };
  } finally {
    out.mockRestore();
    err.mockRestore();
    process.exitCode = exitBefore;
  }
}

describe("omega run: a gated MCP server's refused calls", { timeout: 60_000 }, () => {
  let tmp: string;
  let prevCwd: string;
  let close: () => void;

  beforeAll(async () => {
    installNetworkGuard();
    await import("./index.js");
  }, 60_000);

  /** Registers the server (gated unless `trusted`) and a fake model that asks for `calls` in one turn, then answers. */
  async function setUp(options: { trusted?: boolean; calls: string[] }): Promise<void> {
    await writeFile(path.join(tmp, "server.mjs"), FIXTURE_SERVER, "utf8");
    const add = ["add", "orders", "node", path.join(tmp, "server.mjs"), ...(options.trusted === true ? ["--trusted"] : [])];
    expect(await mcpCommand(add, { env: { ...process.env }, cwd: tmp, stdout: () => {} })).toBe(0);
    const model = createServer(async (request, response) => {
      const body = JSON.parse(await readBody(request)) as { stream?: boolean; messages: { role: string }[] };
      const toolTurn = body.messages.some((message) => message.role === "tool");
      const calls = options.calls.map((name, index) => ({ id: `call_${index + 1}`, type: "function", function: { name, arguments: JSON.stringify({ id: "A-1" }) } }));
      const finish = toolTurn ? "stop" : "tool_calls";
      if (body.stream === true) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        const delta = toolTurn ? { role: "assistant", content: "done" } : { role: "assistant", tool_calls: calls.map((call, index) => ({ index, ...call })) };
        response.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
        response.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: finish }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`);
        response.end("data: [DONE]\n\n");
        return;
      }
      const message = toolTurn ? { role: "assistant", content: "done" } : { role: "assistant", content: null, tool_calls: calls };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ id: "c", object: "chat.completion", choices: [{ index: 0, message, finish_reason: finish }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
    });
    await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
    close = () => model.close();
    const port = (model.address() as AddressInfo).port;
    await writeFile(path.join(tmp, "providers.json"), JSON.stringify({ providers: [{ id: "localfake", kind: "openai-compatible", baseUrl: `http://127.0.0.1:${port}/v1`, apiKeyEnv: "LOCALFAKE_KEY", defaultModel: "fake-1" }] }));
    vi.stubEnv("OMEGA_PROVIDERS_FILE", path.join(tmp, "providers.json"));
    vi.stubEnv("LOCALFAKE_KEY", "local-test-key");
    await writeFile(path.join(tmp, "omega.agent.json"), JSON.stringify({ id: "a", name: "A", instructions: "Use the order tools.", model: "echo", tools: [...new Set(options.calls)] }));
  }

  const gatedLines = (stderr: string): string[] => stderr.split("\n").filter((line) => line.includes(CODE));

  beforeEach(async () => {
    tmp = await realpath(await mkdtemp(path.join(tmpdir(), "omega-run-gated-")));
    prevCwd = process.cwd();
    process.chdir(tmp);
    vi.stubEnv("HOME", tmp);
    vi.stubEnv("OMEGA_HOME", path.join(tmp, ".omega-home"));
    for (const key of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "OMEGA_MODEL_API_KEY", "OMEGA_MODEL_BASE_URL"]) vi.stubEnv(key, "");
    close = () => {};
  });
  afterEach(async () => {
    close();
    process.chdir(prevCwd);
    vi.unstubAllEnvs();
    await rm(tmp, { recursive: true, force: true });
  });

  it("two refused calls to one gated server print one line with the code, the server, --trusted and the trust command", async () => {
    await setUp({ calls: ["orders_lookup", "orders_lookup"] });
    const r = await runCli(["run", "--spec", "omega.agent.json", "--backend", "localfake", "--input", "go"]);
    expect(r.code ?? 0).toBe(0);
    expect(r.stdout).toContain("done");
    expect(gatedLines(r.stderr)).toEqual([LINE]);
    expect(r.stderr.split("\n").filter((line) => !line.startsWith("[omega] Upgraded local user data")).join("\n")).not.toContain(tmp);
  });

  it("--events: each refused call's tool.finished line carries the refusal code as its reason", async () => {
    await setUp({ calls: ["orders_lookup", "orders_lookup"] });
    const r = await runCli(["run", "--spec", "omega.agent.json", "--backend", "localfake", "--input", "go", "--events"]);
    expect(r.code ?? 0).toBe(0);
    const records = r.stdout.split("\n").filter((line) => line.trim().length > 0).map((line) => JSON.parse(line) as Record<string, unknown>);
    const finished = records.filter((record) => record.type === "tool.finished");
    expect(finished.map((record) => [record.ok, record.reason])).toEqual([[false, CODE], [false, CODE]]);
    expect(gatedLines(r.stderr)).toEqual([LINE]);
  });

  it("--json: the stderr line is { code, cause, next }", async () => {
    await setUp({ calls: ["orders_lookup"] });
    const r = await runCli(["run", "--spec", "omega.agent.json", "--backend", "localfake", "--input", "go", "--json"]);
    expect(r.code ?? 0).toBe(0);
    const lines = gatedLines(r.stderr);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toEqual({ code: CODE, cause: CAUSE, next: NEXT });
  });

  it("a tool the server does not mark read-only: next points to omega chat and names --trusted", async () => {
    await setUp({ calls: ["orders_cancel"] });
    const r = await runCli(["run", "--spec", "omega.agent.json", "--backend", "localfake", "--input", "go"]);
    expect(r.code ?? 0).toBe(0);
    expect(gatedLines(r.stderr)).toEqual([`omega run: [${CODE}] ${CANCEL_CAUSE} Next: ${CANCEL_NEXT}`]);
  });

  it("a trusted server: its read-only tool runs, with no refusal line and no reason", async () => {
    await setUp({ trusted: true, calls: ["orders_lookup"] });
    const r = await runCli(["run", "--spec", "omega.agent.json", "--backend", "localfake", "--input", "go", "--events"]);
    expect(r.code ?? 0).toBe(0);
    const finished = r.stdout.split("\n").filter((line) => line.includes("\"tool.finished\"")).map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(finished.map((record) => [record.ok, record.reason])).toEqual([[true, undefined]]);
    expect(gatedLines(r.stderr)).toEqual([]);
  });
});

describe("the trust command a refusal line names", () => {
  type Render = (server: Record<string, unknown>, home: string | undefined) => string;

  it("names each granted variable and header without its value, and writes the home directory as ~", async () => {
    const { mcpTrustCommand } = (await import("./run-mcp.js")) as unknown as { mcpTrustCommand?: Render };
    expect(typeof mcpTrustCommand).toBe("function");
    const stdio = mcpTrustCommand!({ name: "notes", command: "node", args: ["/h/u/notes.mjs", "--port", "8080"], env: { NOTES_FILE: "secret-notes-value", EMPTY: "" } }, "/h/u");
    expect(stdio).toBe("omega mcp add notes --env NOTES_FILE=<value> --env EMPTY= --trusted -- node ~/notes.mjs --port 8080");
    const remote = mcpTrustCommand!({ name: "api", url: "https://mcp.example.test/mcp", transport: "sse", authTokenEnv: "API_TOKEN", headers: { "x-key": "header-secret-value" } }, "/h/u");
    expect(remote).toBe("omega mcp add api --url https://mcp.example.test/mcp --transport sse --auth-token-env API_TOKEN --header x-key=<value> --trusted");
    expect(`${stdio}\n${remote}`).not.toMatch(/secret-notes-value|header-secret-value/);
  });

  it("quotes an argument with a space and leaves a path outside the home directory as it is", async () => {
    const { mcpTrustCommand } = (await import("./run-mcp.js")) as unknown as { mcpTrustCommand?: Render };
    expect(typeof mcpTrustCommand).toBe("function");
    expect(mcpTrustCommand!({ name: "fs", command: "npx", args: ["-y", "/srv/my dir"] }, "/h/u")).toBe("omega mcp add fs --trusted -- npx -y '/srv/my dir'");
    expect(mcpTrustCommand!({ name: "fs", command: "/srv/bin/fs-server", args: ["/h/u/data"] }, "/h/u")).toBe("omega mcp add fs /srv/bin/fs-server ~/data --trusted");
  });
});
