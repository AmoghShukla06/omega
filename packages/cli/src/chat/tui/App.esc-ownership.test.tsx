import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp, deferControllerSubmitUntilInkFlush } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createTuiTurnQueue, type TuiTurnQueue } from "./turn-queue.js";
import { createManagedTuiUnavailableController } from "./managed-controller.js";
import { COMPOSER_ALT_ENTER_MS } from "./terminal-input.js";
import {
  createSteerRegistry,
  formatSteerIdleNotice,
  formatSteerRegisteredReceipt,
  type SteerTarget,
  type TuiSteerAck,
} from "../steer-delivery.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

/**
 * Who owns an Esc, and what survives it.
 *
 * Ink hands every keypress to the Composer AND to App's global handler, in an order neither
 * controls. App's Esc stops a running turn (and clears an idle draft); the Composer's Esc closes a
 * menu, takes back a lone `/`, or leaves vim INSERT. Measured before this change: closing a menu
 * while a turn ran ABORTED the turn, a vim user leaving INSERT aborted it, the ESC half of ⌥⏎
 * aborted it, and the instinctive double-tap stop destroyed the queued follow-ups the first tap had
 * just flushed back into the composer. F2 (a leftover `/` turning "fix the bug" into an unknown
 * command) is driven end to end here too, with the real command catalog.
 */

const { render, cleanup: cleanupInkRenders } = createTrackedInkRenderer();
afterEach(cleanupInkRenders);

const ESC = "\u001B";
const STATUS: TuiStatus = {
  model: "claude-opus-4-8",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready",
};

const settle = (ms = 250): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** Past the ⌥⏎ window App waits before acting on a busy Esc. */
const escWindow = (): Promise<void> => settle(COMPOSER_ALT_ENTER_MS + 60);

function burst(stdin: { write: (data: string) => void }, text: string): void {
  for (const ch of [...text]) { stdin.write(ch); }
}

/** The composer's draft: the LAST bordered box, minus frame, prompt and caret. */
function composerDraft(frame: string): string {
  const lines = frame.split("\n");
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i]?.startsWith("╭") === true) { start = i; }
  }
  if (start < 0) { return ""; }
  const out: string[] = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (line.startsWith("╰")) { break; }
    const inner = line.replace(/^│/, "").replace(/│\s*$/, "");
    out.push((out.length === 0 ? inner.replace(/^ › /, "") : inner.replace(/^ {3}/, "")).replace(/▍/g, "").trimEnd());
  }
  const draft = out.join("\n").replace(/\n+$/, "");
  return ["type a task, or /help", "working…"].some((p) => draft.startsWith(p)) ? "" : draft;
}

interface TestController extends ChatTuiController {
  readonly interrupts: () => number;
  readonly submitted: string[];
  readonly dispatched: string[];
  settle(): void;
}

/** A steering-capable controller whose turn stays busy until interrupted or settled by the test. */
function createController(
  turnQueue: TuiTurnQueue,
  options: { readonly unknownSlash?: boolean; readonly onSubmit?: (text: string) => void } = {}
): TestController {
  let h: TuiEventHandlers | undefined;
  let busy = false;
  let interrupts = 0;
  const submitted: string[] = [];
  const dispatched: string[] = [];
  const registry = createSteerRegistry();
  const reg = (target: SteerTarget, text: string, display?: string): TuiSteerAck => {
    const body = text.trim();
    if (body.length === 0 || !busy) { return { registered: false, receipt: formatSteerIdleNotice() }; }
    registry.register({ ownerId: 1, text: body, ...(display !== undefined ? { display } : {}), target, nowMs: 0 });
    return { registered: true, receipt: formatSteerRegisteredReceipt(target) };
  };
  const controller = {
    turnQueue,
    submitted,
    dispatched,
    interrupts: () => interrupts,
    start(handlers: TuiEventHandlers) { h = handlers; handlers.onStatus({ statusLabel: "ready", busy: false }); },
    submit(text: string) {
      submitted.push(text);
      busy = true;
      h?.onStatus({ busy: true, statusLabel: "agent working" });
      options.onSubmit?.(text);
    },
    interrupt() { interrupts += 1; busy = false; h?.onStatus({ busy: false, statusLabel: "interrupted" }); },
    settle() { busy = false; h?.onStatus({ busy: false, statusLabel: "ready", settledTurn: true }); },
    resolveApproval() {},
    stop() {},
    steer: (text: string, display?: string) => reg({ kind: "turn" }, text, display),
    steerMember: (role: string, text: string, display?: string) => reg({ kind: "society", role }, text, display),
    takePendingSteers: () => registry.flush().map((s) => s.text),
    ...(options.unknownSlash === true
      ? {
          // What the live controller does when its registry has no command for the line: the
          // "Unknown command" card, then the F2 signal.
          dispatchSlash(line: string) {
            dispatched.push(line);
            h?.onMessage({ id: `unknown-${dispatched.length}`, role: "system", text: `Unknown command ${line.split(/\s+/)[0]} — /help lists commands.` });
            h?.onUnknownSlash?.(line);
          }
        }
      : {})
  };
  return controller as unknown as TestController;
}

