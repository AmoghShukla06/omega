/**
 * item 2 — a turn that wrote files through the shell carries no diff, so /undo cannot revert it. /undo
 * must say so and revert nothing, never revert the older file-tool turn while saying "from the last turn".
 * Drives the full-screen controller's `undoEdits` over two real turns: turn 1 writes `a.txt` with `file_write`,
 * turn 2 writes `b.txt` with a shell heredoc whose result carries the runtime's argv `evidence.commandLine`.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ToolCall,
} from "@omega/core";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import {
  AUTOMATIC_CONTINUATION_PROGRESS_LABEL,
  createLiveTuiController,
} from "./tui/live-controller.js";
import type { TuiEventHandlers } from "./tui/types.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length > 0) cleanup.pop()!();
});

function hermeticOmegaHome(): void {
  const home = mkdtempSync(path.join(tmpdir(), "omega-undo-shell-home-"));
  const prior = process.env.OMEGA_HOME;
  process.env.OMEGA_HOME = home;
  cleanup.push(() => {
    if (prior === undefined) delete process.env.OMEGA_HOME;
    else process.env.OMEGA_HOME = prior;
    rmSync(home, { recursive: true, force: true });
  });
}

function tempWorkspace(git: boolean): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-undo-shell-ws-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  if (git) {
    const run = (args: readonly string[]) =>
      execFileSync("git", ["-C", dir, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    run(["init", "--quiet"]);
    run(["config", "user.email", "undo@example.invalid"]);
    run(["config", "user.name", "Undo shell test"]);
    run(["commit", "--allow-empty", "--quiet", "-m", "fixture"]);
  }
  return dir;
}

const HEREDOC = "cat > b.txt <<'EOF'\ntwo\nEOF";

const SKEPTIC_VERDICT =
  'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}';

function isReviewer(request: ModelRequest): boolean {
  return /skeptic|verifier|monitor|critic/u.test(request.agent.id);
}

function messageText(content: unknown): string {
  return typeof content === "string" ? content : JSON.stringify(content ?? "");
}

/** The latest user request naming one of `markers` (gate and steering messages in between are skipped). */
function currentStep(request: ModelRequest, markers: readonly string[]): string | undefined {
  for (let i = request.messages.length - 1; i >= 0; i -= 1) {
    const message = request.messages[i]!;
    if (message.role !== "user") continue;
    const text = messageText(message.content);
    const hit = markers.find((marker) => text.includes(marker));
    if (hit !== undefined) return hit;
  }
  return undefined;
}

function toolRan(request: ModelRequest, callId: string): boolean {
  return request.messages.some(
    (message) => message.role === "tool" && JSON.stringify(message).includes(callId),
  );
}

