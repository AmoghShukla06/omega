import { confirmAddressed, hasControlPromptTransport } from "./terminal-io.js";
import type { ToolApprovalRequest } from "@omega/core";
import { BROWSER_ACTING_TOOLS } from "./browser-acting-tools.js";
import { currentLaneApprovalScope, laneAwareConfirm } from "./lane-approval-origin.js";
import type { ChatBrowserAutonomy } from "./operator-state.js";

/**
 * browser-approval-posture — the ONE rule that decides when `browserAutonomy: "auto"` may skip the
 * approval prompt for a browser tool, and the ONE wording three surfaces use to state that rule.
 *
 * THE DEFECT THIS OWNS (GATE-CMP-003, P1). `browserAutonomy` ships as `"auto"`
 * (`operator-state.ts:createDefaultChatOperatorState`) and the gate's browser branch used to return
 * `{approved:true}` for EVERY tool whose name starts `browser` — before the non-shell risk floor,
 * before the `trustAllowsAutoApprovals` directory-trust check, and before any per-action confirm. All
 * 15 browser tools auto-ran, including the six the provider annotates `readOnly:false` /
 * `destructive:true` (`browser_click`, `browser_type`, `browser_fill_form`, `browser_press_key`,
 * `browser_select`, `browser_navigate` — `browser-tools-provider/src/index.ts:3439..3878`), in a
 * directory the operator had explicitly run REDUCED. Meanwhile the `/browser` screen printed
 * "browser actions run unattended" and, eleven lines below it, "Governed: browser control is
 * approval-gated on risk and permissioned per call". One screen, both claims, and the gate honored
 * neither the risk nor the trust half of the second one.
 *
 * THE RULE. Browser autonomy is a SCOPED waiver of the per-call prompt, not a posture that outranks
 * the floors:
 *   1. Only a tool that EXPLICITLY declares `readOnly: true` is waivable. Same test
 *      `assessNonShellToolApproval` already applies (`readOnly === true ? "low" : "high"`), and
 *      fail-closed by construction: a browser tool with no annotation, or one added later that acts on
 *      the page, is gated without anybody remembering to extend a list.
 *   2. No waiver at all outside a trusted directory (reduced, undecided, a trust log that does not
 *      verify, or no trust answer handed in) — the same withholding `approveTerminalCommand` applies to
 *      its remembered approvals.
 * Everything else falls through to the normal gate, which rates a browser tool `high`
 * (`openWorld` + `destructive`) and therefore prompts, and fail-closes when there is nobody to ask.
 *
 * WHY NOT flip the default to `"approve"` instead: every browser tool carries `risk: "high"`
 * (`personal-tools.ts` `personal.browser`), so `approve` gates all 15 — a confirm per `browser_wait`
 * and per `browser_snapshot`. That is the usability cliff the `auto` default exists to avoid. This
 * split keeps the nine read-only tools unattended and gates the six that change the page.
 *
 * WHY the gate honors `destructive` rather than the copy being rewritten: the browser built-in
 * DECLARES `approval: {mode:"on-risk"}`, `risk:"high"`, and the provider stamps
 * `destructive: !readOnly` per tool. A gate that refuses a declared-destructive action per call IS
 * "approval-gated on risk"; rewriting the screen to match the old behavior would have put the gate in
 * contradiction with the tool's own contract instead.
 *
 * Pure and total: annotations + posture + trust in, a decision out. No I/O, no ambient state, so the
 * gate and every surface that describes it read the SAME rule and cannot drift.
 */

/**
 * The browser tools that CHANGE the page, named for the WORDING only, re-exported from the one list the
 * chat layer already kept (`browser-driver-status.ts`) rather than copied. The predicate below never
 * reads it — it tests the tool's own `readOnly` annotation — so an unlisted or unannotated page-changing
 * tool is still gated. Two things follow: the three surfaces quote one list, and a list that falls behind
 * the provider makes the copy incomplete, never the gate unsafe.
 */
export const BROWSER_PAGE_CHANGING_TOOLS: readonly string[] = BROWSER_ACTING_TOOLS;

/** `click, type, fill_form, press_key, select, navigate` — the list with the shared prefix dropped. */
export function formatBrowserPageChangingTools(): string {
  return BROWSER_PAGE_CHANGING_TOOLS.map((name) => name.replace(/^browser_/, "")).join(", ");
}

