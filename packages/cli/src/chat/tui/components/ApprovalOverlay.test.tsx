import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import {
  APPROVAL_ARRIVAL_BARRIER_MS,
  APPROVAL_OPTION_GLOSS,
  APPROVAL_PERMISSION_RANK,
  APPROVAL_TIMEOUT_MS,
  ApprovalOverlay,
  approvalAction,
  approvalDefaultIndex,
  approvalOptionsForRequest,
  approvalQueueLabel,
  approvalTimedOut,
  approvalAutoDenyRemainingMs,
  approvalTimeoutFromEnv,
  APPROVAL_REVEAL_GRACE_MS,
  APPROVAL_UNATTENDED_ENV_MARKERS,
  approvalTimeoutRemainingMs,
  approvalWaitMs,
  browserLoginDestination,
  formatApprovalCountdown,
  formatApprovalWait
} from "./ApprovalOverlay.js";
import { approvalDiffHiddenLine, fitApprovalDiff } from "./approval-card-text.js";
import type { LocalSandbox, ToolApprovalRequest } from "@omega/core";
import { writeApprovalPreview } from "../../approval-edit-preview.js";
import { makeChatApproveTool } from "../../approval-gate.js";
import { asBuiltInCall } from "../../built-in-request.test-helper.js";
import type { ChatConfirmRequest } from "../../types.js";
import { safeTuiHandlers } from "../error-safety.js";
import { APPROVAL_FULL_VIEW_HINT, APPROVAL_MIN_DIFF_ROWS, APPROVAL_WINDOW_TOO_SMALL, approvalCardRowBudget, planApprovalCard } from "./approval-card-layout.js";
import { defaultTuiTheme } from "../theme.js";
import type { TuiApprovalDecision, TuiApprovalRequest } from "../types.js";

/** T4b — menu order is now least permissive FIRST, derived from {@link APPROVAL_PERMISSION_RANK}. It
 *  used to be `once · session · always · deny`, which parked the SAVED grant right beside the option
 *  the prompt opens on. */
const ALL = ["deny", "once", "session", "always"] as const;
const NO_ALWAYS = ["deny", "once", "session"] as const;

/** Raw terminal bytes for the keys that actually decide. */
const ESC = "\u001b";
const UP = `${ESC}[A`;
const DOWN = `${ESC}[B`;
const RIGHT = `${ESC}[C`;
const LEFT = `${ESC}[D`;
const TAB = "\t";
const ENTER = "\r";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** Ink attaches its stdin listener on mount — a chunk written before that is dropped on the floor. */
const SETTLE = 50;

/** A frame as one line of words: no colour codes, no card border, whitespace collapsed (the pill row). */
const plain = (text: string): string =>
  text
    .split(new RegExp(`${ESC}\\[[0-9;]*m`, "g")).join("")
    .replace(/[║╔╗╚╝═]/g, " ")
    .split("\n")
    .map((line) => line.trim())
    .join(" ")
    .replace(/\s+/g, " ");

/** Type a sentence one character at a time, the way a terminal delivers it. */
async function type(stdin: { write: (s: string) => void }, sentence: string): Promise<void> {
  for (const ch of sentence) {
    stdin.write(ch);
    await sleep(1);
  }
}

const baseRequest: TuiApprovalRequest = {
  id: "req-1",
  command: "rm -rf /tmp/build && pnpm install",
  risk: "high",
  factor: "filesystem write"
};

describe("approvalAction (pure reducer)", () => {
  it("Esc decides deny", () => {
    expect(approvalAction("", { escape: true }, 0, ALL)).toEqual({ kind: "decide", decision: "deny" });
  });

  // P2 — Ink delivers Ctrl-C as `c` + key.ctrl; the reducer used to read it as the LETTER c (draft
  // text + an armed Enter barrier) and nothing stopped. Ctrl-C now means stop; other chords are inert.
  it("Ctrl-C is interrupt and every other control chord is inert — never text", () => {
    expect(approvalAction("c", { ctrl: true }, 0, ALL)).toEqual({ kind: "interrupt" });
    expect(approvalAction("s", { ctrl: true }, 0, ALL)).toEqual({ kind: "noop" });
    expect(approvalAction("t", { ctrl: true }, 0, ALL)).toEqual({ kind: "noop" });
    expect(approvalAction("c", { ctrl: true }, 3, ALL, true, "always")).toEqual({ kind: "interrupt" });
  });

  // T4 — bare letters NEVER decide. An approval lands asynchronously, so it routinely arrives while
  // the user is mid-sentence; binding o/s/a/d meant the next thing they typed made the security
  // decision. Reproduced live against a parked `rm -rf`: "ok do this instead" approved it, "stop, run
  // the tests first" approved it for the session, and the `d` in "never mind" denied. The letters are
  // now inert and the text is preserved for the composer instead.
  it("bare o/s/a/d letters never decide — they are kept as the user's text", () => {
    expect(approvalAction("o", {}, 0, ALL)).toEqual({ kind: "text", text: "o" });
    expect(approvalAction("s", {}, 0, ALL)).toEqual({ kind: "text", text: "s" });
    expect(approvalAction("a", {}, 0, ALL)).toEqual({ kind: "text", text: "a" });
    expect(approvalAction("d", {}, 0, ALL)).toEqual({ kind: "text", text: "d" });
  });

  it("no letter decides regardless of which options are offered", () => {
    expect(approvalAction("a", {}, 0, NO_ALWAYS)).toEqual({ kind: "text", text: "a" });
  });

  it("a whole typed sentence makes no decision at any character", () => {
    for (const ch of "ok do this instead / stop, run the tests first / never mind") {
      expect(approvalAction(ch, {}, 0, ALL).kind).not.toBe("decide");
    }
  });

  // T4b — Tab used to WRAP at the end while every arrow clamped, and the option it wrapped onto was
  // `always`. It now clamps like the rest: no key moves from the end of the menu at all.
  it("Tab moves the highlight forward and CLAMPS at the end (it used to wrap onto `always`)", () => {
    expect(approvalAction("", { tab: true }, 0, ALL)).toEqual({ kind: "move", delta: 1 });
    expect(approvalAction("", { tab: true }, ALL.length - 1, ALL)).toEqual({ kind: "noop" });
  });

  it("Enter confirms the highlighted option", () => {
    expect(approvalAction("", { return: true }, 1, ALL)).toEqual({ kind: "decide", decision: "once" });
    expect(approvalAction("", { return: true }, 2, ALL)).toEqual({ kind: "decide", decision: "session" });
  });

  it("arrows move within bounds", () => {
    expect(approvalAction("", { downArrow: true }, 0, ALL)).toEqual({ kind: "move", delta: 1 });
    expect(approvalAction("", { upArrow: true }, 0, ALL)).toEqual({ kind: "noop" });
    expect(approvalAction("", { downArrow: true }, ALL.length - 1, ALL)).toEqual({ kind: "noop" });
  });
});

describe("ApprovalOverlay (render + keystrokes)", () => {
  it("renders the factor, command, and all four options", () => {
    const { lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={() => {}} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Omega wants to run this command");
    expect(frame).toContain("risk: filesystem write"); // risk/factor token demoted to a suffix, not the headline
    expect(frame).toContain("filesystem write");
    expect(frame).toContain("rm -rf /tmp/build && pnpm install");
    expect(frame).toContain("once");
    expect(frame).toContain("session");
    expect(frame).toContain("always");
    expect(frame).toContain("deny");
  });

  it("shows the trusted remote execution target on an approval card", () => {
    const { lastFrame } = render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={{ ...baseRequest, executionTarget: "https://workspace.example" }}
        onDecide={() => {}}
      />
    );
    expect(lastFrame() ?? "").toContain("on remote workspace https://workspace.example");
  });

  it("renders every option in the same label cell shape (UXC-7: no width jump on the active row)", () => {
    const { lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={() => {}} />
    );
    const frame = lastFrame() ?? "";
    // The default-highlighted option is "deny" (T4/T4b: the prompt opens on the safe option, which is
    // also option 0 now that the menu escalates); in this harness inverse strips to plain text, so the
    // active row must ALSO read as the same ` label ` pill (the old code rendered the active one as
    // ` o · once `, a structurally different shape that made the row width jump while tabbing).
    expect(frame).toContain(" once ");
    expect(frame).toContain(" session ");
    expect(frame).toContain(" always ");
    expect(frame).toContain(" deny ");
    expect(frame).not.toContain("o · once"); // the divergent active shape is gone
  });

  it("shows a plain-language gloss of the highlighted option + a mode tip (Y2 clarity)", () => {
    const { lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={() => {}} />
    );
    const frame = lastFrame() ?? "";
    // T4 — the overlay now OPENS on `deny`, so this is deny's gloss. Running is never the resting
    // state of a security prompt: it always costs a deliberate navigation gesture.
    expect(frame).toContain(APPROVAL_OPTION_GLOSS.deny);
    expect(frame).toMatch(/\/mode/);
    expect(frame).toMatch(/\/permissions/);
    // Shift+Tab is consumed as Tab on this overlay (and App's mode-cycle is gated off while it is
    // up). Advertising it here was a lie; the mode change is after this prompt.
    expect(frame).not.toMatch(/Shift\+Tab/);
  });

  // T4 — an approval lands asynchronously and replaces the composer. Whatever the prompt opens on is
  // what an unread or reflexive Enter chooses, so it must be the recoverable option.
  it("opens highlighted on the SAFE option (deny), whichever options are offered", () => {
    expect(approvalDefaultIndex(ALL)).toBe(ALL.indexOf("deny"));
    expect(approvalDefaultIndex(NO_ALWAYS)).toBe(NO_ALWAYS.indexOf("deny"));
    // T4b — and when a caller offers no deny at all, fall back to the FIRST option: the menu runs
    // least-permissive first, so the first option is the least permissive one on offer.
    expect(approvalDefaultIndex(["once"] as const)).toBe(0);
    expect(approvalDefaultIndex(["once", "session", "always"] as const)).toBe(0);
  });

  // T4b — the ordering is what keeps the grants FAR from the opening index, so it is pinned against an
  // independently declared permission rank. A future reorder of the menu cannot silently put a grant
  // back beside the safe option.
  it("orders every option list least-permissive first, by permission rank", () => {
    expect(APPROVAL_PERMISSION_RANK).toEqual({ deny: 0, once: 1, session: 2, always: 3 });
    const ordered = (opts: readonly TuiApprovalDecision[]): boolean =>
      opts.every((opt, i) => i === 0 || APPROVAL_PERMISSION_RANK[opts[i - 1]!] < APPROVAL_PERMISSION_RANK[opt]);

    const full = approvalOptionsForRequest(baseRequest);
    expect(full).toEqual(["deny", "once", "session", "always"]);
    expect(ordered(full)).toBe(true);
    expect(full[0]).toBe("deny");
    expect(full[full.length - 1]).toBe("always"); // the SAVED grant is the farthest option

    expect(approvalOptionsForRequest({ ...baseRequest, allowPermanent: false })).toEqual(["deny", "once", "session"]);
    // even when the REQUEST lists its decisions most-permissive first, the menu order stays ours
    expect(approvalOptionsForRequest({ ...baseRequest, allowedDecisions: ["always", "once", "deny"] }))
      .toEqual(["deny", "once", "always"]);
    expect(approvalOptionsForRequest({
      ...baseRequest,
      takeover: { kind: "browser_login_takeover", loginUrl: "https://example.test/in" }
    })).toEqual(["deny", "once"]);
  });

  it("'session' and 'always' glosses describe DIFFERENT grants (they used to read identically)", () => {
    expect(APPROVAL_OPTION_GLOSS.once).toBe("run it just this time");
    expect(APPROVAL_OPTION_GLOSS.session).toContain("until you close Omega");
    expect(APPROVAL_OPTION_GLOSS.always).toContain("always allow this exact command in this project");
    expect(APPROVAL_OPTION_GLOSS.always).toMatch(/HMAC/i);
    expect(APPROVAL_OPTION_GLOSS.always).toMatch(/sandbox still applies/i);
    expect(APPROVAL_OPTION_GLOSS.always).toContain("/permissions");
    expect(APPROVAL_OPTION_GLOSS.always).not.toBe(APPROVAL_OPTION_GLOSS.session);
  });

  /**
   * GATE-CT-011 — the gate observed that "always" needs a SECOND Enter while deny/once/session commit
   * on one, so the same gesture means different things per row. The gesture is asymmetric on purpose:
   * "always" is the only choice that writes a rule outliving the process, and rules 6 and 7 do not
   * cover every single-Enter path to it (three absent-minded arrows, or one overshoot past "session",
   * reach it with no typing barrier armed). The fix is to stop the asymmetry being a SURPRISE: the
   * cost is now stated on the row, while the operator is choosing.
   */
  it("announces the two-Enter cost on the 'always' row, and only there", () => {
    expect(APPROVAL_OPTION_GLOSS.always).toMatch(/takes two enters/i);
    expect(APPROVAL_OPTION_GLOSS.always).toMatch(/because this grant is saved/i);
    for (const option of ["once", "session", "deny"] as const) {
      expect(APPROVAL_OPTION_GLOSS[option], option).not.toMatch(/two enters/i);
    }
  });


  it("hides 'always' when allowPermanent is false", () => {
    const { lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={{ ...baseRequest, allowPermanent: false }} onDecide={() => {}} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).not.toContain("always");
    expect(frame).toContain("deny");
  });

  it("renders browser login pauses as sign-in-and-resume, without reusable permission choices", () => {
    const { lastFrame } = render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={{
          ...baseRequest,
          allowPermanent: false,
          takeover: {
            kind: "browser_login_takeover",
            loginUrl: "https://accounts.example.test/sign-in?state=secret#callback"
          }
        }}
        onDecide={() => {}}
      />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Sign in to continue");
    expect(frame).toContain("managed browser");
    expect(frame).toContain(" resume ");
    expect(frame).toContain("https://accounts.example.test/sign-in");
    expect(frame).not.toContain("state=secret");
    expect(frame).not.toContain(" session ");
    expect(frame).not.toContain(" always ");
  });

  it("never renders wider than a 16-column terminal", () => {
    const columns = 16;
    const { lastFrame } = render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={baseRequest}
        columns={columns}
        rows={16}
        onDecide={() => {}}
      />
    );
    const frame = lastFrame() ?? "";
    const widest = Math.max(
      0,
      ...frame
        .split("\n")
        .map((line) => line.replace(/\x1b\[[0-9;]*m/g, "").length)
    );

    expect(widest).toBeLessThanOrEqual(columns);
    expect(frame).toContain(" once ");
    expect(frame).toContain(" deny ");
  });

  it("redacts login query and fragment text from the terminal destination", () => {
    expect(browserLoginDestination("https://accounts.example.test/sign-in?state=secret#callback"))
      .toBe("https://accounts.example.test/sign-in");
    expect(browserLoginDestination("javascript:alert(1)")).toBeUndefined();
  });

  it("Enter confirms the highlighted option — navigate to \"once\", Enter approves", async () => {
    const onDecide = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} />
    );
    await sleep(SETTLE);
    // T4b — ALL = [deny, once, session, always]; the overlay opens on deny, so ONE ↓ reaches "once".
    stdin.write(DOWN);
    await sleep(SETTLE);
    stdin.write("\r");
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("once"));
  });

  // T4 — the gesture that used to approve by accident. A bare Enter is what a user produces when they
  // finish typing a message, so it must land on the recoverable side.
  it("a bare Enter with no navigation denies rather than approving", async () => {
    const onDecide = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} />
    );
    await sleep(SETTLE);
    stdin.write("\r");
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("deny"));
    expect(onDecide).not.toHaveBeenCalledWith("once");
  });

  // T4 — the live reproduction, at the component level: typing a sentence while the approval is
  // parked must decide NOTHING and must hand the text back for the composer.
  it("typing a sentence decides nothing and is reported as stray input", async () => {
    const onDecide = vi.fn();
    const onStrayInput = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={baseRequest}
        onDecide={onDecide}
        onStrayInput={onStrayInput}
      />
    );
    for (const ch of "ok do this instead") {
      stdin.write(ch);
    }
    await vi.waitFor(() => expect(onStrayInput).toHaveBeenCalled());
    expect(onDecide).not.toHaveBeenCalled();
    expect(onStrayInput.mock.calls.map((c) => c[0]).join("")).toBe("ok do this instead");
  });

  it('Esc calls onDecide("deny")', async () => {
    const onDecide = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} />
    );
    stdin.write(ESC);
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("deny"));
  });
});

