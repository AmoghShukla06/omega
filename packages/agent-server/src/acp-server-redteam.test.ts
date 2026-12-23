import { spawn } from "node:child_process";
import { createServer } from "node:http";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  ACP_ERROR_CODES,
  ACP_MAX_FRAME_BYTES,
  AcpServer,
  createOmegaAcpBackend,
  promptBlocksToContent,
} from "./acp-server.js";
import type { ModelProvider, ModelRequest } from "@omega/core";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
const omegaAcpBin = path.join(repoRoot, "integrations", "acp", "omega-acp.mjs");

interface RpcMessage {
  jsonrpc: "2.0";
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

function createInMemoryServer(opts: { maxFrameBytes?: number } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const received: RpcMessage[] = [];
  const waiters: Array<() => void> = [];
  let buf = "";

  output.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    while (buf.includes("\n")) {
      const idx = buf.indexOf("\n");
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line.length > 0) {
        received.push(JSON.parse(line) as RpcMessage);
        for (const w of waiters.splice(0)) w();
      }
    }
  });

  const server = new AcpServer({ input, output, ...opts });
  server.start();

  const waitFor = async (
    predicate: (msgs: readonly RpcMessage[]) => RpcMessage | undefined,
    timeoutMs = 2000,
  ) => {
    const start = Date.now();
    while (true) {
      const found = predicate(received);
      if (found) return found;
      if (Date.now() - start > timeoutMs) {
        throw new Error(`Timed out waiting for ACP message. Received: ${JSON.stringify(received)}`);
      }
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
        setTimeout(resolve, 20);
      });
    }
  };

  return { server, input, output, received, waitFor };
}

