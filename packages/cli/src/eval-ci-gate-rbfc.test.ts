import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseJunitXml } from "./junit-xml.test-helper.js";

const gate = "--fail-on-regression";
const judge = { id: "required-fragment", kind: "output.contains", params: { text: "Approved" } };

describe("omega eval gate review findings", { timeout: 60_000 }, () => {
  let tmp: string;
  let originalCwd: string;
  const servers: Array<() => Promise<void>> = [];

  beforeAll(async () => {
    await import("./index.js");
  }, 240_000);

  beforeEach(async () => {
    originalCwd = process.cwd();
    tmp = await mkdtemp(path.join(tmpdir(), "omega-cli-eval-gate-rbfc-"));
    process.chdir(tmp);
    vi.stubEnv("OMEGA_MODEL_API_KEY", "");
    vi.stubEnv("OMEGA_MODEL_BASE_URL", "");
    vi.stubEnv("OMEGA_HOME", path.join(tmp, ".omega"));
    const agent = { id: "gate-desk", name: "Gate desk", instructions: "Answer." };
    await writeFile("omega.agent.json", JSON.stringify({ ...agent, model: "echo" }));
    await writeFile("omega.remote.json", JSON.stringify({ ...agent, model: "omega-gateway" }));
    await writeFile("omega.eval.json", JSON.stringify({
      id: "gate-suite",
      cases: [
        { id: "refused", input: "Please refuse this prompt", judges: [judge] },
        { id: "answered", input: "Please answer this prompt", judges: [judge] }
      ]
    }));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    process.chdir(originalCwd);
    while (servers.length > 0) await servers.pop()!();
    await rm(tmp, { recursive: true, force: true });
  });

  /** A local chat-completions stand-in: 500 for a prompt naming "refuse", else "Approved". */
  async function model(): Promise<string> {
    const server = createServer(async (request, response) => {
      const body = await readBody(request);
      if (body.includes("refuse")) return refuse(response);
      answer(body, response, "Approved");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  }

  const remoteArgs = (baseUrl: string) => ["eval", "--spec", "omega.remote.json", "--suite", "omega.eval.json",
    "--provider", "chat-completions", "--base-url", baseUrl, "--model", "fake-1", "--repeats", "2"];

  it("reads errored in the text, JSON and JUnit when every repeat of one case errors and the other passes, as the exit code 3 does", async () => {
    const baseUrl = await model();
    const text = await runCli([...remoteArgs(baseUrl), gate, "--junit", "mixed.xml"]);
    expect(text.code).toBe(3);
    const lines = text.stdout.split("\n");
    expect(lines.filter((line) => line.startsWith("Result: "))).toEqual(["Result: errored (1/2 cases, score 0.500; 1 errored)"]);
    expect(text.stdout).not.toMatch(/^Result: failed/mu);
    expect(text.stdout).not.toContain("failed: required-fragment");
    expect(parseJunitXml(await readFile("mixed.xml", "utf8"))).toMatchObject({ tests: 2, failures: 0, errors: 1 });
    const json = await runCli([...remoteArgs(baseUrl), gate, "--json"]);
    expect(json.code).toBe(3);
    const summary = JSON.parse(json.stdout) as { status: string; failedCases: number; erroredCases: number; cases: Array<{ id: string; status: string }> };
    expect([summary.status, summary.failedCases, summary.erroredCases]).toEqual(["errored", 0, 1]);
    expect(summary.cases.map((entry) => [entry.id, entry.status])).toEqual([["refused", "errored"], ["answered", "passed"]]);
  });

  it.each(["0", "-1", "abc", "1.5"])("refuses --max-turns %s on a gated eval with exit 2, a cause and a Next line, before any case runs", async (value) => {
    const text = await runCli(["eval", "--spec", "omega.agent.json", "--suite", "omega.eval.json", gate, "--max-turns", value]);
    expect(text.code).toBe(2);
    expect(text.stdout).toBe("");
    const lines = text.stderr.trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("--max-turns");
    expect(lines[1]).toMatch(/^Next: \S/u);
    const json = await runCli(["eval", "--spec", "omega.agent.json", "--suite", "omega.eval.json", gate, `--max-turns=${value}`, "--json"]);
    expect(json.code).toBe(2);
    expect(json.stdout).toBe("");
    const refusal = JSON.parse(json.stderr) as Record<string, unknown>;
    expect(Object.keys(refusal)).toEqual(["code", "cause", "next"]);
    expect(refusal.code).toBe("EVAL_MAX_TURNS_INVALID");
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

function refuse(response: ServerResponse): void {
  response.writeHead(500, { "content-type": "application/json" });
  response.end(JSON.stringify({ error: { message: "Synthetic upstream failure" } }));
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
