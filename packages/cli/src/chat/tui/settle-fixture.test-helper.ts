/**
 * Settle lane — shared fixture for the tests that drive the REAL live controller through the ends
 * of a busy period (live-controller-settle*.test.ts, App.settle-queue.test.tsx).
 *
 * The fixture provider's per-call usage is the context ledger's in-flight floor, so a test can push
 * the ledger past the 90% auto-compaction threshold on demand and then decide what the `/compact`
 * summary call does: succeed, fail (429), or block until released. A model turn can be blocked the
 * same way, so a test can hold a turn open while a command runs beside it.
 */
import { expect, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type DurableRunStore,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
} from "@omega/core";
import { recordDirectoryTrustDecision } from "../directory-trust.js";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";

const HARNESS_SKEPTIC_RESPONSE = {
  content:
    'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}',
} as const;
/** The `/compact` summary run's prompt (compact-surface.ts buildCompactPrompt). */
const COMPACT_PROMPT_MARKER = "Summarize the conversation so far";
/** gemini-* has a 1,048,576-token window; this floor is ~95% of it. */
export const HIGH_PRESSURE_PROMPT_TOKENS = 1_000_000;

function messageText(message: Message | undefined): string {
  if (message === undefined) { return ""; }
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") { return content; }
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "object" && part !== null && "text" in part ? String((part as { text: unknown }).text) : ""))
      .join("");
  }
  return "";
}

export function lastUserText(request: ModelRequest): string {
  const users = request.messages.filter((m) => m.role === "user");
  return messageText(users.at(-1)).trim();
}

type CompactBehaviour = "succeed" | "fail" | "block";

/** A one-shot gate: `wait()` blocks until `open()`; opening twice is harmless. */
function createGate(): { readonly wait: Promise<void>; open(): void } {
  let open: () => void = () => {};
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { wait, open: () => open() };
}

