/**
 * TUI-RR F14 — "a successful edit turn ends 'Message failed: Adversarial verification rejected…'".
 *
 * The chat's adversarial skeptic is armed on every interactive TUI turn. It re-drove a finished edit
 * three times and then failed the turn, so the operator saw "Message failed" while the file edit sat
 * on disk. These tests drive the REAL live controller with a skeptic that refutes everything: the
 * edit turn must deliver its answer plus one caveat line, and a read-only turn must never reach the
 * skeptic at all.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";

const SKEPTIC_ID = "chat-model-skeptic-verifier";
const FLAW = "the new line in notes.txt is never exercised by a test.";

/** Main agent: one tool call (`toolName`), then an answer. The skeptic: always WRONG. */
class RefutingSkepticProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  skepticCalls = 0;

  constructor(
    private readonly toolName: "file_write" | "file_read" | undefined,
    private readonly answer: string,
  ) {}

  private respond(request: ModelRequest): ModelResponse {
    if (request.agent.id === SKEPTIC_ID) {
      this.skepticCalls += 1;
      return { content: `VERDICT: WRONG\nFLAW: ${FLAW}` };
    }
    const offersTool = this.toolName !== undefined && request.tools.some((tool) => tool.name === this.toolName);
    const toolSettled = request.messages.some((message) => message.role === "tool");
    if (offersTool && !toolSettled) {
      const args = this.toolName === "file_write"
        ? { path: "notes.txt", content: "hello from the fixture\n" }
        : { path: "README.md" };
      return { content: "", toolCalls: [{ id: `${this.toolName}-1`, name: this.toolName!, arguments: args }] };
    }
    return { content: this.answer };
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.respond(request);
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.respond(request);
    for (const toolCall of response.toolCalls ?? []) {
      yield { kind: "model.stream.tool_call", toolCall };
    }
    if (typeof response.content === "string" && response.content.length > 0) {
      yield { kind: "model.stream.delta", content: response.content };
    }
    yield { kind: "model.stream.completed", response };
  }
}

function collector(): { handlers: TuiEventHandlers; messages: TuiMessage[]; status: Partial<TuiStatus>[] } {
  const messages: TuiMessage[] = [];
  const status: Partial<TuiStatus>[] = [];
  const handlers: TuiEventHandlers = {
    onMessage: (m) => messages.push(m),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (s) => status.push(s),
    onApproval: () => {},
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {},
  };
  return { handlers, messages, status };
}

async function createGitTestWorkspace(prefix: string): Promise<string> {
  const workspaceRoot = await mkdtemp(path.join(tmpdir(), prefix));
  execFileSync("git", ["-C", workspaceRoot, "init", "--quiet"], { stdio: "ignore" });
  execFileSync("git", ["-C", workspaceRoot, "config", "user.email", "tui-test@example.invalid"], { stdio: "ignore" });
  execFileSync("git", ["-C", workspaceRoot, "config", "user.name", "TUI test"], { stdio: "ignore" });
  execFileSync("git", ["-C", workspaceRoot, "commit", "--allow-empty", "--quiet", "-m", "test fixture"], { stdio: "ignore" });
  return workspaceRoot;
}

const started: { controller: ChatTuiController; workspaceRoot: string }[] = [];

