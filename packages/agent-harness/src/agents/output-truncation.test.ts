import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import type { ModelProvider, ModelRequest } from "@omega/core";
import { createOmegaAgent, observeOmegaAgent } from "./index.js";
import { runSummary } from "./observe.js";
import { cleanup, workspace } from "./phase3.fixture.js";

const dirs: string[] = [];
let server: Server | undefined;
afterEach(async () => {
  if (server) { server.closeAllConnections(); await new Promise<void>((resolve) => server!.close(() => resolve())); server = undefined; }
  await cleanup(dirs);
});
const expected = { reason: "output_limit", providerStopReason: "length" };

it.each([false, true])("propagates an output-cap stop through public results, summaries and events (stream=%s)", async (stream) => {
  const caps: number[] = [];
  const respond = (request: ModelRequest) => {
    caps.push(request.maxOutputTokens!);
    return { content: "partial answer", raw: { finish_reason: "length" },
      usage: { inputTokens: 10, outputTokens: request.maxOutputTokens!, totalTokens: 10 + request.maxOutputTokens! } };
  };
  const provider: ModelProvider = { id: "capped", supports: ["text"], billing: "paid", honorsMaxOutputTokens: true,
    hardBudget: { estimateInputTokens: () => 10 }, async generate(request) { return respond(request); },
    ...(stream ? { async *stream(request: ModelRequest) {
      const response = respond(request);
      yield { kind: "model.stream.delta" as const, content: response.content };
      yield { kind: "model.stream.completed" as const, response };
    } } : {}) };
  const app = await createOmegaAgent({ provider, workspaceRoot: await workspace(dirs), maxTokens: 30, maxTurns: 1,
    priceTable: { capped: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } } });
  try {
    const events = [];
    for await (const event of app.stream("Explain")) events.push(event);
    const final = events.at(-1)!;
    expect(final.type).toBe("finish");
    if (final.type !== "finish") throw new Error("Missing finish");
    expect(caps).toEqual([20]);
    expect(final.result).toMatchObject({ output: "partial answer", outputTruncation: expected, spend: { totalTokens: 30 } });
    expect(runSummary(final.result)).toMatchObject({ outputTruncation: expected });
    expect(final.result.traceEvents).toContainEqual(expect.objectContaining({ kind: "run.finished", data: expect.objectContaining({ outputTruncation: expected }) }));
  } finally { await app.close(); }
});

it("includes truncation in the observation terminal event without fabricating an answer", async () => {
  const app = await createOmegaAgent({ workspaceRoot: await workspace(dirs), provider: { id: "capped", supports: ["text"],
    async generate() { return { content: "partial answer", raw: { finish_reason: "length" } }; } } });
  try {
    const events = [];
    for await (const event of observeOmegaAgent(app, "Explain")) events.push(event);
    expect(events.at(-1)).toMatchObject({ kind: "run.finished", data: { output: "partial answer", outputTruncation: expected } });
  } finally { await app.close(); }
});

const root = fileURLToPath(new URL("../../../..", import.meta.url));
const entries = [ [path.join(root, "packages/agent-harness/dist/omega-agents-cli.js")], [path.join(root, "packages/cli/dist/index.js"), "agents"] ];
for (const entry of entries) {
  it.each(["plain", "--json", "--stream"])(`${entry.length === 1 ? "standalone" : "forwarded"} CLI surfaces output-cap truncation in %s output`, async (mode) => {
    let chats = 0;
    server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        if (req.url === "/api/show") res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ capabilities: ["completion", "tools"] }));
        else if (req.url === "/api/chat") {
          chats++;
          res.writeHead(200, { "content-type": "application/x-ndjson" }).end(JSON.stringify({ model: "cap-fixture", message: { role: "assistant", content: "partial answer" }, done: true, done_reason: "length", prompt_eval_count: 10, eval_count: 20 }) + "\n");
        } else res.writeHead(404).end();
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing loopback address");
    const home = await workspace(dirs), ws = await workspace(dirs);
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [...entry, "run", "Explain", "--model", "ollama:cap-fixture", "--workspace", ws, ...(mode === "plain" ? [] : [mode])], {
      env: { PATH: path.dirname(process.execPath), HOME: home, XDG_CONFIG_HOME: home, OLLAMA_HOST: `http://127.0.0.1:${address.port}`, OMEGA_NO_UPDATE_CHECK: "1" }, timeout: 25_000
    });
    expect(chats).toBe(3);
    expect(stderr).toContain("truncated: output limit");
    if (mode === "plain") expect(stdout).toBe("partial answer\n");
    if (mode === "--json") expect(JSON.parse(stdout)).toMatchObject({ outputTruncation: expected });
    if (mode === "--stream") expect(stdout.trim().split("\n").map((line) => JSON.parse(line)).at(-1)).toMatchObject({ type: "finish", result: { outputTruncation: expected } });
  }, 40_000);
}