/**
 * The posture-INDEPENDENT invariant, for a surface that does not know the current posture (the
 * `/browser` status body, its `--json` twin). True under every posture, on every assembly, which is what
 * makes it safe to print beside a posture line.
 *
 * It deliberately does NOT promise the reduced-directory half of the rule, even though the gate enforces
 * it. When this was written only the TUI assembly handed the gate a trust getter; GATE-CMP-019 round 3
 * wired the other two (`chat-command.ts`, `background-runtime.ts`) through the shared
 * `directoryTrustAutoApprovalGate`, and round 4 wired the fourth local surface, `omega web`
 * (`web-approval-gate.ts`). The sentence still stops short on purpose: a printed line must be true on
 * the assembly the reader is looking at, and the defect being fixed here is exactly a screen that
 * promised a gate it did not have. The trust check only ever TIGHTENS, so the gate being stricter than
 * this sentence is safe; the sentence being stricter than the gate is what was not.
 */
export const BROWSER_APPROVAL_INVARIANT =
  `page-changing browser actions (${formatBrowserPageChangingTools()}) are approval-gated per call; ` +
  "read-only actions follow browser autonomy (/browser)";

/**
 * What `browserAutonomy` actually buys, in one clause, for the posture line the operator reads. The
 * `auto` half names the exception because a posture line that omitted it is exactly this defect.
 */
export function describeBrowserAutonomy(autonomy: ChatBrowserAutonomy): string {
  return autonomy === "auto"
    ? `auto — read-only browser actions run unattended; the ${BROWSER_PAGE_CHANGING_TOOLS.length} that change the page (${formatBrowserPageChangingTools()}) still ask`
    : "approve — you'll confirm each browser action";
}

/**
 * The waiver decision. Returns the auto-approve REASON when `auto` may skip the prompt for this
 * request, and `undefined` when the request must reach the normal gate.
 *
 * `trustAllowsAutoApprovals` is the caller's resolved directory-trust answer: `true` only for a verified
 * `trusted` decision. A caller with no trust signal passes `false`, as `makeChatApproveTool` does for an
 * omitted getter.
 */
export function browserAutonomyAutoApproveReason(input: {
  readonly autonomy: ChatBrowserAutonomy;
  readonly annotations: ToolApprovalRequest["annotations"] | undefined;
  readonly trustAllowsAutoApprovals: boolean;
}): string | undefined {
  if (input.autonomy !== "auto") {
    return undefined;
  }
  if (!input.trustAllowsAutoApprovals) {
    return undefined;
  }
  if (input.annotations?.readOnly !== true) {
    return undefined;
  }
  return "browser autonomy (auto): read-only browser action auto-approved.";
}

/**
 * The confirmation a consequential browser call (a submit, a payment, a send, a delete, a password or
 * card form) puts to the person. The browser provider asks after it has resolved the target, so this is
 * not part of the per-call approval gate above: `auto` never waives it, and with no way to ask, or a
 * failure while asking, the answer is no. `getConfirm` is read when the question is asked.
 */
export function browserConsequentialConfirmer(
  getConfirm: () => ((request: ChatConfirmRequest) => Promise<boolean>) | undefined
): (request: { readonly tool: string; readonly reason: string; readonly origin?: string }) => Promise<boolean> {
  return async (request) => {
    const lane = currentLaneApprovalScope();
    // Shared-runtime lanes use their own channel. An isolated worktree carries only lane
    // provenance here: its browser provider shares the foreground confirmation callback.
    const confirm = lane === undefined ? getConfirm()
      : lane.io.confirm !== undefined ? (card: ChatConfirmRequest) => confirmAddressed(lane.io, card)
      : lane.isTty && hasControlPromptTransport(lane.io) ? getConfirm() : undefined;
    if (confirm === undefined) return false;
    try {
      return (await laneAwareConfirm(confirm)({
        command: `${request.tool}${request.origin !== undefined ? ` on ${request.origin}` : ""}: ${request.reason}`,
        risk: "high",
        factor: "browser_consequential",
        grants: []
      })) === true;
    } catch {
      return false;
    }
  };
}

// Imported last (imports are hoisted) so the lines above keep their numbers.
import type { ChatConfirmRequest } from "./types.js";
