/**
 * Esc / Ctrl-C / /stop must be able to stop EVERYTHING the TUI shows as "working", not only a model
 * turn. These drive the REAL live controller (real registry, real runtime, injected provider/store):
 *
 *   - a backend slash that hangs on something it cannot abort is DETACHED — idle within 1 s, one
 *     honest line, and its late result can never flip the HUD or run a turn;
 *   - `/compact` on a hanging provider is actually aborted (the signal reaches the model call) and
 *     folds nothing;
 *   - a model stream that hangs and ignores the abort still settles the HUD at once;
 *   - two commands running side by side keep their own output, and the first to finish does not
 *     declare the session "ready" while the other still runs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type DurableRunRecord,
  type DurableRunStatus,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
} from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";
import type { SlashQuestionChannel } from "../slash-question-channel.js";

const HARNESS_SKEPTIC_RESPONSE = {
  content: 'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}'
} as const;

function isSideCall(request: ModelRequest): boolean {
  return request.agent.id === "harness-skeptic"
    || request.agent.id === "omega-executed-spec-verifier"
    || request.agent.id === "chat-model-skeptic-verifier";
}

function isCompactSummary(request: ModelRequest): boolean {
  return JSON.stringify(request.messages).includes("Summarize the conversation so far into a concise briefing");
}

const tick = (ms = 60): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const never = <T>(): Promise<T> => new Promise<T>(() => {});

function collector(): { handlers: TuiEventHandlers; messages: TuiMessage[]; status: Partial<TuiStatus>[]; deltas: string[] } {
  const messages: TuiMessage[] = [];
  const status: Partial<TuiStatus>[] = [];
  const deltas: string[] = [];
  const handlers: TuiEventHandlers = {
    onMessage: (m) => messages.push(m),
    onStreamDelta: (t) => deltas.push(t),
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (s) => status.push(s),
    onApproval: () => {},
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {},
  };
  return { handlers, messages, status, deltas };
}

/** Answers turns normally; the /compact summary call hangs forever and IGNORES its abort signal. */
class HangingSummaryProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  summaryRequests: ModelRequest[] = [];
  async generate(request: ModelRequest): Promise<{ content: string }> {
    if (isSideCall(request)) return HARNESS_SKEPTIC_RESPONSE;
    if (isCompactSummary(request)) {
      this.summaryRequests.push(request);
      return never();
    }
    return { content: "fixture answer" };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (isSideCall(request)) {
      yield { kind: "model.stream.completed", response: HARNESS_SKEPTIC_RESPONSE };
      return;
    }
    if (isCompactSummary(request)) {
      this.summaryRequests.push(request);
      await never();
    }
    yield { kind: "model.stream.delta", content: "fixture answer" };
    yield { kind: "model.stream.completed", response: { content: "fixture answer" } };
  }
}

/** Streams one delta, then hangs forever — and ignores the abort signal entirely. */
class DeafHangingStreamProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  private calls = 0;
  async generate(request: ModelRequest): Promise<{ content: string }> {
    if (isSideCall(request)) return HARNESS_SKEPTIC_RESPONSE;
    return { content: "follow-up answer" };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (isSideCall(request)) {
      yield { kind: "model.stream.completed", response: HARNESS_SKEPTIC_RESPONSE };
      return;
    }
    this.calls += 1;
    if (this.calls === 1) {
      yield { kind: "model.stream.delta", content: "starting a long answer" };
      await never();
    }
    yield { kind: "model.stream.delta", content: "follow-up answer" };
    yield { kind: "model.stream.completed", response: { content: "follow-up answer" } };
  }
}

/** First model call fails with a replay-safe 429 before any output; later calls answer. */
class RateLimitedOnceProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  private failed = false;
  async generate(request: ModelRequest): Promise<{ content: string }> {
    if (isSideCall(request)) return HARNESS_SKEPTIC_RESPONSE;
    return { content: "answer after the backoff" };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (isSideCall(request)) {
      yield { kind: "model.stream.completed", response: HARNESS_SKEPTIC_RESPONSE };
      return;
    }
    if (!this.failed) {
      this.failed = true;
      throw Object.assign(new Error("429 Too Many Requests"), { status: 429, replaySafe: true });
    }
    yield { kind: "model.stream.delta", content: "answer after the backoff" };
    yield { kind: "model.stream.completed", response: { content: "answer after the backoff" } };
  }
}