export class ContextPressureProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  promptTokens = 100;
  /** The model turn's reply text (distinct text lets a test find one reply in the history). */
  replyText = "ok";
  compactBehaviour: CompactBehaviour = "succeed";
  compactRequests = 0;
  private readonly compactGate = createGate();
  private turnGate: ReturnType<typeof createGate> | undefined;

  /** Let a blocked `/compact` summary call return. */
  release(): void { this.compactGate.open(); }

  /** Block the NEXT model turn's reply until the returned function is called. */
  holdNextTurn(): () => void {
    const gate = createGate();
    this.turnGate = gate;
    return () => gate.open();
  }

  private isSkeptic(request: ModelRequest): boolean {
    return JSON.stringify(request.messages).includes("VERDICT:");
  }

  private isCompact(request: ModelRequest): boolean {
    return JSON.stringify(request.messages).includes(COMPACT_PROMPT_MARKER);
  }

  private async compactResponse(): Promise<{ content: string }> {
    this.compactRequests += 1;
    if (this.compactBehaviour === "block") { await this.compactGate.wait; }
    if (this.compactBehaviour === "fail") { throw new Error("429 Too Many Requests: provider rate limited the summary run"); }
    return { content: "SUMMARY: the user said hi a few times." };
  }

  private async reply(): Promise<{ content: string; usage: { inputTokens: number; outputTokens: number } }> {
    const gate = this.turnGate;
    if (gate !== undefined) {
      this.turnGate = undefined;
      await gate.wait;
    }
    return { content: this.replyText, usage: { inputTokens: this.promptTokens, outputTokens: 5 } };
  }

  async generate(request: ModelRequest): Promise<{ content: string; usage?: { inputTokens: number; outputTokens: number } }> {
    this.requests.push(request);
    if (this.isSkeptic(request)) { return HARNESS_SKEPTIC_RESPONSE; }
    if (this.isCompact(request)) { return this.compactResponse(); }
    return this.reply();
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.requests.push(request);
    if (this.isSkeptic(request)) {
      yield { kind: "model.stream.completed", response: HARNESS_SKEPTIC_RESPONSE };
      return;
    }
    if (this.isCompact(request)) {
      const response = await this.compactResponse();
      yield { kind: "model.stream.delta", content: response.content };
      yield { kind: "model.stream.completed", response };
      return;
    }
    const response = await this.reply();
    yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

/**
 * A session store whose TRANSCRIPT writes take `delayMs` (the file store rewrites every record as
 * pretty-printed JSON, so a large session's checkpoint is slow exactly when context is nearly full).
 */
export class SlowTranscriptStore extends InMemoryDurableRunStore {
  /** Delay for every transcript write. */
  delayMs = 0;
  /** Per-write delays consumed first (one entry per transcript write), then `delayMs` applies. */
  nextDelaysMs: number[] = [];
  transcriptWritesStarted = 0;
  transcriptWritesLanded = 0;

  override async update(...args: Parameters<InMemoryDurableRunStore["update"]>): ReturnType<InMemoryDurableRunStore["update"]> {
    const patch = args[1] as { metadata?: Record<string, unknown> };
    const isTranscript = patch.metadata !== undefined && "transcript" in patch.metadata;
    const delay = isTranscript ? (this.nextDelaysMs.shift() ?? this.delayMs) : 0;
    if (delay > 0) {
      this.transcriptWritesStarted += 1;
      await new Promise((resolve) => setTimeout(resolve, delay));
      this.transcriptWritesLanded += 1;
    }
    return super.update(...args);
  }
}

/**
 * Handlers that record every frame and message. `inner` (the App's handlers, for tests that render
 * the real App on the real controller) still receives everything.
 */
export function collector(inner?: TuiEventHandlers): {
  handlers: TuiEventHandlers;
  messages: TuiMessage[];
  status: Partial<TuiStatus>[];
  /** Everything the model streamed, across turns. */
  streamed: string[];
} {
  const messages: TuiMessage[] = [];
  const status: Partial<TuiStatus>[] = [];
  const streamed: string[] = [];
  const noop = (): void => {};
  // Everything the App passes (optional handlers included) still reaches it; only the three
  // recorded channels are wrapped.
  const base: TuiEventHandlers = inner ?? {
    onMessage: noop,
    onStreamDelta: noop,
    onStreamEnd: noop,
    onTool: noop,
    onThinking: noop,
    onStatus: noop,
    onApproval: noop,
    onModelOptions: noop,
    onSocietyTree: noop,
    onExit: noop,
  };
  const handlers: TuiEventHandlers = {
    ...base,
    onMessage: (m) => { messages.push(m); base.onMessage(m); },
    onStreamDelta: (t) => { streamed.push(t); base.onStreamDelta(t); },
    onStatus: (s) => { status.push(s); base.onStatus(s); },
  };
  return { handlers, messages, status, streamed };
}

export type SettleCollector = ReturnType<typeof collector>;

export const settledCount = (status: readonly Partial<TuiStatus>[]): number =>
  status.filter((s) => s.settledTurn === true).length;
/** The most recent frame that said anything about busy — what the HUD is showing now. */
export const lastBusyFrame = (status: readonly Partial<TuiStatus>[]): Partial<TuiStatus> | undefined =>
  [...status].reverse().find((s) => s.busy !== undefined);
export const systemText = (messages: readonly TuiMessage[]): string =>
  messages.filter((m) => m.role === "system").map((m) => m.text).join("\n");

export async function createGitTestWorkspace(prefix: string): Promise<string> {
  const workspaceRoot = await mkdtemp(path.join(tmpdir(), prefix));
  execFileSync("git", ["-C", workspaceRoot, "init", "--quiet"], { stdio: "ignore" });
  execFileSync("git", ["-C", workspaceRoot, "config", "user.email", "tui-test@example.invalid"], { stdio: "ignore" });
  execFileSync("git", ["-C", workspaceRoot, "config", "user.name", "TUI test"], { stdio: "ignore" });
  execFileSync("git", ["-C", workspaceRoot, "commit", "--allow-empty", "--quiet", "-m", "test fixture"], { stdio: "ignore" });
  return workspaceRoot;
}

const cleanups: (() => Promise<void>)[] = [];

/** Register with `afterEach(runSettleCleanups)`. */
export function registerSettleCleanup(cleanup: () => Promise<void>): void {
  cleanups.push(cleanup);
}

export async function runSettleCleanups(): Promise<void> {
  vi.unstubAllEnvs();
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
}

export interface PressureControllerOptions {
  /** The persisted auto-compaction opt-in (env override). */
  readonly autoFold: boolean;
  readonly store?: DurableRunStore;
  /** Record that the operator trusted the workspace (default: undecided, which runs reduced). */
  readonly trusted?: boolean;
  /** More `omega chat` arguments, such as `--session <id>`. */
  readonly args?: readonly string[];
  /** Reuse a workspace: saved sessions belong to one. Default: a new one. */
  readonly workspaceRoot?: string;
}

/**
 * A live controller with the auto-compaction opt-in `autoFold` and an isolated OMEGA_HOME so the
 * developer's own `tui-preferences.json` can never decide the 90% branch. Not started: pass it to
 * `start()` yourself, or use `startPressureController`.
 */
export async function createPressureController(options: PressureControllerOptions): Promise<{
  controller: ChatTuiController;
  provider: ContextPressureProvider;
}> {
  const workspaceRoot = options.workspaceRoot ?? await createGitTestWorkspace("omega-tui-settle-");
  const omegaHome = await mkdtemp(path.join(tmpdir(), "omega-tui-settle-home-"));
  vi.stubEnv("OMEGA_HOME", omegaHome);
  // A society turn opens the shared brain; OMEGA_BRAIN_DIR from the environment would take it outside this home.
  vi.stubEnv("OMEGA_BRAIN_DIR", path.join(omegaHome, "brain"));
  vi.stubEnv("OMEGA_TUI_AUTO_COMPACT", undefined);
  if (options.trusted === true) recordDirectoryTrustDecision({ workspaceRoot, decision: "trusted", sessionId: "fixture-trusted", env: { OMEGA_HOME: omegaHome } });
  const provider = new ContextPressureProvider();
  const controller = createLiveTuiController({
    io: {
      provider,
      memory: new InMemoryMemoryStore(),
      sessionStore: options.store ?? new InMemoryDurableRunStore(),
      workspace: workspaceRoot,
    },
    args: [...(options.autoFold ? [] : ["--no-auto-compact"]), "--model", "gemini-3.5-flash", "--no-society-auto", "--max-retries", "0", ...(options.args ?? [])],
    workspaceRoot,
  });
  registerSettleCleanup(async () => {
    provider.release();
    if (controller.shutdown !== undefined) { await controller.shutdown(); } else { controller.stop(); }
    await rm(workspaceRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
    await rm(omegaHome, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  });
  return { controller, provider };
}

export async function startPressureController(autoFold: boolean, store?: DurableRunStore): Promise<{
  controller: ChatTuiController;
  provider: ContextPressureProvider;
  c: SettleCollector;
}> {
  const { controller, provider } = await createPressureController({ autoFold, ...(store !== undefined ? { store } : {}) });
  const c = collector();
  await controller.start(c.handlers);
  controller.setWorkflowMode?.("direct");
  return { controller, provider, c };
}

/** Run one ordinary turn to its settle frame. */
export async function settleTurn(controller: ChatTuiController, c: SettleCollector, text: string): Promise<void> {
  const before = settledCount(c.status);
  controller.submit(text);
  await vi.waitFor(() => expect(settledCount(c.status)).toBeGreaterThan(before), { timeout: 20_000 });
}

/** Three low-pressure turns give `/compact` more than its keep-recent window to fold. */
export async function buildFoldableHistory(controller: ChatTuiController, c: SettleCollector): Promise<void> {
  for (const text of ["Amber archive notes. ".repeat(64), "hi two", "hi three"]) {
    await settleTurn(controller, c, text);
  }
}
