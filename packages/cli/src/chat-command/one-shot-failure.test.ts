import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const bin = path.resolve(here, "..", "..", "dist", "index.js");

/**
 * `omega chat --backend ollama --model <m> "hello"`: the start succeeds (a keyless local server resolves without a
 * request), and the one turn fails. The launch is one turn, so the output names the cause and a shell command
 * that works, never the session's /retry recovery, and the command exits 1. A local stub stands in for Ollama.
 */
describe.skipIf(!existsSync(bin))("omega chat with a prompt argument whose turn fails (built CLI, stub server)", () => {
  const scratch = mkdtempSync(path.join(os.tmpdir(), "omega-chat-one-shot-"));
  let server: Server;
  let host = "";
  let status = 404;
  let body = "";
  let contentType = "application/json";
  /** Every request the stub answered, in order. */
  const received: { readonly method: string; readonly url: string; readonly body: string }[] = [];

  beforeAll(async () => {
    server = createServer((request, response) => {
      let requestBody = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => (requestBody += chunk));
      request.on("end", () => {
        received.push({ method: request.method ?? "", url: request.url ?? "", body: requestBody });
        response.writeHead(status, { "content-type": contentType });
        response.end(body);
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
  interface RunOptions {
    readonly ollamaHost?: string;
    readonly home?: string;
    readonly cwd?: string;
    /** Lines for stdin; none closes it at once. */
    readonly input?: string;
  }
  const run = (args: string[], options: RunOptions = {}): Promise<{ status: number | null; stdout: string; stderr: string; home: string; cwd: string }> =>
    new Promise((resolve) => {
      const home = options.home ?? mkdtempSync(path.join(scratch, "home-"));
      const cwd = options.cwd ?? mkdtempSync(path.join(scratch, "cwd-"));
      const child = spawn(process.execPath, [bin, ...args], {
        cwd,
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HOME: home,
          OLLAMA_HOST: options.ollamaHost ?? host,
          NO_COLOR: "1",
          OMEGA_NO_UPDATE_CHECK: "1",
          NODE_NO_WARNINGS: "1"
        },
        stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"]
      });
      if (options.input !== undefined) {
        child.stdin?.end(options.input);
      }
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
      child.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
      child.on("close", (code) => resolve({ status: code, stdout, stderr, home, cwd }));
    });
  const sessionRecovery = /still alive|session is alive|recoverable|\/retry|nothing reruns/u;

  /**
   * The same launch under a pseudo-terminal, as a person types it: macOS `script -q /dev/null <command>` gives the
   * child a TTY on stdin and stdout. Piped output never showed the interactive banner's key hints or the setup
   * receipt; a TTY did (109 lines, 91 slash commands, before the failure).
   */
  const runInPty = (args: string[]): Promise<{ status: number | null; text: string }> =>
    new Promise((resolve) => {
      const home = mkdtempSync(path.join(scratch, "home-"));
      const cwd = mkdtempSync(path.join(scratch, "cwd-"));
      const child = spawn("/usr/bin/script", ["-q", "/dev/null", process.execPath, bin, ...args], {
        cwd,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, OLLAMA_HOST: host, NO_COLOR: "1", OMEGA_NO_UPDATE_CHECK: "1", NODE_NO_WARNINGS: "1", TERM: "xterm" },
        stdio: ["ignore", "pipe", "pipe"]
      });
      let text = "";
      child.stdout?.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
      child.on("close", (code) => resolve({ status: code, text: [cwd, realpathSync(cwd)].reduce((out, dir) => out.split(dir).join("<cwd>"), text) }));
    });
  const ptyAvailable = process.platform === "darwin" && existsSync("/usr/bin/script");

  it.skipIf(!ptyAvailable)("at a terminal (pty): the failure and nothing interactive before it, exit 1", async () => {
    status = 404;
    body = JSON.stringify({ error: { message: "model 'nosuchmodel' not found", type: "not_found_error" } });
    const result = await runInPty(["chat", "--backend", "ollama", "--model", "nosuchmodel", "hello"]);
    expect(result.status, result.text).toBe(1);
    expect(result.text).toContain("✗ The message failed: 404 model 'nosuchmodel' not found");
    expect(result.text).not.toMatch(/setup required|⏎ send|resume later|first time here|credential required for ollama|OLLAMA_API_KEY/u);
    expect(result.text, result.text).not.toMatch(/(^|[\s[(|`'"])\/[a-z][a-z-]*/mu);
    expect(result.text.split("\n").length, result.text).toBeLessThan(40);
  }, 150_000);

  it.skipIf(!ptyAvailable)("at a terminal (pty): a reply ends with a shell command that continues the session, no Next: footer, exit 0", async () => {
    // Chat streams over the OpenAI-compatible endpoint: one text delta, then the end of the stream.
    status = 200;
    contentType = "text/event-stream";
    const chunk = (delta: Record<string, unknown>, finish: string | null) =>
      `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", model: "qwen2.5:3b", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    body = `${chunk({ role: "assistant", content: "hi there" }, null)}${chunk({}, "stop")}data: [DONE]\n\n`;
    const result = await runInPty(["chat", "--backend", "ollama", "--model", "qwen2.5:3b", "hello"]).finally(() => {
      contentType = "application/json";
    });
    expect(result.status, result.text).toBe(0);
    expect(result.text).toContain("hi there");
    expect(result.text).toMatch(/session saved — continue it: omega chat --session chat-\S+ --backend ollama --model qwen2\.5:3b/u);
    expect(result.text).not.toMatch(/setup required|⏎ send|resume later|Next: /u);
    // The interactive turn header ("› fast path · routine — reflex response") is the router's vocabulary, not the reader's.
    expect(result.text).not.toMatch(/fast path|slow path|reflex response/u);
    expect(result.text, result.text).not.toMatch(/(^|[\s[(|`'"])\/[a-z][a-z-]*/mu);
  }, 150_000);

  it("a model the server does not have: one failure naming the model and `ollama pull`, exit 1", async () => {
    status = 404;
    body = JSON.stringify({ error: { message: "model 'nosuchmodel' not found", type: "not_found_error" } });
    const result = await run(["chat", "--backend", "ollama", "--model", "nosuchmodel", "hello"]);
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toContain("✗ The message failed: 404 model 'nosuchmodel' not found");
    expect(result.stdout).toContain("`ollama pull nosuchmodel`");
    expect(result.stdout).toMatch(
      /saved in session (chat-\S+)\. After the fix, `omega chat --session \1 --backend ollama --model nosuchmodel` reopens it\./u
    );
    expect(result.stdout.split("The message failed").length).toBe(2);
    expect(result.stdout).not.toMatch(sessionRecovery);
    expect(result.stdout).not.toMatch(/ended \(1 turn\)|status: turn=/u);
  }, 150_000);

  it("--json: one record whose recovery is the one-shot kind, exit 1", async () => {
    status = 401;
    body = JSON.stringify({ error: { message: "Incorrect API key provided.", type: "invalid_request_error", code: "invalid_api_key" } });
    const result = await run(["chat", "--json", "--backend", "ollama", "--model", "qwen2.5:3b", "hello"]);
    expect(result.status, result.stderr).toBe(1);
    const records = result.stdout.split("\n").filter((line) => line.trim().length > 0).map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      turn: 1,
      input: "hello",
      sessionId: expect.stringMatching(/^chat-/u),
      stopReason: "failed",
      recovery: {
        protocol: "omega-chat-one-shot-turn-failure/v0",
        status: "failed",
        cause: { kind: "credential", detail: "401 Incorrect API key provided." },
        next: ["omega login ollama --api-key", expect.stringMatching(/^omega chat --session chat-\S+ --backend ollama --model qwen2\.5:3b$/u)]
      }
    });
    expect(result.stdout).not.toMatch(sessionRecovery);
  }, 150_000);

  it("a server that is not running: names `ollama serve` and OLLAMA_HOST, exit 1", async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const result = await run(["chat", "--backend", "ollama", "--model", "qwen2.5:3b", "hello"], { ollamaHost: `127.0.0.1:${port}` });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toContain("Omega could not reach the ollama server. Start it (`ollama serve`), or point OLLAMA_HOST at it");
    expect(result.stdout).not.toMatch(sessionRecovery);
  }, 150_000);

  it("the resume command it prints reopens the session on the same backend, where the saved message can be sent again", async () => {
    status = 404;
    body = JSON.stringify({ error: { message: "model 'nosuchmodel' not found", type: "not_found_error" } });
    const first = await run(["chat", "--backend", "ollama", "--model", "nosuchmodel", "hello"]);
    expect(first.status, first.stderr).toBe(1);
    const resume = /After the fix, `(omega chat --session \S+ --backend ollama --model nosuchmodel)` reopens it/u.exec(first.stdout)?.[1];
    expect(resume, first.stdout).toBeDefined();
    status = 400;
    body = JSON.stringify({ error: { message: "stub second call", type: "invalid_request_error" } });
    const before = received.length;
    const resumed = await run([...resume!.split(" ").slice(1)], { home: first.home, cwd: first.cwd, input: "/retry\n" });
    expect(resumed.stdout).toContain("resumed session");
    // An interactive session prints a failed turn without the provider's text, so the stub's own record shows that the
    // retried message reached this server again, for the same model.
    const after = received.slice(before);
    const retried = after.filter((entry) => entry.method === "POST" && entry.body.includes("nosuchmodel") && entry.body.includes("hello"));
    expect(retried.length, `${JSON.stringify(after)}\n${resumed.stdout}`).toBeGreaterThan(0);
    expect(resumed.stdout).toContain("Turn failed.");
    expect(resumed.stdout).not.toContain("Echo: hello");
  }, 150_000);
});