// ── T4 · PROSE MUST NEVER MAKE A SECURITY DECISION ────────────────────────────────────────────────
// The three sentences below are the ones reproduced live against a real parked `rm -rf`. Before the
// fix the leading `o` approved and RAN it, the `s` approved it for the session, and the `d` in
// "mind" denied — and the user's message was destroyed or truncated every time. Making letters inert
// was only half of it: with letters already inert, "ok do this instead" + Enter still approved, because
// a trailing Enter is how you send a message.
describe("ApprovalOverlay · a typed sentence never decides (T4)", () => {
  const SENTENCES = ["ok do this instead", "stop, run the tests first", "actually never mind just say hello"];

  for (const sentence of SENTENCES) {
    it(`"${sentence}" decides nothing and reaches the composer intact`, async () => {
      const onDecide = vi.fn();
      const onStrayInput = vi.fn();
      const { stdin } = render(
        <ApprovalOverlay
          theme={defaultTuiTheme}
          request={baseRequest}
          onDecide={onDecide}
          onStrayInput={onStrayInput}
        />
      );
      await sleep(SETTLE);
      await type(stdin, sentence);
      await sleep(SETTLE);
      expect(onDecide).not.toHaveBeenCalled();
      // not truncated, not partially eaten: the whole sentence survives (the `s` used to be swallowed
      // and only "ts first" reached the composer)
      expect(onStrayInput.mock.calls.map((c) => c[0] as string).join("")).toBe(sentence);
    });

    it(`"${sentence}" + Enter still decides nothing, and the refusal is visible`, async () => {
      const onDecide = vi.fn();
      const { stdin, lastFrame } = render(
        <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={() => {}} />
      );
      await sleep(SETTLE);
      await type(stdin, sentence);
      stdin.write("\r");
      await sleep(SETTLE);
      expect(onDecide).not.toHaveBeenCalled();
      expect(lastFrame() ?? "").toMatch(/typing/i);
    });
  }

  it("hammering Enter after typing never breaks through", async () => {
    const onDecide = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={() => {}} />
    );
    await sleep(SETTLE);
    await type(stdin, "just run it");
    for (let i = 0; i < 5; i += 1) {
      stdin.write("\r");
      await sleep(5);
    }
    await sleep(SETTLE);
    expect(onDecide).not.toHaveBeenCalled();
  });

  // A character followed IMMEDIATELY by Enter, with no render between — the staleness class that made
  // the composer drop characters (T1). If the typing barrier were React state this would approve.
  it("a character and Enter inside one commit window cannot approve", async () => {
    const onDecide = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={() => {}} />
    );
    await sleep(SETTLE);
    stdin.write("o");
    stdin.write("\r"); // no await — same commit window
    await sleep(SETTLE);
    expect(onDecide).not.toHaveBeenCalled();
  });

  // The barrier must be liftable, or a stray keystroke would make the approval unanswerable.
  it("a navigation gesture lifts the barrier so the user can still approve deliberately", async () => {
    const onDecide = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={() => {}} />
    );
    await sleep(SETTLE);
    await type(stdin, "hmm");
    stdin.write("\r");
    await sleep(SETTLE);
    expect(onDecide).not.toHaveBeenCalled();

    // T4b — the FIRST ↓ is spent lifting the barrier (it moves nothing); the second reaches "once".
    stdin.write(DOWN);
    await sleep(SETTLE);
    stdin.write(DOWN);
    await sleep(SETTLE);
    stdin.write("\r");
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("once"));
  });

  // Esc is the one key that always works: it can only ever choose the SAFE outcome.
  it("Esc still denies even after the user has typed", async () => {
    const onDecide = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={() => {}} />
    );
    await sleep(SETTLE);
    await type(stdin, "no wait");
    stdin.write(ESC);
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("deny"));
  });

  it("terminal control sequences are never typed into the user's draft", async () => {
    const onDecide = vi.fn();
    const onStrayInput = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={onStrayInput} />
    );
    await sleep(SETTLE);
    stdin.write(DOWN); // an arrow is navigation, not text
    await sleep(SETTLE);
    expect(onStrayInput).not.toHaveBeenCalled();
    expect(onDecide).not.toHaveBeenCalled();
  });
});

// ── T4b · A TYPED SENTENCE PLUS ONE REFLEX KEYSTROKE MUST NOT APPROVE ─────────────────────────────
// Reproduced on the real binary against a parked `chmod -R 777` (victim file 0o600 → 0o777): type an
// ordinary sentence, press Tab, press Enter → APPROVED as `always`, a SAVED rule. Tab is the
// completion key and ↑ the history key of the composer this overlay REPLACES, so it is a gesture users
// produce by reflex. Every one of these FAILS on the pre-fix code.
describe("ApprovalOverlay · one reflex keystroke after typing cannot approve (T4b)", () => {
  const REFLEX_KEYS: readonly (readonly [string, string])[] = [
    ["Tab", TAB],
    ["Up", UP],
    ["Down", DOWN],
    ["Left", LEFT],
    ["Right", RIGHT],
    ["Enter", ENTER],
    ["Space", " "]
  ];

  for (const [name, bytes] of REFLEX_KEYS) {
    it(`sentence + ${name} + Enter never approves — it takes the safe outcome or nothing`, async () => {
      const onDecide = vi.fn();
      const { stdin } = render(
        <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={() => {}} />
      );
      await sleep(SETTLE);
      await type(stdin, "ok do this instead");
      stdin.write(bytes);
      await sleep(SETTLE);
      stdin.write(ENTER);
      await sleep(SETTLE);
      for (const grant of ["once", "session", "always"]) {
        expect(onDecide, `${name} must not approve`).not.toHaveBeenCalledWith(grant);
      }
      // it either decided the SAFE outcome or decided nothing at all
      for (const call of onDecide.mock.calls) {
        expect(call[0]).toBe("deny");
      }
    });
  }

  it("sentence + Esc denies (the one key that always works, and only toward safety)", async () => {
    const onDecide = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={() => {}} />
    );
    await sleep(SETTLE);
    await type(stdin, "ok do this instead");
    stdin.write(ESC);
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("deny"));
  });

  // The exact live reproduction, byte for byte.
  it("the reproduction: sentence, Tab, Enter → deny, and the highlight never left `deny`", async () => {
    const onDecide = vi.fn();
    const { stdin, lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={() => {}} />
    );
    await sleep(SETTLE);
    await type(stdin, "please just run the tests first");
    stdin.write(TAB);
    await sleep(SETTLE);
    // the prompt says, in words, that the choice did NOT move
    expect(lastFrame() ?? "").toMatch(/did NOT move/i);
    stdin.write(ENTER);
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("deny"));
    expect(onDecide).toHaveBeenCalledTimes(1);
  });

  it("two distracted keystrokes still cannot reach the SAVED grant", async () => {
    for (const pair of [[TAB, TAB], [UP, UP], [TAB, UP], [DOWN, DOWN]]) {
      const onDecide = vi.fn();
      const { stdin } = render(
        <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={() => {}} />
      );
      await sleep(SETTLE);
      await type(stdin, "hmm hold on");
      for (const bytes of pair) {
        stdin.write(bytes);
        await sleep(SETTLE);
      }
      stdin.write(ENTER);
      await sleep(SETTLE);
      expect(onDecide).not.toHaveBeenCalledWith("always");
      expect(onDecide).not.toHaveBeenCalledWith("session");
    }
  });

  // Rule 8 — `always` writes a rule that outlives the session, so it does not ride a single Enter.
  it("`always` takes a SECOND explicit Enter, and says so before it commits", async () => {
    const onDecide = vi.fn();
    const { stdin, lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={() => {}} />
    );
    await sleep(SETTLE);
    for (let i = 0; i < ALL.length - 1; i += 1) { // deny → once → session → always
      stdin.write(DOWN);
      await sleep(SETTLE);
    }
    stdin.write(ENTER);
    // Ink can render later than SETTLE under suite load. The second Enter must follow
    // the actual confirmation frame, not a guessed delay after the first keystroke.
    await vi.waitFor(() => {
      expect(onDecide).not.toHaveBeenCalled();
      expect(lastFrame() ?? "").toMatch(/enter once more/i);
      // GATE-CT-011 — and it is clear nothing has been written yet.
      expect(lastFrame() ?? "").toMatch(/nothing is saved yet/i);
    }, { timeout: 2_000 });
    stdin.write(ENTER);
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("always"));
  });

  // GATE-CT-011 — the cost is on screen while the operator is choosing: the gloss row renders for the
  // HIGHLIGHTED option, so reaching `always` shows what pressing Enter there will cost, before it is
  // pressed. The overlay still opens on the safe option, so this text cannot appear unbidden.
  it("shows the two-Enter cost as soon as `always` is highlighted, and not before", async () => {
    const { stdin, lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={() => {}} onStrayInput={() => {}} />
    );
    await sleep(SETTLE);
    expect(lastFrame() ?? "").not.toMatch(/takes two enters/i);

    for (let i = 0; i < ALL.length - 1; i += 1) {
      stdin.write(DOWN);
      await sleep(SETTLE);
    }
    expect(lastFrame() ?? "").toMatch(/takes two enters/i);
  });

  it("any other key backs the `always` confirmation out instead of inheriting it", async () => {
    const onDecide = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={() => {}} />
    );
    await sleep(SETTLE);
    for (let i = 0; i < ALL.length - 1; i += 1) {
      stdin.write(DOWN);
      await sleep(SETTLE);
    }
    stdin.write(ENTER); // asks
    await sleep(SETTLE);
    stdin.write(UP);    // backs out — and moves to `session`
    await sleep(SETTLE);
    stdin.write(ENTER);
    await sleep(SETTLE);
    expect(onDecide).not.toHaveBeenCalledWith("always");
    expect(onDecide).toHaveBeenCalledWith("session");
  });

  // The affordance must survive the fix: a user who MEANS to approve can still do it in a few keys.
  it("a deliberate user still approves efficiently: ↓ + Enter runs it once", async () => {
    const onDecide = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={() => {}} />
    );
    await sleep(SETTLE);
    stdin.write(DOWN);
    await sleep(SETTLE);
    stdin.write(ENTER);
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("once"));
  });
});

