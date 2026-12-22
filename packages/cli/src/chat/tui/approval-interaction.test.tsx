import { describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import { ChatApp } from "./App.js";
import type {
  ChatTuiController,
  TuiApprovalDecision,
  TuiApprovalRequest,
  TuiEventHandlers,
  TuiStatus
} from "./types.js";

const STATUS: TuiStatus = {
  model: "workspace",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready"
};

const REMOTE_REQUEST: TuiApprovalRequest = {
  id: "ap-1",
  command: "rm -rf tmp",
  risk: "high",
  detail: "Delete generated output before rebuilding.",
  kind: "command",
  requestedAt: new Date(Date.now() - 8_000).toISOString(),
  allowedDecisions: ["once", "deny"]
};

const ESC = "\u001b";

const settleInkInput = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
/** A real timer tick — Ink needs one to parse a multi-byte arrow sequence and commit the new highlight. */
const settleKey = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 50));

describe("ChatApp approval interaction", () => {
  it("keeps the request visible until acknowledgement and blocks a double submit", async () => {
    const acknowledgement = deferred<void>();
    const harness = approvalHarness(() => acknowledgement.promise);
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    harness.emit(REMOTE_REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await settleInkInput();

    // T4 — the decision gesture is a navigation gesture plus Enter; a bare `o` no longer decides,
    // because an approval that lands mid-sentence must not be answered by the user's prose, and the
    // overlay OPENS on `deny` so that an unread Enter cannot approve. Walk to "once" first. T4b — the
    // menu now runs least-permissive first (`deny · once`) and every key clamps, so that walk is ↓,
    // not ↑. The property under test is unchanged: a DOUBLE gesture still submits exactly once.
    stdin.write(`${ESC}[B`); // ↓ — deny → once
    await settleKey();
    stdin.write("\r");
    stdin.write("\r");

    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledTimes(1));
    expect(harness.resolveApproval).toHaveBeenCalledWith("ap-1", "once");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Submitting once..."));
    expect(lastFrame() ?? "").toContain("rm -rf tmp");

    acknowledgement.resolve();
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("rm -rf tmp"));
  });

  it("retains a failed request with a visible retry and clears it after a successful retry", async () => {
    let attempt = 0;
    const harness = approvalHarness(async () => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error("HTTP 503 temporarily unavailable");
      }
    });
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    harness.emit(REMOTE_REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await settleInkInput();

    stdin.write("\r"); // T4 — Enter confirms the highlighted option; bare letters no longer decide
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Submission failed: HTTP 503 temporarily unavailable"));
    expect(lastFrame() ?? "").toContain("Choose again to retry.");
    expect(lastFrame() ?? "").toContain("rm -rf tmp");
    await settleInkInput();

    stdin.write("\r");
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("rm -rf tmp"));
  });

  it("removes an externally resolved queued id without dismissing the active request", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={48} rows={20} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    harness.emit(REMOTE_REQUEST);
    harness.emit({ ...REMOTE_REQUEST, id: "ap-2", command: "pnpm publish" });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("1 of 2"));
    const queued = lastFrame() ?? "";
    expect(queued).toContain("rm -rf tmp");
    expect(queued).toContain("next waits");
    expect(queued).not.toContain("pnpm publish");
    expect(queued).toMatch(/waiting \d+s/);
    expect(queued).not.toContain(REMOTE_REQUEST.requestedAt ?? "no-stamp");

    harness.resolveExternally("ap-2");
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("1 of 2"));
    expect(lastFrame() ?? "").toContain("rm -rf tmp");
    expect(lastFrame() ?? "").not.toContain("pnpm publish");

    harness.resolveExternally("missing-id");
    expect(lastFrame() ?? "").toContain("rm -rf tmp");
    harness.resolveExternally("ap-1");
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("rm -rf tmp"));
    expect(harness.resolveApproval).not.toHaveBeenCalled();
  });

  it("a bare Enter denies the visible card and then reveals the next — never a grant, never two commands", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    harness.emit(REMOTE_REQUEST);
    harness.emit({ ...REMOTE_REQUEST, id: "ap-2", command: "pnpm publish" });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("1 of 2"));
    expect(lastFrame() ?? "").not.toContain("pnpm publish");
    await settleInkInput();

    stdin.write("\r"); // T4 — overlay opens on deny; unread Enter is the recoverable outcome
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-1", "deny"));
    expect(harness.resolveApproval).not.toHaveBeenCalledWith("ap-1", "once");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("pnpm publish"));
    expect(lastFrame() ?? "").not.toContain("rm -rf tmp");
    expect(lastFrame() ?? "").not.toContain("1 of 2");
    expect(harness.resolveApproval).toHaveBeenCalledTimes(1);
  });

  // ── F5 · WAIT FOR THE PERSON; AUTO-DENY ONLY WHEN THE SESSION SAYS IT IS UNATTENDED ───────────────
  it("an interactive card has no countdown and is never auto-denied", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} env={{}} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    harness.emit({ ...REMOTE_REQUEST, requestedAt: new Date(Date.now() - 300_000).toISOString() });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await settleKey();
    expect(lastFrame() ?? "").toContain("waiting 5m");
    expect(lastFrame() ?? "").not.toContain("auto-deny");
    expect(harness.resolveApproval).not.toHaveBeenCalled();
  });

  it("OMEGA_TUI_APPROVAL_TIMEOUT_MS opts an unattended session into the auto-deny", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} env={{ OMEGA_TUI_APPROVAL_TIMEOUT_MS: "60" }} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    harness.emit({ ...REMOTE_REQUEST, requestedAt: new Date().toISOString() });
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-1", "deny", "timed_out"), { timeout: 2000 });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("auto-denied after timeout"));
  });

  // ── P0 · A DECISION THE CONTROLLER NEVER ACKNOWLEDGES MUST NOT TRAP THE KEYBOARD ─────────────────
  // Measured: a remote workspace whose POST stalled left the card reading "Submitting once..." with
  // EVERY key dead — Esc and Ctrl-C included — and resolveApproval had no timeout at all.
  it("Esc while a decision is stuck submitting hands the card back, and a second Esc denies", async () => {
    const harness = approvalHarness(() => new Promise<void>(() => {})); // never settles
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    harness.emit(REMOTE_REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await settleInkInput();

    stdin.write(`${ESC}[B`); // deny → once
    await settleKey();
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Submitting once..."));
    await settleKey();

    stdin.write(ESC); // stop waiting
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("you stopped waiting"));
    expect(lastFrame() ?? "").toMatch(/Choose[\s║]+again/u); // wherever the row wraps
    expect(lastFrame() ?? "").toContain("rm -rf tmp");
    await settleKey();

    stdin.write(ESC); // the card is answerable again: Esc denies
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-1", "deny"));
    expect(harness.resolveApproval).toHaveBeenCalledTimes(2);
  });

  it("an unacknowledged decision is released on its own after the submit timeout", async () => {
    let attempt = 0;
    const harness = approvalHarness(() => {
      attempt += 1;
      return attempt === 1 ? new Promise<void>(() => {}) : Promise.resolve();
    });
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} approvalSubmitTimeoutMs={80} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    harness.emit(REMOTE_REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await settleInkInput();

    stdin.write("\r"); // deny (the card opens on deny) — the controller never answers
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("was not acknowledged within"), { timeout: 2000 });
    await settleKey();
    stdin.write("\r"); // retry
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("rm -rf tmp"));
  });

  it("Ctrl-C while a decision is stuck submitting stops the turn and dismisses the card", async () => {
    const harness = approvalHarness(() => new Promise<void>(() => {}));
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    harness.setBusy(true);
    harness.emit(REMOTE_REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await settleInkInput();

    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Submitting deny..."));
    await settleKey();
    stdin.write("\u0003"); // Ctrl-C
    await vi.waitFor(() => expect(harness.interrupt).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("rm -rf tmp"));
    expect(lastFrame() ?? "").toContain("Stopping the turn");
  });

  it("Ctrl-C at a card denies it and interrupts the turn — never a letter in the draft", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    harness.setBusy(true);
    harness.emit(REMOTE_REQUEST);
    harness.emit({ ...REMOTE_REQUEST, id: "ap-2", command: "pnpm publish" });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("1 of 2"));
    await settleInkInput();

    stdin.write("\u0003");
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-1", "deny", "interrupted"));
    await vi.waitFor(() => expect(harness.interrupt).toHaveBeenCalledTimes(1));
    // The queued card belonged to the same turn: it is denied explicitly and dismissed, not revealed
    // and left to answer (and not left pending on the interrupt alone — see the idle case below).
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("rm -rf tmp"));
    expect(lastFrame() ?? "").not.toContain("pnpm publish");
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-2", "deny", "interrupted"));
    expect(harness.resolveApproval).toHaveBeenCalledTimes(2);
    expect(lastFrame() ?? "").toContain("Stopping the turn");
  });

  // Review finding — with no turn busy (an idle slash command raised the cards) there is no interrupt
  // to deny the queued cards, so dismissing them left their requests pending with nobody able to answer,
  // and the transcript claimed a turn was being stopped when none was.
  it("Ctrl-C with no turn running denies every queued card itself and does not claim to stop a turn", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    harness.emit(REMOTE_REQUEST);
    harness.emit({ ...REMOTE_REQUEST, id: "ap-2", command: "pnpm publish" });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("1 of 2"));
    await settleInkInput();

    stdin.write("\u0003");
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-1", "deny", "interrupted"));
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-2", "deny", "interrupted"));
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("rm -rf tmp"));
    expect(lastFrame() ?? "").not.toContain("pnpm publish");
    expect(lastFrame() ?? "").toContain("approval denied (ctrl-c)");
    expect(lastFrame() ?? "").not.toContain("Stopping the turn");
    expect(harness.interrupt).not.toHaveBeenCalled();
  });

  // A card that offers no deny, with no turn to stop, is refused on the card rather than dismissed. The
  // refusal must not latch the card: pressed twice, the same refusal copy used to leave every key dead.
  it("Ctrl-C at a card with no deny and no turn running is refused and leaves the card answerable", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    harness.emit({ ...REMOTE_REQUEST, allowedDecisions: ["once"] });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await settleKey();

    stdin.write("\u0003");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("not supported"));
    await settleKey();
    stdin.write("\u0003");
    await settleKey();
    expect(lastFrame() ?? "").toContain("rm -rf tmp");
    // Tiered default — the card opens on its only option, `once`, a highlight nobody moved, so Enter
    // grants it only once the card is ARMED (600 ms on screen). Wait that out, then answer.
    await new Promise((resolve) => setTimeout(resolve, 700));
    stdin.write("\r");
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-1", "once"));
    expect(harness.resolveApproval).not.toHaveBeenCalledWith("ap-1", "deny");
    expect(harness.interrupt).not.toHaveBeenCalled();
  });
});