async function goBusy(stdin: { write: (data: string) => void }, lastFrame: () => string | undefined): Promise<void> {
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
  burst(stdin, "first job");
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain("first job"));
  stdin.write("\r");
  await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/working/i));
  await settle(60);
}

describe("F2 — the measured sweep case, end to end", () => {
  it("`/`, Esc, then `fix the bug` reaches the model as a message (it used to die as `Unknown command /fix`)", async () => {
    const controller = createController(createTuiTurnQueue());
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={110} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    stdin.write("/");
    // The real catalog loads asynchronously; wait until the bare-"/" menu is actually on screen.
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/Esc close/), { timeout: 10_000 });
    await settle(100);
    stdin.write(ESC);
    await settle(200);
    burst(stdin, "fix the bug");
    await vi.waitFor(() => expect(composerDraft(lastFrame() ?? "")).toBe("fix the bug"));
    await settle(COMPOSER_ALT_ENTER_MS + 20);
    stdin.write("\r");
    await vi.waitFor(() => expect(controller.submitted).toEqual(["fix the bug"]));
  });
});

it("schedules controller submit after Ink's pending ESC flush", async () => {
  const events: string[] = [];
  const inkFlush = new Promise<void>((resolve) => {
    setImmediate(() => {
      events.push("esc flushed");
      resolve();
    });
  });

  deferControllerSubmitUntilInkFlush(() => events.push("submit"));
  await inkFlush;
  await new Promise<void>((resolve) => { setImmediate(resolve); });

  expect(events).toEqual(["esc flushed", "submit"]);
});

