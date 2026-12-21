import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryDurableRunStore, InMemoryMemoryStore } from "@omega/core";
import { chatCommand } from "./chat-command.js";

describe("chat line mode auto-model routing", () => {
  let server: Server | undefined;
  const dirs: string[] = [];

  afterEach(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeIsolatedEnv(homeDir: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
    return {
      PATH: process.env.PATH ?? "",
      HOME: homeDir,
      OMEGA_HOME: path.join(homeDir, ".omega"),
      ...extra,
    };
  }

  async function startOpenAiStub(): Promise<{ readonly url: string; readonly hits: () => number }> {
    let count = 0;
    server = createServer((req, res) => {
      const bodyChunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => bodyChunks.push(chunk));
      req.on("end", () => {
        count += 1;
        const parsed = (() => {
          try {
            return JSON.parse(Buffer.concat(bodyChunks).toString("utf8")) as { stream?: boolean };
          } catch {
            return {};
          }
        })();
        if (parsed.stream === true) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            `data: ${JSON.stringify({
              id: "chatcmpl-stub",
              object: "chat.completion.chunk",
              model: "stub-model",
              choices: [
                { index: 0, delta: { role: "assistant", content: "stub-ok" }, finish_reason: null },
              ],
            })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({
              id: "chatcmpl-stub",
              object: "chat.completion.chunk",
              model: "stub-model",
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            })}\n\n`,
          );
          res.end("data: [DONE]\n\n");
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "chatcmpl-stub",
            object: "chat.completion",
            model: "stub-model",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "stub-ok" },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
          }),
        );
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    return {
      url: `http://127.0.0.1:${(server!.address() as AddressInfo).port}`,
      hits: () => count,
    };
  }

  it("keeps --backend gateway when --model auto is enabled instead of routing to an unrunning local server", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-line-auto-gw-"));
    dirs.push(dir);
    const stub = await startOpenAiStub();
    const out: string[] = [];
    const lines = ["hi", "/exit"];

    const code = await chatCommand(
      ["--no-tui", "--backend", "gateway", "--model", "auto", "--trust-directory", "trusted"],
      {
        isTty: false,
        workspace: dir,
        memory: new InMemoryMemoryStore(),
        sessionStore: new InMemoryDurableRunStore(),
        env: makeIsolatedEnv(dir, {
          OMEGA_MODEL_BASE_URL: `${stub.url}/v1`,
          OMEGA_MODEL: "stub-model",
        }),
        sleep: async () => {},
        stdout: { write: (chunk: string) => (out.push(String(chunk)), true) } as never,
        stdin: (async function* () {
          for (const line of lines) yield `${line}\n`;
        })() as never,
      },
    );

    const stdoutText = out.join("");
    expect(code, `stdout: ${stdoutText}`).toBe(0);
    expect(stub.hits()).toBeGreaterThanOrEqual(1);
    expect(stdoutText).toContain("stub-ok");
    expect(stdoutText).not.toContain("(ollama)");
    expect(stdoutText).not.toContain("(lmstudio)");
  }, 60_000);

  it("stays on echo when /model auto is enabled in line mode with no configured vendors", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-line-auto-nokey-"));
    dirs.push(dir);
    const out: string[] = [];
    const lines = ["/model auto", "hi", "/exit"];

    const code = await chatCommand(["--no-tui", "--trust-directory", "trusted"], {
      isTty: false,
      workspace: dir,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      env: makeIsolatedEnv(dir),
      sleep: async () => {},
      stdout: { write: (chunk: string) => (out.push(String(chunk)), true) } as never,
      stdin: (async function* () {
        for (const line of lines) yield `${line}\n`;
      })() as never,
    });

    const stdoutText = out.join("");
    expect(code, `stdout: ${stdoutText}`).toBe(0);
    expect(stdoutText).toContain("kept active model");
    expect(stdoutText).not.toContain("(ollama)");
    expect(stdoutText).not.toContain("(lmstudio)");
  }, 60_000);

  it("keeps --backend gateway when /model auto is toggled in-session instead of switching to ollama", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-line-auto-gw-slash-"));
    dirs.push(dir);
    const stub = await startOpenAiStub();
    const out: string[] = [];
    const lines = ["/model auto", "hi", "/exit"];

    const code = await chatCommand(
      ["--no-tui", "--backend", "gateway", "--trust-directory", "trusted"],
      {
        isTty: false,
        workspace: dir,
        memory: new InMemoryMemoryStore(),
        sessionStore: new InMemoryDurableRunStore(),
        env: makeIsolatedEnv(dir, {
          OMEGA_MODEL_BASE_URL: `${stub.url}/v1`,
          OMEGA_MODEL: "stub-model",
        }),
        sleep: async () => {},
        stdout: { write: (chunk: string) => (out.push(String(chunk)), true) } as never,
        stdin: (async function* () {
          for (const line of lines) yield `${line}\n`;
        })() as never,
      },
    );

    const stdoutText = out.join("");
    expect(code, `stdout: ${stdoutText}`).toBe(0);
    expect(stub.hits()).toBeGreaterThanOrEqual(1);
    expect(stdoutText).toContain("stub-ok");
    expect(stdoutText).not.toContain("(ollama)");
    expect(stdoutText).not.toContain("(lmstudio)");
  }, 60_000);
});
