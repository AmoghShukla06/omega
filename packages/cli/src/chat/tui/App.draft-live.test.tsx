import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createTuiTurnQueue, type TuiTurnQueue } from "./turn-queue.js";
import {
  createSteerRegistry,
  formatSteerIdleNotice,
  formatSteerRegisteredReceipt,
  type SteerTarget,
  type TuiSteerAck,
} from "../steer-delivery.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

/**
 * T7 — App CONSUMES the draft, and it used to consume its own render-lagged copy.
 *
 * The composer folds the draft one keypress at a time against an authoritative ref (T1). App holds
 * only a MIRROR of that draft, written from `onChange`. Where App merely PAINTS the mirror the lag is
 * invisible; where App CONSUMES it — the busy-Enter queue, the double-Esc steer flush, the idle-Esc
 * clear, the `$EDITOR` round-trip — a keystroke React has not committed yet is simply not there. That
 * is the owner's literal complaint: "a follow-up typed fast and queued immediately is queued a
 * character or two short."
 *
 * Every test below types ONE CHARACTER PER `stdin.write` in a single synchronous burst, with no
 * `await` between the last character and the key that consumes it. That is the whole mechanism: Ink
 * delivers each write as its own `useInput` call, React commits nothing until the burst returns to
 * the event loop, so the consuming keypress runs while App's mirror still holds the pre-burst value.
 * A test that awaits a render in between would pass on the defect — and so would a test that asserts
 * before the app has settled, which is why every assertion here is made after an explicit settle.
 *
 * Measured against the pre-fix code, all five fail: submit queues NOTHING (the empty mirror fails
 * the non-empty-draft guard) or queues only the committed head, the Esc flush writes the queued/steer
 * text over the draft and DESTROYS the typed tail, idle Esc cannot see the draft it is meant to
 * clear, and `$EDITOR` opens on the empty line.
 */

const { render, cleanup: cleanupInkRenders } = createTrackedInkRenderer();
afterEach(cleanupInkRenders);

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

/** Type `text` one character per write, with NO commit in between — a fast typist, faithfully. */
function burst(stdin: { write: (data: string) => void }, text: string): void {
  for (const ch of [...text]) {
    stdin.write(ch);
  }
}

/** Long enough for a queued microtask AND the React commit it schedules to land. */
const settle = (ms = 250): Promise<void> => new Promise((r) => setTimeout(r, ms));

const PLACEHOLDER_PREFIXES = ["type a task, or /help", "working…", "talking to "];

/**
 * The composer's draft as a human reads it off the screen: the LAST bordered box in the frame, with
 * the border, the `›` marker, the continuation indent and the cursor glyph removed. Asserting on the
 * draft — rather than on "does the frame contain the text somewhere" — is deliberate: the transcript
 * echoes steers and queue notices, so a frame-wide `toContain` would pass while the draft was gone.
 */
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
    const inner = line.replace(/^│/, "").replace(/│$/, "");
    const body = out.length === 0 ? inner.replace(/^ › /, "") : inner.replace(/^ {3}/, "");
    out.push(body.replace(/▍/g, "").trimEnd());
  }
  const draft = out.join("\n").replace(/\n+$/, "");
  return PLACEHOLDER_PREFIXES.some((p) => draft.startsWith(p)) ? "" : draft;
}

/**
 * The steering surface App narrows off the controller (`tuiSteerOf`), plus the shared turn queue.
 * Register-only-while-busy mirrors the live controller, so the submit/Esc routing under test is real.
 */