describe("approval risk copy (WOW-2: never leak the internal factor id)", () => {
  it("says WHY in English for a known factor instead of printing `destructive_tool`", () => {
    // Observed live: `ls -la` produced `risk: destructive_tool`. The classification is a TOOL-class
    // fact and is unchanged; only the sentence is. A gate that reads like noise gets clicked through.
    const { lastFrame } = render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={{ id: "req-2", command: 'Shell (shell) command="ls -la"', risk: "high", factor: "destructive_tool" }}
        onDecide={() => {}}
      />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toMatch(/this tool can change or destroy/);
    expect(frame).toMatch(/state, so every call is asked/);
    expect(frame).not.toContain("destructive_tool");
  });

  it("keeps an UNKNOWN factor visible verbatim — nothing is hidden from the operator", () => {
    const { lastFrame } = render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={{ id: "req-3", command: "do a thing", risk: "high", factor: "some_future_rule" }}
        onDecide={() => {}}
      />
    );
    expect(lastFrame() ?? "").toContain("risk: some_future_rule");
  });
});

describe("approval wait timer + one-card queue (UX, not the floor)", () => {
  it("formats elapsed wait without a raw ISO timestamp", () => {
    expect(formatApprovalWait(0)).toBeUndefined();
    expect(formatApprovalWait(999)).toBeUndefined();
    expect(formatApprovalWait(1_000)).toBe("waiting 1s");
    expect(formatApprovalWait(12_000)).toBe("waiting 12s");
    expect(formatApprovalWait(65_000)).toBe("waiting 1m 05s");
    expect(formatApprovalWait(3_661_000)).toBe("waiting 1h 01m");
    expect(formatApprovalWait(90_000_000)).toBe("waiting 1d");
  });

  it("prefers requestedAt over mount time so a queued card tells the truth", () => {
    const requestedAt = new Date(1_000).toISOString();
    expect(approvalWaitMs(requestedAt, 13_000, 12_000)).toBe(12_000);
    expect(approvalWaitMs(undefined, 13_000, 12_000)).toBe(1_000);
    expect(approvalWaitMs("not-a-date", 13_000, 12_000)).toBe(1_000);
    expect(approvalWaitMs(requestedAt, 500, 0)).toBe(0); // never negative
  });

  it("queue copy names the rest waiting; a single card stays quiet", () => {
    expect(approvalQueueLabel(1)).toBeUndefined();
    expect(approvalQueueLabel(0)).toBeUndefined();
    expect(approvalQueueLabel(2)).toBe("1 of 2 · next waits");
    expect(approvalQueueLabel(3)).toBe("1 of 3 · 2 wait");
  });

  it("renders the wait timer from requestedAt and never dumps the ISO", () => {
    const requestedAt = new Date(Date.now() - 12_000).toISOString();
    const { lastFrame } = render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={{ ...baseRequest, requestedAt }}
        onDecide={() => {}}
      />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toMatch(/waiting \d+s/);
    expect(frame).not.toContain(requestedAt);
    expect(frame).not.toMatch(/T\d{2}:\d{2}:\d{2}/);
    expect(frame).toContain("Omega wants to run this command");
    expect(frame).not.toMatch(/waiting \d+snts/);
    expect(frame).not.toContain("thisoes");
    const waitLine = frame.split("\n").find((line) => /waiting \d+s/.test(line)) ?? "";
    expect(waitLine).not.toMatch(/wants/);
    expect(waitLine).not.toMatch(/snts/);
  });

  it("names the queued remainder without showing a second command", () => {
    const { lastFrame } = render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={baseRequest}
        pendingCount={3}
        onDecide={() => {}}
      />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("1 of 3");
    expect(frame).toContain("2 wait");
    expect(frame).toContain("rm -rf /tmp/build && pnpm install");
    expect(frame).not.toContain("1 of 3 of");
  });

  it("a freshly opened card does not shout waiting 0s", () => {
    const { lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={() => {}} />
    );
    expect(lastFrame() ?? "").not.toMatch(/waiting 0s/);
  });
});

// ── P1 · A CARD THAT TAKES THE KEYBOARD FROM ANOTHER OVERLAY ──────────────────────────────────────
// Keys in flight were aimed at the overlay underneath (Esc to close the pager, ↓⏎ in a picker). The
// first non-text key is spent handing the keys to the card; the second one decides. D4: once the card
// has been up past APPROVAL_ARRIVAL_BARRIER_MS a DENY passes (nothing else does).
//
// The card reads its on-screen time from Date.now() at each keypress, so these tests fake ONLY Date:
// frozen, every key lands inside the arrival window however slow the machine is, and setSystemTime
// moves a key past it. setTimeout, Ink and the motion tick stay real.
describe("ApprovalOverlay arrival barrier (preempted)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("the first Esc after a preempting arrival is not a deny; the second one is", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const onDecide = vi.fn();
    const { stdin, lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} preempted />
    );
    await sleep(SETTLE);
    stdin.write(ESC);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("that key was not used"));
    expect(onDecide).not.toHaveBeenCalled();
    await sleep(SETTLE);
    stdin.write(ESC);
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("deny"));
  });

  it("typing through the barrier is still kept for the draft and still decides nothing", async () => {
    const onDecide = vi.fn();
    const onStrayInput = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={onStrayInput} preempted />
    );
    await sleep(SETTLE);
    await type(stdin, "gpt");
    stdin.write(ENTER);
    await sleep(SETTLE);
    expect(onStrayInput.mock.calls.map((call) => call[0]).join("")).toBe("gpt");
    expect(onDecide).not.toHaveBeenCalled();
  });

  // D4 (stuck-states lane) — a card that preempted /ps and had been up for two minutes answered its
  // first Esc with "that key was not used". Past the window Esc denies, and the pill says so.
  it("past the arrival window the FIRST Esc denies, and the pills advertise esc (but no digit)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const onDecide = vi.fn();
    const { stdin, lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} preempted />
    );
    await sleep(SETTLE);
    expect(plain(lastFrame() ?? "")).toContain("pnpm install deny once session always");
    vi.setSystemTime(Date.now() + APPROVAL_ARRIVAL_BARRIER_MS);
    // The pills follow the window on the (real) motion tick.
    await vi.waitFor(() => expect(plain(lastFrame() ?? "")).toContain("esc deny once session always"), { timeout: 3_000 });
    expect(plain(lastFrame() ?? "")).not.toContain("1 once");
    stdin.write(ESC);
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("deny"));
    expect(onDecide).toHaveBeenCalledTimes(1);
    expect(lastFrame() ?? "").not.toContain("that key was not used");
  });

  // Review of the stuck-states lane (blocker) — the pickers take 1-9 as quick picks, and a `2` that
  // reached a card two seconds after it took over the /model picker became a SESSION grant.
  it("past the arrival window a digit is still text and decides nothing", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const onDecide = vi.fn();
    const onStrayInput = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={onStrayInput} preempted />
    );
    await sleep(SETTLE);
    vi.setSystemTime(Date.now() + 120_000);
    stdin.write("2");
    await vi.waitFor(() => expect(onStrayInput).toHaveBeenCalledWith("2"));
    await sleep(SETTLE);
    expect(onDecide).not.toHaveBeenCalled();
  });

  it("past the arrival window ↓ is still spent on the hand-over (the highlight stays on deny)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const onDecide = vi.fn();
    const { stdin, lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} preempted />
    );
    await sleep(SETTLE);
    vi.setSystemTime(Date.now() + 120_000);
    stdin.write(DOWN);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("that key was not used"));
    expect(onDecide).not.toHaveBeenCalled();
    await sleep(SETTLE);
    stdin.write(ENTER);
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("deny"));
  });
});

// ── BLOCKER 4 · A CONSENT DIALOG THAT WAITS FOREVER IS A HANG, NOT SAFETY ─────────────────────────
// Measured live: a `pwd` approval sat 3m45s with no bound at all (RELEASE-READINESS-200.md §3). The
// default (`APPROVAL_TIMEOUT_MS`, 120s — long enough to read a multi-line command and decide, short
// enough to bound an unattended session) is real in the component; these tests inject a small
// `timeoutMs` so the suite proves the mechanism without actually waiting two minutes.
describe("approval auto-deny timeout (BLOCKER 4 — no more infinite wait)", () => {
  it("APPROVAL_TIMEOUT_MS is the unattended bound (120s) — no longer the interactive default", () => {
    expect(APPROVAL_TIMEOUT_MS).toBe(120_000);
  });

  it("approvalTimeoutRemainingMs counts down to zero and never goes negative", () => {
    expect(approvalTimeoutRemainingMs(0, 120_000)).toBe(120_000);
    expect(approvalTimeoutRemainingMs(45_000, 120_000)).toBe(75_000);
    expect(approvalTimeoutRemainingMs(120_000, 120_000)).toBe(0);
    expect(approvalTimeoutRemainingMs(999_999, 120_000)).toBe(0); // already past the deadline
    expect(approvalTimeoutRemainingMs(-50, 120_000)).toBe(120_000); // never negative elapsed either
  });

  it("approvalTimedOut flips exactly at the deadline, not one tick early or late", () => {
    expect(approvalTimedOut(119_999, 120_000)).toBe(false);
    expect(approvalTimedOut(120_000, 120_000)).toBe(true);
    expect(approvalTimedOut(200_000, 120_000)).toBe(true);
  });

  it("formatApprovalCountdown reads like formatApprovalWait's own clock, not a competing one", () => {
    expect(formatApprovalCountdown(45_000)).toBe("auto-deny in 45s");
    expect(formatApprovalCountdown(65_000)).toBe("auto-deny in 1m 05s");
    expect(formatApprovalCountdown(0)).toBe("auto-deny in 0s");
  });

  it("fires onDecide(\"deny\") on its own once the injected timeout elapses — no keypress at all", async () => {
    const onDecide = vi.fn();
    render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} timeoutMs={40} />
    );
    // Confirm it does NOT fire early — the whole point is a BOUND, not a hair-trigger.
    await sleep(15);
    expect(onDecide).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("deny", "timed_out"), { timeout: 1000 });
    expect(onDecide).toHaveBeenCalledTimes(1);
  });

  it("a real decision before the deadline wins — the timer never overrides or double-fires", async () => {
    const onDecide = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} timeoutMs={40} />
    );
    await sleep(10);
    stdin.write(ESC); // the operator answers well before the 40ms deadline
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("deny"));
    // Wait well past the deadline the timer was armed for; it must not fire a second decision.
    await sleep(80);
    expect(onDecide).toHaveBeenCalledTimes(1);
  });

  it("the browser sign-in takeover is exempt — an OAuth wait in another window must not auto-deny", async () => {
    const onDecide = vi.fn();
    render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={{ ...baseRequest, takeover: { kind: "browser_login_takeover", loginUrl: "https://accounts.example.com/oauth" } }}
        onDecide={onDecide}
        timeoutMs={30}
      />
    );
    await sleep(150);
    expect(onDecide).not.toHaveBeenCalled();
  });

  it("never arms when deny is not one of the offered options — a timeout may not fire onto a grant", async () => {
    const onDecide = vi.fn();
    render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={{ ...baseRequest, allowedDecisions: ["once"] }}
        onDecide={onDecide}
        timeoutMs={30}
      />
    );
    await sleep(150);
    expect(onDecide).not.toHaveBeenCalled();
  });

  it("a TIMER deny fires onAutoDeny (the transcript-receipt hook); a keypress deny never does", async () => {
    // Audit: with /motion off the countdown freezes, so the auto-deny landed with no visible cause.
    // The hook is how the host prints "auto-denied after timeout" — it must fire for the clock only.
    const onDecide = vi.fn();
    const onAutoDeny = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={baseRequest}
        onDecide={onDecide}
        onAutoDeny={onAutoDeny}
        motion="off"
        timeoutMs={60}
      />
    );
    stdin.write(ESC); // a human deny: the receipt would be a lie here
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("deny"));
    await sleep(120); // past the armed deadline — the timer must not also fire
    expect(onAutoDeny).not.toHaveBeenCalled();

    const second = render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={{ ...baseRequest, id: "req-timer" }}
        onDecide={onDecide}
        onAutoDeny={onAutoDeny}
        motion="off"
        timeoutMs={40}
      />
    );
    await vi.waitFor(() => expect(onAutoDeny).toHaveBeenCalledTimes(1), { timeout: 1000 });
    expect(onDecide).toHaveBeenCalledWith("deny");
    second.unmount();
  });

  it("shows the countdown next to the wait clock once the request has been sitting a while", () => {
    const requestedAt = new Date(Date.now() - 12_000).toISOString();
    const { lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={{ ...baseRequest, requestedAt }} onDecide={() => {}} timeoutMs={APPROVAL_TIMEOUT_MS} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toMatch(/waiting 12s · auto-deny in 1m 4[0-9]s/);
  });
});

