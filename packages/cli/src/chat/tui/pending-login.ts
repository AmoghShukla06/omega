/**
 * A browser or device sign-in that is waiting, as the chat TUI shows it (`/login` → a subscription / OAuth
 * provider).
 *
 * The browser flow waits up to five minutes for the provider to call back, and the device flow polls until
 * its code expires. Before this, nothing on screen said a login was still waiting, nothing could stop it,
 * and choosing a login again was refused with "already waiting" until the five minutes ran out. Now the TUI
 * shows one status line while the login waits:
 *
 *   ◌ waiting for ChatGPT browser login · 0:42 · esc cancel
 *
 * Esc (on an empty prompt) or `/login cancel` stops it: the flow closes its callback listener (or stops
 * polling), stores nothing, frees the slot, and the TUI says so in one line. A login that runs out of time
 * says what happened and how to try again.
 *
 * Everything here is pure: the strings, the elapsed clock, and the `/login cancel` parse. The status line's
 * component is `components/PendingLoginLine.tsx`; the state lives in `use-pending-login.ts`.
 */

/** How the waiting login finishes: a browser callback to this machine, or a code entered on another device. */
export type PendingLoginFlow = "browser" | "device";

/** What the controller reports when the waiting step starts (after the terms card, never before). */
export interface PendingLoginInfo {
  /** The Connect vendor id (`openai`, `github-copilot`, …). */
  readonly vendor: string;
  /** The provider's display name (`ChatGPT`, `GitHub Copilot`, …). */
  readonly label: string;
  readonly flow: PendingLoginFlow;
}

/** One waiting login as the status line shows it. */
export interface PendingLoginView extends PendingLoginInfo {
  /** Distinguishes this login from a later one, so a settled login never clears its successor's line. */
  readonly id: number;
  readonly startedAtMs: number;
}

/** The words after `/login` that stop a waiting login instead of opening the menu. */
export const LOGIN_CANCEL_WORDS: readonly string[] = ["cancel", "stop", "abort"];

/** The one line `/login cancel` gives when no login is waiting. */
export const NO_PENDING_LOGIN_LINE = "no browser login is waiting — nothing to cancel.";

/** True when `/login <requested>` asks to stop the waiting login (`/login cancel`, `/login stop`). */
export function isLoginCancelRequest(requested: string | undefined): boolean {
  const word = (requested ?? "").trim().toLowerCase();
  return LOGIN_CANCEL_WORDS.includes(word);
}

/** `m:ss` for an elapsed or allowed time; negative and non-finite inputs read as `0:00`. */
export function formatLoginClock(ms: number): string {
  const total = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function flowNoun(flow: PendingLoginFlow): string {
  return flow === "device" ? "device sign-in" : "browser login";
}

/**
 * The status line: `waiting for ChatGPT browser login · 0:42 · esc cancel`. When Esc does not reach it
 * (vim mode keeps idle Esc for the composer) the line names `/login cancel` instead, so it never offers a
 * key that will not work.
 */
export function formatPendingLoginStatus(
  view: PendingLoginView,
  nowMs: number,
  escCancels: boolean,
): string {
  const elapsed = formatLoginClock(nowMs - view.startedAtMs);
  return `waiting for ${view.label} ${flowNoun(view.flow)} · ${elapsed} · ${escCancels ? "esc cancel" : "/login cancel"}`;
}

/** The line once a cancelled login has stopped. Says what stopped and that nothing was stored. */
export function formatLoginCancelledLine(info: Pick<PendingLoginInfo, "label" | "flow">): string {
  const stopped =
    info.flow === "device" ? "stopped waiting for the code" : "closed the sign-in listener";
  return `${info.label} ${flowNoun(info.flow)} cancelled — ${stopped}; nothing was stored.`;
}

/**
 * The line once a login ran out of time. `allowedMs` is the wait the flow had (five minutes for the
 * browser callback); without it the line just says the login expired.
 */
export function formatLoginTimedOutLine(
  info: Pick<PendingLoginInfo, "label" | "flow">,
  allowedMs?: number,
): string {
  const after =
    allowedMs !== undefined && allowedMs > 0 ? ` after ${formatLoginClock(allowedMs)}` : "";
  const what =
    info.flow === "device"
      ? "the device code was not approved in time"
      : "the browser never called back";
  return `${info.label} ${flowNoun(info.flow)} timed out${after} — ${what}; nothing was stored.`;
}
