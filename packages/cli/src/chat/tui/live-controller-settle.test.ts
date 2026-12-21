/**
 * Settle lane — every turn-end path must hand the composer back.
 *
 * These drive the REAL live controller with a fixture provider whose per-call usage pushes the
 * context ledger past the 90% auto-compaction threshold (`model.stream.completed` usage is the
 * ledger's in-flight floor), so the post-turn fold runs against a provider the test controls:
 * it can fail (429 / network drop), block until released, or succeed.
 *
 * What is pinned:
 *   - a failed fold can no longer strand `busy:true` (the P0: the fold used to be awaited inside
 *     the turn's `finally` with no catch, BEFORE the settle frame);
 *   - one drain frame per busy period: a turn that starts the fold hands it the HUD directly
 *     (no settle-then-busy pair), and Esc releases a fold in flight;
 *   - input that arrives while a released fold is still landing is held, never folded away;
 *   - a quick command finishing beside a slow one neither ends the busy period nor mixes output;
 *   - the 90% consent prompt never swallows an ordinary reply such as "yes";
 *   - the startup ready frame is a drain point, and a failed startup names App-queued input.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { rm } from "node:fs/promises";
import path from "node:path";
import { InMemoryMemoryStore } from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import { tuiTurnQueueOf } from "./turn-queue.js";
import { tuiSlashQuestionOf } from "../slash-question-channel.js";
import {
  HIGH_PRESSURE_PROMPT_TOKENS,
  buildFoldableHistory,
  collector,
  createGitTestWorkspace,
  lastBusyFrame,
  lastUserText,
  registerSettleCleanup,
  runSettleCleanups,
  settleTurn,
  settledCount,
  startPressureController,
  systemText,
} from "./settle-fixture.test-helper.js";
import type { TuiMessage } from "./types.js";

afterEach(runSettleCleanups);

describe("settle lane — the post-turn context fold never strands busy", () => {
  it("CTX-2: an unconfigured TUI folds once and renders the boundary receipt", async () => {
    const { controller, provider, c } = await startPressureController(true);
    provider.promptTokens = HIGH_PRESSURE_PROMPT_TOKENS;
    await settleTurn(controller, c, "hi one ".repeat(256));
    // The last 4 messages are the whole history, so the fold keeps only the last turn and folds the large first one.
    await settleTurn(controller, c, "hi two");
    expect(provider.compactRequests).toBe(1);
    await settleTurn(controller, c, "hi three");
    expect(provider.compactRequests).toBe(1);
    await settleTurn(controller, c, "hi four");
    expect(provider.compactRequests).toBe(1);
    const receipt = systemText(c.messages);
    // brief: "rewrite each in user terms or drop it: what was folded (N earlier turns), what stays (last K turns),
    // the size before and after in one plain clause ... No internal names ... event names (context.compacted)".
    expect(receipt).toMatch(/\/compact: folded \d+ earlier turns? into a summary/);
    expect(receipt).toMatch(/The conversation went from about \d+ to about \d+ tokens\./);
    expect(receipt).not.toContain("compact now?");
  }, 90_000);

  it("a 90% auto-fold that FAILS (provider 429) still ends the busy period and says nothing was folded", async () => {
    const { controller, provider, c } = await startPressureController(true);
    await buildFoldableHistory(controller, c);
    provider.promptTokens = HIGH_PRESSURE_PROMPT_TOKENS;
    provider.compactBehaviour = "fail";
    const settledBefore = settledCount(c.status);

    controller.submit("hi four");

    await vi.waitFor(() => expect(provider.compactRequests).toBeGreaterThan(0), { timeout: 20_000 });
    await vi.waitFor(() => {
      expect(lastBusyFrame(c.status)?.busy, `status frames: ${JSON.stringify(c.status.slice(-6))}`).toBe(false);
      // ONE drain frame for the whole busy period (turn + fold): the fold's closing frame.
      expect(settledCount(c.status)).toBe(settledBefore + 1);
    }, { timeout: 20_000 });
    expect(systemText(c.messages)).toContain("auto-compaction failed");
    expect(systemText(c.messages)).toContain("nothing was folded");
    const attempts = provider.compactRequests;
    await settleTurn(controller, c, "still high");
    expect(provider.compactRequests).toBe(attempts);
  }, 90_000);

  it("the turn's frame hands the HUD straight to the fold, and Esc releases a fold still in flight", async () => {
    const { controller, provider, c } = await startPressureController(true);
    await buildFoldableHistory(controller, c);
    provider.promptTokens = HIGH_PRESSURE_PROMPT_TOKENS;
    provider.compactBehaviour = "block";
    const settledBefore = settledCount(c.status);

    controller.submit("hi four");

    await vi.waitFor(() => expect(provider.compactRequests).toBe(1), { timeout: 20_000 });
    // The turn's frame already said "compacting context": no settle for the fold to take back in
    // the same tick (which relied on the App batching both frames into one render).
    expect(settledCount(c.status)).toBe(settledBefore);
    expect(lastBusyFrame(c.status)).toMatchObject({ busy: true, statusLabel: "compacting context" });
    expect(c.status.slice(-4).some((s) => s.busy === false)).toBe(false);

    controller.interrupt();

    expect(lastBusyFrame(c.status)).toMatchObject({ busy: false, statusLabel: "interrupted" });
    expect(systemText(c.messages)).toContain("stopped waiting on the context fold");

    // A message sent while the released fold is still landing is HELD, visibly — running it now
    // would let the landing fold rewrite history under it.
    const queue = tuiTurnQueueOf(controller)!;
    const requestsBefore = provider.requests.length;
    controller.submit("next question");
    expect(queue.snapshot().items.map((item) => item.input)).toEqual(["next question"]);
    expect(systemText(c.messages)).toContain("holding your message");
    expect(provider.requests.slice(requestsBefore).some((r) => lastUserText(r) === "next question")).toBe(false);

    const settledAtRelease = settledCount(c.status);
    provider.release();
    // Esc also cancelled the summary call (cancel lane): the fold winds down, says it folded
    // nothing, and emits the drain frame that runs the held message.
    await vi.waitFor(() => {
      expect(settledCount(c.status)).toBe(settledAtRelease + 1);
      expect(systemText(c.messages)).toContain("the context fold you stopped folded nothing");
    }, { timeout: 20_000 });
    expect(lastBusyFrame(c.status)?.busy).toBe(false);
  }, 90_000);
});

describe("settle lane — overlapping commands", () => {
  it("a quick slash finishing beside a slow one neither ends the busy period nor mixes their output", async () => {
    const { controller, provider, c } = await startPressureController(false);
    await buildFoldableHistory(controller, c);
    provider.compactBehaviour = "block";
    const settledBefore = settledCount(c.status);
    const messagesBefore = c.messages.length;
    const commandOutputs = (): TuiMessage[] => c.messages.slice(messagesBefore).filter((m) => m.id.startsWith("cmd-"));

    controller.dispatchSlash!("/compact");
    await vi.waitFor(() => expect(provider.compactRequests).toBe(1), { timeout: 20_000 });
    controller.dispatchSlash!("/status");
    await vi.waitFor(() => expect(commandOutputs()).toHaveLength(1), { timeout: 20_000 });
    const statusOut = commandOutputs()[0]!.text;
    expect(statusOut).not.toContain("Compacting");
    // /compact still runs: /status finishing must not flip the HUD to ready or drain the queue.
    expect(settledCount(c.status)).toBe(settledBefore);
    expect(lastBusyFrame(c.status)?.busy).toBe(true);

    provider.release();
    await vi.waitFor(() => expect(settledCount(c.status)).toBe(settledBefore + 1), { timeout: 20_000 });
    expect(lastBusyFrame(c.status)?.busy).toBe(false);
    const compactOut = commandOutputs()[1]!.text;
    expect(compactOut).toContain("Compacting");
    expect(compactOut).not.toContain(statusOut);
  }, 90_000);
});

describe("settle lane — per-run command capture keeps interactive commands whole", () => {
  it("an interactive command's question carries the prompt IT wrote, and cancelling settles the HUD", async () => {
    const { controller, c } = await startPressureController(false);
    const questions = tuiSlashQuestionOf(controller)!;
    const settledBefore = settledCount(c.status);
    controller.dispatchSlash!("/setup wizard");
    await vi.waitFor(() => expect(questions.pending()).toBeDefined(), { timeout: 20_000 });
    // readPrompt drains the asking command's own capture buffer (AsyncLocalStorage-routed).
    expect(questions.pending()!.prompt.trim().length).toBeGreaterThan(0);
    expect(questions.cancel(questions.pending()!.id)).toBe(true);
    await vi.waitFor(() => expect(settledCount(c.status)).toBe(settledBefore + 1), { timeout: 20_000 });
    expect(lastBusyFrame(c.status)?.busy).toBe(false);
  }, 60_000);
});

describe("settle lane — the 90% consent prompt only answers to /compact", () => {
  it("a plain 'yes' after the prompt goes to the model; nothing is folded", async () => {
    const { controller, provider, c } = await startPressureController(false);
    await buildFoldableHistory(controller, c);
    provider.promptTokens = HIGH_PRESSURE_PROMPT_TOKENS;
    await settleTurn(controller, c, "Should I proceed with the refactor?");
    await vi.waitFor(() => expect(systemText(c.messages)).toContain("compact now?"), { timeout: 10_000 });
    expect(systemText(c.messages)).toContain("/compact");

    await settleTurn(controller, c, "yes");

    expect(provider.requests.some((r) => lastUserText(r) === "yes")).toBe(true);
    expect(provider.compactRequests).toBe(0);
  }, 90_000);

  it("an explicit /compact after the prompt folds through the real /compact path", async () => {
    const { controller, provider, c } = await startPressureController(false);
    await buildFoldableHistory(controller, c);
    provider.promptTokens = HIGH_PRESSURE_PROMPT_TOKENS;
    await settleTurn(controller, c, "hi four");
    await vi.waitFor(() => expect(systemText(c.messages)).toContain("compact now?"), { timeout: 10_000 });

    const before = settledCount(c.status);
    controller.dispatchSlash!("/compact");
    await vi.waitFor(() => expect(settledCount(c.status)).toBeGreaterThan(before), { timeout: 20_000 });
    expect(provider.compactRequests).toBe(1);
  }, 90_000);

  it("behind a tiny first turn, the /compact the prompt suggests folds instead of keeping a span too short", async () => {
    const { controller, provider, c } = await startPressureController(false);
    for (const text of ["hi", "Amber archive notes. ".repeat(64)]) await settleTurn(controller, c, text);
    provider.promptTokens = HIGH_PRESSURE_PROMPT_TOKENS;
    await settleTurn(controller, c, "Cobalt survey notes. ".repeat(64));
    await vi.waitFor(() => expect(systemText(c.messages)).toContain("compact now?"), { timeout: 10_000 });

    const before = settledCount(c.status);
    controller.dispatchSlash!("/compact");
    await vi.waitFor(() => expect(settledCount(c.status)).toBeGreaterThan(before), { timeout: 20_000 });
    expect(provider.compactRequests, systemText(c.messages)).toBe(1);
    expect(systemText(c.messages)).not.toContain("too short to summarize");
    expect(systemText(c.messages)).toMatch(/\/compact: folded 2 earlier turns into a summary/);
  }, 90_000);
});

describe("settle lane — startup", () => {
  it("the ready frame is a drain point (sessionReady) so input queued during startup runs", async () => {
    const { c } = await startPressureController(false);
    const ready = c.status.find((s) => s.statusLabel === "ready" && s.busy === false);
    expect(ready?.sessionReady).toBe(true);
    // It must not count as a turn settle: settle-counting consumers stay exact.
    expect(ready?.settledTurn).toBeUndefined();
  }, 60_000);

  it("a failed startup names the input the App queued while starting, and clears it", async () => {
    const workspaceRoot = await createGitTestWorkspace("omega-tui-settle-nostart-");
    const emptyHome = path.join(workspaceRoot, "empty-omega-home");
    const c = collector();
    const controller = createLiveTuiController({
      io: {
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
        env: { OMEGA_HOME: emptyHome },
      },
      args: ["--backend", "openrouter"],
      workspaceRoot,
    });
    registerSettleCleanup(async () => {
      if (controller.shutdown !== undefined) { await controller.shutdown(); } else { controller.stop(); }
      await rm(workspaceRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
    });
    const queue = tuiTurnQueueOf(controller)!;
    // The App queues Enter while the HUD says "starting" (busy) — exactly this call.
    queue.add("hello while starting");

    await controller.start(c.handlers);

    expect(c.status.some((s) => s.statusLabel === "no backend")).toBe(true);
    const dropped = c.messages.find((m) => m.text.includes("did NOT run"));
    expect(dropped?.text).toContain("hello while starting");
    expect(queue.size()).toBe(0);
  }, 60_000);
});
