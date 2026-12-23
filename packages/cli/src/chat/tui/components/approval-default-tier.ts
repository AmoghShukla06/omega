import type { TuiApprovalDecision, TuiApprovalRequest } from "../types.js";

/**
 * WHAT A BARE ENTER PICKS ON AN APPROVAL CARD — the tier table, as one pure function.
 *
 * ── WHY THE DEFAULT IS NO LONGER ALWAYS `deny` ──────────────────────────────────────────────────
 *
 * T4 opened every card on `deny`, so the worst a decision made without reading could do was the
 * recoverable thing. Measured in the release persona simulation (gpt-6-luna plays the user), that
 * made the most common card unanswerable the way people answer it: five of thirty users pressed
 * Enter on an EDIT card meaning "yes", got "Tool edit_file was declined … [TUI-TOOL-002]", retried,
 * and got the same — coder-perf, coder-flag, coder-py-stats, coder-rename, coder-py-cli. Claude Code
 * and Codex both open their approval lists on "Yes". An edit inside the workspace is the one action
 * where that is also safe: `/undo` reverts it (the TUI snapshots every edit's diff), and the card
 * already showed the diff that Enter approves.
 *
 * So the default is TIERED: `once` for a reversible, workspace-contained action, `deny` for
 * everything else. The tier decides only where the highlight OPENS; every barrier in front of Enter
 * is unchanged (consent-gesture.ts): Enter after stray typing never commits, a paste never answers,
 * `always` still takes its second Enter, and an Enter on an untouched `once` highlight decides only
 * once the card is ARMED (rule 9's window — see `approvalAction`). Stray text reaching the card puts
 * the highlight back on `deny`, so "a typed sentence plus one reflex key plus Enter" still denies.
 *
 * ── THE TABLE (first matching row wins; anything unrecognised is `deny`) ─────────────────────────
 *
 *   browser sign-in takeover                          → deny  (resume only after you signed in)
 *   `once` not offered                                → deny
 *   file delete                                       → deny  (/undo cannot revert a delete)
 *   a deny-tier factor (destructive, egress/opaque,
 *     unresolvable_*, network/fetch, shell file write,
 *     an irreversible or other `/plan` step)           → deny  (checked BEFORE the edit row: a factor
 *                                                               that says "destructive" outranks the kind)
 *   a card this terminal's own gate did not raise
 *     (a managed agent, a remote workspace)            → deny  (nothing here can check where it lands,
 *                                                               or that /undo reverts it)
 *   file edit/write, target inside the workspace      → once  (/undo reverts it; the diff is on the card)
 *   file edit/write, target outside or unknown        → deny
 *   low / moderate risk                               → once
 *   high / critical risk, or anything else            → deny
 *
 * A shell line that writes a file (`writes_workspace_file`) is deny-tier on purpose: it is asked the
 * way an edit is, but nothing snapshots it, so `/undo` cannot take it back.
 *
 * A `/plan` step card is deny-tier whatever risk it names (`irreversible_step`, `<risk>_risk_step`).
 * `stepNeedsApproval` (chat-plan.ts) shows a card only for a step that is high/critical OR NOT
 * reversible, so every low/moderate step card that can exist is an IRREVERSIBLE step — and both its
 * `risk` and its `reversible` flag come from the model's own plan JSON. The step gate is the only gate
 * on the step as a unit (a low-classified `npm publish` inside it auto-runs), so a bare Enter must not
 * approve it.
 *
 * Both `once` rows need `fromLocalGate`: the live controller stamps it on a card its own approval gate
 * raised, where `workspaceContained` is computed from the resolved path and the risk comes from the
 * local classifier. A managed agent's card carries the remote's free-text risk ("low" for whatever it
 * does) and a remote workspace's card could claim `workspaceContained` — neither is workspace-contained
 * or undoable here, so both open on `deny` (the workspace relay strips the two fields as well).
 *
 * The low/moderate `once` row is an owner-visible choice, not an accident: after the gate's own
 * escalations, the local card that reaches it without a deny-tier factor is task-tree orchestration
 * at `moderate` (the operator asked for orchestration; each lane's own edits and commands are still
 * gated one by one).
 */
/**
 * Whether a gate request the live controller turns into a card came from ITS OWN foreground gate —
 * the only source the `once` rows may trust. A background lane's request carries its `origin` (the
 * lane label, stamped by `laneApprovalChannel`): its gate computed `workspaceContained` against the
 * lane's worktree, not the operator's workspace, so its edits open on deny like any relayed card.
 */
export function approvalFromLocalGate(request: { readonly origin?: string }): boolean {
  return request.origin === undefined;
}

export type ApprovalEnterDefault = Extract<TuiApprovalDecision, "once" | "deny">;

