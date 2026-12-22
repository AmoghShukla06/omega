/**
 * browser-challenge-card — make an anti-bot wall a VISIBLE fact on the tool card.
 *
 * An anti-bot / CAPTCHA interstitial is the single most consequential thing a browser result can
 * report, and it reports it on a SUCCEEDING call: the navigation worked, the TCP round trip worked,
 * the page rendered. The origin simply served a challenge instead of the document. Rendered as an
 * ordinary `✓ Browser: open · example.com` card, that fact was invisible — to the person watching the
 * run, and to every consumer reading the transcript afterwards.
 *
 * MEASURED COST on corpus-10k: `webvoyager-google-search-7` met a reCAPTCHA "unusual traffic" page,
 * `webvoyager-cambridge-dictionary-21` and `-6` met Cloudflare's "Performing security verification".
 * Each agent reported the wall accurately and none could reach the content. All three were recorded
 * as ordinary oracle failures — arithmetically indistinguishable from an agent that read the page and
 * got the answer wrong, and so counted against the browser capability score.
 *
 * SCOPE, EXPLICITLY: this module DETECTS AND REPORTS. Nothing here — and nothing downstream of it —
 * solves, bypasses, or works around a challenge. A walled origin stays walled and the attempt stays a
 * failure; the only thing that changes is that the failure is correctly attributed.
 */

/**
 * Fixed marker appended to a browser tool card's detail when the origin served a challenge.
 *
 * A WIRE FORMAT, not decoration. `bench/harnesses/tui-real-simulation/pty-harness/diagnose.mjs` reads
 * it out of the rendered PTY transcript (inside a tool-result card) to classify an attempt as
 * environment-blocked, so it must stay stable, must not be localized, and must not be reworded.
 * Anything after it is the vendor.
 */
export const BROWSER_CHALLENGE_DETAIL_MARKER = "blocked by anti-bot check · " as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The anti-bot vendor a browser tool result reported, or undefined when it reported none.
 *
 * Reads the provider's STRUCTURED `challengeNotice` (`omega-browser-challenge-notice/v1`), produced
 * by `detectBrowserChallenge` on every snapshot from vendor-specific interstitial markers and refusal
 * statuses. Deliberately no prose sniffing of `textPreview`: a page that merely discusses CAPTCHAs is
 * not a wall, and since this classification excuses an attempt from the capability denominator, a
 * false positive is worse than a false negative.
 */
export function browserChallengeVendor(content: unknown): string | undefined {
  if (!isRecord(content)) return undefined;
  const notice = content["challengeNotice"];
  if (!isRecord(notice) || notice["status"] !== "anti-bot-challenge") return undefined;
  const vendor = notice["vendor"];
  return typeof vendor === "string" && vendor.length > 0 ? vendor : "unknown";
}

/**
 * The card detail to render for a tool result: the caller's own detail, with the challenge marker
 * in FRONT of it when the origin served a wall.
 *
 * Prepends, for a measured reason. The card header renders with `wrap="truncate-end"`, and a browser
 * call's detail is its raw argument JSON — on a live run, `browser_snapshot` alone renders
 * `{"includeHtml":false,"includeAccessibilitySnapshot":true,...}`, which fills the line on its own. A
 * marker appended after that would be truncated away on exactly the cards that need it, and the
 * harness classification downstream would see nothing. Leading position also matches its importance:
 * "this origin refused us" outranks the call's arguments.
 *
 * The caller's detail is kept, never replaced — which origin/call was refused is the other half of
 * the fact, and it survives whenever the line has room.
 */
export function browserChallengeDetail(detail: string | undefined, content: unknown): string | undefined {
  const vendor = browserChallengeVendor(content);
  if (vendor === undefined) return detail;
  const marker = `${BROWSER_CHALLENGE_DETAIL_MARKER}${vendor}`;
  return detail === undefined || detail.length === 0 ? marker : `${marker} · ${detail}`;
}

function formatTimingMs(value: number): string {
  const seconds = Math.max(0, value) / 1_000;
  return seconds < 10 ? `${seconds.toFixed(1)}s` : `${Math.round(seconds)}s`;
}

/** A compact, operator-facing explanation for a browser result's slowest measured phase. */
export function browserTimingDetail(content: unknown): string | undefined {
  if (!isRecord(content)) return undefined;
  const timing = content["timing"];
  if (!isRecord(timing) || typeof timing["slowestPhase"] !== "string" || typeof timing["slowestPhaseMs"] !== "number") {
    return undefined;
  }
  return `slowest ${timing["slowestPhase"]} (${formatTimingMs(timing["slowestPhaseMs"])})`;
}
