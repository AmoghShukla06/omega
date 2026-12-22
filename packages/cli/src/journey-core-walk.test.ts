import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startFakeOpenAIServer, type FakeOpenAIServer, type FakeOpenAITurn } from "@omega/core/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * The core journey's line-mode path, as examples/journeys/core/walk.sh walks it, against a scripted
 * OpenAI-compatible model on 127.0.0.1: a fresh home and a fresh folder holding notes.txt, `omega chat`
 * on the gateway backend with the prompt piped in, then `omega runs list` and the run's trace.
 * The CLI runs from this source tree (tsx), as separate processes; no provider is contacted.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI_ROOT = path.resolve(here, "..");
const ENTRY = path.join(CLI_ROOT, "src", "index.ts");
const TSX_LOADER = createRequire(path.join(CLI_ROOT, "package.json")).resolve("tsx");

interface Ran {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function textOf(message: { content?: unknown }): string {
  if (typeof message.content === "string") return message.content;
  return Array.isArray(message.content)
    ? message.content.map((part: { text?: unknown }) => (typeof part?.text === "string" ? part.text : "")).join(" ")
    : "";
}

function isInlineReminderMessage(message: { role?: string; content?: unknown }): boolean {
  if (message.role !== "user") return false;
  const text = textOf(message).trim();
  return text.startsWith("<system-reminder>") && text.endsWith("</system-reminder>");
}

/** The fake model: a tool call for the user's question, then an answer that quotes the tool's result. */
function answer(body: Record<string, unknown>, n: number): FakeOpenAITurn {
  const messages = Array.isArray(body.messages) ? (body.messages as { role?: string; content?: unknown }[]) : [];
  const tools = Array.isArray(body.tools) ? (body.tools as { function?: { name?: string } }[]).map((tool) => tool.function?.name) : [];
  let lastUser = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role === "user" && !isInlineReminderMessage(message)) {
      lastUser = index;
      break;
    }
  }
  const toolResult = messages.slice(lastUser + 1).reverse().find((message) => message.role === "tool");
  if (toolResult !== undefined) {
    const text = typeof toolResult.content === "string" ? toolResult.content : JSON.stringify(toolResult.content);
    return { content: `notes.txt says: ${text.includes("hello") ? "hello" : "something else"}` };
  }
  if (lastUser >= 0 && tools.includes("file_read")) {
    return { toolCalls: [{ id: `call_read_${n}`, name: "file_read", arguments: { path: "notes.txt" } }] };
  }
  return { content: "ok" };
}

describe("the core journey's line-mode walk", () => {
  let root: string;
  let project: string;
  let env: Record<string, string>;
  let model: FakeOpenAIServer;

  beforeAll(async () => {
    root = mkdtempSync(path.join(tmpdir(), "omega-journey-core-"));
    const home = path.join(root, "home");
    project = path.join(home, "proj");
    for (const dir of [home, project, path.join(root, "brain"), path.join(root, "tmp")]) mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(project, "notes.txt"), "hello\n");
    model = await startFakeOpenAIServer({ fallback: answer });
    env = {
      PATH: [path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
      OMEGA_BRAIN_DIR: path.join(root, "brain"),
      TMPDIR: `${path.join(root, "tmp")}/`,
      TSX_TSCONFIG_PATH: path.join(CLI_ROOT, "tsconfig.json"),
      LANG: "en_US.UTF-8",
      // The custom OpenAI-compatible endpoint, the way the docs configure it for `--backend gateway`.
      OMEGA_MODEL_BASE_URL: model.baseUrl,
      OMEGA_MODEL: "fake-model",
      OMEGA_MODEL_API_KEY: "journey-local-key",
      OMEGA_TRACE_FILE: path.join(project, ".omega", "trace.json"),
      // Loopback only: no update check, no catalog refresh, no local model server.
      OMEGA_NO_UPDATE_CHECK: "1",
      OMEGA_OFFLINE: "1",
      OMEGA_MODELS_DEV_REFRESH: "0",
      OLLAMA_HOST: "127.0.0.1:9"
    };
  });

  const children = new Set<ReturnType<typeof spawn>>();
  afterAll(async () => {
    for (const child of children) child.kill("SIGKILL");
    await model?.close();
    if (root !== undefined) rmSync(root, { recursive: true, force: true });
  });

  function omega(args: readonly string[], stdin = "", childEnv: Record<string, string> = env): Promise<Ran> {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--import", pathToFileURL(TSX_LOADER).href, ENTRY, ...args], {
        cwd: project,
        env: childEnv,
        stdio: ["pipe", "pipe", "pipe"]
      });
      children.add(child);
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
      child.on("error", reject);
      child.on("close", (code) => {
        clearTimeout(timer);
        children.delete(child);
        resolve({ code, stdout, stderr });
      });
      child.stdin.end(stdin);
    });
  }

  it("chats in a fresh folder, shows the tool call, its result and the answer, then finds the run", async () => {
    const chat = await omega(["chat", "--backend", "gateway"], "what is in notes.txt?\n");
    expect(chat.code, chat.stderr).toBe(0);
    const call = chat.stdout.indexOf("◦ read notes.txt");
    const result = chat.stdout.indexOf("→ 1 line\n", call);
    const reply = chat.stdout.indexOf("notes.txt says: hello", result);
    expect(call).toBeGreaterThan(0);
    expect(result).toBeGreaterThan(call);
    expect(reply).toBeGreaterThan(result);
    expect(chat.stdout).toContain("session saved — resume: omega chat --session ");
    const toolTurn = model.requests.find((request) => (request.body.messages ?? []).some((message: { role?: string }) => message.role === "tool"));
    expect(JSON.stringify(toolTurn?.body.messages)).toContain("hello");

    // Then omega runs list shows the chat session with the command that reopens it, and points at the trace.
    const runs = await omega(["runs", "list"]);
    expect(runs.code).toBe(0);
    const lines = runs.stdout.trimEnd().split("\n");
    expect(lines[0]).toBe("(no durable runs in .omega/runs.json)");
    expect(lines[1]).toContain(`chat-sessions.v2${path.sep}`);
    expect(lines[2]).toMatch(/^chat-\S+  saved  \d+ turns?  started \S+  last \S+  open: omega chat --session chat-\S+$/);
    expect(runs.stdout).toContain("omega trace list, then omega trace get <traceId>");
    expect(runs.stderr).not.toContain("chat-sessions.v2");

    // The trace commands as the README shows them: no --trace-file, and no OMEGA_TRACE_FILE in this shell.
    const plainEnv = { ...env };
    delete plainEnv.OMEGA_TRACE_FILE;
    const listed = await omega(["trace", "list", "--json"], "", plainEnv);
    expect(listed.code, listed.stdout).toBe(0);
    const traces = (JSON.parse(listed.stdout) as { traces: { traceId: string }[] }).traces;
    expect(traces).toHaveLength(1);
    const shown = await omega(["trace", "get", traces[0]!.traceId], "", plainEnv);
    expect(shown.code, shown.stderr).toBe(0);
    expect(shown.stdout).toMatch(/  tool\.started  file_read\n/);
    expect(shown.stdout).toMatch(/  tool\.finished  file_read ok\n/);
    expect(shown.stdout).toMatch(/  run\.finished\n/);
  }, 300_000);
});