/** Turn 1 asks for a file_write of a.txt, turn 2 for a bash heredoc that writes b.txt. */
class TwoTurnProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  private response(request: ModelRequest): ModelResponse {
    if (isReviewer(request)) return { content: SKEPTIC_VERDICT };
    if (JSON.stringify(request.messages).includes("continuation]"))
      return { content: "FINAL ANSWER: done" };
    const step = currentStep(request, ["turn one", "turn two"]);
    if (step === "turn two") {
      if (toolRan(request, "shell-b")) return { content: "FINAL ANSWER: done" };
      return {
        content: "",
        toolCalls: [
          {
            id: "shell-b",
            name: "terminal_exec" as ToolCall["name"],
            arguments: { command: "bash", args: ["-lc", HEREDOC] },
          },
        ],
      };
    }
    if (toolRan(request, "write-a")) return { content: "FINAL ANSWER: done" };
    return {
      content: "",
      toolCalls: [
        {
          id: "write-a",
          name: "file_write" as ToolCall["name"],
          arguments: { path: "a.txt", content: "one\n" },
        },
      ],
    };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    if (response.content.length > 0)
      yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

/** Turn 1 writes a.txt, turn 2 reads a file that is not there. Both calls have the same id, as some servers send. */
class SameIdProvider extends TwoTurnProvider {
  override async generate(request: ModelRequest): Promise<ModelResponse> {
    if (isReviewer(request)) return { content: SKEPTIC_VERDICT };
    const step = currentStep(request, ["turn one", "turn two"]);
    const at = request.messages
      .map((message) => message.role === "user" && messageText(message.content).includes(step ?? ""))
      .lastIndexOf(true);
    if (step === undefined || request.messages.slice(at).some((message) => message.role === "tool"))
      return { content: "FINAL ANSWER: done" };
    const [name, args] =
      step === "turn one"
        ? ["file_write", { path: "a.txt", content: "one\n" }]
        : ["file_read", { path: "missing.txt" }];
    return {
      content: "",
      toolCalls: [{ id: "call_0", name: name as ToolCall["name"], arguments: args as ToolCall["arguments"] }],
    };
  }
  override async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = await this.generate(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    if (response.content.length > 0)
      yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

/** Turn 1's file_write has these arguments too. */
class WriteProvider extends TwoTurnProvider {
  constructor(private readonly extra: ToolCall["arguments"]) {
    super();
  }
  override async generate(request: ModelRequest): Promise<ModelResponse> {
    const response = await super.generate(request);
    return {
      ...response,
      ...(response.toolCalls !== undefined
        ? {
            toolCalls: response.toolCalls.map((call) =>
              call.id === "write-a" ? { ...call, arguments: { ...call.arguments, ...this.extra } } : call,
            ),
          }
        : {}),
    };
  }
  override async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = await this.generate(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    if (response.content.length > 0)
      yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

async function twoTurns(git: boolean, existing?: Buffer, provider: ModelProvider = new TwoTurnProvider(), file = "a.txt", flags: readonly string[] = []) {
  hermeticOmegaHome();
  const workspace = tempWorkspace(git);
  if (existing !== undefined) writeFileSync(path.join(workspace, file), existing);
  recordDirectoryTrustDecision({
    workspaceRoot: workspace,
    decision: "trusted",
    sessionId: "ceremony",
    env: process.env,
  });
  const messages: string[] = [];
  const summaries: string[] = [];
  const settled: unknown[] = [];
  const controller = createLiveTuiController({
    io: {
      provider,
      memory: new InMemoryMemoryStore(),
      workspace,
      env: process.env,
    },
    args: [
      "--model",
      "fixture",
      "--session",
      `undo-shell-${git ? "git" : "nogit"}`,
      "--max-retries",
      "0",
      "--no-society-auto",
      ...flags,
    ],
    workspaceRoot: workspace,
  });
  const handlers: TuiEventHandlers = {
    onMessage: (message) => {
      messages.push(message.text);
    },
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: (tool) => {
      if (tool.summary !== undefined) summaries.push(tool.summary);
    },
    onThinking: () => {},
    onStatus: (status) => {
      if ((status as { settledTurn?: boolean }).settledTurn === true) settled.push(status);
    },
    onApproval: (request) => {
      void controller.resolveApproval(request.id, "once");
    },
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {},
  };
  await controller.start(handlers);
  controller.setWorkflowMode?.("direct");
  controller.submit("turn one: write a.txt");
  await vi.waitFor(() => expect(settled.length).toBeGreaterThanOrEqual(1), { timeout: 30_000 });
  controller.submit("turn two: write b.txt with the shell");
  await vi.waitFor(() => expect(settled.length).toBeGreaterThanOrEqual(2), { timeout: 30_000 });
  cleanup.push(() => controller.stop());
  return { controller, workspace, messages, summaries };
}

describe("/undo after a turn that wrote files through the shell", () => {
  for (const git of [true, false]) {
    it(`${git ? "in a Git repo" : "outside Git"}: says it cannot revert the shell turn and leaves turn 1's file alone`, async () => {
      const { controller, workspace, messages } = await twoTurns(git);
      const a = path.join(workspace, "a.txt");
      const b = path.join(workspace, "b.txt");
      expect(readFileSync(a, "utf8")).toBe("one\n");
      expect(readFileSync(b, "utf8")).toBe("two\n");

      const before = messages.length;
      controller.undoEdits!();
      const reply = messages.slice(before).join("\n");
      expect(reply).toContain("couldn't undo the last turn");
      expect(reply).toContain("b.txt");
      expect(reply).toContain("Nothing was reverted");
      expect(reply).not.toMatch(/from the last turn ·|↩ (restored|removed|undid)/u);
      // Turn 1's file_write is untouched, and the shell-written file is still there.
      expect(readFileSync(a, "utf8")).toBe("one\n");
      expect(readFileSync(b, "utf8")).toBe("two\n");

      // A second /undo steps past the shell turn and reverts turn 1's file_write.
      const second = messages.length;
      controller.undoEdits!();
      expect(messages.slice(second).join("\n")).toMatch(
        /↩ (removed a\.txt|restored a\.txt|undid 1 file change)/u,
      );
      expect(existsSync(a)).toBe(false);
      expect(readFileSync(b, "utf8")).toBe("two\n");
    }, 90_000);
  }

  it("keeps a good edit when a later call with the same id fails", async () => {
    const { controller, workspace, messages } = await twoTurns(false, undefined, new SameIdProvider());
    expect(readFileSync(path.join(workspace, "a.txt"), "utf8")).toBe("one\n");
    const before = messages.length;
    controller.undoEdits!();
    expect(messages.slice(before).join("\n")).toContain("removed a.txt");
    expect(existsSync(path.join(workspace, "a.txt"))).toBe(false);
  }, 90_000);

  it("has nothing to undo for a file_write the tool refused", async () => {
    // Turn 1's four bytes would delete most of this file, so file_write refuses them after the approval.
    const existing = "a line of the file that is already there\n".repeat(200);
    const { controller, workspace, messages, summaries } = await twoTurns(false, Buffer.from(existing));
    expect(summaries).toContain("refused, nothing written");
    expect(summaries.filter((summary) => summary.startsWith("wrote"))).toEqual([]);
    const before = messages.length;
    controller.undoEdits!(); // steps past the shell turn
    controller.undoEdits!();
    controller.redoEdits!();
    const reply = messages.slice(before).join("\n");
    expect(reply).not.toMatch(/(restored|removed|reapplied) a\.txt/u);
    expect(readFileSync(path.join(workspace, "a.txt"), "utf8")).toBe(existing);
  }, 90_000);

  it.each([
    ["an append it refused", "a.txt", Buffer.from("caf\u00e9\n", "latin1"), { mode: "append" }, undefined],
    ["a write to a protected file", ".env", Buffer.from("KEPT=1\n"), {}, undefined],
    ["an append it made", "a.txt", Buffer.from("caf\u00e9\n", "utf8"), { mode: "append" }, "caf\u00e9\none\n"],
  ])("gives back the file of %s as it was", async (_what, name, existing, extra, appended) => {
    const provider = new WriteProvider({ path: name, ...extra });
    const { controller, workspace, messages } = await twoTurns(false, existing, provider, name);
    const file = path.join(workspace, name);
    expect(readFileSync(file).equals(appended === undefined ? existing : Buffer.from(appended, "utf8"))).toBe(true);
    const before = messages.length;
    controller.undoEdits!(); // steps past the shell turn
    controller.undoEdits!();
    const reply = messages.slice(before).join("\n");
    if (appended !== undefined) expect(reply).toContain(`restored ${name}`);
    else for (const word of ["restored", "removed"]) expect(reply).not.toContain(`${word} ${name}`);
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file).equals(existing)).toBe(true);
  }, 90_000);

  const latin1 = Buffer.from("caf\u00e9\n", "latin1");
  it("gives back the bytes of a Latin-1 file a write replaced", async () => {
    const { controller, workspace, messages } = await twoTurns(false, latin1);
    const file = path.join(workspace, "a.txt");
    expect(readFileSync(file, "utf8")).toBe("one\n");
    controller.undoEdits!(); // steps past the shell turn
    controller.undoEdits!();
    expect(messages.at(-1)).toContain("restored a.txt");
    expect(readFileSync(file).equals(latin1)).toBe(true);
    controller.redoEdits!();
    expect(readFileSync(file, "utf8")).toBe("one\n");
  }, 90_000);

  it("leaves a file alone that somebody changed after the write, and with --force keeps a copy of it", async () => {
    const { controller, workspace, messages } = await twoTurns(false, Buffer.from("old\n"));
    const file = path.join(workspace, "a.txt");
    writeFileSync(file, "one\nmine\n");
    controller.undoEdits!(); // steps past the shell turn
    controller.undoEdits!();
    expect(messages.at(-1)).toContain("couldn't undo a.txt: the file is not as Omega left it, so nothing was changed");
    expect(readFileSync(file, "utf8")).toBe("one\nmine\n");
    controller.undoEdits!(true);
    const copy = /\.omega\/undo-copies\/\S+-a\.txt/u.exec(messages.at(-1) ?? "")?.[0];
    expect(readFileSync(path.join(workspace, copy ?? "no copy"), "utf8")).toBe("one\nmine\n");
    expect(readFileSync(file, "utf8")).toBe("old\n");
    writeFileSync(file, "mine\n");
    controller.redoEdits!();
    expect(messages.at(-1)).toContain("couldn't redo a.txt: the file is not as Omega left it");
    expect(readFileSync(file, "utf8")).toBe("mine\n");
    controller.redoEdits!(true);
    expect(readFileSync(file, "utf8")).toBe("one\n");
  }, 90_000);

  it("leaves an empty file empty when only a diff holds the change", async () => {
    const { controller, workspace } = await twoTurns(true, Buffer.from(""), undefined, "a.txt", ["--dangerously-allow-all-tools"]);
    const file = path.join(workspace, "a.txt");
    expect(readFileSync(file, "utf8")).toBe("one\n");
    controller.undoEdits!();
    controller.undoEdits!();
    expect(readFileSync(file, "utf8")).toBe("");
    controller.redoEdits!();
    expect(readFileSync(file, "utf8")).toBe("one\n");
  }, 90_000);

  it("changes nothing when only a diff holds the old text and that was not UTF-8", async () => {
    const { controller, workspace, messages } = await twoTurns(true, latin1, undefined, "a.txt", ["--dangerously-allow-all-tools"]);
    const file = path.join(workspace, "a.txt");
    expect(readFileSync(file, "utf8")).toBe("one\n");
    controller.undoEdits!();
    controller.undoEdits!();
    expect(messages.at(-1)).toContain("couldn't undo a.txt: its old content cannot be rebuilt exactly");
    expect(readFileSync(file, "utf8")).toBe("one\n");
  }, 90_000);
});

/**
 * A coding turn: edit parser.js, run a test command, answer "Fixed …" — then Omega's completion audit asks again
 * (fresh context) and gets the final answer.
 */
class FixThenAuditProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  auditCalls = 0;
  private response(request: ModelRequest): ModelResponse {
    if (isReviewer(request)) return { content: SKEPTIC_VERDICT };
    if (JSON.stringify(request.messages).includes("[implementation completion continuation]")) {
      this.auditCalls += 1;
      return { content: "FINAL ANSWER: parser.js is fixed; the audit found nothing missing." };
    }
    if (JSON.stringify(request.messages).includes("continuation]"))
      return { content: "FINAL ANSWER: parser.js is fixed." };
    if (!toolRan(request, "edit-parser")) {
      return {
        content: "",
        toolCalls: [
          {
            id: "edit-parser",
            name: "file_write" as ToolCall["name"],
            arguments: {
              path: "parser.js",
              content: "export const parse = (s) => s.split(',');\n",
            },
          },
        ],
      };
    }
    if (!toolRan(request, "run-tests")) {
      return {
        content: "",
        toolCalls: [
          {
            id: "run-tests",
            name: "terminal_exec" as ToolCall["name"],
            arguments: { command: "bash", args: ["-lc", "test -f parser.js"] },
          },
        ],
      };
    }
    return { content: "Fixed parser.js. All tests now pass." };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    if (response.content.length > 0)
      yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

/** An exact-answer draft with no executor evidence: the host withholds it, so it must never settle or be labelled. */
class ExactDraftProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  calls = 0;
  private response(request: ModelRequest): ModelResponse {
    if (isReviewer(request)) return { content: SKEPTIC_VERDICT };
    this.calls += 1;
    return { content: this.calls === 1 ? "Fixed: 12 papers met it." : "FINAL ANSWER: 12" };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    if (response.content.length > 0)
      yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

async function oneTurn(provider: ModelProvider, task: string, session: string) {
  hermeticOmegaHome();
  const workspace = tempWorkspace(true);
  recordDirectoryTrustDecision({
    workspaceRoot: workspace,
    decision: "trusted",
    sessionId: "ceremony",
    env: process.env,
  });
  const log: Array<{ readonly role: string; readonly text: string }> = [];
  let settled = 0;
  const controller = createLiveTuiController({
    io: { provider, memory: new InMemoryMemoryStore(), workspace, env: process.env },
    args: ["--model", "fixture", "--session", session, "--max-retries", "0", "--no-society-auto"],
    workspaceRoot: workspace,
  });
  cleanup.push(() => controller.stop());
  await controller.start({
    onMessage: (message) => {
      log.push({ role: message.role, text: message.text });
    },
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (status) => {
      if ((status as { settledTurn?: boolean }).settledTurn === true) settled += 1;
    },
    onApproval: (request) => {
      void controller.resolveApproval(request.id, "once");
    },
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {},
  });
  controller.setWorkflowMode?.("direct");
  controller.submit(task);
  await vi.waitFor(() => expect(settled).toBeGreaterThanOrEqual(1), { timeout: 30_000 });
  return log;
}

describe('item 3: a coding turn\'s interim "Fixed" is labelled as progress', () => {
  it("settles the interim answer as its own block, labels it, and the audit's answer follows as the result", async () => {
    const provider = new FixThenAuditProvider();
    const log = await oneTurn(
      provider,
      "Fix the bug in parser.js: parse should split on commas.",
      "progress-label",
    );
    expect(provider.auditCalls).toBe(1);
    const labelAt = log.findIndex(
      (entry) => entry.role === "system" && entry.text === AUTOMATIC_CONTINUATION_PROGRESS_LABEL,
    );
    expect(labelAt).toBeGreaterThan(0);
    expect(log[labelAt - 1]).toEqual({
      role: "assistant",
      text: "Fixed parser.js. All tests now pass.",
    });
    const finalAt = log.findIndex(
      (entry, index) =>
        index > labelAt &&
        entry.role === "assistant" &&
        entry.text.includes("the audit found nothing missing"),
    );
    expect(finalAt).toBeGreaterThan(labelAt);
    expect(log[finalAt]!.text).not.toContain("Fixed parser.js. All tests now pass.");
    expect(
      log.filter((entry) => entry.text === AUTOMATIC_CONTINUATION_PROGRESS_LABEL),
    ).toHaveLength(1);
  }, 90_000);

  it("never settles or labels an exact-answer draft the host may withhold", async () => {
    const provider = new ExactDraftProvider();
    const log = await oneTurn(
      provider,
      "How many papers met the recommendation?",
      "progress-label-exact",
    );
    expect(provider.calls).toBeGreaterThanOrEqual(2);
    expect(log.some((entry) => entry.text === AUTOMATIC_CONTINUATION_PROGRESS_LABEL)).toBe(false);
    expect(
      log.some(
        (entry) => entry.role === "assistant" && entry.text.includes("Fixed: 12 papers met it."),
      ),
    ).toBe(false);
  }, 90_000);
});

/** One turn that rewrites an existing 40-line file with two lines changed, through `file_write`. */
class EditExistingProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  constructor(private readonly content: string) {}
  private response(request: ModelRequest): ModelResponse {
    if (isReviewer(request)) return { content: SKEPTIC_VERDICT };
    if (JSON.stringify(request.messages).includes("continuation]"))
      return { content: "FINAL ANSWER: done" };
    if (toolRan(request, "edit-app")) return { content: "FINAL ANSWER: done" };
    return {
      content: "",
      toolCalls: [
        {
          id: "edit-app",
          name: "file_write" as ToolCall["name"],
          arguments: { path: "./app.py", content: this.content },
        },
      ],
    };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    if (response.content.length > 0)
      yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

describe("item 3: the turn's diff stat outside Git", () => {
  it("counts the lines the turn changed in an existing file, not the whole file as added", async () => {
    hermeticOmegaHome();
    const workspace = tempWorkspace(false);
    recordDirectoryTrustDecision({
      workspaceRoot: workspace,
      decision: "trusted",
      sessionId: "ceremony",
      env: process.env,
    });
    const original = Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n") + "\n";
    writeFileSync(path.join(workspace, "app.py"), original, "utf8");
    const edited = original
      .replace("line 3\n", "line three\n")
      .replace("line 30\n", "line thirty\n");
    const lines: string[] = [];
    let settled = 0;
    const controller = createLiveTuiController({
      io: {
        provider: new EditExistingProvider(edited),
        memory: new InMemoryMemoryStore(),
        workspace,
        env: process.env,
      },
      args: [
        "--model",
        "fixture",
        "--session",
        "nogit-stat",
        "--max-retries",
        "0",
        "--no-society-auto",
      ],
      workspaceRoot: workspace,
    });
    cleanup.push(() => controller.stop());
    await controller.start({
      onMessage: (message) => {
        lines.push(message.text);
      },
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onStatus: (status) => {
        if ((status as { settledTurn?: boolean }).settledTurn === true) settled += 1;
      },
      onApproval: (request) => {
        void controller.resolveApproval(request.id, "once");
      },
      onModelOptions: () => {},
      onSocietyTree: () => {},
      onExit: () => {},
    });
    controller.setWorkflowMode?.("direct");
    controller.submit("update app.py");
    await vi.waitFor(() => expect(settled).toBeGreaterThanOrEqual(1), { timeout: 30_000 });
    expect(readFileSync(path.join(workspace, "app.py"), "utf8")).toBe(edited);
    const verifyLine = lines.find((line) => line.startsWith("verify["));
    expect(verifyLine).toBeDefined();
    expect(verifyLine).toContain("+2/-2 (1f)");
  }, 90_000);
});
