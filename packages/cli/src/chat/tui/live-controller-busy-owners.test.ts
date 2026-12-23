/**
 * Settle lane — who owns the busy period, and who ends it.
 *
 * A busy period can be held by a model turn, by backend commands and `!cmd` runs (which are not
 * serialised), and by the post-turn 90% context fold. The rule these tests pin: exactly ONE frame
 * ends a busy period with `busy:false` + `settledTurn` (the frame the App drains the queue on), and
 * it is emitted by whichever owner finishes LAST. An owner that finishes while another still holds
 * the period hands the HUD back to that owner's label instead.
 *
 * Each case here was measured stuck or wrong on the real controller before its fix:
 *   - a cancelled `!cmd` kept counting as in flight until its process exited, so a `/status` run in
 *     that window never ended the period (busy:true forever);
 *   - `shutdown()` returned before the deferred transcript checkpoint landed (the last turn was lost);
 *   - a turn's settle frame drained the queue while a `/compact` typed mid-turn was still running;
 *   - a `/status` typed during the fold left the HUD on "running /status" until the fold ended;
 *   - Esc with a `!cmd` and the fold both in flight left the fold owning the HUD;
 *   - a slash that converts into a turn, finishing while a released fold was still landing, emitted
 *     a drain frame and left its route text behind for the next message;
 *   - a deferred checkpoint that landed after `/new` wrote the old conversation into the NEW session;
 *   - a `/compact` typed mid-turn rebuilt the history from its snapshot and dropped the turn's reply;
 *   - Esc on a turn beside a running `/compact` said "interrupted" (idle) while `/compact` still ran
 *     (now Esc stops `/compact` too — the cancel lane — and its late settle ends nothing);
 *   - a `/goal` loop submitted its next iteration beside a `/compact` typed during the last one.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { tuiTurnQueueOf } from "./turn-queue.js";
import {
  HIGH_PRESSURE_PROMPT_TOKENS,
  SlowTranscriptStore,
  buildFoldableHistory,
  lastBusyFrame,
  lastUserText,
  runSettleCleanups,
  settleTurn,
  settledCount,
  startPressureController,
  systemText,
} from "./settle-fixture.test-helper.js";

afterEach(runSettleCleanups);

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("settle lane — a cancelled !cmd stops holding the busy period", () => {
  it("Esc on a running !cmd, then /status before the process exits: the period still ends, once", async () => {
    const { controller, c } = await startPressureController(false);
    controller.runShell!("sleep 3");
    await vi.waitFor(() => expect(lastBusyFrame(c.status)?.busy).toBe(true), { timeout: 5_000 });
    await sleep(300);

    controller.interrupt();
    const settledAtEsc = settledCount(c.status);
    controller.dispatchSlash!("/status");

    await vi.waitFor(() => expect(c.messages.some((m) => m.id.startsWith("cmd-"))).toBe(true), { timeout: 10_000 });
    // Past the shell's own exit (3 s) and the cancel verification window.
    await vi.waitFor(() => {
      expect(lastBusyFrame(c.status), `frames: ${JSON.stringify(c.status.slice(-5))}`).toMatchObject({ busy: false });
    }, { timeout: 8_000 });
    await sleep(3_500);
    expect(lastBusyFrame(c.status)).toMatchObject({ busy: false });
    // One drain point for the period /status ended; the cancelled shell's late settle adds none.
    expect(settledCount(c.status)).toBe(settledAtEsc + 1);
  }, 45_000);
});

describe("settle lane — the deferred transcript checkpoint", () => {
  it("shutdown() right after a settle still lands the turn in the session store", async () => {
    const store = new SlowTranscriptStore();
    const { controller, c } = await startPressureController(false, store);
    store.delayMs = 1_000;

    await settleTurn(controller, c, "remember the number 4242");
    expect(store.transcriptWritesLanded).toBe(0); // the frame no longer waits for the write

    await controller.shutdown!();

    expect(store.transcriptWritesLanded).toBeGreaterThanOrEqual(1);
    const records = await store.list();
    expect(JSON.stringify(records)).toContain("remember the number 4242");
  }, 60_000);

  it("a checkpoint that lands after /new is written to the turn's own session, not the fresh one", async () => {
    const store = new SlowTranscriptStore();
    const { controller, c } = await startPressureController(false, store);
    await settleTurn(controller, c, "warm up"); // a saved turn, so /new starts a NEW session record
    await vi.waitFor(async () => expect(JSON.stringify(await store.list())).toContain("warm up"), { timeout: 5_000 });
    const [turnRecord] = await store.list();
    // Only the next checkpoint is slow, so the one after it waits in the post-turn lane behind it
    // (checkpoints land in order) — still unwritten when /new switches sessions. /new's own write
    // is not delayed.
    store.nextDelaysMs = [1_500];

    await settleTurn(controller, c, "remember alpha");
    await settleTurn(controller, c, "remember beta");
    controller.dispatchSlash!("/new");
    await vi.waitFor(async () => expect((await store.list()).length).toBe(2), { timeout: 10_000 });
    await vi.waitFor(() => expect(store.transcriptWritesLanded).toBe(1), { timeout: 10_000 });
    await sleep(300); // the queued checkpoint lands right behind the slow one

    const records = await store.list();
    const fresh = records.find((record) => record.id !== turnRecord!.id)!;
    const original = records.find((record) => record.id === turnRecord!.id)!;
    expect(JSON.stringify(fresh.metadata ?? {})).not.toContain("remember beta");
    expect(JSON.stringify(original.metadata ?? {})).toContain("remember beta");
  }, 60_000);

  it("an Esc'd turn's transcript write lands AFTER a slower earlier checkpoint, never under it", async () => {
    const store = new SlowTranscriptStore();
    const { controller, provider, c } = await startPressureController(false, store);
    store.nextDelaysMs = [1_500]; // the next turn's checkpoint is slow

    await settleTurn(controller, c, "remember alpha");
    const releaseTurn = provider.holdNextTurn();
    controller.submit("remember beta");
    await vi.waitFor(() => expect(lastBusyFrame(c.status)?.busy).toBe(true), { timeout: 10_000 });
    controller.interrupt(); // writes the interrupted turn's transcript (its question + salvage)
    await vi.waitFor(() => expect(store.transcriptWritesLanded).toBe(1), { timeout: 10_000 });
    await sleep(300);

    // The slow "alpha" checkpoint used to land last and erase the interrupted "beta" turn.
    expect(JSON.stringify(await store.list())).toContain("remember beta");
    releaseTurn();
  }, 60_000);
});

describe("settle lane — a turn does not end the period while a command it overlapped still runs", () => {
  it("a /compact typed mid-turn keeps the HUD after the turn; only its own finish drains", async () => {
    const { controller, provider, c } = await startPressureController(false);
    await buildFoldableHistory(controller, c);
    provider.compactBehaviour = "block";
    const releaseTurn = provider.holdNextTurn();
    const settledBefore = settledCount(c.status);

    controller.submit("hi four");
    await vi.waitFor(() => expect(lastBusyFrame(c.status)?.busy).toBe(true), { timeout: 10_000 });
    controller.dispatchSlash!("/compact");
    await vi.waitFor(() => expect(provider.compactRequests).toBe(1), { timeout: 20_000 });

    provider.replyText = "REPLY-FOUR";
    releaseTurn();
    await vi.waitFor(() => expect(c.streamed.join("")).toContain("REPLY-FOUR"), { timeout: 20_000 });
    await sleep(300);
    // The turn is over, but /compact still rewrites the history: no drain frame, and the HUD says so.
    expect(settledCount(c.status)).toBe(settledBefore);
    expect(lastBusyFrame(c.status)).toMatchObject({ busy: true, statusLabel: "running /compact" });

    provider.release();
    await vi.waitFor(() => expect(settledCount(c.status)).toBe(settledBefore + 1), { timeout: 20_000 });
    expect(lastBusyFrame(c.status)).toMatchObject({ busy: false, statusLabel: "ready" });
    expect(systemText(c.messages)).toContain("Compacting");
    // The fold kept the reply the turn appended while the summary ran (it used to rebuild the
    // history from its start-of-summary snapshot and drop it).
    provider.replyText = "ok";
    await settleTurn(controller, c, "and now?");
    const lastRequest = provider.requests.filter((r) => lastUserText(r) === "and now?").at(-1)!;
    const conversation = lastRequest.messages.filter((m) => m.role === "user" || m.role === "assistant");
    expect(JSON.stringify(conversation)).toContain("SUMMARY: the user said hi");
    // In the conversation itself — not merely recalled through the memory-context block.
    expect(conversation.filter((m) => m.role === "assistant").map((m) => JSON.stringify(m.content)).join("\n")).toContain("REPLY-FOUR");
  }, 90_000);
});

describe("settle lane — Esc on a turn also stops a command typed beside it (cancel lane)", () => {
  it("Esc on a turn beside a running /compact: both stop; /compact's late settle neither drains nor flips the HUD", async () => {
    const { controller, provider, c } = await startPressureController(false);
    await buildFoldableHistory(controller, c);
    provider.compactBehaviour = "block";
    const releaseTurn = provider.holdNextTurn();
    controller.submit("hi four");
    await vi.waitFor(() => expect(lastBusyFrame(c.status)?.busy).toBe(true), { timeout: 10_000 });
    controller.dispatchSlash!("/compact");
    await vi.waitFor(() => expect(provider.compactRequests).toBe(1), { timeout: 20_000 });
    const settledBefore = settledCount(c.status);

    controller.interrupt();

    // Esc reaches /compact too, so nothing is left to race a message sent now on the history: it
    // stopped owning the busy period at this Esc, and the period ends here (Esc holds the queue).
    expect(lastBusyFrame(c.status)).toMatchObject({ busy: false, statusLabel: "interrupted" });
    const framesAtEsc = c.status.length;
    releaseTurn();
    provider.release();
    await vi.waitFor(() => expect(systemText(c.messages)).toContain("⊘ interrupted — stopped /compact."), { timeout: 20_000 });
    await sleep(300);
    // Neither the disowned turn nor the stopped /compact touches the HUD or drains the queue later.
    expect(c.status.slice(framesAtEsc).some((s) => s.busy !== undefined || s.settledTurn === true)).toBe(false);
    expect(settledCount(c.status)).toBe(settledBefore);
  }, 90_000);
});

describe("settle lane — the fold's busy period keeps its own label and yields to Esc", () => {
  it("a /status typed during the fold hands the HUD back to 'compacting context'", async () => {
    const { controller, provider, c } = await startPressureController(true);
    await buildFoldableHistory(controller, c);
    provider.promptTokens = HIGH_PRESSURE_PROMPT_TOKENS;
    provider.compactBehaviour = "block";
    controller.submit("hi four");
    await vi.waitFor(() => expect(provider.compactRequests).toBe(1), { timeout: 20_000 });
    const settledBefore = settledCount(c.status);

    controller.dispatchSlash!("/status");
    await vi.waitFor(() => expect(c.messages.some((m) => m.id.startsWith("cmd-"))).toBe(true), { timeout: 10_000 });

    expect(lastBusyFrame(c.status)).toMatchObject({ busy: true, statusLabel: "compacting context" });
    expect(settledCount(c.status)).toBe(settledBefore);
    provider.release();
    await vi.waitFor(() => expect(settledCount(c.status)).toBe(settledBefore + 1), { timeout: 20_000 });
  }, 90_000);

  it("Esc with a !cmd AND the fold in flight releases both", async () => {
    const { controller, provider, c } = await startPressureController(true);
    await buildFoldableHistory(controller, c);
    provider.promptTokens = HIGH_PRESSURE_PROMPT_TOKENS;
    provider.compactBehaviour = "block";
    controller.submit("hi four");
    await vi.waitFor(() => expect(provider.compactRequests).toBe(1), { timeout: 20_000 });
    controller.runShell!("sleep 5");
    await sleep(300);

    controller.interrupt();

    expect(systemText(c.messages)).toContain("stopped the shell command");
    expect(systemText(c.messages)).toContain("stopped waiting on the context fold");
    expect(lastBusyFrame(c.status)).toMatchObject({ busy: false, statusLabel: "interrupted" });
    provider.release();
    // Esc also cancelled the fold's summary call (cancel lane), so it folds nothing.
    await vi.waitFor(() => expect(systemText(c.messages)).toContain("the context fold you stopped folded nothing"), { timeout: 20_000 });
  }, 90_000);

  it("a slash that becomes a turn while a released fold is landing waits in the queue; no drain frame", async () => {
    const store = new SlowTranscriptStore();
    const { controller, provider, c } = await startPressureController(true, store);
    await buildFoldableHistory(controller, c);
    provider.promptTokens = HIGH_PRESSURE_PROMPT_TOKENS;
    provider.compactBehaviour = "block";
    controller.submit("hi four");
    await vi.waitFor(() => expect(provider.compactRequests).toBe(1), { timeout: 20_000 });
    // Esc cancels a fold's summary call (cancel lane), so a fold still LANDING after Esc is one that
    // already rewrote the history and is saving it: make that save slow, and press Esc during it.
    store.nextDelaysMs = [2_000];
    provider.release();
    await vi.waitFor(() => expect(store.transcriptWritesStarted).toBe(1), { timeout: 10_000 });
    controller.interrupt(); // release the fold's HUD; its folded transcript is still being saved
    const queue = tuiTurnQueueOf(controller)!;
    const settledBefore = settledCount(c.status);
    const requestsBefore = provider.requests.length;

    controller.dispatchSlash!("/retry");
    await vi.waitFor(() => expect(c.messages.some((m) => m.id.startsWith("cmd-") && m.text.includes("retry"))).toBe(true), { timeout: 10_000 });
    await sleep(200);

    expect(queue.snapshot().items.map((item) => item.input)).toEqual(["hi four"]);
    expect(settledCount(c.status)).toBe(settledBefore);
    expect(provider.requests.length).toBe(requestsBefore);

    await vi.waitFor(() => expect(settledCount(c.status)).toBe(settledBefore + 1), { timeout: 20_000 });
    expect(systemText(c.messages)).toContain("the context fold you stopped waiting on landed");
  }, 90_000);
});

describe("settle lane — a /goal loop never runs its next iteration beside a running command", () => {
  it("the next iteration waits for a /compact typed during the current one", async () => {
    const { controller, provider, c } = await startPressureController(false);
    await buildFoldableHistory(controller, c);
    provider.compactBehaviour = "block";
    const releaseTurn = provider.holdNextTurn();
    // Iteration turns only: the completion verifier's requests quote the objective too.
    const iterations = (): number => provider.requests.filter((r) => {
      const prompt = lastUserText(r);
      return prompt.includes("polish the widget") && !prompt.includes("ADVERSARIAL VERIFIER");
    }).length;

    controller.dispatchSlash!("/goal run polish the widget --max-iterations 2");
    await vi.waitFor(() => expect(iterations()).toBe(1), { timeout: 10_000 });
    controller.dispatchSlash!("/compact");
    await vi.waitFor(() => expect(provider.compactRequests).toBe(1), { timeout: 20_000 });

    provider.replyText = "ITERATION-ONE";
    releaseTurn();
    await vi.waitFor(() => expect(c.streamed.join("")).toContain("ITERATION-ONE"), { timeout: 20_000 });
    await sleep(300);
    // Iteration 1 is over, but /compact still rewrites the history: iteration 2 must not start.
    expect(iterations()).toBe(1);
    expect(lastBusyFrame(c.status)).toMatchObject({ busy: true, statusLabel: "running /compact" });

    provider.replyText = "ok";
    provider.release();
    // /compact ends the period, and the loop carries on from there.
    await vi.waitFor(() => expect(iterations()).toBe(2), { timeout: 20_000 });
  }, 90_000);
});

describe("/retry --replace in the TUI", () => {
  it("re-asks the prompt once: neither the retried request nor the kept history repeats it", async () => {
    const { controller, provider, c } = await startPressureController(false);
    await settleTurn(controller, c, "remember the number 4242");
    const settledBefore = settledCount(c.status);
    const requestsBefore = provider.requests.length;
    provider.replyText = "REPLACED-ANSWER";

    controller.dispatchSlash!("/retry --replace");
    await vi.waitFor(() => expect(provider.requests.length).toBeGreaterThan(requestsBefore), { timeout: 20_000 });
    await vi.waitFor(() => expect(settledCount(c.status)).toBeGreaterThan(settledBefore), { timeout: 20_000 });
    const promptRows = (index: number): number => provider.requests[index]!.messages
      .filter((message) => message.role === "user" && JSON.stringify(message.content).includes("remember the number 4242")).length;
    expect(promptRows(requestsBefore)).toBe(1);

    provider.replyText = "ok";
    await settleTurn(controller, c, "and now?");
    expect(promptRows(provider.requests.length - 1)).toBe(1);
  }, 60_000);
});