// ── F24 · ONE-KEYSTROKE ANSWERS, ONLY ONCE THE CARD IS ARMED ─────────────────────────────────────────
// Live persona simulation (gpt-6-luna playing developers): people pressed → repeatedly without Enter,
// typed "once", pressed Tab, and the card sat until timeout. Claude Code and Codex answer with one key.
// A digit decides only once the card has been on screen long enough that it cannot be the tail of a
// sentence the user was typing when it appeared (the shipped arming window is 600 ms).
describe("ChatApp approval one-key answers (F24/F20)", () => {
  /** Comfortably past the 600 ms arming window. A literal, so this file needs no new import. */
  const PAST_ARMING_WINDOW_MS = 700;

  it("'1' approves once after the arming window, with no Enter", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    harness.emit(REMOTE_REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    // esc deny is active immediately; digit shortcut hints (`1 once`) appear only once the arming window has elapsed
    expect(lastFrame() ?? "").toContain("esc deny");
    await new Promise((resolve) => setTimeout(resolve, PAST_ARMING_WINDOW_MS));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("1 once"));

    stdin.write("1");
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-1", "once"));
    expect(harness.resolveApproval).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("rm -rf tmp"));
    // the digit was a decision, not typing: the draft is still empty (its placeholder is showing)
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
  });

  it("a digit that lands right as the card appears is the user's text, not a decision", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    harness.emit(REMOTE_REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await settleKey();

    stdin.write("1"); // inside the arming window: the tail of "run step 1", say
    await settleKey();
    expect(harness.resolveApproval).not.toHaveBeenCalled();
    // …and once stray text has arrived the digits are off for this card, even after the window
    await new Promise((resolve) => setTimeout(resolve, PAST_ARMING_WINDOW_MS));
    stdin.write("1");
    await settleKey();
    expect(harness.resolveApproval).not.toHaveBeenCalled();

    stdin.write(ESC);
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-1", "deny"));
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("rm -rf tmp"));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("11"));
  });

  // F24 review (major) — a bracketed PASTE of a lone digit is not a keystroke. The app turns bracketed
  // paste on (ESC[?2004h), so a terminal wraps a pasted `1` in markers, and Ink's parser hands the card
  // `[200~`, `1`, `[201~` as three events. Measured on a real PTY before the fix: the paste ran the
  // command once.
  it("a bracketed paste of '1' at an armed card approves nothing, and the '1' goes to the draft", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    harness.emit(REMOTE_REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await new Promise((resolve) => setTimeout(resolve, PAST_ARMING_WINDOW_MS));

    stdin.write(`${ESC}[200~`);
    await settleInkInput();
    stdin.write("1");
    await settleInkInput();
    stdin.write(`${ESC}[201~`);
    await settleKey();
    expect(harness.resolveApproval).not.toHaveBeenCalled();
    expect(lastFrame() ?? "").toContain("rm -rf tmp");

    stdin.write(ESC);
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-1", "deny"));
    expect(harness.resolveApproval).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("rm -rf tmp"));
    // the pasted text is in the draft, so the empty-draft placeholder is not showing
    expect(lastFrame() ?? "").not.toContain("type a task");
  });

  // F20 — Esc after stray typing closes the card on the FIRST press; the typing stays in the draft.
  it("Esc after stray typing denies on the first press and the typed text survives in the draft", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    harness.emit(REMOTE_REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await settleKey();
    for (const ch of "wait no") {
      stdin.write(ch);
      await settleInkInput();
    }
    await settleKey();

    stdin.write(ESC);
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-1", "deny"));
    expect(harness.resolveApproval).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("rm -rf tmp"));
    expect(lastFrame() ?? "").toContain("wait no");
  });

  // Esc and the next key in ONE read reach Ink as a single Alt+key event. The card ignores
  // every Alt chord, so this used to do nothing at all. The input guard splits it: Esc denies the
  // card, and the late key cannot answer the next card (its one-key shortcuts are not armed yet).
  it("Esc merged with `d` in one read denies the card, and the late `d` does not answer the next one", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    harness.emit(REMOTE_REQUEST);
    harness.emit({ ...REMOTE_REQUEST, id: "ap-2", command: "pnpm publish" });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await settleKey();

    stdin.write(`${ESC}d`);
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-1", "deny"));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("pnpm publish"));
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(harness.resolveApproval).toHaveBeenCalledTimes(1);
    expect(lastFrame() ?? "").toContain("pnpm publish");
  });

  // The held key of that split must never decide a card. An overlay was open when a high-risk card
  // arrived, so the card took the keys behind an arrival barrier. ESC + `1` in one read: the Esc is
  // spent handing the card the keys, and the held `1` then reached the armed card and granted "once".
  // A consent surface now reads the held key as the Alt+1 it arrived as: stray text, never consent.
  it("Esc merged with `1` over an arrival barrier hands the card the keys and grants nothing", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    stdin.write("\u0010"); // Ctrl-P opens an overlay
    await new Promise((resolve) => setTimeout(resolve, 300));
    harness.emit(REMOTE_REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await new Promise((resolve) => setTimeout(resolve, 900));

    stdin.write(`${ESC}1`);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(harness.resolveApproval).not.toHaveBeenCalledWith("ap-1", "once");
    expect(harness.resolveApproval).not.toHaveBeenCalled();
    expect(lastFrame() ?? "").toContain("rm -rf tmp");

    stdin.write(ESC); // the card is still answerable, and Esc still denies it
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-1", "deny"));
    expect(harness.resolveApproval).toHaveBeenCalledTimes(1);
  });

  // The same hole through a stuck submit: the card's deny was never acknowledged, the Esc of ESC + `1`
  // stops waiting and hands the card back armed, and the held `1` must not turn that deny into a grant.
  it("Esc merged with `1` while a deny is stuck submitting hands the card back and grants nothing", async () => {
    const harness = approvalHarness(() => new Promise<void>(() => {})); // never settles
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    harness.emit(REMOTE_REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await new Promise((resolve) => setTimeout(resolve, 700));

    stdin.write(ESC); // deny, never acknowledged
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-1", "deny"));
    await settleKey();

    stdin.write(`${ESC}1`);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(harness.resolveApproval).not.toHaveBeenCalledWith("ap-1", "once");
    expect(harness.resolveApproval).toHaveBeenCalledTimes(1);
    expect(lastFrame() ?? "").toContain("you stopped waiting"); // the Esc acted: the card is answerable again
    expect(lastFrame() ?? "").toContain("rm -rf tmp");
  });
});

