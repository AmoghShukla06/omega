import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { directoryTrustStorePath, recordDirectoryTrustDecision } from "./directory-trust.js";

/**
 * input-source.ts through a real PTY: the readline line source only runs when stdin is a terminal, so
 * these drive a real `omega chat --classic` child under a pseudo-terminal (scripts/tui-e2e/line_mode_pty.py):
 * Tab completion, the Ctrl-X Ctrl-E external-editor round trip, an editor that fails, and history recall.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(here, "../../dist/index.js");
const DRIVER = path.resolve(here, "../../scripts/tui-e2e/line_mode_pty.py");

interface DriveOptions {
  readonly trusted?: boolean;
  readonly args?: readonly string[];
  readonly config?: Record<string, unknown>;
}

function setup(options: DriveOptions = {}): { ws: string; home: string; root: string } {
  const root = mkdtempSync(path.join(tmpdir(), "omega-line-pty-"));
  const ws = path.join(root, "ws");
  const home = path.join(root, "home");
  mkdirSync(path.join(ws, ".omega"), { recursive: true });
  mkdirSync(home);
  writeFileSync(path.join(ws, ".omega", "chat.config.json"), JSON.stringify(options.config ?? {
    backend: "echo", model: "echo", setup: { completedAt: "2026-06-20T00:00:00.000Z", smokePreference: "local-no-secret" }
  }));
  // The operator trusted this workspace: an undecided directory stops at the trust card before the first prompt.
  // The PTY child runs with HOME=<home> and no OMEGA_HOME, so its Omega home is <home>/.omega.
  if (options.trusted !== false) recordDirectoryTrustDecision({ workspaceRoot: ws, decision: "trusted", sessionId: "fixture-trusted", env: { OMEGA_HOME: path.join(home, ".omega") } });
  return { ws, home, root };
}

interface DriveResult { ok: boolean; failedWait: string | null; exitStatus: number | null; transcript: string; home: string }

function drive(steps: unknown[], env: Record<string, string> = {}, options: DriveOptions = {}): DriveResult {
  const { ws, home } = setup(options);
  const result = spawnSync("python3", ["-I", DRIVER, CLI, ws, home, JSON.stringify(steps)], {
    encoding: "utf8",
    timeout: 120_000,
    env: {
      PATH: process.env.PATH ?? "",
      LINE_PTY_ENV: JSON.stringify(env),
      ...(options.args !== undefined ? { LINE_PTY_ARGS: JSON.stringify(options.args) } : {})
    }
  });
  return { ...(JSON.parse(result.stdout) as Omit<DriveResult, "home">), home };
}

/**
 * A local OpenAI-compatible model in its own process (the PTY driver blocks this one): it answers
 * `Stub: <text>`, but a message containing `slow-turn` gets response headers and then nothing.
 */
const STUB_MODEL_SERVER = `
const http = require("node:http");
const server = http.createServer((req, res) => {
  if (req.method === "GET") {
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify({ object: "list", data: [{ id: "stub-model", object: "model", created: 0, owned_by: "stub" }] }));
  }
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    const body = JSON.parse(raw || "{}");
    const users = (body.messages || []).filter((m) => m.role === "user");
    const last = users[users.length - 1];
    const text = typeof last?.content === "string" ? last.content : (last?.content || []).map((p) => p.text || "").join("");
    const slow = text.includes("slow-turn");
    if (body.stream) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (slow) return res.flushHeaders();
      const chunk = (delta, finish) => "data: " + JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "stub-model", choices: [{ index: 0, delta, finish_reason: finish }] }) + "\\n\\n";
      res.write(chunk({ role: "assistant", content: "Stub: " + text }, null));
      res.write(chunk({}, "stop"));
      return res.end("data: [DONE]\\n\\n");
    }
    if (slow) return;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ id: "c", object: "chat.completion", created: 0, model: "stub-model",
      choices: [{ index: 0, message: { role: "assistant", content: "Stub: " + text }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
  });
});
server.listen(0, "127.0.0.1", () => console.log(String(server.address().port)));
`;

