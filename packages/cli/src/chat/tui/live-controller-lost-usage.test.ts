/**
 * The full-screen chat counts the tokens of a turn that failed or was stopped, once: every answered model call was
 * billed, whether or not the turn got to its end. Drives the real live controller and reads `/cost`.
 */
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";

const SKEPTIC_ID = "chat-model-skeptic-verifier";
const USAGE = { inputTokens: 1_000, outputTokens: 10, totalTokens: 1_010 };

type Step = ModelResponse | "hang" | "refuse";
const call = (id: string, name: string, args: Record<string, string>): ModelResponse => ({
  content: "",
  toolCalls: [{ id, name, arguments: args }],
});
const read = (id: string): ModelResponse => call(id, "file_read", { path: "README.md" });
const write = (id: string): ModelResponse =>
  call(id, "file_write", { path: "notes.txt", content: "hello\n" });

/** Answers the turn's calls from a script, 1,000 tokens in and 10 out each; a step can hang or be refused. */
class ScriptedProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  waiting = 0;
  answered = 0;
  skepticCalls = 0;

  constructor(
    private readonly steps: Step[],
    private readonly skeptic: "correct" | "hang" = "correct",
  ) {}

  private async next(request: ModelRequest): Promise<ModelResponse> {
    const isSkeptic = request.agent.id === SKEPTIC_ID;
    if (isSkeptic) this.skepticCalls += 1;
    const step: Step = isSkeptic
      ? this.skeptic === "hang"
        ? "hang"
        : { content: "VERDICT: CORRECT" }
      : (this.steps.shift() ?? { content: "Done." });
    if (step === "refuse")
      throw Object.assign(new Error("400 the request was refused"), { status: 400 });
    if (step === "hang") {
      this.waiting += 1;
      return new Promise((_resolve, reject) => {
        const stop = (): void => reject(new Error("aborted"));
        if (request.signal?.aborted === true) stop();
        request.signal?.addEventListener("abort", stop, { once: true });
      });
    }
    if (isSkeptic) return step;
    this.answered += 1;
    return { ...step, usage: { ...USAGE } };
  }

  generate(request: ModelRequest): Promise<ModelResponse> {
    return this.next(request);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = await this.next(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    if (typeof response.content === "string" && response.content.length > 0)
      yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

const started: { controller: ChatTuiController; workspaceRoot: string }[] = [];
afterEach(async () => {
  for (const { controller, workspaceRoot } of started.splice(0)) {
    if (controller.shutdown !== undefined) await controller.shutdown();
    else controller.stop();
    await rm(workspaceRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  }
});

async function startChat(provider: ScriptedProvider) {
  const workspaceRoot = await mkdtemp(path.join(tmpdir(), "omega-tui-lost-usage-"));
  await writeFile(path.join(workspaceRoot, "README.md"), "a readme\n");
  await writeFile(path.join(workspaceRoot, "package.json"), '{"scripts":{"test":"node --test"}}\n');
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-C", workspaceRoot, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
      { stdio: "ignore" },
    );
  git("init", "--quiet");
  git("add", "-A");
  git("commit", "--quiet", "-m", "fixture");
  const messages: TuiMessage[] = [];
  const status: Partial<TuiStatus>[] = [];
  const controller = createLiveTuiController({
    io: {
      provider,
      memory: new InMemoryMemoryStore(),
      workspace: workspaceRoot,
      env: { OMEGA_SOURCE_DIVERSITY_GATE: "0", OMEGA_ANSWER_CONTRACT_AUDIT: "0" },
    },
    args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"],
    workspaceRoot,
  });
  started.push({ controller, workspaceRoot });
  const handlers: TuiEventHandlers = {
    onMessage: (message) => messages.push(message),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (next) => status.push(next),
    onApproval: (request) => controller.resolveApproval(request.id, "once"),
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {},
  };
  await controller.start(handlers);
  controller.setWorkflowMode?.("direct");
  const turn = async (text: string) => {
    const before = status.length;
    controller.submit(text);
    await vi.waitFor(
      () => expect(status.slice(before).some((next) => next.settledTurn === true)).toBe(true),
      { timeout: 20_000 },
    );
  };
  /** The session's tokens as `/cost` and as the status line show them. */
  const spent = async () => {
    const from = messages.length;
    controller.dispatchSlash!("/cost --json");
    const line = await vi.waitFor(() => {
      const found = messages
        .slice(from)
        .flatMap((message) => message.text.split("\n"))
        .find((text) => text.includes("omega-chat-cost/v0"));
      expect(found).toBeDefined();
      return found!;
    });
    const { cost } = JSON.parse(line) as { cost: { inputTokens: number; outputTokens: number } };
    const shown = status.filter((next) => next.inputTokens !== undefined).at(-1);
    return {
      cost: [cost.inputTokens, cost.outputTokens],
      statusLine: [shown?.inputTokens, shown?.outputTokens],
    };
  };
  return { controller, messages, turn, spent };
}

const tokens = (calls: number) => ({
  cost: [1_000 * calls, 10 * calls],
  statusLine: [1_000 * calls, 10 * calls],
});

describe("the tokens of a full-screen turn that did not finish", () => {
  it("counts the answered call of a turn whose next call was refused", async () => {
    const chat = await startChat(new ScriptedProvider([read("r1"), "refuse"]));
    await chat.turn("what does README.md say?");
    expect(await chat.spent()).toEqual(tokens(1));
  }, 60_000);

  it("counts the answered calls of a turn the user stopped, at once and only once", async () => {
    const provider = new ScriptedProvider([read("r1"), read("r2"), "hang"]);
    const chat = await startChat(provider);
    chat.controller.submit("what does README.md say?");
    await vi.waitFor(() => expect(provider.waiting).toBe(1), { timeout: 20_000 });
    await chat.controller.interrupt();
    expect(await chat.spent()).toEqual(tokens(2));
    // The stopped run has ended by now, and a later turn adds only its own call.
    await chat.turn("and now?");
    expect(provider.answered).toBe(3);
    expect(await chat.spent()).toEqual(tokens(3));
  }, 60_000);

  it("counts them when the user stopped the check of the answer", async () => {
    const provider = new ScriptedProvider(
      [read("r1"), write("w1"), { content: "Added the line to notes.txt." }],
      "hang",
    );
    const chat = await startChat(provider);
    chat.controller.submit("add a hello line to notes.txt");
    await vi.waitFor(() => expect(provider.skepticCalls).toBe(1), { timeout: 20_000 });
    await chat.controller.interrupt();
    expect(await chat.spent()).toEqual(tokens(3));
  }, 60_000);

  it("counts a turn that finished once", async () => {
    const provider = new ScriptedProvider([
      read("r1"),
      write("w1"),
      { content: "Added the line to notes.txt." },
    ]);
    const chat = await startChat(provider);
    await chat.turn("add a hello line to notes.txt");
    expect(await chat.spent()).toEqual(tokens(provider.answered));
  }, 60_000);

  it("counts the finished run of a turn that was stopped in its follow-up run", async () => {
    // A fix with a passing test gets one more look, in a run of its own.
    const provider = new ScriptedProvider([
      call("w1", "file_write", { path: "cart.js", content: "export const total = 2;\n" }),
      call("s1", "shell", { command: "npm test" }),
      { content: "Fixed the bug in cart.js." },
      "hang",
    ]);
    const chat = await startChat(provider);
    chat.controller.submit("fix the bug in the total function in cart.js");
    await vi.waitFor(() => expect(provider.waiting).toBe(1), { timeout: 20_000 });
    expect(chat.messages.map((message) => message.text).join("\n")).toContain("completion audit");
    expect(provider.answered).toBe(3);
    await chat.controller.interrupt();
    expect(await chat.spent()).toEqual(tokens(3));
  }, 60_000);
});
