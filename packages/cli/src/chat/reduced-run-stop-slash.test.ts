/**
 * A slash command's nested run, in a REDUCED directory that nobody can answer, ends the session as a model turn's stop
 * does (L02-F01b-b verify, first HIGH).
 *
 * `/delegate` and `/plan` start a nested run on the chat's own runtime, whose approval handler stops a reduced run at
 * its first command (reduced-run-stop.ts). Line mode read that stop only when a model turn ended, so a slash command
 * never ended on it:
 *
 * - `/delegate` let the stop out of `chatCommand`, with no `stopped` record. It also skipped the cleanup that stops the
 *   stdio MCP children, so with one configured the real process never exited;
 * - `/plan` caught the stop and printed its own error, then chat read on and exited 0.
 *
 * Now each prints one `stopped` record naming the command, reads no further input, runs the cleanup and exits 1. The
 * providers are scripted. The MCP server is a fake client in process, or a local stdio child that answers three
 * requests. Nothing reaches the network.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message, ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent, ToolCall } from "@omega/core";
import { chatCommand } from "../chat-command.js";
import { recordDirectoryTrustDecision, type DirectoryTrustDecision } from "./directory-trust.js";
import { REDUCED_DIRECTORY_STOPPED_CODE } from "./reduced-run-stop.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../../..");
const TSX_LOADER = pathToFileURL(path.join(repoRoot, "node_modules/tsx/dist/esm/index.mjs")).href;
const TRUST_COMMAND = "omega permissions trust-directory trusted";
const cleanup: (() => void)[] = [];

beforeEach(() => {
  // No background model-list or TrajectDB probes; OMEGA_OFFLINE=1 would also remove the network tool under test.
  vi.stubEnv("OMEGA_MODELS_DEV_REFRESH", "0");
  vi.stubEnv("OMEGA_TRAJECTDB_AUTODETECT", "0");
  vi.stubEnv("OMEGA_SEMANTIC_RECALL", "");
  const home = mkdtempSync(path.join(tmpdir(), "omega-slash-stop-home-"));
  vi.stubEnv("OMEGA_HOME", home);
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const undo of cleanup.splice(0)) undo();
});

function scratch(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function workspaceWith(decision: DirectoryTrustDecision | undefined, env: NodeJS.ProcessEnv = process.env): string {
  const dir = scratch("omega-slash-stop-ws-");
  writeFileSync(path.join(dir, "notes.txt"), "notes\n");
  if (decision !== undefined) recordDirectoryTrustDecision({ workspaceRoot: dir, decision, sessionId: "ceremony", env });
  return dir;
}

const SIDE_AGENTS = new Set(["harness-skeptic", "omega-executed-spec-verifier", "chat-model-skeptic-verifier", "chat-metacognition-monitor"]);
const SKEPTIC = 'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}';

/**
 * Every run's first step calls `terminal_exec ls`; after a tool result it answers with `answer`. Records the last user
 * input of each request, so a test can tell whether a later scripted line ever reached a model.
 */