function createSteeringController(turnQueue: TuiTurnQueue): ChatTuiController & { readonly turnQueue: TuiTurnQueue } {
  let h: TuiEventHandlers | undefined;
  let busy = false;
  const registry = createSteerRegistry();
  const reg = (target: SteerTarget, text: string, display?: string): TuiSteerAck => {
    const body = text.trim();
    if (body.length === 0 || !busy) { return { registered: false, receipt: formatSteerIdleNotice() }; }
    registry.register({ ownerId: 1, text: body, ...(display !== undefined ? { display } : {}), target, nowMs: 0 });
    return { registered: true, receipt: formatSteerRegisteredReceipt(target) };
  };
  const controller = {
    turnQueue,
    start(handlers: TuiEventHandlers) { h = handlers; handlers.onStatus({ statusLabel: "ready", busy: false }); },
    submit() { busy = true; h?.onStatus({ busy: true, statusLabel: "agent working" }); },
    interrupt() { busy = false; h?.onStatus({ busy: false, statusLabel: "interrupted" }); },
    resolveApproval() {},
    stop() {},
    steer: (text: string, display?: string) => reg({ kind: "turn" }, text, display),
    steerMember: (role: string, text: string, display?: string) => reg({ kind: "society", role }, text, display),
    takePendingSteers: () => registry.flush().map((s) => s.text),
  };
  return controller as unknown as ChatTuiController & { readonly turnQueue: TuiTurnQueue };
}

/** Run one real turn so the app is busy — the state in which Enter queues and Esc flushes. */
async function goBusy(
  stdin: { write: (data: string) => void },
  lastFrame: () => string | undefined,
): Promise<void> {
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
  burst(stdin, "first job");
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain("first job"));
  stdin.write("\r");
  await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/working/i));
  await settle(60);
}

const FOLLOW_UP = "then run the full suite and post the diff";