// ── P2 · A MOUSE REPORT IS NOT THE USER'S TEXT ────────────────────────────────────────────────────
describe("approval card drops stray mouse reports", () => {
  it("an ESC-stripped SGR wheel report never reaches the draft and does not arm the Enter barrier", async () => {
    const onDecide = vi.fn();
    const onStrayInput = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={onStrayInput} />
    );
    await sleep(SETTLE);
    stdin.write("[<65;10;5M");
    await sleep(SETTLE);
    stdin.write("[<64;10;5M[<65;12;7m");
    await sleep(SETTLE);
    expect(onStrayInput).not.toHaveBeenCalled();
    stdin.write(ENTER); // no typing happened, so Enter decides — the highlighted, safe option
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("deny"));
  });

  it("real text around a report is kept, minus the report", async () => {
    const onStrayInput = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={() => {}} onStrayInput={onStrayInput} />
    );
    await sleep(SETTLE);
    stdin.write("q[<65;10;5M");
    await sleep(SETTLE);
    expect(onStrayInput.mock.calls.map((call) => call[0]).join("")).toBe("q");
  });
});

// ── F3/F4 · WHAT THE CARD SAYS ────────────────────────────────────────────────────────────────────
describe("approval card content by kind (F3/F4)", () => {
  /** The frame as a reader sees it: borders and colour stripped, wrapped rows rejoined with a space. */
  const readable = (text: string): string =>
    text
      .split(new RegExp(`${ESC}\\[[0-9;]*m`, "g")).join("")
      .replace(/[║╔╗╚╝═]/g, " ")
      .split("\n")
      .map((line) => line.trim())
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();

  it("an orchestration card is one sentence under a plain headline — no argument dump", () => {
    const sentence = "Plan and run this as a task tree: fix the off-by-one in utils.ts and rerun the test so the suite goes green again";
    const { lastFrame } = render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={{ id: "o1", command: sentence, risk: "high", factor: "orchestration", kind: "orchestration", allowedDecisions: ["deny", "once", "session"] }}
        onDecide={() => {}}
        columns={60}
        rows={40}
      />
    );
    const frame = readable(lastFrame() ?? "");
    expect(frame).toContain("Omega wants to split this into a task tree");
    expect(frame).toContain("their file edits and shell commands stay behind the approval gate and sandbox");
    // Word-boundary wrap: rejoining the rows gives back the exact sentence (a mid-word cut would not).
    expect(frame).toContain(sentence);
    expect(frame).not.toContain("always");
    for (const leaked of ["run_task_tree", "environmentSnapshot", "complexitySignals", "orchestration ·"]) {
      expect(frame).not.toContain(leaked);
    }
  });

  it("a command wraps between words, never inside one (the measured `functio` / `n add`)", () => {
    const command = "node -e \"function add(a, b) { return a + b }\" && pnpm vitest run the tests then rerun the test";
    for (const columns of [56, 61, 67, 73, 79]) {
      const { lastFrame, unmount } = render(
        <ApprovalOverlay theme={defaultTuiTheme} request={{ ...baseRequest, command }} onDecide={() => {}} columns={columns} rows={40} />
      );
      expect(readable(lastFrame() ?? ""), `columns=${columns}`).toContain(command);
      unmount();
    }
  });

  it("an edit card names the file and shows the diff, coloured, using the terminal's height (X06)", () => {
    const hunk = ["@@ -1,3 +1,3 @@", " export function add(a, b) {", "-  return a - b;", "+  return a + b;", " }"];
    const tail = Array.from({ length: 20 }, (_, i) => `+extra line ${i}`);
    const { lastFrame } = render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={{ id: "e1", command: "edit src/math.ts", risk: "high", factor: "file_edit", kind: "file_edit", detail: [...hunk, ...tail].join("\n"), allowedDecisions: ["deny", "once"] }}
        onDecide={() => {}}
        columns={90}
        rows={40}
      />
    );
    const raw = lastFrame() ?? "";
    const frame = readable(raw);
    expect(frame).toContain("file edit src/math.ts");
    expect(frame).toContain("diff @@ -1,3 +1,3 @@");
    // (readable() folds runs of spaces, so the diff's indentation reads as one space here.)
    expect(frame).toContain("- return a - b;");
    expect(frame).toContain("+ return a + b;");
    // The card used to stop after 12 diff lines at any height; at 40 rows the whole 25-line diff fits.
    expect(frame).toContain("+extra line 19");
    expect(frame).not.toMatch(/more diff lines|hidden/u);
    expect(raw.split("\n").length).toBeLessThanOrEqual(38);
  });

  it("a roomy edit card keeps the full headline and names the session shortcut once armed", async () => {
    const { lastFrame } = render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={{ id: "e2", command: "edit src/math.ts", risk: "high", factor: "file_edit", kind: "file_edit", detail: "@@ -1,1 +1,1 @@\n-a\n+b", allowedDecisions: ["deny", "once", "session"] }}
        onDecide={() => {}}
        columns={90}
        rows={40}
      />
    );
    const opening = readable(lastFrame() ?? "");
    expect(opening).toContain("Omega wants to change a file");
    expect(opening).toContain("allow edits this session");
    expect(opening).not.toContain("2 allow edits this session");
    expect(opening).not.toContain("tip: 2 or ⇧⇥");
    await vi.waitFor(() => {
      const armed = readable(lastFrame() ?? "");
      expect(armed).toContain("2 allow edits this session");
      expect(armed).toContain("tip: 2 or ⇧⇥ allows file edits for the rest of this session (/mode auto-edit)");
    }, { timeout: 2000 });
  });
});

// ── F5 · AN INTERACTIVE CARD WAITS FOR THE PERSON ────────────────────────────────────────────────
// Measured with gpt-6-luna: a user who stepped away came back to "auto-denied after timeout — nothing
// ran" and the agent had carried on without the work. The auto-deny is now opt-in for unattended runs.
describe("interactive approvals wait indefinitely (F5)", () => {
  it("with no timeoutMs a card that has waited 10 minutes shows no countdown and never auto-denies", async () => {
    const onDecide = vi.fn();
    const onAutoDeny = vi.fn();
    const requestedAt = new Date(Date.now() - 600_000).toISOString();
    const { lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={{ ...baseRequest, requestedAt }} onDecide={onDecide} onAutoDeny={onAutoDeny} />
    );
    await sleep(120);
    expect(onDecide).not.toHaveBeenCalled();
    expect(onAutoDeny).not.toHaveBeenCalled();
    expect(lastFrame() ?? "").toContain("waiting 10m 00s");
    expect(lastFrame() ?? "").not.toContain("auto-deny");
  });

  // Review finding — no default auto-deny meant a PTY/bench driver that relied on the old 120s bound
  // hung on a card instead of failing closed. The markers those drivers already set arm it again.
  it("approvalTimeoutFromEnv arms the default bound for an unattended driver's marker; an explicit 0 still wins", () => {
    for (const marker of APPROVAL_UNATTENDED_ENV_MARKERS) {
      expect(approvalTimeoutFromEnv({ [marker]: "1" }), marker).toBe(APPROVAL_TIMEOUT_MS);
      expect(approvalTimeoutFromEnv({ [marker]: "0" }), marker).toBeUndefined();
    }
    expect(APPROVAL_UNATTENDED_ENV_MARKERS).toEqual(expect.arrayContaining(["OMEGA_TUI_UNATTENDED", "OMEGA_TUI_SIM_HARD_ISOLATION"]));
    expect(approvalTimeoutFromEnv({ OMEGA_TUI_SIM_HARD_ISOLATION: "1", OMEGA_TUI_APPROVAL_TIMEOUT_MS: "900" })).toBe(900);
    expect(approvalTimeoutFromEnv({ OMEGA_TUI_SIM_HARD_ISOLATION: "1", OMEGA_TUI_APPROVAL_TIMEOUT_MS: "0" })).toBeUndefined();
    // A typo in an unattended run falls back to the marker's bound (deny is the safe outcome there).
    expect(approvalTimeoutFromEnv({ OMEGA_TUI_UNATTENDED: "1", OMEGA_TUI_APPROVAL_TIMEOUT_MS: "2m" })).toBe(APPROVAL_TIMEOUT_MS);
  });

  // Review finding — the deadline runs from requestedAt, so a card that waited behind the setup wizard
  // or a secret prompt could be auto-denied the instant it appeared. It now gets a reveal grace.
  it("the unattended auto-deny never fires within the reveal grace of the card appearing", () => {
    expect(approvalAutoDenyRemainingMs(600_000, 0, APPROVAL_TIMEOUT_MS)).toBe(APPROVAL_REVEAL_GRACE_MS);
    expect(approvalAutoDenyRemainingMs(600_000, 5_000, APPROVAL_TIMEOUT_MS)).toBe(APPROVAL_REVEAL_GRACE_MS - 5_000);
    expect(approvalAutoDenyRemainingMs(30_000, 30_000, APPROVAL_TIMEOUT_MS)).toBe(90_000);
    expect(approvalAutoDenyRemainingMs(200_000, 20_000, APPROVAL_TIMEOUT_MS)).toBe(0);
    // A short bound caps the grace, so a 40ms test bound behaves as before.
    expect(approvalAutoDenyRemainingMs(0, 0, 40)).toBe(40);
  });

  it("a card revealed long after it was requested is not denied on sight, and its countdown says so", async () => {
    const onDecide = vi.fn();
    const requestedAt = new Date(Date.now() - 600_000).toISOString();
    const { lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={{ ...baseRequest, id: "req-late", requestedAt }} onDecide={onDecide} timeoutMs={80} />
    );
    await sleep(30);
    expect(onDecide).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("deny", "timed_out"), { timeout: 1000 });

    const held = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={{ ...baseRequest, id: "req-held", requestedAt }} onDecide={() => {}} timeoutMs={APPROVAL_TIMEOUT_MS} />
    );
    expect(held.lastFrame() ?? "").toMatch(/auto-deny in 1[45]s/);
    held.unmount();
  });

  it("approvalTimeoutFromEnv arms the bound only for a positive whole number of ms", () => {
    expect(approvalTimeoutFromEnv({})).toBeUndefined();
    expect(approvalTimeoutFromEnv({ OMEGA_TUI_APPROVAL_TIMEOUT_MS: "" })).toBeUndefined();
    expect(approvalTimeoutFromEnv({ OMEGA_TUI_APPROVAL_TIMEOUT_MS: "0" })).toBeUndefined();
    expect(approvalTimeoutFromEnv({ OMEGA_TUI_APPROVAL_TIMEOUT_MS: "-5" })).toBeUndefined();
    expect(approvalTimeoutFromEnv({ OMEGA_TUI_APPROVAL_TIMEOUT_MS: "2m" })).toBeUndefined();
    expect(approvalTimeoutFromEnv({ OMEGA_TUI_APPROVAL_TIMEOUT_MS: "1.5" })).toBeUndefined();
    expect(approvalTimeoutFromEnv({ OMEGA_TUI_APPROVAL_TIMEOUT_MS: "120000" })).toBe(120_000);
    expect(approvalTimeoutFromEnv({ OMEGA_TUI_APPROVAL_TIMEOUT_MS: " 900 " })).toBe(900);
  });
});