describe("busy Esc — the Composer's Esc never also stops the turn", () => {
  it("closing a `/` menu while a turn runs leaves the turn running", async () => {
    const controller = createController(createTuiTurnQueue());
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={110} />);
    await goBusy(stdin, lastFrame);
    stdin.write("/");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/Esc close/), { timeout: 10_000 });
    await settle(100);
    stdin.write(ESC);
    await escWindow();
    await settle(100);
    expect(controller.interrupts()).toBe(0);
    expect(lastFrame() ?? "").toMatch(/working/i);
    expect(composerDraft(lastFrame() ?? "")).toBe("");
    // With nothing left for the Composer to close, the next Esc IS the stop key.
    stdin.write(ESC);
    await vi.waitFor(() => expect(controller.interrupts()).toBe(1));
  });

  it("the ESC half of a split ⌥⏎ does not stop the turn — the line breaks instead", async () => {
    const controller = createController(createTuiTurnQueue());
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={110} />);
    await goBusy(stdin, lastFrame);
    burst(stdin, "alpha");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("alpha"));
    stdin.write(ESC);
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    stdin.write("\r");
    burst(stdin, "beta");
    await escWindow();
    await settle(100);
    expect(controller.interrupts()).toBe(0);
    expect(composerDraft(lastFrame() ?? "")).toBe("alpha\nbeta");
  });

  it("submits a follow-up typed after the busy-Esc window even when the deferred stop is overdue", async () => {
    try {
      const turnQueue = createTuiTurnQueue();
      const controller = createController(turnQueue);
      const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={110} />);
      await goBusy(stdin, lastFrame);

      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      stdin.write(ESC);
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      // Advance the clock without running the pending stop timer. This is the ordering observed when
      // the event loop is loaded: the timer is due, but the queued PTY input is handled first.
      vi.setSystemTime(Date.now() + COMPOSER_ALT_ENTER_MS + 1);
      burst(stdin, "follow-up after Esc");
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      expect(lastFrame() ?? "").toContain("follow-up after Esc");
      stdin.write("\r");
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      expect(turnQueue.size()).toBe(1);

      // Let the already-due deferred stop run. The follow-up must remain work for the next turn,
      // rather than being pulled back into the draft by the interrupt's queue flush.
      await vi.runOnlyPendingTimersAsync();
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      expect(controller.interrupts()).toBe(1);
      expect(composerDraft(lastFrame() ?? "")).not.toContain("follow-up after Esc");
      expect(turnQueue.size()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("an Esc the Composer used does not arm the double-tap guard for the next idle Esc", async () => {
    const controller = createController(createTuiTurnQueue());
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={110} />);
    await goBusy(stdin, lastFrame);
    stdin.write("/");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/Esc close/), { timeout: 10_000 });
    stdin.write(ESC); // closes the menu; the turn keeps running
    await escWindow();
    controller.settle();
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/working/i));
    burst(stdin, "scratch");
    await vi.waitFor(() => expect(composerDraft(lastFrame() ?? "")).toBe("scratch"));
    stdin.write(ESC); // well inside the 1 s double-tap window — but no turn was stopped
    await vi.waitFor(() => expect(composerDraft(lastFrame() ?? "")).toBe(""));
    expect(controller.interrupts()).toBe(0);
  });

  it("a turn that settles inside the ⌥⏎ window is not also 'interrupted'", async () => {
    const controller = createController(createTuiTurnQueue());
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={110} />);
    await goBusy(stdin, lastFrame);
    stdin.write(ESC);
    controller.settle(); // the turn finishes on its own before the deferred stop fires
    await escWindow();
    await settle(100);
    expect(controller.interrupts()).toBe(0);
    expect(lastFrame() ?? "").not.toContain("interrupted");
  });

  it("a lone Esc on a running turn still stops it (parity with ⌃C)", async () => {
    const controller = createController(createTuiTurnQueue());
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={110} />);
    await goBusy(stdin, lastFrame);
    stdin.write(ESC);
    await vi.waitFor(() => expect(controller.interrupts()).toBe(1));
  });

  it("flushes Return+Esc before a synchronous submit callback can feed the next letter", async () => {
    let injectFollowUp: (() => void) | undefined;
    const controller = createController(createTuiTurnQueue(), {
      // A provider can synchronously write or re-enter the TUI while submit is starting. This
      // callback makes the timing deterministic: before the fix it arrives while Ink still owns the
      // trailing ESC, so Ink parses the first `f` as Alt+f and drops it.
      onSubmit: () => injectFollowUp?.()
    });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={110} />);
    injectFollowUp = () => stdin.write("follow-up after Esc");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));

    // One read contains a submitted line followed by a lone ESC. Ink defers that ESC so it can
    // decide whether it is an Alt chord; the submit callback tries to feed the follow-up before that
    // decision is flushed. App must yield the provider call until Ink has emitted the ESC.
    stdin.write(`first job\r${ESC}`);
    await vi.waitFor(() => expect(controller.interrupts()).toBe(1), { timeout: 2_000 });
    await vi.waitFor(() => expect(composerDraft(lastFrame() ?? "")).toBe("follow-up after Esc"));
  });
});

/** The composer's first row: its draft or its placeholder. */
function composerFirstRow(frame: string): string {
  const lines = frame.split("\n");
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i]?.startsWith("╭") === true) { start = i; }
  }
  return start < 0 ? "" : lines[start + 1] ?? "";
}

/** A controller whose submit is answered with only a message: no turn starts and no status arrives. */
function createNoTurnController(): ChatTuiController & { readonly submitted: string[] } {
  let h: TuiEventHandlers | undefined;
  const submitted: string[] = [];
  return {
    submitted,
    start(handlers: TuiEventHandlers) { h = handlers; handlers.onStatus({ statusLabel: "ready", busy: false }); },
    submit(text: string) {
      submitted.push(text);
      // What the live controller does when startup failed ("Not sent — this session has no working backend").
      h?.onMessage({ id: `sys-${submitted.length}`, role: "system", text: "Not sent — this session has no working backend." });
    },
    interrupt() {},
    resolveApproval() {},
    stop() {},
  } as ChatTuiController & { readonly submitted: string[] };
}

