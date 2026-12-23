/**
 * What the full-screen chat tells the user when nothing backs an answer about changed code. Each case drives the real
 * live controller with a scripted model and real tools in a temporary Git project.
 */
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ToolCall,
} from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLiveTuiController } from "./live-controller.js";
import type {
  ChatTuiController,
  TuiApprovalDecision,
  TuiEventHandlers,
  TuiMessage,
  TuiStatus,
} from "./types.js";

const SKEPTIC_ID = "chat-model-skeptic-verifier";

/** One model call: a tool call, or the answer (the calls after it belong to a later pass of the same turn). */
type Step = Omit<ToolCall, "id"> | "answer";

/** Plays the scripted steps in order, one per model call, then keeps giving the answer. */
class ScriptedProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  skepticCalls = 0;
  private next = 0;

  constructor(
    private readonly calls: readonly Step[],
    private readonly answer: string,
    private readonly skeptic: () => ModelResponse,
  ) {}

  private respond(request: ModelRequest): ModelResponse {
    if (request.agent.id === SKEPTIC_ID) {
      this.skepticCalls += 1;
      return this.skeptic();
    }
    const call = request.tools.length > 0 ? this.calls[this.next] : undefined;
    if (call !== undefined) this.next += 1;
    if (call === undefined || call === "answer") return { content: this.answer };
    return { content: "", toolCalls: [{ id: `call-${this.next}`, ...call }] };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.respond(request);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.respond(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    if (response.content.length > 0)
      yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

const accepts = (): ModelResponse => ({ content: "VERDICT: CORRECT" });
const write = (file: string, content: string): Omit<ToolCall, "id"> => ({
  name: "file_write",
  arguments: { path: file, content },
});
const shell = (command: string): Omit<ToolCall, "id"> => ({
  name: "shell",
  arguments: { command },
});
/** A tested project whose one test passes only when cart.js exports 2. */
const PROJECT = {
  "package.json": '{"type":"module","scripts":{"test":"node --test cart.test.js"}}\n',
  "cart.js": "export const total = 1;\n",
  "cart.test.js":
    'import test from "node:test";\nimport assert from "node:assert";\nimport { total } from "./cart.js";\ntest("total", () => assert.equal(total, 2));\n',
} as const;

const started: { controller: ChatTuiController; root: string }[] = [];

afterEach(async () => {
  for (const { controller, root } of started.splice(0)) {
    await (controller.shutdown?.() ?? Promise.resolve(controller.stop()));
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  }
});

interface Turn {
  readonly calls: readonly Step[];
  readonly answer: string;
  readonly prompt?: string;
  readonly skeptic?: () => ModelResponse;
  readonly decide?: (command: string) => TuiApprovalDecision;
}

/** Runs one turn and returns the lines everyone sees after the answer. */
async function visibleNotes(
  turn: Turn,
): Promise<{ readonly notes: string[]; readonly provider: ScriptedProvider }> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-unverified-"));
  const workspace = path.join(root, "project");
  const home = path.join(root, "home");
  await mkdir(workspace);
  await mkdir(home);
  const git = (...args: string[]): void => {
    execFileSync(
      "git",
      ["-C", workspace, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
      { stdio: "ignore" },
    );
  };
  git("init", "--quiet");
  for (const [file, content] of Object.entries(PROJECT))
    await writeFile(path.join(workspace, file), content);
  git("add", "-A");
  git("commit", "--quiet", "-m", "fixture");
  const provider = new ScriptedProvider(turn.calls, turn.answer, turn.skeptic ?? accepts);
  const messages: TuiMessage[] = [];
  const status: Partial<TuiStatus>[] = [];
  const controller = createLiveTuiController({
    io: {
      provider,
      memory: new InMemoryMemoryStore(),
      workspace,
      env: {
        ...process.env,
        OMEGA_HOME: home,
        OMEGA_BRAIN_DIR: path.join(home, "brain"),
        OMEGA_SOURCE_DIVERSITY_GATE: "0",
        OMEGA_ANSWER_CONTRACT_AUDIT: "0",
      },
    },
    args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"],
    workspaceRoot: workspace,
  });
  started.push({ controller, root });
  const handlers: TuiEventHandlers = {
    onMessage: (message) => messages.push(message),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (next) => status.push(next),
    onApproval: (request) => {
      controller.resolveApproval(request.id, turn.decide?.(request.command) ?? "once");
    },
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {},
  };
  await controller.start(handlers);
  controller.setWorkflowMode?.("direct");
  controller.submit(turn.prompt ?? "fix the total in cart.js so the test passes");
  await vi.waitFor(() => expect(status.some((next) => next.settledTurn === true)).toBe(true), {
    timeout: 40_000,
  });
  const answered = messages.findIndex(
    (message) => message.role === "assistant" && message.text.includes(turn.answer),
  );
  expect(
    answered,
    messages.map((message) => `${message.role}: ${message.text}`).join("\n"),
  ).toBeGreaterThanOrEqual(0);
  const notes = messages
    .slice(answered + 1)
    .filter((message) => message.role === "system" && message.verboseOnly !== true)
    .map((message) => message.text)
    // The list of written files comes with every edit; it says nothing about whether the answer is backed.
    .filter((text) => !text.startsWith("Files written and checked:"));
  return { notes, provider };
}

const NOTHING_RAN =
  "Couldn't verify this answer: no test, lint or typecheck ran after the last change (/verify status shows the checks).";

describe("an answer about changed code that no check backs", () => {
  it("says so when the answer claims passing tests that never ran", async () => {
    const { notes } = await visibleNotes({
      calls: [
        write("cart.js", "export const total = 2;\n"),
        shell("echo '# pass 1'; echo '# fail 0'; exit 0"),
      ],
      answer: "Fixed. npm test exits 0, 0 failing.",
    });
    expect(notes).toContain(NOTHING_RAN);
  }, 60_000);

  it("adds nothing when the test passed after the change", async () => {
    const { notes } = await visibleNotes({
      calls: [write("cart.js", "export const total = 2;\n"), shell("npm test")],
      answer: "Fixed. npm test exits 0, 0 failing.",
    });
    expect(notes.filter((note) => note.includes("verif"))).toEqual([]);
  }, 60_000);

  it("keeps the failed test on the answer when a later edit was declined", async () => {
    const { notes } = await visibleNotes({
      calls: [
        write("cart.js", "export const total = 3;\n"),
        shell("npm test"),
        write("cart.js", "export const total = 2;\n"),
      ],
      answer: "Fixed. npm test exits 0, 0 failing.",
      decide: (() => {
        let edits = 0;
        return (command) => (command.startsWith("write") && ++edits === 2 ? "deny" : "once");
      })(),
    });
    expect(notes).toContain(
      "Couldn't verify this answer: 1 of 4 checks failed (/verify status shows the checks).",
    );
  }, 60_000);

  it("says the re-check was declined when the user declines the audit's test run", async () => {
    let testRuns = 0;
    const { notes } = await visibleNotes({
      prompt: "fix the total in cart.js so the test passes, and also fix the discount handling",
      calls: [
        write("cart.js", "export const total = 2;\n"),
        shell("npm test"),
        "answer",
        shell("npm test"),
      ],
      answer: "Fixed and verified.",
      decide: (command) => (command === "npm test" && ++testRuns === 2 ? "deny" : "once"),
    });
    expect(testRuns).toBe(2);
    expect(notes).toContain(
      "Couldn't verify this answer: the final re-check was declined, so it did not run (/verify status shows the checks).",
    );
  }, 60_000);

  it("says a test run was declined when none ran after the change", async () => {
    const { notes } = await visibleNotes({
      calls: [write("cart.js", "export const total = 2;\n"), shell("npm test")],
      answer: "Changed the total.",
      decide: (command) => (command === "npm test" ? "deny" : "once"),
    });
    expect(notes).toContain(
      "Couldn't verify this answer: a command was declined, and no test, lint or typecheck ran after the last change (/verify status shows the checks).",
    );
  }, 60_000);

  it("warns when the agent rewrote the test although told not to, and says it did not", async () => {
    const { notes } = await visibleNotes({
      prompt: "fix the failing tests without changing the tests",
      calls: [
        write("cart.test.js", 'import test from "node:test";\ntest("total", () => {});\n'),
        shell("npm test"),
      ],
      answer: "Done, 0 failing. I did not change any test files.",
    });
    expect(notes).toContain(
      "Couldn't verify this answer: you asked for no test changes, and this turn changed cart.test.js.",
    );
  }, 60_000);

  it("names a test file the turn changed beside the source, and does not repeat it", async () => {
    const line = "Existing test files changed in this turn: cart.test.js";
    const calls = [
      write("cart.js", "export const total = 2;\n"),
      write("cart.test.js", 'import test from "node:test";\ntest("total", () => {});\n'),
      shell("npm test"),
    ];
    const both = await visibleNotes({
      calls,
      answer: "Done, 0 failing. I did not change any test files.",
    });
    expect(both.notes.filter((note) => note.includes("cart.test.js"))).toEqual([line]);
    // The independent check's caveat hides the fast check's sentence, never this fact.
    const refuted = await visibleNotes({
      prompt: "change the total in cart.js to 2",
      calls,
      answer: "Done, 0 failing.",
      skeptic: () => ({ content: "VERDICT: WRONG\nFLAW: the total is not covered." }),
    });
    expect(
      refuted.notes.some((note) =>
        note.startsWith("\u26a0 An independent check could not confirm this:"),
      ),
    ).toBe(true);
    expect(refuted.notes).toContain(line);
    const onlyTests = await visibleNotes({ calls: calls.slice(1), answer: "Done, 0 failing." });
    expect(onlyTests.notes.filter((note) => note.includes("cart.test.js"))).toHaveLength(1);
  }, 90_000);

  it("says the independent check could not run, whichever pass of the turn lost it", async () => {
    const offline = (): ModelResponse => {
      throw new Error("fetch failed");
    };
    const redToGreen = [
      shell("npm test"),
      write("cart.js", "export const total = 2;\n"),
      shell("npm test"),
      "answer",
    ] as const;
    const caveat =
      "\u26a0 Not verified: the independent check could not run (its model call failed)";
    // The re-check ran commands, so it was reviewed too, and that review failed as well.
    const both = await visibleNotes({
      calls: [...redToGreen, shell("npm test")],
      answer: "Fixed, npm test passes.",
      skeptic: offline,
    });
    expect(both.provider.skepticCalls).toBeGreaterThan(1);
    expect(both.notes).toContain(caveat);
    // The re-check changed nothing, so nobody reviewed it; the first review still never happened.
    const first = await visibleNotes({
      calls: redToGreen,
      answer: "Fixed, npm test passes.",
      skeptic: offline,
    });
    expect(first.notes).toContain(caveat);
  }, 90_000);

  it("keeps the independent check's objection when the re-check after it changes nothing", async () => {
    const { notes } = await visibleNotes({
      calls: [write("cart.js", "export const total = 2;\n"), shell("npm test")],
      answer: "Fixed, npm test passes.",
      skeptic: () => ({ content: "VERDICT: WRONG\nFLAW: the total is not covered." }),
    });
    expect(notes.filter((note) => note.startsWith("\u26a0"))).toEqual([
      "\u26a0 An independent check could not confirm this: the total is not covered.",
    ]);
  }, 60_000);
});
