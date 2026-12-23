import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * W2-12 — the motion lint. motion.ts is meant to be the ONE place that owns an animation timer, so a
 * decorative `setInterval` / `setTimeout` must never reappear in an animation component that has been
 * routed through it. This test walks src/chat/tui and fails if a source file arms a raw timer unless
 * it is either motion.ts (the owner) OR on the ALLOWLIST below — which forces every FUTURE timer to be
 * a deliberate, reviewed choice (route it through motion.ts, or justify it here) instead of a silent
 * decorative-animation regression.
 *
 * There are many LEGITIMATE non-animation timers in the tree (heartbeat polls, OSC query timeouts,
 * retry backoff, a demo event pump) plus a few decorative animations this packet did not scope. Those
 * are allowlisted with a one-line reason so the lint stays precise (no false positives) while still
 * biting on anything new.
 */
const TUI_DIR = path.dirname(fileURLToPath(import.meta.url));

/** Matches an ARMED timer call (`setInterval(` / `setTimeout(`), tolerant of whitespace before the paren. */
const TIMER_RE = /\bset(?:Interval|Timeout)\s*\(/;

/**
 * Files (relative to src/chat/tui) permitted to arm a raw timer, each with WHY. Two buckets:
 *
 *   Non-animation timers — genuinely not decorative motion:
 *     - App.tsx                     schedule-daemon heartbeat poll (5s)
 *     - entry.tsx                   managed health timeout + bounded terminal shutdown grace
 *     - live-controller.ts          backend polling / retry backoff / stream scheduling
 *     - managed-stream.ts            managed SSE reconnect backoff
 *     - mock-controller.ts          demo + test controller event pump (never ships to a real session)
 *     - terminal-background.ts      OSC-11 background-color query timeout (W2-11)
 *     - turn-retry.ts               retry backoff wait
 *
 *   Decorative animations NOT routed by W2-12 (motion routing was scoped to Shimmer / StatusBar /
 *   WorkingIndicator / SocietyActivityPanel this packet — these are follow-up candidates):
 *     - components/ActivityLane.tsx      tool spinner + per-tool elapsed clock
 *     - components/Composer.tsx          composer cursor blink
 *     - components/StreamingAssistant.tsx blinking cursor + paced line-reveal cadence
 */
const TIMER_ALLOWLIST: readonly string[] = [
  "App.tsx",
  // Non-animation: the offline slash-command bridge's time-out and "still running" notice
  // (TUI-BRIDGE-003) — a deadline on a boot that can hang, which must fire with motion off.
  "backend-bridge.ts",
  // Non-animation: one wake-up when the prompt cache expires, so the status bar's cold-cache warning shows on time.
  "cache-expiry-clock.ts",
  "entry.tsx",
  "live-controller.ts",
  // Non-animation: one event-loop turn between two parts of the app's load, so waiting keys are read and drawn.
  // It must run with motion off too, or typed text shows late.
  "load-app.ts",
  "managed-stream.ts",
  "mock-controller.ts",
  "terminal-background.ts",
  // Non-animation: an Esc read together with the next key delivers that key after the Esc deadline
  // (COMPOSER_ALT_ENTER_MS), so it must fire with motion off or the typed key is lost.
  "terminal-input-guard.ts",
  // Non-animation: the Ctrl-Z suspend restores the TUI when the stop was dropped (an orphaned process
  // group), so the screen and raw mode come back with motion off too.
  "suspend-to-shell.ts",
  // Non-animation: the live society tree's rate limit. Its trailing flush forwards the newest tree
  // (a member that just started) and must fire with motion off, or Society Watch shows 0 members.
  "society-tree-throttle.ts",
  // Non-animation: the society wait line's rate limit. Forty refused calls are one update, which must also come with
  // motion off, or the screen says nothing about the wait.
  "society-retry-wait.ts",
  // Non-animation: the terminal title's rate limit (one write a second). Its trailing write carries the
  // newest title (a turn that just ended) and must fire with motion off, or the tab keeps a stale title.
  "terminal-title.ts",
  // Non-animation: the deadline on a turn's pre-model waits (@file reads, memory recall), which must
  // fire with motion off so a slow backend cannot hold the turn before the model is asked.
  "turn-await.ts",
  // Non-animation: how long the trust card's Enter must not send the kept text. The motion clock ticks slower
  // at reduced and off, which would make this hold longer and swallow an Enter the person meant.
  "trust-enter-hold.ts",
  "turn-retry.ts",
  "components/ActivityLane.tsx",
  "components/Composer.tsx",
  "components/StreamingAssistant.tsx",
  // Non-animation: how long a trust card that just opened takes no answer, so a key pressed for the screen
  // before it does not answer it. It must run with motion off too.
  "components/TrustPrompt.tsx",
  // Calm 35s idle footer tip rotation (self-disabled when motion === "off", isolated leaf component).
  "components/TipsBar.tsx",
  // The approval card's auto-deny deadline. A SECURITY timer, not an animation: it must fire even when
  // motion is off, which is exactly why it cannot ride the motion tick — and why it lives outside
  // ApprovalOverlay.tsx, which is motion-routed and must stay timer-free.
  "components/useApprovalAutoDeny.ts",
  // P0 — the bounded wait for the controller to acknowledge an approval decision. A liveness timer,
  // not an animation: without it a stalled controller left every key at the card dead.
  "useApprovalSubmission.ts",
  // P0 — the remote workspace aborts an approval-decision POST the server never answers. A network
  // deadline, not an animation.
  "workspace-controller.ts",
  // Coalesces stream deltas into one App render per frame. Not an animation: it must still flush when
  // motion is off (the same class as useApprovalAutoDeny), or a reduced-motion session would never
  // paint the streamed answer.
  "stream-event-batcher.ts",
  // Test-only fixture (never ships): a session store whose transcript writes are deliberately slow.
  "settle-fixture.test-helper.ts",
];

/** The animation components this packet routed through motion.ts — they must stay raw-timer-free forever. */
const MOTION_ROUTED_COMPONENTS: readonly string[] = [
  "components/Shimmer.tsx",
  "components/StatusBar.tsx",
  "components/WorkingIndicator.tsx",
  "components/SocietyActivityPanel.tsx",
  "components/ApprovalOverlay.tsx",
];

/** Recursively collect non-test .ts/.tsx source files under `dir`, as paths relative to TUI_DIR. */
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...sourceFiles(abs));
      continue;
    }
    if (!/\.tsx?$/.test(entry.name) || /\.test\.tsx?$/.test(entry.name)) {
      continue;
    }
    out.push(path.relative(TUI_DIR, abs));
  }
  return out;
}