/**
 * A local Anthropic-style model with the API's own rule: an earlier message with no text is a 400. A message containing
 * `silent-turn` gets response headers and then nothing; `cut-turn` gets some text and then nothing.
 */
const STUB_ANTHROPIC_SERVER = `
const http = require("node:http");
const textOf = (content) => typeof content === "string" ? content : (content || []).map((p) => p.text || "").join("");
const server = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    const body = JSON.parse(raw || "{}");
    const messages = body.messages || [];
    if (messages.slice(0, -1).some((m) => textOf(m.content) === "")) {
      res.writeHead(400, { "content-type": "application/json" });
      return res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "messages: all messages must have non-empty content except for the optional final assistant message" } }));
    }
    const text = messages.length === 0 ? "" : textOf(messages[messages.length - 1].content);
    const reply = "Stub: " + text;
    const usage = { input_tokens: 1, output_tokens: 1 };
    if (!body.stream) {
      if (/(silent|cut)-turn/.test(text)) return;
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({ id: "m", type: "message", role: "assistant", model: body.model, content: [{ type: "text", text: reply }], stop_reason: "end_turn", usage }));
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (text.includes("silent-turn")) return res.flushHeaders();
    const send = (event) => res.write("event: " + event.type + "\\ndata: " + JSON.stringify(event) + "\\n\\n");
    send({ type: "message_start", message: { id: "m", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, usage } });
    send({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
    send({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: reply } });
    if (text.includes("cut-turn")) return;
    send({ type: "content_block_stop", index: 0 });
    send({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage });
    send({ type: "message_stop" });
    res.end();
  });
});
server.listen(0, "127.0.0.1", () => console.log(String(server.address().port)));
`;

async function withStubModel<T>(run: (baseUrl: string) => T, script = STUB_MODEL_SERVER): Promise<T> {
  const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "inherit"] });
  try {
    const port = await new Promise<string>((resolve, reject) => {
      child.stdout.once("data", (data: Buffer) => resolve(data.toString().trim()));
      child.once("exit", () => reject(new Error("stub model server exited")));
    });
    return run(`http://127.0.0.1:${port}/v1`);
  } finally {
    child.kill();
  }
}