// ── BLOCKER 4 · THE FOOTER MUST SAY EXACTLY WHAT THE KEYS DO ──────────────────────────────────────
// The verdict's own reading of this footer was against the WRONG state (it quoted the typed-barrier
// line as if it were the only one): the untyped footer's "select" and "enter confirm" are literally
// true — proven above by the "Enter confirms the highlighted option" and "bare Enter … denies" tests.
// These assert the exact copy for both states side by side, tied to the gesture that produces each.
describe("approval overlay footer matches the real keys (BLOCKER 4)", () => {
  // `wrap="wrap"` line-breaks this footer sentence mid-word inside the bordered box at test width, so a
  // literal multi-word `toContain` on the raw frame fails on the wrap, not on the copy. Strip the
  // border/ANSI and rejoin wrapped lines with a space so the assertion reads the SENTENCE, matching how
  // an operator reads it on screen rather than how Ink laid out the bytes.
  const flattenFrame = (text: string): string =>
    text
      .split(new RegExp(`${ESC}\\[[0-9;]*m`, "g")).join("")
      .replace(/[║╔╗╚╝═]/g, " ")
      .split("\n")
      .map((line) => line.trim())
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();

  it("untyped: footer says arrows/tab select and names what Enter picks — and it does", () => {
    const { lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={() => {}} />
    );
    const frame = flattenFrame(lastFrame() ?? "");
    // A high-risk command card opens on deny, and the footer says so: Enter picks deny.
    expect(frame).toContain("↑/↓ or tab select · ⏎ deny · esc deny · typing goes to your next message");
    expect(frame).not.toContain("hands the keys back");
  });

  it("typed: footer switches to \"hands the keys back\" once the user has typed at the prompt", async () => {
    const { stdin, lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={() => {}} onStrayInput={() => {}} />
    );
    await sleep(SETTLE);
    stdin.write("o");
    await vi.waitFor(() => expect(flattenFrame(lastFrame() ?? "")).toContain("hands the keys back"));
    const frame = flattenFrame(lastFrame() ?? "");
    expect(frame).toContain("↑/↓ or tab hands the keys back (choice does not move) · esc deny · your typing is kept for your next message");
    expect(frame).not.toContain("enter confirm");
  });
});

// ── F24 · ONE-KEY ANSWERS, SHOWN ON THE CARD, ARMED ONLY WHEN THEY CANNOT BE PROSE ─────────────────
// Persona simulation (gpt-6-luna as developers): → pressed again and again without Enter, "once" typed
// out, Tab — and the card sat until timeout. Each pill now names its key, and the digits answer in one
// press once the card has been up 600 ms with nothing typed at it.
describe("ApprovalOverlay · one-key answers (F24) and a first-press Esc (F20)", () => {
  /** Past the shipped 600 ms arming window (a literal, so this block needs no new import). */
  const ARMED_AFTER_MS = 700;
  afterEach(() => {
    vi.useRealTimers();
  });

  it("each option shows its live key inline in the roomy and compact layouts", async () => {
    for (const [columns, rows] of [[110, 30], [48, 20], [40, 16]] as const) {
      const { lastFrame, unmount } = render(
        <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={() => {}} columns={columns} rows={rows} />
      );
      try {
        await vi.waitFor(() => {
          const frame = plain(lastFrame() ?? "");
          for (const hint of ["esc deny", "1 once", "2 session", "3 always"]) {
            expect(frame, `${hint} @${columns}x${rows}`).toContain(hint);
          }
        }, { timeout: 2000 });
      } finally {
        unmount();
      }
    }
  });

  it("offers only the digits the armed card allows", async () => {
    const onceOnly = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={{ ...baseRequest, allowedDecisions: ["once", "deny"] }} onDecide={() => {}} />
    );
    await vi.waitFor(() => expect(plain(onceOnly.lastFrame() ?? "")).toContain("1 once"), { timeout: 2000 });
    const onceFrame = plain(onceOnly.lastFrame() ?? "");
    expect(onceFrame).toContain("esc deny");
    expect(onceFrame).not.toMatch(/\b2 session\b|\b3 always\b/u);
    onceOnly.unmount();

    const noAlways = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={{ ...baseRequest, allowPermanent: false }} onDecide={() => {}} />
    );
    await vi.waitFor(() => expect(plain(noAlways.lastFrame() ?? "")).toContain("2 session"), { timeout: 2000 });
    expect(plain(noAlways.lastFrame() ?? "")).not.toContain("3 ");
    noAlways.unmount();
  });

  it("an armed digit answers in one key: 1 runs it once, 2 allows it for the session", async () => {
    for (const [digit, decision] of [["1", "once"], ["2", "session"]] as const) {
      const onDecide = vi.fn();
      const onStrayInput = vi.fn();
      const { stdin, unmount } = render(
        <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={onStrayInput} />
      );
      await sleep(ARMED_AFTER_MS);
      stdin.write(digit);
      await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith(decision));
      expect(onDecide).toHaveBeenCalledTimes(1);
      expect(onStrayInput).not.toHaveBeenCalled();
      unmount();
    }
  });

  it("the highlight follows a digit, so the submitting line names what was chosen", async () => {
    const onDecide = vi.fn();
    const { stdin, lastFrame, rerender } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} />
    );
    await sleep(ARMED_AFTER_MS);
    stdin.write("2");
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("session"));
    rerender(<ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} submitting />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Submitting session..."));
  });

  it("3 only asks for `always` — Enter confirms it, and a held 3 never does", async () => {
    const onDecide = vi.fn();
    const { stdin, lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={() => {}} />
    );
    await sleep(ARMED_AFTER_MS);
    stdin.write("3");
    await vi.waitFor(() => expect(plain(lastFrame() ?? "")).toContain("press enter to confirm it"));
    expect(plain(lastFrame() ?? "")).toContain("nothing is saved yet");
    stdin.write("3");
    stdin.write("3");
    await sleep(SETTLE);
    expect(onDecide).not.toHaveBeenCalled();
    stdin.write(ENTER);
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("always"));
    expect(onDecide).toHaveBeenCalledTimes(1);
  });

  it("a digit inside the arming window is the user's text, and the digit hints go away", async () => {
    const onDecide = vi.fn();
    const onStrayInput = vi.fn();
    const { stdin, lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={onStrayInput} />
    );
    await sleep(SETTLE);
    stdin.write("1");
    await vi.waitFor(() => expect(onStrayInput).toHaveBeenCalledWith("1"));
    expect(onDecide).not.toHaveBeenCalled();
    // the pill row: Esc still works after typing, so it is still advertised; the digits are not
    await vi.waitFor(() => expect(plain(lastFrame() ?? "")).toContain("esc deny once session always"));
    expect(plain(lastFrame() ?? "")).not.toContain("1 once");
    // and the digits stay off for this card, even once the window has passed
    await sleep(ARMED_AFTER_MS);
    stdin.write("1");
    await sleep(SETTLE);
    expect(onDecide).not.toHaveBeenCalled();
    expect(onStrayInput.mock.calls.map((call) => call[0]).join("")).toBe("11");
  });

  it("a preempting card advertises Esc after handover and digits after arming", async () => {
    vi.useFakeTimers({ toFake: ["Date"] }); // frozen inside the arrival window (see the arrival-barrier suite)
    const onDecide = vi.fn();
    const { stdin, lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} preempted />
    );
    await sleep(SETTLE);
    // the pill row names no key: the first one pressed is spent on the hand-over
    expect(plain(lastFrame() ?? "")).toContain("pnpm install deny once session always");
    expect(plain(lastFrame() ?? "")).not.toContain("1 once");
    stdin.write(DOWN); // spent on the hand-over
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("that key was not used"));
    expect(plain(lastFrame() ?? "")).toContain("esc deny once session always");
    expect(plain(lastFrame() ?? "")).not.toContain("1 once");
    vi.setSystemTime(Date.now() + ARMED_AFTER_MS);
    await vi.waitFor(() => expect(plain(lastFrame() ?? "")).toContain("esc deny 1 once 2 session 3 always"));
    stdin.write("1");
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("once"));
  });

  // F20 — Esc spent on the arrival barrier AFTER the person had typed at the card left it up, reading
  // as stuck. The typing is kept; the first Esc denies.
  it("Esc after typing at a preempting card denies on the first press", async () => {
    const onDecide = vi.fn();
    const onStrayInput = vi.fn();
    const { stdin, lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={onStrayInput} preempted />
    );
    await sleep(SETTLE);
    await type(stdin, "wait");
    await sleep(SETTLE);
    stdin.write(ESC);
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("deny"));
    expect(onDecide).toHaveBeenCalledTimes(1);
    expect(lastFrame() ?? "").not.toContain("that key was not used");
    expect(onStrayInput.mock.calls.map((call) => call[0]).join("")).toBe("wait");
  });

  // F24 review (major) — a PASTE is not a keystroke. The chat app turns bracketed paste on, and Ink's
  // input parser hands a pasted `1` to the card as three events: `[200~` (ESC stripped), `1`, `[201~`.
  // The marker-only event sanitized to nothing and returned before it marked the card as typed at, so
  // the bare `1` then arrived as an ARMED digit — measured on a real PTY, pasting `1` ran the command
  // once. These writes go through Ink's own parser, exactly as a terminal's would.
  describe("a bracketed paste of a digit at an armed card is the user's text, never an answer", () => {
    const PASTE_START = `${ESC}[200~`;
    const PASTE_END = `${ESC}[201~`;
    const shapes: ReadonlyArray<readonly [string, (digit: string) => readonly string[]]> = [
      ["in one write", (digit) => [`${PASTE_START}${digit}${PASTE_END}`]],
      ["split across writes, like a terminal flush", (digit) => [PASTE_START, digit, PASTE_END]]
    ];
    for (const [shape, writesFor] of shapes) {
      for (const digit of ["1", "2", "3"]) {
        it(`pasting "${digit}" ${shape} decides nothing and asks nothing`, async () => {
          const onDecide = vi.fn();
          const onStrayInput = vi.fn();
          const { stdin, lastFrame, unmount } = render(
            <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={onStrayInput} />
          );
          await sleep(ARMED_AFTER_MS);
          for (const chunk of writesFor(digit)) {
            stdin.write(chunk);
            await sleep(5);
          }
          await vi.waitFor(() => expect(onStrayInput).toHaveBeenCalledWith(digit));
          await sleep(SETTLE);
          expect(onDecide).not.toHaveBeenCalled();
          // `3` would only ASK — but a pasted `3` must not even do that
          expect(plain(lastFrame() ?? "")).not.toContain("would be saved");
          // the pasted text is typing: the digit hints go and the digits stay off for this card…
          await vi.waitFor(() => expect(plain(lastFrame() ?? "")).not.toContain(`${digit} ${digit === "1" ? "once" : digit === "2" ? "session" : "always"}`));
          stdin.write("1");
          await sleep(SETTLE);
          // …and Enter right after the paste is refused, as after any typing
          stdin.write(ENTER);
          await sleep(SETTLE);
          expect(onDecide).not.toHaveBeenCalled();
          expect(onStrayInput.mock.calls.map((call) => call[0]).join("")).toBe(`${digit}1`);
          unmount();
        });
      }
    }

    it("a paste with nothing in it still turns the digits off (the marker alone is not a keypress)", async () => {
      const onDecide = vi.fn();
      const onStrayInput = vi.fn();
      const { stdin, unmount } = render(
        <ApprovalOverlay theme={defaultTuiTheme} request={baseRequest} onDecide={onDecide} onStrayInput={onStrayInput} />
      );
      await sleep(ARMED_AFTER_MS);
      stdin.write(PASTE_START);
      await sleep(5);
      stdin.write(PASTE_END);
      await sleep(SETTLE);
      expect(onStrayInput).not.toHaveBeenCalled();
      stdin.write("1");
      await sleep(SETTLE);
      expect(onDecide).not.toHaveBeenCalled();
      expect(onStrayInput).toHaveBeenCalledWith("1");
      unmount();
    });
  });
});