describe("submit-pending paint — Enter to the controller's answer", () => {
  it("never paints the idle prompt between Enter and the turn's busy status", async () => {
    const controller = createController(createTuiTurnQueue());
    const { lastFrame, stdin, frames } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={110} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    burst(stdin, "first job");
    await vi.waitFor(() => expect(composerDraft(lastFrame() ?? "")).toBe("first job"));
    await settle(COMPOSER_ALT_ENTER_MS + 20);
    const fromEnter = frames.length;
    stdin.write("\r");
    await vi.waitFor(() => expect(controller.submitted).toEqual(["first job"]));
    await vi.waitFor(() => expect(composerFirstRow(lastFrame() ?? "")).toContain("working…"));
    await settle(60);
    const idleAfterEnter = frames.slice(fromEnter).filter((frame) => composerFirstRow(frame).includes("type a task"));
    expect(idleAfterEnter).toEqual([]);
  });

  it("a submit answered with only a message returns the composer to idle, and the next message is sent", async () => {
    const controller = createNoTurnController();
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={110} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    burst(stdin, "first job");
    await vi.waitFor(() => expect(composerDraft(lastFrame() ?? "")).toBe("first job"));
    await settle(COMPOSER_ALT_ENTER_MS + 20);
    stdin.write("\r");
    await vi.waitFor(() => expect(controller.submitted).toEqual(["first job"]));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Not sent"));
    await vi.waitFor(() => expect(composerFirstRow(lastFrame() ?? "")).toContain("type a task"));
    burst(stdin, "second job");
    await vi.waitFor(() => expect(composerDraft(lastFrame() ?? "")).toBe("second job"));
    await settle(COMPOSER_ALT_ENTER_MS + 20);
    stdin.write("\r");
    await vi.waitFor(() => expect(controller.submitted).toEqual(["first job", "second job"]));
    await vi.waitFor(() => expect(composerFirstRow(lastFrame() ?? "")).toContain("type a task"));
    expect(lastFrame() ?? "").not.toContain("queued");
  });

  it("the managed-daemon-unavailable controller's submit does not leave the composer working", async () => {
    const controller = createManagedTuiUnavailableController("managed daemon is down for this test");
    const submit = vi.spyOn(controller, "submit");
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={110} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    burst(stdin, "first job");
    await vi.waitFor(() => expect(composerDraft(lastFrame() ?? "")).toBe("first job"));
    await settle(COMPOSER_ALT_ENTER_MS + 20);
    stdin.write("\r");
    await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(composerFirstRow(lastFrame() ?? "")).toContain("type a task"));
    burst(stdin, "second job");
    await vi.waitFor(() => expect(composerDraft(lastFrame() ?? "")).toBe("second job"));
    await settle(COMPOSER_ALT_ENTER_MS + 20);
    stdin.write("\r");
    await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
    expect(submit.mock.calls.map((call) => call[0])).toEqual(["first job", "second job"]);
  });
});

/** `/vim on` through the real composer (type, dismiss the slash menu, wait out the ⌥⏎ window, ⏎). */
async function vimOn(stdin: { write: (data: string) => void }, lastFrame: () => string | undefined): Promise<void> {
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
  stdin.write("/vim on");
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain("/vim on"));
  await settle(60);
  stdin.write(ESC);
  await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/run command/i));
  await escWindow();
  stdin.write("\r");
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain("vim mode ON"));
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain("-- INSERT --"));
  await settle(60);
}

/**
 * Vim mode, a running turn: the Esc that leaves INSERT is the vim layer's, never also "stop the turn"
 * (the P1 above: "a vim user leaving INSERT aborted it"). That holds with an EMPTY composer too — a
 * vim user presses Esc to reach NORMAL by reflex, and PTY flow flow-vim-user#f0024.4 forbids
 * "⊘ interrupted" for exactly that keystroke. A stuck-states change that let the empty-composer Esc
 * stop the turn again broke that flow (lane 0/5 vs release 4/4) and was reverted. In NORMAL the next
 * Esc is the stop key, and Ctrl-C stops from either mode.
 */