describe("ChatApp — T7 · App consumes the LIVE draft, never its render-lagged mirror", () => {
  it("busy-Enter queues the whole draft when every character was typed inside one commit window", async () => {
    const turnQueue = createTuiTurnQueue();
    const { lastFrame, stdin } = render(
      <ChatApp controller={createSteeringController(turnQueue)} initialStatus={STATUS} columns={100} />
    );
    await goBusy(stdin, lastFrame);

    // The burst and Enter that consumes it are ONE synchronous task, so React commits nothing in
    // between and App's mirror still reads "". Pre-fix that means the draft is not queued at all —
    // the `input.trim().length > 0` guard rejects text the user can plainly see on screen.
    burst(stdin, FOLLOW_UP);
    stdin.write("\r");

    await vi.waitFor(() => expect(turnQueue.size()).toBe(1));
    expect(turnQueue.snapshot().items.map((i) => i.input)).toEqual([FOLLOW_UP]);
  });

  it("busy-Enter queues the characters typed after the last commit (never short by the tail)", async () => {
    const turnQueue = createTuiTurnQueue();
    const { lastFrame, stdin } = render(
      <ChatApp controller={createSteeringController(turnQueue)} initialStatus={STATUS} columns={100} />
    );
    await goBusy(stdin, lastFrame);

    const head = "then run the full suite";
    const tail = " and post the diff";
    burst(stdin, head);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(head));
    // …and now the tail, with Enter immediately behind it: the owner's report exactly. Pre-fix the
    // queue holds `head` alone and the tail is gone without a word.
    burst(stdin, tail);
    stdin.write("\r");

    await vi.waitFor(() => expect(turnQueue.size()).toBe(1));
    expect(turnQueue.snapshot().items[0]?.input).toBe(head + tail);
  });

  it("Ctrl+S on a pasted draft that waits for the next turn tells the controller what was pasted", async () => {
    const turnQueue = createTuiTurnQueue();
    const noted: string[][] = [];
    const controller = Object.assign(createSteeringController(turnQueue), {
      canSteerNow: () => false,
      notePastedText: (payloads: readonly string[]) => { noted.push([...payloads]); }
    });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await goBusy(stdin, lastFrame);
    const pasted = Array.from({ length: 12 }, (_, i) => `line ${i} @notes.txt`).join("\n");
    stdin.write(pasted);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("[pasted 12 lines"));
    stdin.write("\u0013");
    await vi.waitFor(() => expect(turnQueue.size()).toBe(1));
    expect(turnQueue.snapshot().items[0]?.input).toBe(pasted);
    expect(noted).toEqual([[pasted]]);
  });

  it("the Esc flush restores the live draft AHEAD of a pending steer, instead of overwriting it", async () => {
    const turnQueue = createTuiTurnQueue();
    const { lastFrame, stdin } = render(
      <ChatApp controller={createSteeringController(turnQueue)} initialStatus={STATUS} columns={100} />
    );
    await goBusy(stdin, lastFrame);

    burst(stdin, "steer alpha");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("steer alpha"));
    stdin.write("\u0013"); // Ctrl+S while busy → steers the running turn
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("steering in"));
    await settle(60);

    burst(stdin, "draft gamma");
    stdin.write("\u001B"); // Esc → interrupt + flush the held work back into the composer

    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("interrupted"));
    await settle();
    // Pre-fix the flush composed the MIRROR (empty), so it restored "steer alpha" alone and wrote it
    // over the composer — the typed draft was destroyed, not merely omitted.
    expect(composerDraft(lastFrame() ?? "")).toBe("draft gamma\nsteer alpha");
  });

  it("the Esc flush keeps the live draft AND the queued item, in order", async () => {
    const turnQueue = createTuiTurnQueue();
    const { lastFrame, stdin } = render(
      <ChatApp controller={createSteeringController(turnQueue)} initialStatus={STATUS} columns={100} />
    );
    await goBusy(stdin, lastFrame);

    burst(stdin, "queue beta");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("queue beta"));
    stdin.write("\r");
    await vi.waitFor(() => expect(turnQueue.size()).toBe(1));
    await settle(); // the submit's composer clear must land before the next draft is typed

    burst(stdin, "draft gamma");
    stdin.write("\u001B");

    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("interrupted"));
    await settle();
    expect(composerDraft(lastFrame() ?? "")).toBe("draft gamma\nqueue beta");
    expect(turnQueue.size()).toBe(0);
  });

  it("idle Esc clears a draft it can only see live (rather than arming a history rewind over it)", async () => {
    const turnQueue = createTuiTurnQueue();
    const { lastFrame, stdin } = render(
      <ChatApp controller={createSteeringController(turnQueue)} initialStatus={STATUS} columns={100} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));

    burst(stdin, "abc");
    stdin.write("\u001B"); // Esc, while "abc" is still uncommitted in App's mirror

    await settle();
    // Pre-fix App sees an EMPTY draft here, skips the clear, and arms the double-Esc history rewind —
    // so the next Esc pastes an old message over text the user is still looking at.
    expect(composerDraft(lastFrame() ?? "")).toBe("");
  });

  it("idle Esc clears a CJK draft typed as a burst (IME commit in one window)", async () => {
    const turnQueue = createTuiTurnQueue();
    const { lastFrame, stdin } = render(
      <ChatApp controller={createSteeringController(turnQueue)} initialStatus={STATUS} columns={100} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));

    burst(stdin, "日本語");
    stdin.write("\u001B");

    await settle();
    expect(composerDraft(lastFrame() ?? "")).toBe("");
  });

  it("split Esc then Return (advertised ⌥⏎) inserts a newline and does not submit", async () => {
    const turnQueue = createTuiTurnQueue();
    const { lastFrame, stdin } = render(
      <ChatApp controller={createSteeringController(turnQueue)} initialStatus={STATUS} columns={100} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));

    burst(stdin, "omega-alt-a");
    stdin.write("\u001B");
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    stdin.write("\r");
    burst(stdin, "omega-alt-b");
    await settle();

    const draft = composerDraft(lastFrame() ?? "");
    expect(draft).toContain("omega-alt-a");
    expect(draft).toContain("omega-alt-b");
    expect(lastFrame() ?? "").not.toMatch(/working/i);
  });

  it("$EDITOR opens on the live draft, not the last painted one", async () => {
    const turnQueue = createTuiTurnQueue();
    const opened: string[] = [];
    const { lastFrame, stdin } = render(
      <ChatApp
        controller={createSteeringController(turnQueue)}
        initialStatus={STATUS}
        columns={100}
        editInEditor={(line) => { opened.push(line); return line; }}
      />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));

    burst(stdin, "fix the flaky test");
    stdin.write("\u0007"); // Ctrl-G — the default `editor` binding

    await vi.waitFor(() => expect(opened.length).toBe(1));
    expect(opened[0]).toBe("fix the flaky test");
  });
});