// ── TIERED DEFAULT · WHAT A BARE ENTER PICKS ───────────────────────────────────────────────────────
// Release persona simulation: five of thirty users (coder-perf, coder-flag, coder-py-stats,
// coder-rename, coder-py-cli) pressed Enter on an EDIT card meaning "approve" and got "Tool edit_file
// was declined … [TUI-TOOL-002]", because every card opened on deny. An edit inside the workspace (the
// gate stamps `workspaceContained`; /undo reverts it) now opens on `once`; everything else still opens
// on deny. Every barrier in front of Enter stays: arming, stray typing, paste, always's second Enter.
describe("ApprovalOverlay · tiered default (Enter picks once on a workspace edit, deny elsewhere)", () => {
  const ARMED_AFTER_MS = 700;
  const PASTE_START = `${ESC}[200~`;
  const PASTE_END = `${ESC}[201~`;
  const editRequest: TuiApprovalRequest = {
    id: "edit-1",
    command: "edit dedupe.js",
    risk: "high",
    factor: "file_edit",
    kind: "file_edit",
    detail: "@@ -1,1 +1,1 @@\n-old\n+new",
    allowedDecisions: ["deny", "once"],
    workspaceContained: true,
    fromLocalGate: true
  };
  const flat = (text: string): string =>
    text
      .split(new RegExp(`${ESC}\\[[0-9;]*m`, "g")).join("")
      .replace(/[║╔╗╚╝═]/g, " ")
      .split("\n")
      .map((line) => line.trim())
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();

  it("an edit card inside the workspace opens on once and says so; after arming, Enter approves it once", async () => {
    const onDecide = vi.fn();
    const { stdin, lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={editRequest} onDecide={onDecide} columns={100} rows={40} />
    );
    expect(flat(lastFrame() ?? "")).toContain("⏎ once");
    expect(flat(lastFrame() ?? "")).toContain("once: ");
    await sleep(ARMED_AFTER_MS);
    stdin.write(ENTER);
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("once"));
    expect(onDecide).toHaveBeenCalledTimes(1);
  });

  it("a high-risk command card still opens on deny: after arming, Enter denies", async () => {
    const onDecide = vi.fn();
    const { stdin, lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={{ ...baseRequest, factor: "recursive_force_remove" }} onDecide={onDecide} columns={100} rows={40} />
    );
    expect(flat(lastFrame() ?? "")).toContain("⏎ deny");
    await sleep(ARMED_AFTER_MS);
    stdin.write(ENTER);
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("deny"));
  });

  it("a /plan step card the model rated low but irreversible opens on deny: after arming, Enter denies", async () => {
    // stepNeedsApproval (chat-plan.ts) cards a low/moderate step only when it is irreversible, and both
    // flags are the model's own plan JSON — a bare Enter must not approve the step (and the low-rated
    // `npm publish` inside it).
    for (const risk of ["low", "moderate"]) {
      const onDecide = vi.fn();
      const { stdin, lastFrame, unmount } = render(
        <ApprovalOverlay
          theme={defaultTuiTheme}
          request={{ id: `step-${risk}`, command: "step 3: publish the package", risk, factor: "irreversible_step" }}
          onDecide={onDecide}
          columns={100}
          rows={40}
        />
      );
      expect(flat(lastFrame() ?? ""), risk).toContain("⏎ deny");
      await sleep(ARMED_AFTER_MS);
      stdin.write(ENTER);
      await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("deny"));
      expect(onDecide).not.toHaveBeenCalledWith("once");
      unmount();
    }
  });

  it("an edit whose target the gate did not place inside the workspace opens on deny", async () => {
    for (const workspaceContained of [false, undefined]) {
      const onDecide = vi.fn();
      const request: TuiApprovalRequest = { ...editRequest, id: `edit-${String(workspaceContained)}` };
      const { stdin, lastFrame, unmount } = render(
        <ApprovalOverlay
          theme={defaultTuiTheme}
          request={workspaceContained === undefined
            ? (({ workspaceContained: _unknown, ...rest }) => rest)(request)
            : { ...request, workspaceContained }}
          onDecide={onDecide}
          columns={100}
          rows={40}
        />
      );
      expect(flat(lastFrame() ?? ""), String(workspaceContained)).toContain("⏎ deny");
      await sleep(ARMED_AFTER_MS);
      stdin.write(ENTER);
      await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("deny"));
      unmount();
    }
  });

  it("an Enter inside the arming window does NOT grant the untouched once — it is refused visibly; the next one does", async () => {
    const onDecide = vi.fn();
    const { stdin, lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={editRequest} onDecide={onDecide} columns={100} rows={40} />
    );
    await sleep(SETTLE);
    stdin.write(ENTER); // e.g. the Enter that submitted the user's message, landing on the new card
    await vi.waitFor(() => expect(flat(lastFrame() ?? "")).toContain("that Enter did not decide"));
    expect(onDecide).not.toHaveBeenCalled();
    await sleep(ARMED_AFTER_MS);
    stdin.write(ENTER);
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("once"));
    expect(onDecide).toHaveBeenCalledTimes(1);
  });

  it("Enter after stray typing still never decides — and the typing puts the highlight back on deny", async () => {
    const onDecide = vi.fn();
    const onStrayInput = vi.fn();
    const { stdin, lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={editRequest} onDecide={onDecide} onStrayInput={onStrayInput} columns={100} rows={40} />
    );
    await sleep(ARMED_AFTER_MS);
    await type(stdin, "ok do this instead");
    stdin.write(ENTER);
    await sleep(SETTLE);
    expect(onDecide).not.toHaveBeenCalled();
    // T4b — one reflex key only hands the keys back; the highlight is the SAFE option now, not once.
    stdin.write(UP);
    // The frame renders in a React scheduler task after the key, so wait for it rather than a fixed time.
    await vi.waitFor(() => expect(flat(lastFrame() ?? "")).toContain("⏎ deny"));
    stdin.write(ENTER);
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("deny"));
    expect(onDecide).not.toHaveBeenCalledWith("once");
  });

  it("a bracketed paste never answers: it puts the untouched highlight back on deny", async () => {
    const onDecide = vi.fn();
    const { stdin, lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={editRequest} onDecide={onDecide} onStrayInput={() => {}} columns={100} rows={40} />
    );
    await sleep(ARMED_AFTER_MS);
    stdin.write(PASTE_START);
    await sleep(5);
    stdin.write(PASTE_END);
    await sleep(SETTLE);
    expect(onDecide).not.toHaveBeenCalled();
    expect(flat(lastFrame() ?? "")).toContain("⏎ deny");
    stdin.write(ENTER);
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("deny"));
  });

  // Review of f7fa60d7b (major): the arrival barrier's own contract — "the first non-text key is spent
  // handing the keys to the card; the second one DECIDES" — was written when every card opened on deny,
  // so that second in-flight key could only deny. A preempted edit card left up past the arming window
  // used to approve on ⏎⏎ (and on ↓⏎⏎: ↓ at the bottom of the menu is a no-op, so the first ⏎ is the
  // handover). The handover now puts the untouched highlight back on deny.
  it("a preempted edit card: ⏎⏎ aimed at the overlay underneath never approves, even after the arming window", async () => {
    const onDecide = vi.fn();
    const { stdin, lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={editRequest} onDecide={onDecide} columns={100} rows={40} preempted />
    );
    await sleep(ARMED_AFTER_MS);
    stdin.write(ENTER);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("that key was not used"));
    expect(onDecide).not.toHaveBeenCalled();
    expect(flat(lastFrame() ?? "")).toContain("⏎ deny");
    await sleep(60);
    stdin.write(ENTER);
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalled());
    expect(onDecide).toHaveBeenCalledTimes(1);
    expect(onDecide).toHaveBeenCalledWith("deny");
    expect(onDecide).not.toHaveBeenCalledWith("once");
  });

  it("a preempted edit card: ↓⏎⏎ aimed at a picker underneath never approves", async () => {
    const onDecide = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={editRequest} onDecide={onDecide} columns={100} rows={40} preempted />
    );
    await sleep(ARMED_AFTER_MS);
    stdin.write(DOWN);
    await sleep(SETTLE);
    stdin.write(ENTER);
    await sleep(60);
    stdin.write(ENTER);
    await sleep(SETTLE * 2);
    expect(onDecide).not.toHaveBeenCalledWith("once");
  });

  it("a preempted edit card still approves once when the person CHOOSES it after the handover", async () => {
    const onDecide = vi.fn();
    const { stdin, lastFrame } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={editRequest} onDecide={onDecide} columns={100} rows={40} preempted />
    );
    await sleep(SETTLE);
    stdin.write(ESC); // the handover key (it was meant to close the pager)
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("that key was not used"));
    stdin.write(DOWN);
    // Wait for the frame that shows the moved highlight, as the handover notice above does: a constant 50 ms sleep raced
    // Ink's repaint of the ↓ under full-suite load.
    await vi.waitFor(() => expect(flat(lastFrame() ?? "")).toContain("⏎ once"));
    stdin.write(ENTER);
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("once"));
    expect(onDecide).toHaveBeenCalledTimes(1);
  });

  it("a highlight the person moved is theirs: ↑ to deny, ↓ back to once, Enter approves without waiting", async () => {
    const onDecide = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={editRequest} onDecide={onDecide} columns={100} rows={40} />
    );
    await sleep(SETTLE);
    stdin.write(UP);
    await sleep(SETTLE);
    stdin.write(DOWN);
    await sleep(SETTLE);
    stdin.write(ENTER);
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("once"));
  });

  it("Esc still denies an edit card that opened on once", async () => {
    const onDecide = vi.fn();
    const { stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={editRequest} onDecide={onDecide} columns={100} rows={40} />
    );
    await sleep(ARMED_AFTER_MS);
    stdin.write(ESC);
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("deny"));
  });

  it("the pure reducer: an untouched grant needs an ARMED Enter; a chosen one and a deny do not", () => {
    const opts = ["deny", "once"] as const;
    const early = { shownMs: 100, strayText: false, arrivalBarrier: false };
    const armed = { shownMs: 700, strayText: false, arrivalBarrier: false };
    const afterText = { shownMs: 5_000, strayText: true, arrivalBarrier: false };
    expect(approvalAction("", { return: true }, 1, opts, false, undefined, early, false).kind).toBe("refuse");
    expect(approvalAction("", { return: true }, 1, opts, false, undefined, afterText, false).kind).toBe("refuse");
    expect(approvalAction("", { return: true }, 1, opts, false, undefined, undefined, false).kind).toBe("refuse");
    expect(approvalAction("", { return: true }, 1, opts, false, undefined, armed, false)).toEqual({ kind: "decide", decision: "once" });
    expect(approvalAction("", { return: true }, 1, opts, false, undefined, early, true)).toEqual({ kind: "decide", decision: "once" });
    expect(approvalAction("", { return: true }, 0, opts, false, undefined, early, false)).toEqual({ kind: "decide", decision: "deny" });
    // …and the typing barrier still outranks everything.
    expect(approvalAction("", { return: true }, 1, opts, true, undefined, armed, true).kind).toBe("refuse");
  });
});