/**
 * The foreground turn's stream waits on a gate; a sub-agent's (`chat-sub-*`) first request fails with
 * a replay-safe 429 — another consumer of the SAME shared retry wrapper backing off mid-turn.
 */
class GatedForegroundRateLimitedLaneProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  laneAttempts = 0;
  foregroundStarted = false;
  private open: () => void = () => {};
  private readonly gate = new Promise<void>((resolve) => { this.open = resolve; });
  release(): void { this.open(); }
  private laneCall(): void {
    this.laneAttempts += 1;
    if (this.laneAttempts === 1) {
      throw Object.assign(new Error("429 Too Many Requests"), { status: 429, replaySafe: true });
    }
  }
  async generate(request: ModelRequest): Promise<{ content: string }> {
    if (isSideCall(request)) return HARNESS_SKEPTIC_RESPONSE;
    if (request.agent.id.startsWith("chat-sub-")) {
      this.laneCall();
      return { content: "lane answer" };
    }
    return { content: "foreground answer" };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (isSideCall(request)) {
      yield { kind: "model.stream.completed", response: HARNESS_SKEPTIC_RESPONSE };
      return;
    }
    if (request.agent.id.startsWith("chat-sub-")) {
      this.laneCall();
      yield { kind: "model.stream.delta", content: "lane answer" };
      yield { kind: "model.stream.completed", response: { content: "lane answer" } };
      return;
    }
    this.foregroundStarted = true;
    await this.gate;
    yield { kind: "model.stream.delta", content: "foreground answer" };
    yield { kind: "model.stream.completed", response: { content: "foreground answer" } };
  }
}

/** A memory store whose next search can be made to hang (a slow or wedged memory backend). */
class HangingSearchMemory extends InMemoryMemoryStore {
  hangNextSearch = false;
  override async search(...args: Parameters<InMemoryMemoryStore["search"]>): ReturnType<InMemoryMemoryStore["search"]> {
    if (this.hangNextSearch) {
      this.hangNextSearch = false;
      return never();
    }
    return super.search(...args);
  }
}

/**
 * A memory store that is really broken: its search hangs until released and then fails, and its
 * `list()` (the fallback `/forget` scans) throws EACCES — a failure that has nothing to do with Esc.
 */
class BrokenMemory extends InMemoryMemoryStore {
  broken = false;
  searching = false;
  private releaseSearch: () => void = () => {};
  release(): void { this.releaseSearch(); }
  override async search(...args: Parameters<InMemoryMemoryStore["search"]>): ReturnType<InMemoryMemoryStore["search"]> {
    if (!this.broken) return super.search(...args);
    this.searching = true;
    await new Promise<void>((resolve) => { this.releaseSearch = resolve; });
    throw new Error("search backend down");
  }
  override async list(...args: Parameters<InMemoryMemoryStore["list"]>): ReturnType<InMemoryMemoryStore["list"]> {
    if (this.broken) throw Object.assign(new Error("EACCES: permission denied, open 'memory.db'"), { code: "EACCES" });
    return super.list(...args);
  }
}

/** A session store whose `list()` can be made to hang on something no signal can reach. */
class HangingListStore extends InMemoryDurableRunStore {
  hang = false;
  private releaseGate: () => void = () => {};
  private readonly gate = new Promise<void>((resolve) => { this.releaseGate = resolve; });
  release(): void { this.releaseGate(); }
  override async list(status?: DurableRunStatus): Promise<DurableRunRecord[]> {
    if (this.hang) await this.gate;
    return super.list(status);
  }
}