/** The request fields the tier reads — nothing else about a card can move its default. */
export type ApprovalTierInput = Pick<
  TuiApprovalRequest,
  "risk" | "factor" | "kind" | "takeover" | "allowedDecisions" | "workspaceContained" | "fromLocalGate"
>;

/**
 * Factors that keep a card on `deny` whatever risk level it arrived with. High and critical risk are
 * deny-tier already; these matter for the low/moderate cards that carry them (a moderate `curl`, a
 * low-rated line the safety net escalated) and for sources that under-report risk.
 */
export const APPROVAL_DENY_TIER_FACTORS: ReadonlySet<string> = new Set([
  // destructive shapes
  "recursive_force_remove",
  "recursive_force_remove_root",
  "unknown_destructive_shape",
  "confined_file_delete",
  "file_delete",
  "git_force_push",
  "git_destructive_local",
  "format_filesystem",
  "raw_disk_write",
  "write_to_block_device",
  "host_power_control",
  "fork_bomb",
  "privilege_escalation",
  "world_writable_chmod",
  "destructive_tool",
  // egress / opaque shapes, network and fetch
  "opaque_or_egress_shape",
  "remote_pipe_to_shell",
  "command_substitution_shape",
  "network_fetch",
  "package_install",
  "open_world_tool",
  // what the sandbox cannot check in advance (every `unresolvable_*` is matched by prefix below too)
  "unresolvable_shell_construct",
  "unresolvable_path_shape",
  "line_not_fully_checked",
  // a shell line that writes a file: gated like an edit, but not snapshotted for /undo
  "writes_workspace_file",
  // a /plan step gate: shown only for a high/critical or IRREVERSIBLE step, rated by the model itself
  // (every `*_step` factor is matched as a family below too)
  "irreversible_step",
  // tools whose own metadata says risky, or says nothing
  "tool_risk_high",
  "tool_risk_critical",
  "unknown_tool_risk"
]);

/** The risk levels whose cards may open on `once` when nothing else in the table objects. */
const ONCE_TIER_RISKS: ReadonlySet<string> = new Set(["low", "moderate"]);

/**
 * Is this factor deny-tier? `unresolvable_*` (what the sandbox cannot check in advance) and `*_step`
 * (a `/plan` step gate, whose risk and reversibility are the model's own claims) are matched as
 * families, so a new sibling cannot slip by.
 */
export function isDenyTierFactor(factor: string | undefined): boolean {
  if (factor === undefined) return false;
  const id = factor.trim().toLowerCase();
  return APPROVAL_DENY_TIER_FACTORS.has(id) || id.startsWith("unresolvable_") || id.endsWith("_step");
}

/** The option a bare, ARMED Enter commits on this card when the person has not moved the highlight. */
export function approvalEnterDefault(request: ApprovalTierInput): ApprovalEnterDefault {
  if (request.takeover !== undefined) return "deny";
  if (request.allowedDecisions !== undefined && !request.allowedDecisions.includes("once")) return "deny";
  const factor = request.factor?.trim().toLowerCase();
  if (factor === "file_delete") return "deny";
  // Before the edit row: a card whose factor says destructive/egress/irreversible is deny-tier even
  // when its kind says "edit" — the kind never outranks the factor.
  if (isDenyTierFactor(factor)) return "deny";
  // A card this terminal's own gate did not raise opens on deny whatever it claims about itself.
  if (request.fromLocalGate !== true) return "deny";
  if (request.kind === "file_edit" || factor === "file_edit") {
    // Only the gate knows where the path lands; a card that does not say it is inside is not.
    return request.workspaceContained === true ? "once" : "deny";
  }
  return ONCE_TIER_RISKS.has(request.risk.trim().toLowerCase()) ? "once" : "deny";
}

/** Short reason for the tier, for tests and receipts: why Enter picks what it picks on this card. */
export function approvalEnterDefaultReason(request: ApprovalTierInput): string {
  if (request.takeover !== undefined) return "browser sign-in: resume only after you finished signing in";
  if (request.allowedDecisions !== undefined && !request.allowedDecisions.includes("once")) return "this card does not offer once";
  const factor = request.factor?.trim().toLowerCase();
  if (factor === "file_delete") return "a delete cannot be undone with /undo";
  if (isDenyTierFactor(factor)) return `a ${factor} action is never the default`;
  if (request.fromLocalGate !== true) return "an approval relayed from a remote agent — nothing here can check or undo it";
  if (request.kind === "file_edit" || factor === "file_edit") {
    return request.workspaceContained === true
      ? "an edit inside the workspace — /undo reverts it"
      : "the edit's target is not known to be inside the workspace";
  }
  return ONCE_TIER_RISKS.has(request.risk.trim().toLowerCase())
    ? `a ${request.risk}-risk action`
    : `a ${request.risk}-risk action is never the default`;
}