describe("vim mode — busy Esc", () => {
  it("with an EMPTY composer, the first Esc only leaves INSERT (the turn keeps running); the second Esc stops it", async () => {
    const controller = createController(createTuiTurnQueue());
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={110} />);
    await vimOn(stdin, lastFrame);
    await goBusy(stdin, lastFrame);
    expect(composerDraft(lastFrame() ?? "")).toBe("");
    stdin.write(ESC);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("-- NORMAL --"));
    await escWindow();
    await settle(100);
    expect(controller.interrupts()).toBe(0);
    expect(lastFrame() ?? "").toMatch(/working/i);
    stdin.write(ESC);
    await vi.waitFor(() => expect(controller.interrupts()).toBe(1));
  });

  it("Ctrl-C in INSERT stops the turn on the first press", async () => {
    const controller = createController(createTuiTurnQueue());
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={110} />);
    await vimOn(stdin, lastFrame);
    await goBusy(stdin, lastFrame);
    expect(lastFrame() ?? "").toContain("-- INSERT --");
    stdin.write("\u0003");
    await vi.waitFor(() => expect(controller.interrupts()).toBe(1));
  });

  it("with a draft, the first Esc only leaves INSERT (the turn keeps running); the second Esc stops it", async () => {
    const controller = createController(createTuiTurnQueue());
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={110} />);
    await vimOn(stdin, lastFrame);
    await goBusy(stdin, lastFrame);
    burst(stdin, "half typed");
    await vi.waitFor(() => expect(composerDraft(lastFrame() ?? "")).toBe("half typed"));
    stdin.write(ESC);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("-- NORMAL --"));
    await escWindow();
    await settle(100);
    expect(controller.interrupts()).toBe(0);
    expect(composerDraft(lastFrame() ?? "")).toBe("half typed");
    stdin.write(ESC);
    await vi.waitFor(() => expect(controller.interrupts()).toBe(1));
    expect(composerDraft(lastFrame() ?? "")).toBe("half typed");
  });
});

describe("double-tap Esc stop keeps the flushed follow-ups", () => {
  it("the second tap, landing after the turn settled, does not wipe what the first tap restored", async () => {
    const turnQueue = createTuiTurnQueue();
    const controller = createController(turnQueue);
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={110} />);
    await goBusy(stdin, lastFrame);
    burst(stdin, "queued follow-up");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("queued follow-up"));
    stdin.write("\r");
    await vi.waitFor(() => expect(turnQueue.size()).toBe(1));
    await settle();
    stdin.write(ESC); // tap 1: stop + flush the queued follow-up back into the composer
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("interrupted"));
    await vi.waitFor(() => expect(composerDraft(lastFrame() ?? "")).toBe("queued follow-up"));
    stdin.write(ESC); // tap 2: the turn is idle now — this used to clear the draft 40 ms later
    await settle(300);
    expect(composerDraft(lastFrame() ?? "")).toBe("queued follow-up");
  });

  it("an idle Esc clear is undoable with ⌃⇧Z", async () => {
    const controller = createController(createTuiTurnQueue());
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={110} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    burst(stdin, "a long draft I did not mean to lose");
    await vi.waitFor(() => expect(composerDraft(lastFrame() ?? "")).toBe("a long draft I did not mean to lose"));
    stdin.write(ESC);
    await vi.waitFor(() => expect(composerDraft(lastFrame() ?? "")).toBe(""));
    stdin.write("\u001b[122;6u"); // ⌃⇧Z (kitty CSI-u)
    await vi.waitFor(() => expect(composerDraft(lastFrame() ?? "")).toBe("a long draft I did not mean to lose"));
  });
});

