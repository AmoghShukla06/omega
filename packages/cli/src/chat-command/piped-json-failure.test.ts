import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const bin = path.resolve(here, "..", "..", "dist", "index.js");

/**
 * prompts piped into `omega chat --json` (`echo 'say hi' | omega chat --json`). A turn the provider refuses
 * (a 401 for a bad key) writes its failure record and the session goes on to the next piped line, but the command
 * exits 1, as the one-shot form does, so a script can gate on the exit code. A run where every turn answers exits 0.
 * A local stub stands in for Ollama: a request whose latest user message is `fail` gets a 401, any other a reply.
 */
describe.skipIf(!existsSync(bin))("piped omega chat --json whose turn fails (built CLI, stub server)", () => {
  const scratch = mkdtempSync(path.join(os.tmpdir(), "omega-chat-piped-json-"));
  let server: Server;
  let host = "";

  const chunk = (delta: Record<string, unknown>, finish: string | null): string =>
    `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", model: "qwen2.5:3b", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  const latestUserText = (body: string): string | undefined => {
    try {
      const parsed = JSON.parse(body) as { messages?: { role?: string; content?: unknown }[] };
      const users = (parsed.messages ?? []).filter((message) => message.role === "user");
      const last = users.at(-1)?.content;
      return typeof last === "string" ? last : JSON.stringify(last);
    } catch {
      return undefined;
    }
  };

  beforeAll(async () => {
    server = createServer((request, response) => {
      let requestBody = "";
      request.setEncoding("utf8");
      request.on("data", (part: string) => (requestBody += part));
      request.on("end", () => {
        const latest = latestUserText(requestBody);
        if (latest !== undefined && /\bfail\b/u.test(latest)) {
          response.writeHead(401, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: { message: "User not found.", type: "invalid_request_error", code: "invalid_api_key" } }));
          return;
        }
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(`${chunk({ role: "assistant", content: "hi there" }, null)}${chunk({}, "stop")}data: [DONE]\n\n`);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(scratch, { recursive: true, force: true });
  });

  // Asynchronous on purpose: the stub answers from this process, so the child must not block its event loop.
  const run = (args: string[], input: string): Promise<{ status: number | null; stdout: string; stderr: string }> =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [bin, ...args], {
        cwd: mkdtempSync(path.join(scratch, "cwd-")),
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HOME: mkdtempSync(path.join(scratch, "home-")),
          OLLAMA_HOST: host,
          NO_COLOR: "1",
          OMEGA_NO_UPDATE_CHECK: "1",
          NODE_NO_WARNINGS: "1"
        },
        stdio: ["pipe", "pipe", "pipe"]
      });
      child.stdin?.end(input);
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (part: Buffer) => (stdout += part.toString("utf8")));
      child.stderr?.on("data", (part: Buffer) => (stderr += part.toString("utf8")));
      child.on("close", (code) => resolve({ status: code, stdout, stderr }));
    });
  const turnRecords = (stdout: string): Record<string, unknown>[] =>
    stdout
      .split("\n")
      .filter((line) => line.trim().startsWith("{"))
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((record) => typeof record["turn"] === "number");
  const chatArgs = ["chat", "--json", "--backend", "ollama", "--model", "qwen2.5:3b"];
  const plainChatArgs = ["chat", "--backend", "ollama", "--model", "qwen2.5:3b"];

  it("a 401 on a piped turn: its failure record, the next piped turn still runs, exit 1", async () => {
    const result = await run(chatArgs, "please fail\nhello again\n");
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
    const records = turnRecords(result.stdout);
    expect(records.map((record) => record["turn"]), result.stdout).toEqual([1, 2]);
    expect(records[0]).toMatchObject({
      turn: 1,
      input: "please fail",
      error: expect.stringContaining("401"),
      recovery: { protocol: "omega-chat-turn-failure-recovery/v0", status: "failed" }
    });
    expect(records[1]).toMatchObject({ turn: 2, input: "hello again", content: "hi there" });
    expect(records[1]).not.toHaveProperty("error");
  }, 150_000);

  it("every piped turn answers: exit 0", async () => {
    const result = await run(chatArgs, "hello\nhello again\n");
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    const records = turnRecords(result.stdout);
    expect(records.map((record) => record["turn"]), result.stdout).toEqual([1, 2]);
    for (const record of records) expect(record).not.toHaveProperty("error");
  }, 150_000);

  it("a failed plain-text piped turn keeps the non-zero exit after a later success", async () => {
    const result = await run(plainChatArgs, "please fail\nhello again\n");
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
    expect(result.stdout).toContain("hi there");
  }, 150_000);

  it("the one-shot form with the same 401: exit 1", async () => {
    const result = await run([...chatArgs, "please fail"], "");
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(1);
    expect(turnRecords(result.stdout)[0]).toMatchObject({
      turn: 1,
      recovery: { protocol: "omega-chat-one-shot-turn-failure/v0", status: "failed" }
    });
  }, 150_000);
});