// ── X01 · X06 · X07 · THE CARD FITS, SHOWS THE CHANGE, AND OFFERS THE SESSION SWITCH ──────────────────
// LOOP-01: an edit card as tall as the terminal made Ink wipe the scrollback on every repaint. PAR-04 /
// LOOP-11: at 60x20 the card showed the hunk's leading context and no changed line, and Enter approved it;
// no key showed the rest. LOOP-12 / PAR-16: an edit card offered only `once`, and Shift+Tab did nothing.
describe("ApprovalOverlay · height budget, changed lines first, v, and allow-edits-this-session", () => {
  const ARMED_AFTER_MS = 700;
  const SHIFT_TAB = `${ESC}[Z`;
  const strip = (text: string): string => text.split(new RegExp(`${ESC}\\[[0-9;]*m`, "g")).join("");
  const readable = (text: string): string =>
    strip(text).replace(/[║╔╗╚╝═]/g, " ").split("\n").map((line) => line.trim()).join(" ").replace(/\s+/g, " ").trim();
  /** The audit's `#edit`: one changed line inside a 5-line file. */
  const smallEdit: TuiApprovalRequest = {
    id: "small", command: "edit notes.md", risk: "high", factor: "file_edit", kind: "file_edit",
    detail: ["@@ -1,5 +1,5 @@", " # Notes", " ", " project: demo", "-status: draft", "+status: ready for review", " owner: team"].join("\n"),
    allowedDecisions: ["deny", "once", "session"], workspaceContained: true, fromLocalGate: true
  };
  /** A 60-line rewrite: more changed lines than any of these terminals can show. */
  const bigWrite: TuiApprovalRequest = {
    id: "big", command: "write src/app.py", risk: "high", factor: "file_edit", kind: "file_edit",
    detail: ["@@ -1,5 +1,60 @@", ...Array.from({ length: 5 }, (_, i) => `-old ${i + 1}`), ...Array.from({ length: 60 }, (_, i) => `+def step_${i + 1}(x): return x + ${i + 1}`)].join("\n"),
    allowedDecisions: ["deny", "once", "session"], workspaceContained: true, fromLocalGate: true
  };

  for (const [columns, rows] of [[100, 18], [80, 24], [60, 20], [120, 40]] as const) {
    it(`an edit card at ${columns}x${rows} fits in rows - 2 and shows its changed lines`, async () => {
      const { lastFrame } = render(<ApprovalOverlay theme={defaultTuiTheme} request={smallEdit} onDecide={() => {}} columns={columns} rows={rows} />);
      // The wait line appears after a second: the budget already counts it.
      await vi.waitFor(() => expect(strip(lastFrame() ?? "")).toMatch(/waiting \ds/u), { timeout: 4_000 });
      const frame = strip(lastFrame() ?? "");
      expect(frame.split("\n").length, frame).toBeLessThanOrEqual(approvalCardRowBudget(rows));
      expect(frame).toContain("-status: draft");
      expect(frame).toContain("+status: ready for review");
      expect(frame).toContain("esc deny");
    }, 30_000);

    it(`a diff with more changes than fit at ${columns}x${rows} opens on deny and says how many are hidden`, async () => {
      const onDecide = vi.fn();
      const { lastFrame, stdin } = render(<ApprovalOverlay theme={defaultTuiTheme} request={bigWrite} onDecide={onDecide} columns={columns} rows={rows} />);
      await sleep(ARMED_AFTER_MS);
      const frame = strip(lastFrame() ?? "");
      expect(frame.split("\n").length, frame).toBeLessThanOrEqual(approvalCardRowBudget(rows) + 1);
      expect(readable(frame)).toMatch(/\+\d+ changed lines hidden — v to view/u);
      expect(readable(frame)).toContain("⏎ deny");
      stdin.write(ENTER);
      await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("deny"), { timeout: 5_000 });
    }, 30_000);
  }

  it("fits changed lines before context: at 60x20 the -/+ lines of a one-line edit are on the card", () => {
    const window = fitApprovalDiff(smallEdit.detail!, 52, 4);
    expect(window.rows.map((row) => row.text)).toEqual(["@@ -1,5 +1,5 @@", "-status: draft", "+status: ready for review"]);
    expect(window.hiddenChanged).toBe(0);
    expect(window.hiddenRows).toBe(4);
    expect(approvalDiffHiddenLine(window, true)).toBe("… +4 context lines hidden — v to view");
    // With more room a ⋯ row says the hunk's first lines were left out, then the nearest context comes back.
    expect(fitApprovalDiff(smallEdit.detail!, 52, 6).rows.map((row) => row.text)).toEqual(["@@ -1,5 +1,5 @@", "⋯", "-status: draft", "+status: ready for review"]);
    expect(fitApprovalDiff(smallEdit.detail!, 52, 7).rows).toHaveLength(7);
    const longer = [smallEdit.detail!, " line 7", " line 8"].join("\n");
    expect(fitApprovalDiff(longer, 52, 8).rows.map((row) => row.text)).toEqual(["@@ -1,5 +1,5 @@", "⋯", " project: demo", "-status: draft", "+status: ready for review", " owner: team"]);
    // A diff that fits is shown whole, and says nothing.
    const whole = fitApprovalDiff(smallEdit.detail!, 52, 8);
    expect(whole.rows).toHaveLength(7);
    expect(approvalDiffHiddenLine(whole, true)).toBeUndefined();
  });

  it("marks context left out between two kept changes with a ⋯ row", () => {
    const detail = ["@@ -1,9 +1,9 @@", "-a", "+A", " c1", " c2", " c3", " c4", " c5", "-b", "+B"].join("\n");
    const rows = fitApprovalDiff(detail, 40, 7).rows.map((row) => row.text);
    expect(rows).toEqual(["@@ -1,9 +1,9 @@", "-a", "+A", "⋯", "-b", "+B"]);
  });

  it("v opens the whole change inside the card, scrolls it, and v, q or Esc go back without deciding", async () => {
    const onDecide = vi.fn();
    const { lastFrame, stdin } = render(<ApprovalOverlay theme={defaultTuiTheme} request={bigWrite} onDecide={onDecide} columns={80} rows={24} />);
    await sleep(ARMED_AFTER_MS);
    stdin.write("v");
    await vi.waitFor(() => expect(readable(lastFrame() ?? "")).toContain("the whole change · lines 1–"), { timeout: 5_000 });
    const first = strip(lastFrame() ?? "");
    expect(first.split("\n").length, first).toBeLessThanOrEqual(approvalCardRowBudget(24) + 1);
    expect(readable(first)).toContain(APPROVAL_FULL_VIEW_HINT);
    stdin.write("G");
    await vi.waitFor(() => expect(readable(lastFrame() ?? "")).toContain("+def step_60(x): return x + 60"), { timeout: 5_000 });
    for (const key of ["q", "v", ESC]) {
      if (key !== "q") {
        stdin.write("v");
        await vi.waitFor(() => expect(readable(lastFrame() ?? "")).toContain("the whole change"), { timeout: 5_000 });
      }
      stdin.write(key);
      await vi.waitFor(() => expect(readable(lastFrame() ?? "")).toMatch(/changed lines hidden/u), { timeout: 5_000 });
    }
    expect(onDecide).not.toHaveBeenCalled();
  }, 30_000);

  it("v reviews all parked file edits before the active card can be answered", async () => {
    const nextEdit: TuiApprovalRequest = {
      ...smallEdit,
      id: "next",
      command: "edit src/next.ts",
      detail: ["@@ -1,1 +1,1 @@", "-const ready = false;", "+const ready = true;"].join("\n")
    };
    const onDecide = vi.fn();
    const { lastFrame, stdin } = render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={smallEdit}
        pendingRequests={[smallEdit, nextEdit]}
        onDecide={onDecide}
        columns={120}
        rows={40}
      />
    );
    await sleep(ARMED_AFTER_MS);
    stdin.write("v");
    await vi.waitFor(() => {
      const frame = readable(lastFrame() ?? "");
      expect(frame).toContain("Review all pending file changes");
      expect(frame).toContain("edit src/next.ts");
      expect(frame).toContain("+const ready = true;");
    }, { timeout: 5_000 });
    expect(onDecide).not.toHaveBeenCalled();
  }, 30_000);

  it("the review of all parked file edits writes hidden characters out as codes, as each card does", async () => {
    const nextEdit: TuiApprovalRequest = {
      ...smallEdit,
      id: "next",
      command: "edit src/ne\u200bxt.ts",
      detail: ["@@ -1,1 +1,1 @@", "-const ready = false;", "+const re\u2060ady = true;"].join("\n")
    };
    const { lastFrame, stdin } = render(
      <ApprovalOverlay theme={defaultTuiTheme} request={smallEdit} pendingRequests={[smallEdit, nextEdit]} onDecide={() => {}} columns={120} rows={40} />
    );
    await sleep(ARMED_AFTER_MS);
    stdin.write("v");
    await vi.waitFor(() => {
      const frame = readable(lastFrame() ?? "");
      expect(frame).toContain("edit src/ne\\u200bxt.ts");
      expect(frame).toContain("+const re\\u2060ady = true;");
    }, { timeout: 5_000 });
  }, 30_000);

  it("the full-view pager counts the remote execution target in its row budget", async () => {
    const request = { ...bigWrite, executionTarget: "https://workspace.example" };
    const { lastFrame, stdin } = render(<ApprovalOverlay theme={defaultTuiTheme} request={request} onDecide={() => {}} columns={80} rows={24} />);
    await sleep(ARMED_AFTER_MS);
    stdin.write("v");
    await vi.waitFor(() => expect(readable(lastFrame() ?? "")).toContain("the whole change · lines 1–"), { timeout: 5_000 });
    const frame = strip(lastFrame() ?? "");
    expect(frame.split("\n").length, frame).toBeLessThanOrEqual(approvalCardRowBudget(24));
    expect(readable(frame)).toContain("on remote workspace https://workspace.example");
  }, 30_000);

  it("v is text (kept for the draft) before the card is armed, after typing, and on a card that hides nothing", async () => {
    const onStray = vi.fn();
    const early = render(<ApprovalOverlay theme={defaultTuiTheme} request={bigWrite} onDecide={() => {}} onStrayInput={onStray} columns={80} rows={24} />);
    await sleep(SETTLE);
    early.stdin.write("v");
    await vi.waitFor(() => expect(onStray).toHaveBeenCalledWith("v"), { timeout: 5_000 });
    expect(readable(early.lastFrame() ?? "")).not.toContain("the whole change");
    early.unmount();

    const onStrayFits = vi.fn();
    const fits = render(<ApprovalOverlay theme={defaultTuiTheme} request={smallEdit} onDecide={() => {}} onStrayInput={onStrayFits} columns={120} rows={40} />);
    await sleep(ARMED_AFTER_MS);
    fits.stdin.write("v");
    await vi.waitFor(() => expect(onStrayFits).toHaveBeenCalledWith("v"), { timeout: 5_000 });
    expect(readable(fits.lastFrame() ?? "")).not.toContain("the whole change");
  }, 30_000);

  it("an edit card offers 2 allow edits this session, glossed with its scope; 2 answers session", async () => {
    const onDecide = vi.fn();
    const { lastFrame, stdin } = render(<ApprovalOverlay theme={defaultTuiTheme} request={smallEdit} onDecide={onDecide} columns={120} rows={40} />);
    await sleep(ARMED_AFTER_MS);
    stdin.write(DOWN);
    await vi.waitFor(() => expect(readable(lastFrame() ?? "")).toContain("allow edits this session: make this change, then stop asking about file edits until you close Omega — the same switch as ⇧⇥ and /mode auto-edit; deletes and shell commands still ask, /mode default asks again"));
    stdin.write("2");
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("session"), { timeout: 5_000 });
  }, 30_000);

  it("Shift+Tab on an armed edit card is allow edits this session; unarmed or after typing it decides nothing", async () => {
    const armed = vi.fn();
    const one = render(<ApprovalOverlay theme={defaultTuiTheme} request={smallEdit} onDecide={armed} columns={100} rows={30} />);
    await sleep(ARMED_AFTER_MS);
    one.stdin.write(SHIFT_TAB);
    await vi.waitFor(() => expect(armed).toHaveBeenCalledWith("session"), { timeout: 5_000 });
    one.unmount();

    const early = vi.fn();
    const two = render(<ApprovalOverlay theme={defaultTuiTheme} request={smallEdit} onDecide={early} columns={100} rows={30} />);
    await sleep(SETTLE);
    two.stdin.write(SHIFT_TAB);
    await sleep(SETTLE * 3);
    expect(early).not.toHaveBeenCalled();
    two.unmount();

    const typed = vi.fn();
    const three = render(<ApprovalOverlay theme={defaultTuiTheme} request={smallEdit} onDecide={typed} onStrayInput={() => {}} columns={100} rows={30} />);
    await sleep(ARMED_AFTER_MS);
    await type(three.stdin, "wait");
    three.stdin.write(SHIFT_TAB);
    await sleep(SETTLE * 3);
    expect(typed).not.toHaveBeenCalled();
  }, 30_000);

  it("Shift+Tab on a command card keeps its old meaning (it never grants a session)", () => {
    const opts = ["deny", "once", "session"] as const;
    const armed = { shownMs: 5_000, strayText: false, arrivalBarrier: false };
    expect(approvalAction("", { tab: true, shift: true }, 0, opts, false, undefined, armed, false, false)).toEqual({ kind: "move", delta: 1 });
    expect(approvalAction("", { tab: true, shift: true }, 0, opts, false, undefined, armed, false, true)).toEqual({ kind: "decide", decision: "session" });
    // An edit card that does not offer the session grant (a remote workspace's): navigation as before.
    expect(approvalAction("", { tab: true, shift: true }, 0, ["deny", "once"], false, undefined, armed, false, true)).toEqual({ kind: "move", delta: 1 });
  });

  /** The gate's own preview of a new 200-line file: its header, lines 1-78, then `… +122 more diff lines`. */
  const longWrite: TuiApprovalRequest = {
    id: "long", command: "write big.txt", risk: "high", factor: "file_edit", kind: "file_edit",
    detail: writeApprovalPreview("big.txt", undefined, `${Array.from({ length: 200 }, (_, i) => `line ${i + 1}`).join("\n")}\n`),
    allowedDecisions: ["deny", "once", "session"], workspaceContained: true, fromLocalGate: true
  };
  /** An edit whose preview was cut: its one change fits any card, but 40 diff lines are past the preview. */
  const cutEdit: TuiApprovalRequest = {
    ...smallEdit, id: "cut",
    detail: [smallEdit.detail!, ...Array.from({ length: 72 }, (_, i) => ` tail ${i + 1}`), "… +40 more diff lines"].join("\n")
  };

  it("a change longer than the gate's preview keeps `… +N more diff lines` on the card and opens on deny; v names it as previewed", async () => {
    const onDecide = vi.fn();
    const { lastFrame, stdin } = render(<ApprovalOverlay theme={defaultTuiTheme} request={longWrite} onDecide={onDecide} columns={120} rows={40} />);
    await sleep(ARMED_AFTER_MS);
    const card = readable(lastFrame() ?? "");
    expect(card).toContain("… +122 more diff lines");
    expect(card).toMatch(/\+\d+ changed lines hidden — v to view/u);
    expect(card).toContain("⏎ deny");
    stdin.write("v");
    await vi.waitFor(() => expect(readable(lastFrame() ?? "")).toContain("the change as previewed · lines 1–"), { timeout: 5_000 });
    stdin.write("G");
    await vi.waitFor(() => expect(readable(lastFrame() ?? "")).toMatch(/\+line 78 … \+122 more diff lines/u), { timeout: 5_000 });
    stdin.write("q");
    await vi.waitFor(() => expect(readable(lastFrame() ?? "")).toContain("⏎ deny"), { timeout: 5_000 });
    stdin.write(ENTER);
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("deny"), { timeout: 5_000 });
  }, 30_000);

  it("an edit whose every previewed change is on the card still opens on deny when the preview was cut", async () => {
    const onDecide = vi.fn();
    const { lastFrame, stdin } = render(<ApprovalOverlay theme={defaultTuiTheme} request={cutEdit} onDecide={onDecide} columns={120} rows={40} />);
    await sleep(ARMED_AFTER_MS);
    const card = readable(lastFrame() ?? "");
    expect(card).toContain("+status: ready for review");
    expect(card).toContain("… +40 more diff lines");
    expect(card).not.toMatch(/changed lines? hidden/u);
    expect(card).toContain("⏎ deny");
    stdin.write(ENTER);
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("deny"), { timeout: 5_000 });
  }, 30_000);

  it("at 40x12 even the smallest edit card is taller than the terminal: it opens on deny", async () => {
    const plan = planApprovalCard({
      request: smallEdit, columns: 40, rows: 12,
      headline: { full: "⚠ Omega wants to change a file · a file edit", short: "Approval required · a file edit" },
      metaLines: 0, pills: [" esc deny ", " 1 once ", " 2 allow edits this session "],
      gloss: { text: "once: make this change", notice: false },
      footer: { full: "↑/↓ or tab select · ⏎ once · esc deny · typing goes to your next message · ctrl-c deny + stop the turn", tight: "↑/↓ select · ⏎ once · esc deny · ctrl-c deny + stop" },
      viewKey: true,
      previewLines: 12
    });
    expect(plan.hiddenChanged).toBe(0);
    expect(plan.hidesChanges).toBe(true);
    const roomy = planApprovalCard({
      request: smallEdit, columns: 120, rows: 40,
      headline: { full: "⚠ Omega wants to change a file · a file edit", short: "Approval required · a file edit" },
      metaLines: 0, pills: [" esc deny ", " 1 once ", " 2 allow edits this session "],
      gloss: { text: "once: make this change", notice: false },
      footer: { full: "↑/↓ or tab select · ⏎ once · esc deny · typing goes to your next message · ctrl-c deny + stop the turn", tight: "↑/↓ select · ⏎ once · esc deny · ctrl-c deny + stop" },
      viewKey: true,
      previewLines: 12
    });
    expect(roomy.hidesChanges).toBe(false);
    const onDecide = vi.fn();
    const { lastFrame, stdin } = render(<ApprovalOverlay theme={defaultTuiTheme} request={smallEdit} onDecide={onDecide} columns={40} rows={12} />);
    await sleep(ARMED_AFTER_MS);
    expect(readable(lastFrame() ?? "")).toContain("⏎ deny");
    stdin.write(ENTER);
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("deny"), { timeout: 5_000 });
  }, 30_000);

  it.each([[16, true], [20, false]])("says near the top that the window is too small to approve, only when it is: 80x%i", async (rows, tooSmall) => {
    const onDecide = vi.fn();
    const { lastFrame, stdin } = render(<ApprovalOverlay theme={defaultTuiTheme} request={bigWrite} onDecide={onDecide} columns={80} rows={rows} />);
    await sleep(ARMED_AFTER_MS);
    // A terminal of this height never shows the last rows of a card that is taller, the choices among them.
    const top = (): string => readable((lastFrame() ?? "").split("\n").slice(0, 4).join("\n"));
    expect(top().includes(APPROVAL_WINDOW_TOO_SMALL)).toBe(tooSmall);
    stdin.write("1");
    // The refusal gives the same reason again, below; to read the hidden lines first would not help here.
    const count = (text: string): number => readable(lastFrame() ?? "").split(text).length - 1;
    await vi.waitFor(() => expect([count(APPROVAL_WINDOW_TOO_SMALL), count("review hidden lines first")]).toEqual(tooSmall ? [2, 0] : [0, 1]), { timeout: 5_000 });
    expect(onDecide).not.toHaveBeenCalled();
    stdin.write(ENTER);
    await vi.waitFor(() => expect(onDecide).toHaveBeenCalledWith("deny"), { timeout: 5_000 });
  }, 30_000);

  it("plans a tight card at 60x20 and never gives the diff fewer than six rows", () => {
    const plan = planApprovalCard({
      request: bigWrite, columns: 60, rows: 20,
      headline: { full: "⚠ Omega wants to change a file · a file edit — review the diff before it lands", short: "Approval required · a file edit — review the diff before it lands" },
      metaLines: 0, pills: [" esc deny ", " 1 once ", " 2 allow edits this session "],
      gloss: { text: "deny: don't run it (Esc)", notice: false },
      footer: { full: "↑/↓ or tab select · ⏎ deny · esc deny · typing goes to your next message · ctrl-c deny + stop the turn", tight: "↑/↓ select · ⏎ deny · esc deny · ctrl-c deny + stop" },
      viewKey: true,
      previewLines: 12
    });
    expect(plan.tier).toBe("tight");
    expect(plan.detail.length).toBeGreaterThanOrEqual(APPROVAL_MIN_DIFF_ROWS - 1);
    expect(plan.hiddenChanged).toBeGreaterThan(0);
    expect(plan.anythingHidden).toBe(true);
  });

  it("discloses masked spans on the approval overlay when redaction hid a span, while keeping env checks intact", () => {
    const cleanCode = [
      "+api_key_set = 'OPENROUTER_API_KEY' in os.environ",
      "+api_key_length = len(os.environ['OPENROUTER_API_KEY']) if api_key_set else 0"
    ].join("\n");
    const cleanFrame = readable(render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={{ ...smallEdit, id: "req-clean-code", detail: cleanCode }}
        onDecide={() => {}}
        columns={110}
        rows={36}
      />
    ).lastFrame() ?? "");
    expect(cleanFrame).toContain("OPENROUTER_API_KEY");
    expect(cleanFrame).not.toContain("Display masked");

    const maskedFrame = readable(render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={{
          ...smallEdit,
          id: "req-masked-code",
          detail: "+api_key = \"sk-proj-Zq3vT8bLm2Xr7Kp1Wn5Yc9Hd4Gf6Js0A\""
        }}
        onDecide={() => {}}
        columns={110}
        rows={36}
      />
    ).lastFrame() ?? "");
    expect(maskedFrame).not.toContain("sk-proj-Zq3vT8bLm2Xr7Kp1");
    expect(maskedFrame).toContain("[redacted");
    expect(maskedFrame).toContain("Display masked: 1 span redacted in view; you approve the original.");

    const pathFrame = readable(render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={{
          ...smallEdit,
          id: "req-path-preserved",
          command: "edit /home/alice/.ssh/authorized_keys",
          origin: "workspace /home/alice/work",
          detail: "+ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFixture ~/.ssh/id_rsa"
        }}
        onDecide={() => {}}
        columns={120}
        rows={36}
      />
    ).lastFrame() ?? "");
    expect(pathFrame).toContain("/home/alice/.ssh/authorized_keys");
    expect(pathFrame).toContain("/home/alice/work");
    expect(pathFrame).toContain("~/.ssh/id_rsa");
    expect(pathFrame).not.toContain("[redacted");
    expect(pathFrame).not.toContain("Display masked");
  });

  it("discloses masked spans end-to-end on new-file file_write approvals while leaving ordinary code intact", async () => {
    const syntheticKey = ["sk", "proj", "syntheticFixture0123456789"].join("-");
    const prompts: ChatConfirmRequest[] = [];
    const emptySandbox = {
      async readFile(filePath: string): Promise<string> {
        throw new Error(`ENOENT: ${filePath}`);
      }
    } as unknown as LocalSandbox;
    const approve = makeChatApproveTool(
      {
        confirm: async (prompt) => {
          prompts.push(prompt);
          return false;
        }
      },
      true,
      emptySandbox,
      true,
      () => [],
      undefined,
      undefined,
      () => "default",
      undefined,
      () => true
    );

    await approve(
      asBuiltInCall({
        id: "approval-new-file-secret",
        toolName: "file_write",
        callId: "call-new-file-secret",
        arguments: {
          path: "config.py",
          content: [
            `api_key = "${syntheticKey}"`,
            "api_key_set = 'OPENROUTER_API_KEY' in os.environ",
            "retries = 3",
            ""
          ].join("\n")
        },
        reason: "write new config",
        risk: "high",
        annotations: { destructive: true, risk: "high" }
      } as ToolApprovalRequest)
    );

    expect(prompts).toHaveLength(1);
    const confirmPrompt = prompts[0]!;
    expect(confirmPrompt.kind).toBe("file_edit");
    expect(confirmPrompt.maskedSpanCount).toBe(1);
    expect(confirmPrompt.detail).not.toContain(syntheticKey);
    expect(confirmPrompt.detail).toContain("OPENROUTER_API_KEY");
    expect(confirmPrompt.detail).toContain("retries = 3");

    const directRequest: TuiApprovalRequest = {
      id: "req-new-file-secret-direct",
      command: confirmPrompt.command,
      risk: String(confirmPrompt.risk),
      ...(confirmPrompt.factor !== undefined ? { factor: confirmPrompt.factor } : {}),
      ...(confirmPrompt.kind !== undefined ? { kind: confirmPrompt.kind } : {}),
      ...(confirmPrompt.detail !== undefined ? { detail: confirmPrompt.detail } : {}),
      ...(confirmPrompt.maskedSpanCount !== undefined ? { maskedSpanCount: confirmPrompt.maskedSpanCount } : {})
    };
    const directFrame = readable(render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={directRequest}
        onDecide={() => {}}
        columns={110}
        rows={36}
      />
    ).lastFrame() ?? "");
    expect(directFrame).not.toContain(syntheticKey);
    expect(directFrame).toContain("[redacted");
    expect(directFrame).toContain("OPENROUTER_API_KEY");
    expect(directFrame).toContain("retries = 3");
    expect(directFrame).toContain("Display masked: 1 span redacted in view; you approve the original.");

    let safeRequest: TuiApprovalRequest | undefined;
    const safe = safeTuiHandlers({
      onMessage: () => {},
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onStatus: () => {},
      onApproval: (req) => { safeRequest = req; },
      onModelOptions: () => {},
      onExit: () => {}
    });
    safe.onApproval({ ...directRequest, id: "req-new-file-secret-safe" });
    expect(safeRequest?.maskedSpanCount).toBe(1);
    const safeFrame = readable(render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={safeRequest!}
        onDecide={() => {}}
        columns={110}
        rows={36}
      />
    ).lastFrame() ?? "");
    expect(safeFrame).not.toContain(syntheticKey);
    expect(safeFrame).toContain("OPENROUTER_API_KEY");
    expect(safeFrame).toContain("Display masked: 1 span redacted in view; you approve the original.");

    await approve(
      asBuiltInCall({
        id: "approval-new-file-clean",
        toolName: "file_write",
        callId: "call-new-file-clean",
        arguments: {
          path: "plain.py",
          content: "api_key_set = 'OPENROUTER_API_KEY' in os.environ\nretries = 3\n"
        },
        reason: "write clean config",
        risk: "high",
        annotations: { destructive: true, risk: "high" }
      } as ToolApprovalRequest)
    );
    const cleanPrompt = prompts[1]!;
    expect(cleanPrompt.maskedSpanCount).toBeUndefined();
    const cleanFrame = readable(render(
      <ApprovalOverlay
        theme={defaultTuiTheme}
        request={{
          id: "req-new-file-clean",
          command: cleanPrompt.command,
          risk: String(cleanPrompt.risk),
          ...(cleanPrompt.factor !== undefined ? { factor: cleanPrompt.factor } : {}),
          ...(cleanPrompt.kind !== undefined ? { kind: cleanPrompt.kind } : {}),
          ...(cleanPrompt.detail !== undefined ? { detail: cleanPrompt.detail } : {}),
          ...(cleanPrompt.maskedSpanCount !== undefined ? { maskedSpanCount: cleanPrompt.maskedSpanCount } : {})
        }}
        onDecide={() => {}}
        columns={110}
        rows={36}
      />
    ).lastFrame() ?? "");
    expect(cleanFrame).toContain("OPENROUTER_API_KEY");
    expect(cleanFrame).toContain("retries = 3");
    expect(cleanFrame).not.toContain("[redacted");
    expect(cleanFrame).not.toContain("Display masked");
  });
});