describe("idle Esc on a `/` draft (flow-slash-discovery, f0012.2)", () => {
  it("the first Esc closes the slash menu and keeps `/he`; the second Esc clears it (⌃⇧Z brings it back)", async () => {
    const controller = createController(createTuiTurnQueue());
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={110} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    burst(stdin, "/he");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/Esc close/), { timeout: 10_000 });
    await settle(100);
    stdin.write(ESC); // the menu's Esc: it closes, the typed text stays
    await settle(300);
    expect(composerDraft(lastFrame() ?? "")).toBe("/he");
    expect(lastFrame() ?? "").not.toMatch(/Esc close/);
    // Measured on the sweep build: every slash draft counted as "menu likely open", so this Esc did
    // nothing and only ⌃U or Backspace could clear the line (a plain draft clears on Esc).
    stdin.write(ESC);
    await vi.waitFor(() => expect(composerDraft(lastFrame() ?? "")).toBe(""));
    stdin.write("\u001b[122;6u"); // ⌃⇧Z (kitty CSI-u)
    await vi.waitFor(() => expect(composerDraft(lastFrame() ?? "")).toBe("/he"));
  });

  it("a `/command args` draft can be cleared with Esc once no panel owns the key", async () => {
    const controller = createController(createTuiTurnQueue());
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={110} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    burst(stdin, "/history parser zzz-no-such-value");
    await vi.waitFor(() => expect(composerDraft(lastFrame() ?? "")).toBe("/history parser zzz-no-such-value"));
    await settle(300);
    stdin.write(ESC);
    // A panel the Composer still owns takes this Esc first; the next one must clear the line.
    await settle(300);
    if (composerDraft(lastFrame() ?? "") !== "") {
      stdin.write(ESC);
    }
    await vi.waitFor(() => expect(composerDraft(lastFrame() ?? "")).toBe(""));
  });
});

describe("F2 — a sentence that began with `/` is given back, with ⏎ send-as-message", () => {
  it("`/fix the bug` comes back to the composer after the Unknown-command card; Enter sends it as a message", async () => {
    const controller = createController(createTuiTurnQueue(), { unknownSlash: true });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={110} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    burst(stdin, "/fix the bug");
    await vi.waitFor(() => expect(composerDraft(lastFrame() ?? "")).toBe("/fix the bug"));
    await settle(COMPOSER_ALT_ENTER_MS + 20);
    stdin.write("\r");
    await vi.waitFor(() => expect(controller.dispatched).toEqual(["/fix the bug"]));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("/fix is not a command · ⏎ send this as a message"));
    expect(composerDraft(lastFrame() ?? "")).toBe("/fix the bug");
    await settle(COMPOSER_ALT_ENTER_MS + 20);
    stdin.write("\r");
    await vi.waitFor(() => expect(controller.submitted).toEqual(["/fix the bug"]));
    expect(controller.dispatched).toEqual(["/fix the bug"]); // not re-dispatched as a command
  });

  it("the restored line is not stuck: Esc clears it (no menu owns that Esc) and ⌃⇧Z brings it back", async () => {
    const controller = createController(createTuiTurnQueue(), { unknownSlash: true });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={110} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    burst(stdin, "/fix the bug");
    await vi.waitFor(() => expect(composerDraft(lastFrame() ?? "")).toBe("/fix the bug"));
    await settle(COMPOSER_ALT_ENTER_MS + 20);
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("/fix is not a command"));
    stdin.write(ESC);
    await vi.waitFor(() => expect(composerDraft(lastFrame() ?? "")).toBe(""));
    expect(lastFrame() ?? "").not.toContain("is not a command");
    stdin.write("\u001b[122;6u"); // ⌃⇧Z (kitty CSI-u)
    await vi.waitFor(() => expect(composerDraft(lastFrame() ?? "")).toBe("/fix the bug"));
  });

  it("a lone unknown `/token` stays a typo: the card answers it and the composer stays empty", async () => {
    const controller = createController(createTuiTurnQueue(), { unknownSlash: true });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={110} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    burst(stdin, "/zzqx");
    await vi.waitFor(() => expect(composerDraft(lastFrame() ?? "")).toBe("/zzqx"));
    await settle(COMPOSER_ALT_ENTER_MS + 20);
    stdin.write("\r");
    await vi.waitFor(() => expect(controller.dispatched).toEqual(["/zzqx"]));
    await settle();
    expect(composerDraft(lastFrame() ?? "")).toBe("");
  });
});

/**
 * Esc and the next key in ONE stdin read. After an event-loop stall (launch, the first
 * turn) the PTY hands node "\r", ESC and the follow-up in one chunk, and Ink 6.8 parses ESC + `f` as a
 * single Alt+f event. Alt+f does nothing on an empty draft, so the Esc (stop the turn) and the `f`
 * both vanished: the model got "ollow-up after Esc". The input guard now splits an ESC + key event
 * whose Alt chord would not act into Esc, then the key; a chord that acts is left alone.
 */