describe("live TUI controller — Esc/Ctrl-C/stop reach backend slash commands", () => {
  let dir: string;
  const controllers: ChatTuiController[] = [];
  beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-slash-cancel-")); });
  afterEach(async () => {
    await Promise.allSettled(controllers.splice(0).map(async (controller) => {
      if (controller.shutdown !== undefined) await controller.shutdown();
      else controller.stop();
    }));
    await rm(dir, { recursive: true, force: true });
  });

  function mkController(provider: ModelProvider, sessionStore?: InMemoryDurableRunStore, memory?: InMemoryMemoryStore): ChatTuiController {
    const controller = createLiveTuiController({
      io: {
        provider,
        memory: memory ?? new InMemoryMemoryStore(),
        workspace: dir,
        ...(sessionStore !== undefined ? { sessionStore } : {}),
      },
      args: ["--model", "fixture", "--no-society-auto", "--lean"],
      workspaceRoot: dir,
    });
    controllers.push(controller);
    return controller;
  }

  const lastStatus = (frames: readonly Partial<TuiStatus>[]): Partial<TuiStatus> =>
    frames.reduce<Partial<TuiStatus>>((acc, frame) => ({ ...acc, ...frame }), {});

  it("a slash command hanging on something it cannot abort is DETACHED: idle within 1 s, one honest line, no late HUD flip", async () => {
    const store = new HangingListStore();
    const c = collector();
    const controller = mkController(new HangingSummaryProvider(), store);
    await controller.start(c.handlers);
    store.hang = true;
    const statusFloor = c.status.length;
    controller.dispatchSlash!("/sessions");
    await vi.waitFor(() => expect(c.status.slice(statusFloor).some((s) => s.busy === true && s.statusLabel === "running /sessions")).toBe(true));
    await tick(150);
    expect(lastStatus(c.status).busy).toBe(true); // genuinely stuck on the store

    const interruptedAt = Date.now();
    const messageFloor = c.messages.length;
    const stopFloor = c.status.length;
    controller.interrupt();
    await vi.waitFor(() => expect(lastStatus(c.status)).toMatchObject({ busy: false, statusLabel: "interrupted" }), { timeout: 1_000 });
    expect(Date.now() - interruptedAt).toBeLessThan(1_000);
    await vi.waitFor(
      () => expect(c.messages.slice(messageFloor).map((m) => m.text)).toContain("⊘ stopped waiting for /sessions — it may still finish in the background."),
      { timeout: 3_000 },
    );
    // Esc HOLDS the queue: the stop is not a completion.
    expect(c.status.slice(stopFloor).some((s) => s.settledTurn === true)).toBe(false);

    // The detached command finishes later: its result is posted ONCE as a background result, and it
    // cannot flip the HUD back to "ready" or drain the queue under whatever the user does next.
    const lateFloor = c.status.length;
    store.hang = false;
    store.release();
    await vi.waitFor(
      () => expect(c.messages.slice(messageFloor).some((m) => m.text.startsWith("↳ /sessions finished in the background after you stopped waiting"))).toBe(true),
      { timeout: 3_000 },
    );
    await tick(100);
    const late = c.status.slice(lateFloor);
    expect(late.some((s) => s.busy === false && s.statusLabel === "ready")).toBe(false);
    expect(late.some((s) => s.settledTurn === true)).toBe(false);
  }, 30_000);

  it("/compact on a hanging provider is actually ABORTED: the signal reaches the model call and nothing is folded", async () => {
    const provider = new HangingSummaryProvider();
    const c = collector();
    const controller = mkController(provider);
    await controller.start(c.handlers);
    // S5 brief: "if any trips your floor, raise their fixture size" (assertions kept): the turn is
    // padded past the floor (the summary request's own overhead) so /compact still makes its summary call.
    controller.submit(`remember the word PELICAN ${"synthetic harbour note for the fold ".repeat(24)}`);
    await vi.waitFor(() => expect(c.status.some((s) => s.settledTurn === true)).toBe(true), { timeout: 10_000 });

    const statusFloor = c.status.length;
    const messageFloor = c.messages.length;
    // brief: "interpret `--keep-recent <n>` as n TURNS" (`--keep` too): one turn was sent, so `--keep 0` folds it, as
    // `--keep 1` did when it kept one message (the reply).
    controller.dispatchSlash!("/compact --keep 0");
    await vi.waitFor(() => expect(provider.summaryRequests.length).toBe(1), { timeout: 5_000 });
    expect(c.status.slice(statusFloor).some((s) => s.busy === true && s.statusLabel?.startsWith("running /compact") === true)).toBe(true);

    // Progress, not a bare verb: once it has run a moment, the HUD shows what /compact is doing.
    await vi.waitFor(() => expect(lastStatus(c.status).statusLabel).toMatch(/^running \/compact · Compacting \d+ earlier turns? /), { timeout: 3_000 });

    const interruptedAt = Date.now();
    controller.interrupt();
    await vi.waitFor(() => expect(lastStatus(c.status)).toMatchObject({ busy: false, statusLabel: "interrupted" }), { timeout: 1_000 });
    expect(Date.now() - interruptedAt).toBeLessThan(1_000);
    // The stop reached the provider call itself, and the command honoured it inside the grace.
    expect(provider.summaryRequests[0]!.signal?.aborted).toBe(true);
    await vi.waitFor(
      () => expect(c.messages.slice(messageFloor).map((m) => m.text)).toContain("⊘ interrupted — stopped /compact."),
      { timeout: 3_000 },
    );
    const after = c.messages.slice(messageFloor).map((m) => m.text).join("\n");
    expect(after).not.toMatch(/compact:\s*\n|status\s+: compacted/);
    expect(after).not.toMatch(/hit an error/);

    // The conversation was not folded: the next turn still carries the original message verbatim.
    const followFloor = c.status.length;
    controller.dispatchSlash!("/history");
    await vi.waitFor(() => expect(c.status.slice(followFloor).some((s) => s.settledTurn === true)).toBe(true), { timeout: 5_000 });
    expect(c.messages.slice(messageFloor).map((m) => m.text).join("\n")).toContain("PELICAN");
  }, 30_000);

  it("Esc during a model stream that hangs and IGNORES the abort still settles the HUD at once, and the next turn runs", async () => {
    const c = collector();
    const controller = mkController(new DeafHangingStreamProvider());
    await controller.start(c.handlers);
    controller.submit("write me a long essay");
    await vi.waitFor(() => expect(c.deltas.join("")).toContain("starting a long answer"), { timeout: 5_000 });
    const interruptedAt = Date.now();
    controller.interrupt();
    await vi.waitFor(() => expect(lastStatus(c.status)).toMatchObject({ busy: false, statusLabel: "interrupted" }), { timeout: 1_000 });
    expect(Date.now() - interruptedAt).toBeLessThan(1_000);

    const floor = c.status.length;
    controller.submit("short question");
    await vi.waitFor(() => expect(c.deltas.join("")).toContain("follow-up answer"), { timeout: 10_000 });
    await vi.waitFor(() => expect(c.status.slice(floor).some((s) => s.settledTurn === true)).toBe(true), { timeout: 10_000 });
  }, 30_000);

  it("a quick command finishing BESIDE a running one keeps its own output and does not declare the session ready", async () => {
    const store = new HangingListStore();
    const c = collector();
    const controller = mkController(new HangingSummaryProvider(), store);
    await controller.start(c.handlers);
    store.hang = true;
    controller.dispatchSlash!("/sessions");
    await vi.waitFor(() => expect(c.status.some((s) => s.statusLabel === "running /sessions")).toBe(true));

    const messageFloor = c.messages.length;
    const statusFloor = c.status.length;
    controller.dispatchSlash!("/cost");
    await vi.waitFor(() => expect(c.messages.slice(messageFloor).some((m) => /tok in/.test(m.text))).toBe(true), { timeout: 5_000 });
    // Its output is its OWN: nothing of the still-running /sessions leaked into it.
    expect(c.messages.slice(messageFloor).every((m) => !/session list|sessions:/i.test(m.text))).toBe(true);
    await tick(100);
    const frames = c.status.slice(statusFloor);
    expect(frames.some((s) => s.busy === false)).toBe(false);
    expect(frames.some((s) => s.settledTurn === true)).toBe(false);
    expect(lastStatus(c.status)).toMatchObject({ busy: true, statusLabel: "running /sessions" });

    // And the still-running command remains stoppable.
    controller.interrupt();
    await vi.waitFor(() => expect(lastStatus(c.status)).toMatchObject({ busy: false, statusLabel: "interrupted" }), { timeout: 1_000 });
    store.hang = false;
    store.release();
  }, 30_000);

  it("a wedged memory recall costs the turn its recalled facts, never the answer (bounded, best-effort)", async () => {
    const memory = new HangingSearchMemory();
    const c = collector();
    const controller = mkController(new HangingSummaryProvider(), undefined, memory);
    await controller.start(c.handlers);
    memory.hangNextSearch = true;
    const submittedAt = Date.now();
    controller.submit("what is two plus two");
    await vi.waitFor(() => expect(c.deltas.join("")).toContain("fixture answer"), { timeout: 12_000 });
    expect(Date.now() - submittedAt).toBeLessThan(10_000);
  }, 30_000);

  it("a silent transport retry (a 429 backoff) is named in the working row, then taken down before the answer streams", async () => {
    const c = collector();
    let framesAtFirstDelta = -1;
    const controller = mkController(new RateLimitedOnceProvider());
    await controller.start({
      ...c.handlers,
      onStreamDelta: (text) => {
        if (framesAtFirstDelta < 0) framesAtFirstDelta = c.status.length;
        c.handlers.onStreamDelta(text);
      },
    });
    controller.submit("hello");
    await vi.waitFor(() => expect(c.deltas.join("")).toContain("answer after the backoff"), { timeout: 15_000 });
    const labels = c.status.slice(0, framesAtFirstDelta)
      .map((s) => s.statusLabel)
      .filter((label): label is string => typeof label === "string");
    const reconnectAt = labels.findIndex((label) => /^↻ reconnecting 1\/\d+ — rate limited, waiting /.test(label));
    expect(reconnectAt).toBeGreaterThanOrEqual(0);
    // The label that was showing before the backoff comes back: the answer never streams under
    // "waiting 0.5s", and the transport layer never borrows the whole-turn "↻ retrying" wording.
    expect(labels[reconnectAt + 1]).toBe(labels[reconnectAt - 1]);
    expect(labels.at(-1)).not.toMatch(/^↻/);
    expect(c.status.some((s) => s.statusLabel?.startsWith("↻ retrying"))).toBe(false);
  }, 30_000);

  it("a command that FAILS for a real reason just after Esc shows that failure, never 'stopped /x'", async () => {
    const memory = new BrokenMemory();
    const c = collector();
    const controller = mkController(new HangingSummaryProvider(), undefined, memory);
    await controller.start(c.handlers);
    memory.broken = true;
    controller.dispatchSlash!("/forget my old address");
    await vi.waitFor(() => expect(memory.searching).toBe(true), { timeout: 5_000 });
    const messageFloor = c.messages.length;
    controller.interrupt();
    await vi.waitFor(() => expect(lastStatus(c.status)).toMatchObject({ busy: false, statusLabel: "interrupted" }), { timeout: 1_000 });
    // It fails inside the grace window, for its own reason (the store is unreadable).
    memory.release();
    await vi.waitFor(
      () => expect(c.messages.slice(messageFloor).some((m) => m.text.includes("/forget hit an error"))).toBe(true),
      { timeout: 3_000 },
    );
    const posted = c.messages.slice(messageFloor).map((m) => m.text).join("\n");
    expect(posted).toContain("EACCES");
    expect(posted).not.toContain("stopped /forget");
  }, 30_000);

  it("a second dispatch beside an open /setup wizard question leaves the question open", async () => {
    const c = collector();
    const controller = mkController(new HangingSummaryProvider());
    await controller.start(c.handlers);
    const questions = (controller as unknown as { readonly slashQuestions: SlashQuestionChannel }).slashQuestions;
    controller.dispatchSlash!("/setup wizard");
    await vi.waitFor(() => expect(questions.pending()).toBeDefined(), { timeout: 10_000 });
    const open = questions.pending()!;

    // Another dispatch while the user is still answering (in the product: the 70% compaction forecast
    // in a turn's settle tail, or a drained queue item; the composer itself routes Enter to the answer).
    const messageFloor = c.messages.length;
    controller.dispatchSlash!("/cost");
    await vi.waitFor(() => expect(c.messages.slice(messageFloor).some((m) => /tok in/.test(m.text))).toBe(true), { timeout: 5_000 });
    expect(questions.pending()?.id).toBe(open.id);
    // Still answerable: the wizard moves on to its next question.
    expect(questions.answer("")).toBe(true);
    await vi.waitFor(() => expect(questions.pending()?.id).toBeGreaterThan(open.id), { timeout: 5_000 });
    controller.interrupt();
  }, 30_000);

  it("another consumer's backoff on the shared provider (a delegated sub-agent) never repaints the foreground working row", async () => {
    const provider = new GatedForegroundRateLimitedLaneProvider();
    const c = collector();
    const controller = mkController(provider);
    await controller.start(c.handlers);
    controller.submit("a long foreground question");
    await vi.waitFor(() => expect(provider.foregroundStarted).toBe(true), { timeout: 10_000 });

    const statusFloor = c.status.length;
    controller.dispatchSlash!("/delegate researcher inspect the retry flow");
    await vi.waitFor(() => expect(provider.laneAttempts).toBeGreaterThanOrEqual(2), { timeout: 10_000 });
    await tick(100);
    // The lane really backed off and retried, mid-turn — and the foreground row never said so.
    expect(c.status.slice(statusFloor).some((s) => s.statusLabel?.startsWith("↻"))).toBe(false);

    provider.release();
    await vi.waitFor(() => expect(c.deltas.join("")).toContain("foreground answer"), { timeout: 10_000 });
  }, 30_000);
});