function hasTimer(rel: string): boolean {
  return TIMER_RE.test(readFileSync(path.join(TUI_DIR, rel), "utf8"));
}

describe("motion lint (W2-12) — motion.ts is the single animation-timer owner", () => {
  const files = sourceFiles(TUI_DIR);

  it("every raw setInterval/setTimeout lives in motion.ts or an allowlisted (justified) file", () => {
    const offenders = files.filter(
      (rel) => rel !== "motion.ts" && !TIMER_ALLOWLIST.includes(rel) && hasTimer(rel),
    );
    expect(
      offenders,
      `New raw animation timer(s) found in src/chat/tui. Route the animation through motion.ts ` +
        `(subscribeMotion), or, if it is a non-animation timer, add the file to TIMER_ALLOWLIST in ` +
        `motion-lint.test.ts with a one-line reason:\n  ${offenders.join("\n  ")}`,
    ).toEqual([]);
  });

  it("the motion-routed animation components arm NO raw timer (they go through subscribeMotion)", () => {
    for (const rel of MOTION_ROUTED_COMPONENTS) {
      expect(hasTimer(rel), `${rel} must animate through motion.ts, not a raw setInterval/setTimeout`).toBe(false);
      // Guard against a future edit quietly hiding one of these by allowlisting it instead of fixing it.
      expect(TIMER_ALLOWLIST, `${rel} must never be allowlisted — it is routed through motion.ts`).not.toContain(rel);
    }
  });

  it("the allowlist has no rot — every entry still actually arms a timer", () => {
    for (const rel of TIMER_ALLOWLIST) {
      expect(hasTimer(rel), `${rel} is allowlisted but no longer arms a timer — drop it from TIMER_ALLOWLIST`).toBe(true);
    }
  });
});