describe("Esc merged with the next key in one read", () => {
  it("Return, Esc and the follow-up in ONE read: the new turn is stopped and the follow-up keeps its first letter", async () => {
    const controller = createController(createTuiTurnQueue());
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={110} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    burst(stdin, "first job");
    await vi.waitFor(() => expect(composerDraft(lastFrame() ?? "")).toBe("first job"));
    stdin.write(`\r${ESC}follow-up after Esc`);
    await vi.waitFor(() => expect(controller.submitted).toEqual(["first job"]));
    await vi.waitFor(() => expect(controller.interrupts()).toBe(1), { timeout: 2_000 });
    await vi.waitFor(() => expect(composerDraft(lastFrame() ?? "")).toBe("follow-up after Esc"));
    await settle(3_000); // "a letter seconds later" is typed into a settled composer as usual
    burst(stdin, "!");
    await vi.waitFor(() => expect(composerDraft(lastFrame() ?? "")).toBe("follow-up after Esc!"));
  }, 15_000);

  it("busy: ESC + `f` in one read stops the turn AND types `f`", async () => {
    const controller = createController(createTuiTurnQueue());
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={110} />);
    await goBusy(stdin, lastFrame);
    stdin.write(`${ESC}f`);
    await vi.waitFor(() => expect(controller.interrupts()).toBe(1));
    await vi.waitFor(() => expect(composerDraft(lastFrame() ?? "")).toBe("f"));
  });

  it("idle on an empty composer: ESC + `f` in one read types `f`", async () => {
    const controller = createController(createTuiTurnQueue());
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={110} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    stdin.write(`${ESC}f`);
    await vi.waitFor(() => expect(composerDraft(lastFrame() ?? "")).toBe("f"));
    expect(controller.interrupts()).toBe(0);
  });

  it("idle with a draft: ESC + an unbound key clears the draft (the Esc) and keeps the key", async () => {
    const controller = createController(createTuiTurnQueue());
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={110} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    burst(stdin, "abc");
    await vi.waitFor(() => expect(composerDraft(lastFrame() ?? "")).toBe("abc"));
    await escWindow();
    stdin.write(`${ESC}x`);
    await vi.waitFor(() => expect(composerDraft(lastFrame() ?? "")).toBe("x"));
  });

  it("a bound chord is unchanged: ⌥b on a draft is still word-left, with no Esc effect", async () => {
    const controller = createController(createTuiTurnQueue());
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={110} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    burst(stdin, "hello world");
    await vi.waitFor(() => expect(composerDraft(lastFrame() ?? "")).toBe("hello world"));
    await escWindow();
    stdin.write(`${ESC}b`);
    await settle(COMPOSER_ALT_ENTER_MS + 60);
    stdin.write("X");
    await vi.waitFor(() => expect(composerDraft(lastFrame() ?? "")).toBe("hello Xworld"));
  });

  it("a bound chord is unchanged: ⌥. is the effort key, never Esc or a typed `.`", async () => {
    const controller = createController(createTuiTurnQueue());
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={110} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    burst(stdin, "keep me");
    await vi.waitFor(() => expect(composerDraft(lastFrame() ?? "")).toBe("keep me"));
    await escWindow();
    stdin.write(`${ESC}.`);
    await settle(COMPOSER_ALT_ENTER_MS + 100);
    expect(composerDraft(lastFrame() ?? "")).toBe("keep me");
  });

  it("a bracketed paste is unchanged and never stops a running turn", async () => {
    const controller = createController(createTuiTurnQueue());
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={110} />);
    await goBusy(stdin, lastFrame);
    stdin.write(`${ESC}[200~one two${ESC}[201~`);
    await vi.waitFor(() => expect(composerDraft(lastFrame() ?? "")).toBe("one two"));
    await escWindow();
    expect(controller.interrupts()).toBe(0);
  });

  it("vim INSERT: ESC + `j` in one read is Esc (to NORMAL), then `j`, never typed text", async () => {
    const controller = createController(createTuiTurnQueue());
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={110} />);
    await vimOn(stdin, lastFrame);
    burst(stdin, "abc");
    await vi.waitFor(() => expect(composerDraft(lastFrame() ?? "")).toBe("abc"));
    stdin.write(`${ESC}j`);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("-- NORMAL --"));
    await settle(COMPOSER_ALT_ENTER_MS + 60);
    expect(composerDraft(lastFrame() ?? "")).toBe("abc");
  });
});