function approvalHarness(
  resolve: (id: string, decision: TuiApprovalDecision) => void | Promise<void>
): {
  readonly controller: ChatTuiController;
  readonly resolveApproval: ReturnType<typeof vi.fn>;
  readonly interrupt: ReturnType<typeof vi.fn>;
  emit(request: TuiApprovalRequest): void;
  resolveExternally(id: string): void;
  setBusy(busy: boolean): void;
} {
  let handlers: TuiEventHandlers | undefined;
  const resolveApproval = vi.fn((id: string, decision: TuiApprovalDecision) => resolve(id, decision));
  const interrupt = vi.fn();
  const controller: ChatTuiController = {
    start(nextHandlers) {
      handlers = nextHandlers;
      handlers.onStatus({ busy: false, statusLabel: "ready" });
    },
    submit() {},
    interrupt,
    resolveApproval,
    stop() {
      handlers = undefined;
    }
  };
  return {
    controller,
    resolveApproval,
    interrupt,
    emit(request) {
      handlers?.onApproval(request);
    },
    resolveExternally(id) {
      handlers?.onApprovalResolved?.(id);
    },
    setBusy(busy) {
      handlers?.onStatus({ busy, statusLabel: busy ? "working" : "ready" });
    }
  };
}

function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((nextResolve) => {
    resolve = nextResolve;
  });
  return { promise, resolve };
}