afterEach(async () => {
  while (started.length > 0) {
    const entry = started.pop()!;
    if (entry.controller.shutdown !== undefined) {
      await entry.controller.shutdown();
    } else {
      entry.controller.stop();
    }
    await rm(entry.workspaceRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  }
});

/** Edits a file, then answers; the skeptic's call never answers and ends only when its signal aborts. */
class HangingSkepticProvider extends RefutingSkepticProvider {
  skepticSignal: AbortSignal | undefined;
  callsAfterAbort = 0;

  constructor() {
    super("file_write", "Added the line to notes.txt.");
  }

  override async generate(request: ModelRequest): Promise<ModelResponse> {
    if (this.skepticSignal?.aborted === true) this.callsAfterAbort += 1;
    if (request.agent.id !== SKEPTIC_ID) return super.generate(request);
    this.skepticCalls += 1;
    this.skepticSignal = request.signal ?? new AbortController().signal;
    return new Promise((_resolve, reject) => {
      this.skepticSignal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
  }

  override async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (this.skepticSignal?.aborted === true) this.callsAfterAbort += 1;
    yield* super.stream(request);
  }
}

async function startTurn(provider: RefutingSkepticProvider, prompt: string) {
  const workspaceRoot = await createGitTestWorkspace("omega-tui-verifier-");
  const c = collector();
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
  c.handlers.onApproval = (request) => { controller.resolveApproval(request.id, "once"); };
  await controller.start(c.handlers);
  controller.setWorkflowMode?.("direct");
  controller.submit(prompt);
  return { c, workspaceRoot, controller };
}

async function runOneTurn(provider: RefutingSkepticProvider, prompt: string) {
  const { c, workspaceRoot } = await startTurn(provider, prompt);
  await vi.waitFor(() => {
    expect(c.status.some((status) => status.settledTurn === true)).toBe(true);
  }, { timeout: 20_000 });
  return { c, workspaceRoot };
}

describe("TUI turns and the interactive adversarial verifier", () => {
  it("delivers a finished edit with one caveat line instead of 'Message failed'", async () => {
    const provider = new RefutingSkepticProvider("file_write", "Added the line to notes.txt.");
    const { c, workspaceRoot } = await runOneTurn(provider, "add a hello line to notes.txt");

    const transcript = c.messages.map((message) => `${message.role}: ${message.text}`).join("\n");
    // The work happened ...
    expect(await readFile(path.join(workspaceRoot, "notes.txt"), "utf8")).toBe("hello from the fixture\n");
    // ... and the turn says so, instead of failing after the fact.
    expect(transcript).not.toContain("Message failed");
    expect(transcript).not.toContain("Adversarial verification rejected");
    const answerIndex = c.messages.findIndex((message) =>
      message.role === "assistant" && message.text.includes("Added the line to notes.txt."));
    expect(answerIndex, transcript).toBeGreaterThanOrEqual(0);
    const caveats = c.messages.filter((message) =>
      message.role === "system" && message.text.startsWith("⚠ An independent check could not confirm this:"));
    expect(caveats, transcript).toHaveLength(1);
    expect(caveats[0]!.text).toContain(FLAW);
    expect(c.messages.indexOf(caveats[0]!)).toBeGreaterThan(answerIndex);
    // Initial check, one regular repair, and two continuations on refutation.
    expect(provider.skepticCalls).toBe(4);
  }, 60_000);

  it("adds the skeptic's tokens to the session", async () => {
    class MeteredProvider extends RefutingSkepticProvider {
      override async generate(request: ModelRequest): Promise<ModelResponse> {
        const response = await super.generate(request);
        const inputTokens = request.agent.id === SKEPTIC_ID ? 3_000 : 0;
        return { ...response, usage: { inputTokens, outputTokens: inputTokens / 100 } };
      }
    }
    const provider = new MeteredProvider("file_write", "Added the line to notes.txt.");
    const { c } = await runOneTurn(provider, "add a hello line to notes.txt");
    expect(provider.skepticCalls).toBe(4);
    const spent = c.status.filter((status) => status.inputTokens !== undefined).at(-1);
    expect([spent?.inputTokens, spent?.outputTokens]).toEqual([12_000, 120]);
  }, 60_000);

  it("never consults the skeptic for a read-only turn", async () => {
    const provider = new RefutingSkepticProvider("file_read", "The README is empty.");
    const { c } = await runOneTurn(provider, "fix my understanding: what does README.md say?");

    const transcript = c.messages.map((message) => `${message.role}: ${message.text}`).join("\n");
    expect(provider.skepticCalls).toBe(0);
    expect(transcript).toContain("The README is empty.");
    expect(transcript).not.toContain("could not confirm");
    expect(transcript).not.toContain("Message failed");
  }, 60_000);

  it("stops the skeptic's model call when the user interrupts the turn", async () => {
    const provider = new HangingSkepticProvider();
    const { c, controller } = await startTurn(provider, "add a hello line to notes.txt");
    await vi.waitFor(() => expect(provider.skepticCalls).toBe(1), { timeout: 20_000 });

    await controller.interrupt();
    await vi.waitFor(() => expect(provider.skepticSignal?.aborted).toBe(true), { timeout: 5_000 });
    await new Promise((resolve) => setTimeout(resolve, 300));

    // Nothing is asked after the stop: no repair round and no second check.
    expect([provider.skepticCalls, provider.callsAfterAbort]).toEqual([1, 0]);
    expect(c.messages.map((message) => message.text).join("\n")).not.toContain("independent check");
  }, 60_000);
});
