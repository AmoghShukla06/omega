import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

describe("omega eval provider label for a chat-completions endpoint", { timeout: 60_000 }, () => {
  let tmp: string;
  let originalCwd: string;
  const servers: Array<() => Promise<void>> = [];

  beforeAll(async () => {
    await import("./index.js");
  }, 240_000);

  beforeEach(async () => {
    originalCwd = process.cwd();
    tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-eval-provider-label-"));
    process.chdir(tmp);
    vi.stubEnv("OMEGA_MODEL_API_KEY", "");
    vi.stubEnv("OMEGA_MODEL_BASE_URL", "");
    vi.stubEnv("OMEGA_HOME", path.join(tmp, ".omega"));
    // The spec's model is "echo", as cookbook 54's agent is: --provider-id echo routes it to the endpoint.
    await writeFile("omega.agent.json", JSON.stringify({ id: "label-desk", name: "Label desk", instructions: "Answer.", model: "echo" }));
    await writeFile("omega.eval.json", JSON.stringify({
      id: "label-suite",
      cases: [{ id: "one", input: "First prompt", judges: [{ kind: "output.contains", params: { text: "Approved" } }] }]
    }));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    process.chdir(originalCwd);
    while (servers.length > 0) await servers.pop()!();
    await rm(tmp, { recursive: true, force: true });
  });

  /** A local chat-completions stand-in on 127.0.0.1 that answers "Approved". */
  async function model(): Promise<string> {
    const server = createServer(async (request, response) => answer(await readBody(request), response, "Approved"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  }

  it("--json names the chat-completions route and model in providerLabel, beside the provider id echo", async () => {
    const baseUrl = await model();
    const args = ["eval", "--spec", "omega.agent.json", "--suite", "omega.eval.json", "--provider", "chat-completions",
      "--provider-id", "echo", "--base-url", baseUrl, "--model", "fake-1", "--fail-on-regression"];
    const text = await runCli(args);
    expect(text.code).toBe(0);
    expect(text.stdout).toMatch(/^Provider: chat-completions \(model fake-1, provider id echo\)$/mu);
    const json = await runCli([...args, "--json"]);
    expect(json.code).toBe(0);
    const summary = JSON.parse(json.stdout) as Record<string, unknown>;
    expect(summary.provider).toBe("echo");
    expect(summary.providerLabel).toBe("chat-completions (model fake-1, provider id echo)");
  });

  it("--json gives the echo provider the label echo", async () => {
    const json = await runCli(["eval", "--spec", "omega.agent.json", "--suite", "omega.eval.json", "--json"]);
    const summary = JSON.parse(json.stdout) as Record<string, unknown>;
    expect([summary.provider, summary.providerLabel]).toEqual(["echo", "echo"]);
  });
});

async function readBody(request: IncomingMessage): Promise<string> {
  let text = "";
  for await (const chunk of request) text += String(chunk);
  return text;
}

function answer(body: string, response: ServerResponse, text: string): void {
  const stream = (JSON.parse(body) as { stream?: boolean }).stream === true;
  const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
  if (stream) {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n`);
    response.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage })}\n\n`);
    response.end("data: [DONE]\n\n");
    return;
  }
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify({ id: "c", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage }));
}

async function runCli(argv: string[]): Promise<{ stdout: string; stderr: string; code: number | undefined }> {
  let stdout = "";
  let stderr = "";
  const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    stdout += chunk.toString();
    return true;
  });
  const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    stderr += chunk.toString();
    return true;
  });
  const exitCodeBefore = process.exitCode;
  process.exitCode = undefined;
  try {
    const { runMain } = await import("./cli-main.js");
    try {
      await runMain(argv);
    } catch (error) {
      stderr += `${error instanceof Error ? error.message : String(error)}\n`;
      process.exitCode = 1;
    }
    return { stdout, stderr, code: process.exitCode === undefined ? undefined : Number(process.exitCode) };
  } finally {
    process.exitCode = exitCodeBefore;
    out.mockRestore();
    err.mockRestore();
  }
}