// ── TIERED DEFAULT, END TO END THROUGH THE APP ─────────────────────────────────────────────────────
// Release persona simulation: users pressed Enter on an edit card meaning "approve" and the card
// denied it (TUI-TOOL-002). An edit the gate placed inside the workspace now opens on `once`.
describe("ChatApp tiered approval default", () => {
  const PAST_ARMING_WINDOW_MS = 700;
  const EDIT_REQUEST: TuiApprovalRequest = {
    id: "ap-edit",
    command: "edit dedupe.js",
    risk: "high",
    factor: "file_edit",
    kind: "file_edit",
    detail: "@@ -1,1 +1,1 @@\n-return [...arr];\n+return [...new Set(arr)];",
    allowedDecisions: ["deny", "once"],
    workspaceContained: true,
    // The live controller stamps its own gate's cards; the harness plays that controller.
    fromLocalGate: true
  };

  it("Enter on an armed edit card approves it once", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    harness.emit(EDIT_REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("dedupe.js"));
    await new Promise((resolve) => setTimeout(resolve, PAST_ARMING_WINDOW_MS));
    stdin.write("\r");
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-edit", "once"));
    expect(harness.resolveApproval).toHaveBeenCalledTimes(1);
  });

  it("Enter on an armed edit card RELAYED from a remote agent denies it — only the local gate's cards open on once", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    const { fromLocalGate: _local, ...relayed } = EDIT_REQUEST;
    harness.emit({ ...relayed, id: "ap-remote-edit" });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("dedupe.js"));
    await new Promise((resolve) => setTimeout(resolve, PAST_ARMING_WINDOW_MS));
    stdin.write("\r");
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-remote-edit", "deny"));
    expect(harness.resolveApproval).not.toHaveBeenCalledWith("ap-remote-edit", "once");
  });

  it("Enter on an armed high-risk command card denies it", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    harness.emit(REMOTE_REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await new Promise((resolve) => setTimeout(resolve, PAST_ARMING_WINDOW_MS));
    stdin.write("\r");
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-1", "deny"));
    expect(harness.resolveApproval).not.toHaveBeenCalledWith("ap-1", "once");
  });

  it("typing at an edit card, then Enter, still decides nothing — the sentence goes back to the draft", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    harness.emit(EDIT_REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("dedupe.js"));
    await new Promise((resolve) => setTimeout(resolve, PAST_ARMING_WINDOW_MS));
    for (const ch of "yes") {
      stdin.write(ch);
      await settleKey();
    }
    stdin.write("\r");
    await settleKey();
    expect(harness.resolveApproval).not.toHaveBeenCalled();
    stdin.write(ESC);
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-edit", "deny"));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("yes"));
  });
});