describe("interactive line source (real PTY)", () => {
  it("completes a slash command on Tab, lists candidates on a second Tab, and recalls history with Up", () => {
    const run = drive([
      ["wait", "complete", 60], ["sleep", 1.5],
      ["send", "/statusl\t"], ["wait", "/statusline", 5],       // only completion can produce 'ine'
      ["send", "\u0015"],
      // second Tab lists every candidate; /stats (an alias of /usage) is one only the list can print (TUI-B09: /stickers, which
      // this used to wait for, is retired and no longer completes)
      ["send", "/st\t"], ["sleep", 0.5], ["send", "\t"], ["wait", "/stats", 5],
      ["send", "\u0015"],
      ["send", "first line\r"], ["wait", "Echo: first line", 20],
      ["send", "\u001b[A"], ["send", "\r"], ["wait", "Echo: first line", 20], // Up recalls it, Enter resubmits
      ["send", "/exit\r"], ["wait", "ended", 20]
    ]);
    expect(run.failedWait).toBeNull();
    expect(run.ok).toBe(true);
    expect(run.transcript.match(/Echo: first line/g)?.length).toBeGreaterThanOrEqual(2);
  }, 150_000);

  it("Ctrl-X Ctrl-E round-trips the current line through $EDITOR and submits the edited text", () => {
    const { ws, home, root } = setup();
    const editor = path.join(root, "fake-editor.sh");
    writeFileSync(editor, "#!/bin/sh\nprintf 'edited in the editor' > \"$1\"\n");
    chmodSync(editor, 0o755);
    const result = spawnSync("python3", ["-I", DRIVER, CLI, ws, home, JSON.stringify([
      ["wait", "complete", 60], ["sleep", 1.5],
      ["send", "draft text"], ["send", "\u0018\u0005"],
      ["sleep", 1.5], ["send", "\r"], ["wait", "Echo: edited in the editor", 20],
      ["send", "/exit\r"], ["wait", "ended", 20]
    ])], { encoding: "utf8", timeout: 120_000, env: { PATH: process.env.PATH ?? "", LINE_PTY_ENV: JSON.stringify({ EDITOR: editor, VISUAL: "" }) } });
    const run = JSON.parse(result.stdout) as { ok: boolean; failedWait: string | null; transcript: string };
    expect(run.failedWait).toBeNull();
    expect(run.transcript).not.toContain("Echo: draft text");
  }, 150_000);

  it("a missing editor leaves the typed line intact", () => {
    const run = drive([
      ["wait", "complete", 60], ["sleep", 1.5],
      ["send", "keep me"], ["send", "\u0018\u0005"], ["sleep", 1], ["send", "\r"],
      ["wait", "Echo: keep me", 20], ["send", "/exit\r"], ["wait", "ended", 20]
    ], { EDITOR: "/nonexistent/editor-xyz", VISUAL: "" });
    expect(run.failedWait).toBeNull();
    expect(run.transcript).toContain("Echo: keep me");
  }, 150_000);

  it("Ctrl-C stops a running ! command and keeps the chat open", () => {
    const run = drive([
      ["wait", "complete", 60], ["sleep", 1.5],
      ["send", "! sleep 30\r"], ["wait", "running sleep 30", 20], ["sleep", 1],
      ["send", "\u0003"], ["sleep", 1],
      ["send", "still here\r"], ["wait", "Echo: still here", 20],
      ["send", "/exit\r"], ["wait", "ended", 20]
    ]);
    expect(run.failedWait).toBeNull();
    expect(run.transcript).not.toContain("exit 0");
  }, 150_000);

  it("Ctrl-C at a ! command's risk confirmation cancels it and keeps the chat open", () => {
    const run = drive([
      ["wait", "complete", 60], ["sleep", 1.5],
      ["send", "! chmod -R 777 .\r"], ["wait", "world_writable_chmod", 20], ["sleep", 3],
      ["send", "\u0003"], ["wait", "not run", 10], ["sleep", 1],
      ["send", "still here\r"], ["wait", "Echo: still here", 20],
      ["send", "/exit\r"], ["wait", "ended", 20]
    ]);
    expect(run.failedWait).toBeNull();
    expect(run.transcript).not.toContain("exit 0");
  }, 150_000);

  it("Ctrl-C during a model turn interrupts the turn and the next prompt still works", async () => {
    const run = await withStubModel((baseUrl) => drive([
      ["wait", "complete", 60], ["sleep", 1.5],
      ["send", "first t1\r"], ["wait", "Stub: first t1", 30],
      ["send", "slow-turn t2\r"], ["sleep", 3],
      ["send", "\u0003"], ["wait", "interrupted", 15], ["sleep", 1],
      // The reply after an interrupt carries a steering preamble before the typed text.
      ["send", "after t3\r"], ["wait", "Stub: ", 30], ["wait", "Next:", 10],
      ["send", "/exit\r"], ["wait", "ended", 20]
    ], { OMEGA_MODEL_BASE_URL: baseUrl, OMEGA_MODEL_API_KEY: "stub-key", OMEGA_MODEL: "stub-model" }, {
      args: ["--backend", "gateway", "--model", "stub-model"],
      config: { backend: "gateway", model: "stub-model", setup: { completedAt: "2026-06-20T00:00:00.000Z", smokePreference: "local-no-secret" } }
    }));
    expect(run.failedWait).toBeNull();
    expect(run.transcript).not.toContain("Stub: slow-turn");
    expect(run.transcript.slice(run.transcript.indexOf("interrupted — stopped mid-turn"))).toMatch(/Stub: [\s\S]*after t3/u);
  }, 150_000);

  it.each([
    ["Ctrl-C before the answer has text", "silent-turn", "\u0003"],
    ["Ctrl-C after some text arrived", "cut-turn", "\u0003"],
    ["/stop", "silent-turn", "/stop\r"]
  ])("%s: a provider that refuses empty messages answers the next prompt", async (_name, first, stop) => {
    const run = await withStubModel((baseUrl) => drive([
      ["wait", "complete", 60], ["sleep", 1.5],
      ["send", `${first} t1\r`], ["sleep", 4],
      ["send", stop], ["wait", "interrupted", 15], ["sleep", 1],
      ["send", "after t2\r"], ["wait", "Next:", 40],
      ["send", "/exit\r"], ["wait", "ended", 20]
    ], { ANTHROPIC_BASE_URL: baseUrl.replace(/\/v1$/u, ""), ANTHROPIC_API_KEY: "stub-key" }, {
      args: ["--backend", "anthropic", "--model", "claude-sonnet-4-6"],
      config: { backend: "anthropic", model: "claude-sonnet-4-6", setup: { completedAt: "2026-06-20T00:00:00.000Z", smokePreference: "local-no-secret" } }
    }), STUB_ANTHROPIC_SERVER);
    expect(run.transcript).not.toContain("Turn failed");
    expect(run.transcript.slice(run.transcript.indexOf("interrupted — stopped mid-turn"))).toMatch(/Stub: [\s\S]*after t2/u);
    expect(run.failedWait).toBeNull();
  }, 150_000);

  it("Ctrl-C during /compact stops the compaction and keeps the chat open", async () => {
    const turns = Array.from({ length: 6 }, (_, i) => [
      ["send", `count-me ${i} ${"word ".repeat(60)}\r`], ["wait", "Next:", 30], ["sleep", 0.5]
    ]).flat();
    const run = await withStubModel((baseUrl) => drive([
      ["wait", "complete", 60], ["sleep", 1.5], ...turns,
      ["send", "/compact keep slow-turn\r"], ["wait", "Compacting", 20], ["sleep", 2],
      ["send", "\u0003"], ["wait", "/compact stopped", 10], ["sleep", 1],
      ["send", "count-me again\r"], ["wait", "Next:", 30],
      ["send", "/exit\r"], ["wait", "ended", 20]
    ], { OMEGA_MODEL_BASE_URL: baseUrl, OMEGA_MODEL_API_KEY: "stub-key", OMEGA_MODEL: "stub-model" }, {
      args: ["--backend", "gateway", "--model", "stub-model"],
      config: { backend: "gateway", model: "stub-model", setup: { completedAt: "2026-06-20T00:00:00.000Z", smokePreference: "local-no-secret" } }
    }));
    expect(run.failedWait).toBeNull();
  }, 150_000);

  it("Ctrl-C at the idle prompt ends the chat with exit status 130", () => {
    const run = drive([
      ["wait", "complete", 60], ["sleep", 1.5],
      ["send", "\u0003"], ["exit", 20]
    ]);
    expect(run.failedWait).toBeNull();
    expect(run.exitStatus).toBe(130);
  }, 150_000);

  it("an undecided folder asks for trust before the first prompt and, left undecided, runs the line source reduced", () => {
    const run = drive([
      ["wait", "Trust this folder?", 60], ["sleep", 0.5],
      ["send", "\r"], ["wait", "complete", 60], ["sleep", 1.5],
      ["send", "hello\r"], ["wait", "Echo: hello", 20],
      ["send", "/exit\r"], ["wait", "ended", 20]
    ], {}, { trusted: false });
    expect(run.failedWait).toBeNull();
    expect(run.ok).toBe(true);
    expect(run.transcript).toContain("this folder stays undecided, so this session runs reduced (nothing saved)");
    expect(run.transcript).toContain("Project chat config setup.completedAt, setup.smokePreference not used: this directory is not trusted");
    expect(run.transcript).toContain("this directory is running REDUCED (directory trust)");
    expect(run.transcript.indexOf("Trust this folder?")).toBeLessThan(run.transcript.indexOf("Echo: hello"));
    expect(existsSync(directoryTrustStorePath({ OMEGA_HOME: path.join(run.home, ".omega") }))).toBe(false);
  }, 150_000);
});