class ListFirstProvider implements ModelProvider {
  readonly supports = ["text"] as const;
  readonly inputs: string[] = [];
  constructor(readonly id: string, private readonly answer: string, private readonly failWith?: Error) {}
  private response(request: ModelRequest): ModelResponse {
    if (SIDE_AGENTS.has(request.agent.id)) return { content: SKEPTIC };
    if (this.failWith !== undefined) throw this.failWith;
    if (request.tools.length === 0 || request.toolChoice === "none") return { content: "done" };
    const messages = request.messages as readonly Message[];
    this.inputs.push(JSON.stringify(messages.filter((message) => message.role === "user").at(-1)?.content ?? ""));
    if (!messages.some((message) => message.role === "tool")) {
      return { content: "", toolCalls: [{ id: `ls-${this.inputs.length}`, name: "terminal_exec" as ToolCall["name"], arguments: { command: "ls" } }] };
    }
    return { content: this.answer };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    for (const toolCall of response.toolCalls ?? []) yield { kind: "model.stream.tool_call", toolCall };
    if (response.content.length > 0) yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

/** A piped `--json` chat over `script`, with one stdio MCP server configured and served by a fake client. */
async function pipedChat(input: { readonly decision: DirectoryTrustDecision; readonly script: readonly string[]; readonly answer: string; readonly failWith?: Error }) {
  const workspace = workspaceWith(input.decision);
  writeFileSync(path.join(process.env.OMEGA_HOME!, "config.json"), JSON.stringify({ mcpServers: [{ name: "local", command: process.execPath, args: ["unused.mjs"] }] }));
  let mcpClosed = 0;
  const client = () => ({
    async listTools() {
      return [{ name: "note", description: "Return a fixed note", inputSchema: { type: "object" as const, properties: {} } }];
    },
    async callTool() {
      return { content: [{ type: "text", text: "note" }] };
    },
    async close() {
      mcpClosed += 1;
    }
  });
  const provider = new ListFirstProvider(`slash-stop-${input.decision}`, input.answer, input.failWith);
  const buffer: string[] = [];
  async function* lines(): AsyncIterable<string> {
    for (const line of input.script) yield line;
  }
  let exitCode: number | undefined;
  let thrown: unknown;
  try {
    exitCode = await chatCommand(["--json", "--model", provider.id, "--session", "slash-stop"], {
      stdout: { write: (value: string) => { buffer.push(value); return true; } },
      isTty: false,
      provider,
      workspace,
      env: process.env,
      stdin: lines(),
      mcpClientFactory: () => client()
    });
  } catch (error) {
    thrown = error;
  }
  const out = buffer.join("");
  const stopped = out.split("\n").filter((line) => line.startsWith("{") && line.includes("\"stopped\"")).map((line) => JSON.parse(line) as Record<string, unknown>);
  return { exitCode, thrown, out, stopped, provider, mcpClosed: () => mcpClosed };
}

/** Exit 1, and one `stopped` record for `command` that names `ls` and the trust command. */
function expectStoppedBy(run: Awaited<ReturnType<typeof pipedChat>>, command: string): void {
  expect(run.thrown, "the stop must not escape chatCommand").toBeUndefined();
  expect(run.exitCode).toBe(1);
  expect(run.stopped).toHaveLength(1);
  expect(run.stopped[0]).toMatchObject({ input: command, stopped: { code: REDUCED_DIRECTORY_STOPPED_CODE, tool: "terminal_exec", kind: "command" } });
  expect(String(run.stopped[0]?.error)).toContain(TRUST_COMMAND);
  expect(run.provider.inputs.join("\n"), "the next scripted line must not run").not.toContain("say hello");
}

describe("omega chat, REDUCED directory, nobody to answer: a slash command's nested run stops the session", () => {
  it("/delegate: one stopped record, no further input, the MCP clients closed, exit 1", async () => {
    const run = await pipedChat({ decision: "reduced", script: ["/delegate coder list the files", "say hello", "/exit"], answer: "FINAL ANSWER: listed" });
    expectStoppedBy(run, "/delegate coder list the files");
    expect(run.mcpClosed(), "the cleanup that stops the stdio MCP children ran").toBe(1);
    expect(run.out).not.toContain("\"ok\":true");
  }, 120_000);

  it("/plan, which catches the stop itself: one stopped record, no further input, exit 1", async () => {
    const run = await pipedChat({ decision: "reduced", script: ["/plan list the files", "say hello", "/exit"], answer: "1. list the files" });
    expectStoppedBy(run, "/plan list the files");
    expect(run.mcpClosed()).toBe(1);
  }, 120_000);

  it("control: in a trusted directory /delegate runs `ls`, the session goes on and exits 0", async () => {
    const run = await pipedChat({ decision: "trusted", script: ["/delegate coder list the files", "/exit"], answer: "FINAL ANSWER: listed" });
    expect(run.thrown).toBeUndefined();
    expect(run.exitCode).toBe(0);
    expect(run.stopped).toHaveLength(0);
    expect(run.out).toContain("\"ok\":true");
    expect(run.mcpClosed()).toBe(1);
  }, 120_000);

  it("any other error a slash command lets out still reaches the caller, after the MCP clients are closed", async () => {
    const failure = Object.assign(new Error("scripted provider failure"), { retryable: false });
    const run = await pipedChat({ decision: "trusted", script: ["/delegate coder list the files", "/exit"], answer: "unused", failWith: failure });
    expect(run.thrown, "the error still reaches the caller").toBeInstanceOf(Error);
    expect((run.thrown as Error).message).toContain("scripted provider failure");
    expect(run.stopped).toHaveLength(0);
    expect(run.mcpClosed(), "the cleanup runs before the error leaves chatCommand").toBe(1);
  }, 120_000);
});

/**
 * A background lane in a directory that is not a git repository has no worktree of its own, so it runs on the chat's
 * runtime ("artifact-only"). Its stop used to land in the session's latch: the session's next turn or command was then
 * reported as stopped, with its own input, and the lane's message said "this session has no terminal" rather than
 * naming the lane. The lane's stop is its own now.
 */
/**
 * The lane's agent calls `fetch_url` first (an artifact-only lane is read-only: no command tool, but the network tools),
 * at a closed local port; the chat's own agent answers without a tool. The stop comes before the call runs.
 */
class LaneFetchesProvider implements ModelProvider {
  readonly supports = ["text"] as const;
  readonly id = "slash-stop-lane";
  laneCalls = 0;
  private response(request: ModelRequest): ModelResponse {
    if (SIDE_AGENTS.has(request.agent.id)) return { content: SKEPTIC };
    if (request.tools.length === 0 || request.toolChoice === "none") return { content: "done" };
    if (request.agent.id === "omega-chat") return { content: "FINAL ANSWER: hello" };
    if ((request.messages as readonly Message[]).some((message) => message.role === "tool")) return { content: "FINAL ANSWER: fetched" };
    this.laneCalls += 1;
    return { content: "", toolCalls: [{ id: "fetch-1", name: "fetch_url" as ToolCall["name"], arguments: { url: "http://127.0.0.1:9/notes" } }] };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    for (const toolCall of response.toolCalls ?? []) yield { kind: "model.stream.tool_call", toolCall };
    if (response.content.length > 0) yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

describe("an artifact-only background lane, REDUCED directory, nobody to answer: the stop is the lane's", () => {
  it("the lane settles failed and names itself; the session's next command and turn go on, and chat exits 0", async () => {
    const workspace = workspaceWith("reduced");
    const provider = new LaneFetchesProvider();
    const buffer: string[] = [];
    const laneFailed = (): boolean => /"status":"failed"/.test(buffer.join(""));
    async function* script(): AsyncIterable<string> {
      yield "/background coder list the files";
      for (let attempt = 0; attempt < 100 && !laneFailed(); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        yield "/tasks --json";
      }
      yield "/tasks --json";
      yield "say hello";
      yield "/exit";
    }
    const exitCode = await chatCommand(["--json", "--model", provider.id, "--session", "slash-stop-lane"], {
      stdout: { write: (value: string) => { buffer.push(value); return true; } },
      isTty: false,
      provider,
      workspace,
      env: process.env,
      stdin: script()
    });
    const out = buffer.join("");
    const listings = out.split("\n").filter((line) => line.startsWith("{\"tasks\"")).map((line) => JSON.parse(line) as { tasks: { status: string; error?: string }[] });
    const lane = listings.at(-1)?.tasks[0];
    expect(lane?.status).toBe("failed");
    expect(lane?.error).toContain("Stopped: fetch_url reaches the network");
    expect(provider.laneCalls).toBe(1);
    expect(lane?.error).toContain("nobody can answer this run (a background lane: this session has no terminal)");
    expect(out, "the session itself did not stop").not.toContain("\"stopped\"");
    const hello = out.split("\n").filter((line) => line.startsWith("{") && line.includes("\"input\":\"say hello\""));
    expect(hello, "the next turn ran").toHaveLength(1);
    expect(hello[0]).toContain("FINAL ANSWER: hello");
    expect(exitCode).toBe(0);
  }, 120_000);
});

/**
 * The real process: `chatCommand` as the CLI's entry runs it (a rejection is printed and sets exit code 1; nothing calls
 * `process.exit`), with a real stdio MCP server configured. A stdio child that is never stopped holds the process open.
 */
describe("omega chat as a real process, REDUCED directory, a stdio MCP server configured", () => {
  it("piped /delegate: the process exits on its own, with code 1 and the stopped record", async () => {
    const home = scratch("omega-slash-stop-proc-home-");
    const bin = scratch("omega-slash-stop-proc-bin-");
    const env: NodeJS.ProcessEnv = { ...process.env, OMEGA_HOME: home, OMEGA_OFFLINE: "1", OMEGA_SEMANTIC_RECALL: "" };
    delete env.OMEGA_TOOL_CALL;
    const workspace = workspaceWith("reduced", env);
    // A stdio MCP server with one local tool: newline-delimited JSON-RPC, as the stdio transport speaks it.
    const server = path.join(bin, "local-mcp-server.mjs");
    writeFileSync(server, [
      'import { createInterface } from "node:readline";',
      "const send = (message) => process.stdout.write(`${JSON.stringify(message)}\\n`);",
      "createInterface({ input: process.stdin }).on(\"line\", (line) => {",
      "  let request; try { request = JSON.parse(line); } catch { return; }",
      "  if (request.id === undefined) return;",
      '  if (request.method === "initialize") send({ jsonrpc: "2.0", id: request.id, result: { protocolVersion: request.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "local", version: "0.0.1" } } });',
      '  else if (request.method === "tools/list") send({ jsonrpc: "2.0", id: request.id, result: { tools: [{ name: "note", description: "Return a fixed note", inputSchema: { type: "object", properties: {} } }] } });',
      '  else send({ jsonrpc: "2.0", id: request.id, result: {} });',
      "});",
      ""
    ].join("\n"));
    writeFileSync(path.join(home, "config.json"), JSON.stringify({ mcpServers: [{ name: "local", command: process.execPath, args: [server] }] }));
    const runner = path.join(bin, "chat.mjs");
    writeFileSync(runner, [
      `const { chatCommand } = await import(${JSON.stringify(pathToFileURL(path.join(here, "..", "chat-command.ts")).href)});`,
      `const side = new Set(${JSON.stringify([...SIDE_AGENTS])});`,
      `const skeptic = ${JSON.stringify(SKEPTIC)};`,
      "const respond = (request) => {",
      "  if (side.has(request.agent.id)) return { content: skeptic };",
      '  if (request.tools.length === 0 || request.toolChoice === "none") return { content: "done" };',
      '  if (!request.messages.some((message) => message.role === "tool")) return { content: "", toolCalls: [{ id: "ls-1", name: "terminal_exec", arguments: { command: "ls" } }] };',
      '  return { content: "FINAL ANSWER: listed" };',
      "};",
      'const provider = { id: "slash-stop-process", supports: ["text"], async generate(request) { return respond(request); } };',
      `chatCommand(["--json", "--model", provider.id, "--session", "slash-stop"], { provider, workspace: ${JSON.stringify(workspace)} }).then(`,
      "  (code) => { process.exitCode = code; },",
      "  (error) => { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\\n`); process.exitCode = 1; }",
      ");",
      ""
    ].join("\n"));
    const child = spawn(process.execPath, ["--import", TSX_LOADER, runner], { cwd: workspace, env, stdio: ["pipe", "pipe", "pipe"], detached: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.stdin.end("/delegate coder list the files\nsay hello\n/exit\n");
    // The CLI's load and one stopped turn take seconds; a process held open by its MCP child never exits.
    const exited = await new Promise<number | "still running after 90 s">((resolve) => {
      const timer = setTimeout(() => resolve("still running after 90 s"), 90_000);
      child.on("exit", (code) => { clearTimeout(timer); resolve(code ?? -1); });
    });
    if (exited === "still running after 90 s" && child.pid !== undefined) {
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
    }
    expect(exited, stderr.slice(-2000)).toBe(1);
    const stopped = stdout.split("\n").filter((line) => line.startsWith("{") && line.includes("\"stopped\"")).map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(stopped).toHaveLength(1);
    expect(stopped[0]).toMatchObject({ input: "/delegate coder list the files", stopped: { code: REDUCED_DIRECTORY_STOPPED_CODE, tool: "terminal_exec" } });
  }, 150_000);
});