describe("ACP Server red-team regressions (B-P0-03, B-P1-07..10, B-P2-05)", () => {
  const servers: AcpServer[] = [];

  afterEach(() => {
    for (const s of servers.splice(0)) s.close();
  });

  it("B-P1-08: returns -32600 Invalid Request for missing method when id is present", async () => {
    const h = createInMemoryServer();
    servers.push(h.server);

    h.input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 42 })}\n`);
    const resp = await h.waitFor((msgs) => msgs.find((m) => m.id === 42));
    expect(resp.error?.code).toBe(ACP_ERROR_CODES.INVALID_REQUEST);
    expect(resp.error?.message).toMatch(/Missing method/i);
  });

  it("B-P1-10: immediately rejects oversized Content-Length and oversized NDJSON lines with -32600 instead of deadlocking", async () => {
    const h1 = createInMemoryServer();
    servers.push(h1.server);
    h1.input.write("Content-Length: 999999999999999999\r\n\r\n");
    const err1 = await h1.waitFor((msgs) =>
      msgs.find((m) => m.error?.code === ACP_ERROR_CODES.INVALID_REQUEST),
    );
    expect(err1.error?.code).toBe(ACP_ERROR_CODES.INVALID_REQUEST);
    expect(err1.error?.message).toMatch(/exceeds maximum frame size/i);

    const h2 = createInMemoryServer({ maxFrameBytes: 4096 });
    servers.push(h2.server);
    h2.input.write("x".repeat(5000) + "\n");
    const err2 = await h2.waitFor((msgs) =>
      msgs.find((m) => m.error?.code === ACP_ERROR_CODES.INVALID_REQUEST),
    );
    expect(err2.error?.code).toBe(ACP_ERROR_CODES.INVALID_REQUEST);
    expect(ACP_MAX_FRAME_BYTES).toBeLessThanOrEqual(4 * 1024 * 1024);
  });

  it("B-P2-05: rejects non-object params and invalid mode in session/new with -32602", async () => {
    const h = createInMemoryServer();
    servers.push(h.server);

    h.input.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: "bad" })}\n`,
    );
    const badParams = await h.waitFor((msgs) => msgs.find((m) => m.id === 1));
    expect(badParams.error?.code).toBe(ACP_ERROR_CODES.INVALID_PARAMS);

    h.input.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: 1 } })}\n`,
    );
    await h.waitFor((msgs) => msgs.find((m) => m.id === 2));

    h.input.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "session/new", params: { cwd: "/tmp", mode: "bogus-mode" } })}\n`,
    );
    const badMode = await h.waitFor((msgs) => msgs.find((m) => m.id === 3));
    expect(badMode.error?.code).toBe(ACP_ERROR_CODES.INVALID_PARAMS);
    expect(badMode.error?.message).toMatch(/Unsupported mode/i);
  });

  it("B-P0-03: createOmegaAcpBackend calls real configured OpenAI-compatible provider (not echo stub)", async () => {
    let seenUrl = "";
    let seenBody = "";
    const mockServer = createServer((req, res) => {
      seenUrl = req.url ?? "";
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        seenBody = Buffer.concat(chunks).toString("utf8");
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({
            id: "chatcmpl-real-1",
            object: "chat.completion.chunk",
            choices: [
              {
                index: 0,
                delta: { role: "assistant", content: "Real Omega reply from mock LLM." },
                finish_reason: null,
              },
            ],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id: "chatcmpl-real-1",
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 12, completion_tokens: 7 },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
      });
    });

    await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
    const addr = mockServer.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const backend = createOmegaAcpBackend({
        env: {
          OPENAI_BASE_URL: `http://127.0.0.1:${port}/v1`,
          OPENAI_API_KEY: "sk-test-acp-real-key-1234567890",
          OMEGA_MODEL: "openai:gpt-4o-mini",
        },
      });

      const input = new PassThrough();
      const output = new PassThrough();
      const received: RpcMessage[] = [];
      let buf = "";
      output.on("data", (c: Buffer) => {
        buf += c.toString("utf8");
        while (buf.includes("\n")) {
          const i = buf.indexOf("\n");
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (line) received.push(JSON.parse(line) as RpcMessage);
        }
      });

      const server = new AcpServer({ input, output, backend });
      servers.push(server);
      server.start();

      input.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } })}\n`,
      );
      input.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp" } })}\n`,
      );
      await new Promise((r) => setTimeout(r, 80));
      const created = received.find((m) => m.id === 2);
      const sessionId = (created?.result as { sessionId: string }).sessionId;

      input.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "session/prompt",
          params: { sessionId, prompt: [{ type: "text", text: "What is 2+2?" }] },
        })}\n`,
      );

      const deadline = Date.now() + 4000;
      while (!received.some((m) => m.id === 3) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }

      const promptRes = received.find((m) => m.id === 3);
      expect((promptRes?.result as { stopReason?: string })?.stopReason).toBe("end_turn");
      expect(seenUrl).toContain("/chat/completions");
      expect(seenBody).toContain("What is 2+2?");
      const chunks = received
        .filter((m) => m.method === "session/update")
        .map((m) => (m.params?.["update"] as { content?: { text?: string } })?.content?.text ?? "")
        .join("");
      expect(chunks).toContain("Real Omega reply from mock LLM.");
      expect(chunks).not.toContain("Omega ACP session (default) received:");
    } finally {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    }
  });

  it("preserves ACP image blocks as multimodal provider content across follow-up turns", async () => {
    let seenRequest: ModelRequest | undefined;
    const provider = {
      id: "fake-vision",
      supports: ["text", "image"],
      generate: async (request: ModelRequest) => {
        seenRequest = request;
        return { content: "ok" };
      },
    } as unknown as ModelProvider;
    const backend = createOmegaAcpBackend({ provider });
    const session = {
      sessionId: "acp_test",
      cwd: "/tmp",
      mode: "default" as const,
      mcpServers: [],
      history: [],
      createdAt: new Date().toISOString(),
    };
    const prompt = [
      { type: "text" as const, text: "Inspect this screenshot" },
      { type: "image" as const, data: "aGVsbG8=", mimeType: "image/png" },
    ];

    await backend.runPrompt({
      session,
      prompt,
      signal: new AbortController().signal,
      emitUpdate: () => undefined,
      requestPermission: async () => ({ outcome: "cancelled" as const }),
    });

    expect(seenRequest?.modalities).toEqual(["text", "image"]);
    expect(seenRequest?.messages.at(-1)?.content).toEqual([
      { type: "text", text: "Inspect this screenshot" },
      { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
    ]);

    session.history.push({
      role: "user",
      text: "Inspect this screenshot",
      content: promptBlocksToContent(prompt),
      timestamp: new Date().toISOString(),
    });
    session.history.push({
      role: "user",
      text: "What changed?",
      content: "What changed?",
      timestamp: new Date().toISOString(),
    });
    await backend.runPrompt({
      session,
      prompt: [{ type: "text", text: "What changed?" }],
      signal: new AbortController().signal,
      emitUpdate: () => undefined,
      requestPermission: async () => ({ outcome: "cancelled" as const }),
    });

    expect(seenRequest?.messages[1]?.content).toEqual([
      { type: "text", text: "Inspect this screenshot" },
      { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
    ]);
    expect(seenRequest?.messages.at(-1)?.content).toBe("What changed?");
  });

  it("B-P1-07 & B-P1-08 & B-P1-09 & B-P1-10: real omega-acp.mjs subprocess handles shutdown exit, missing method, oversized frame, and EPIPE cleanly", async () => {
    // 1. Missing method + shutdown exits cleanly even with stdin still open
    const proc1 = spawn(process.execPath, [omegaAcpBin, "--echo-test"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const out1: string[] = [];
    const err1: string[] = [];
    proc1.stdout.on("data", (c: Buffer) => out1.push(c.toString("utf8")));
    proc1.stderr.on("data", (c: Buffer) => err1.push(c.toString("utf8")));

    proc1.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 42 })}\n`);
    proc1.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 99, method: "shutdown" })}\n`);
    // Deliberately keep proc1.stdin OPEN! Server must exit on its own.
    const exitCode1 = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        proc1.kill("SIGKILL");
        reject(new Error("omega-acp.mjs hung after shutdown with stdin open"));
      }, 3000);
      proc1.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    expect(exitCode1).toBe(0);
    expect(err1.join("")).toBe("");
    const parsed1 = out1
      .join("")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as RpcMessage);
    expect(parsed1.find((m) => m.id === 42)?.error?.code).toBe(ACP_ERROR_CODES.INVALID_REQUEST);
    expect(parsed1.find((m) => m.id === 99)?.result).toBeNull();

    // 2. Oversized Content-Length rejected immediately without deadlock
    const proc2 = spawn(process.execPath, [omegaAcpBin, "--echo-test"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const out2: string[] = [];
    proc2.stdout.on("data", (c: Buffer) => out2.push(c.toString("utf8")));
    proc2.stdin.write("Content-Length: 999999999999999999\r\n\r\n");
    const exitCode2 = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        proc2.kill("SIGKILL");
        reject(new Error("omega-acp.mjs deadlocked on oversized Content-Length"));
      }, 3000);
      proc2.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    expect(exitCode2).toBe(0);
    const parsed2 = JSON.parse(out2.join("").trim()) as RpcMessage;
    expect(parsed2.error?.code).toBe(ACP_ERROR_CODES.INVALID_REQUEST);

    // 3. Abrupt stdout close (EPIPE) mid-turn exits cleanly without unhandled 'error' crash
    const proc3 = spawn(process.execPath, [omegaAcpBin, "--echo-test"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const err3: string[] = [];
    proc3.stderr.on("data", (c: Buffer) => err3.push(c.toString("utf8")));
    const firstMsgs: string[] = [];
    await new Promise<void>((resolve) => {
      const onData = (c: Buffer) => {
        firstMsgs.push(c.toString("utf8"));
        if (firstMsgs.join("").includes('"sessionId"')) {
          proc3.stdout.off("data", onData);
          resolve();
        }
      };
      proc3.stdout.on("data", onData);
      proc3.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } })}\n`,
      );
      proc3.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/tmp" } })}\n`,
      );
    });
    const sessionLine = firstMsgs
      .join("")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as RpcMessage)
      .find((m) => m.id === 2);
    const sid = (sessionLine?.result as { sessionId: string }).sessionId;

    // Destroy stdout pipe before sending a large prompt to trigger EPIPE
    proc3.stdout.destroy();
    proc3.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "session/prompt",
        params: { sessionId: sid, prompt: [{ type: "text", text: "A".repeat(250_000) }] },
      })}\n`,
    );
    proc3.stdin.end();
    const exitCode3 = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        proc3.kill("SIGKILL");
        reject(new Error("omega-acp.mjs hung after stdout EPIPE"));
      }, 3000);
      proc3.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    expect(exitCode3).toBe(0);
    expect(err3.join("")).not.toMatch(/Unhandled 'error' event|EPIPE/i);
  });
});
