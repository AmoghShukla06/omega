/** Shared by init and the waiting-run hint so masked arguments are never advertised as ready to paste. */
export function workflowApprovalCommand(runId: string | undefined, approvalId: string, runStorePath?: string, displayContext: readonly string[] = []): string {
  const values = [runId, approvalId, runStorePath];
  const masked = values.map((value) => value === undefined ? undefined : workflowApprovalDisplayText(value));
  const needsRealValues = values.some((value, index) => value !== masked[index]);
  if (workflowApprovalHasHiddenCharacters([...values, ...displayContext])) return WORKFLOW_APPROVAL_EXACT_IDS_INSTRUCTION; const run = masked[0] === undefined ? "<runId>" : quoteApprovalArgument(masked[0]);
  const store = masked[2] === undefined ? "" : ` --run-store ${quoteApprovalArgument(masked[2])}`;
  const command = `omega workflow approve ${run} --approval ${quoteApprovalArgument(masked[1]!)}${store}`;
  return `${needsRealValues ? "(replace [redacted] with the real values) " : ""}${command}`;
}

/**
 * The command that answers a waiting run's pause: "omega workflow resume <run> --resume-key <key> --value <answer>", with
 * `--run-store <path>` for a store that is not the default. Arguments outside the shell's literal alphabet are
 * single-quoted; a value the display masks says to replace it; hidden characters give the exact-ids instruction instead.
 */
export function workflowResumeCommand(runId: string, resumeKey: string, runStorePath?: string, valueFields?: readonly string[]): string {
  const values = [runId, resumeKey, runStorePath];
  const masked = values.map((value) => value === undefined ? undefined : workflowApprovalDisplayText(value));
  if (workflowApprovalHasHiddenCharacters(values)) return WORKFLOW_APPROVAL_EXACT_IDS_INSTRUCTION;
  const needsRealValues = values.some((value, index) => value !== masked[index]);
  const store = masked[2] === undefined ? "" : ` --run-store ${quoteApprovalArgument(masked[2])}`;
  const valueArg = valueFields !== undefined && valueFields.length > 0
    ? `--value-json ${quoteApprovalArgument(JSON.stringify(Object.fromEntries(valueFields.map((field) => [field, "<answer>"]))))}`
    : "--value <answer>";
  const command = `omega workflow resume ${quoteApprovalArgument(masked[0]!)} --resume-key ${quoteApprovalArgument(masked[1]!)} ${valueArg}${store}`;
  return `${needsRealValues ? "(replace [redacted] with the real values) " : ""}${command}`;
}

/** Single quotes suppress expansion; only the portable literal token alphabet can go unquoted. */
export function quoteApprovalArgument(value: string): string {
  return regExpTest(/^[A-Za-z0-9_@%+=:,./-]+$/u, value) ? value : `'${regExpReplace(value, /'/g, `'"'"'`)}'`;
}

/**
 * Read the same current waiting checkpoint as the approvals queue, not output.waiting's first/display value.
 * The printer has a run rather than a store record. Nested workflows/maps lift their scoped ids under pending;
 * treating the wrapper as another approval would repeat its first child and omit the others.
 */
export function pendingWorkflowApprovals(run: AgentWorkflowRunOutput): readonly { readonly nodeId: string; readonly approvalId: string }[] {
  if (run.status !== "waiting" || workflowRunBreakpointPause(run) !== undefined) return [];
  const checkpoint = [...run.checkpoints].reverse().find((item) => item.phase === "waiting" && item.nextNodeIds.length > 0);
  const steps = checkpoint === undefined ? undefined : ownField(checkpoint.state, "steps"); if (checkpoint === undefined || !Array.isArray(steps)) return [];
  const next = new Set(checkpoint.nextNodeIds);
  return steps.flatMap((step: unknown) => {
    if (!isRecord(step) || (ownField(step, "status") !== undefined && ownField(step, "status") !== "waiting") || (ownField(step, "superstep") !== undefined && ownField(step, "superstep") !== checkpoint.superstep)) return [];
    return pendingStates(ownField(step, "waiting")).flatMap((state) => {
      if (ownField(state, "kind") !== "approval") return [];
      const stateNode = ownField(state, "nodeId"), stepNode = ownField(step, "nodeId"); const nodeId = typeof stateNode === "string" ? stateNode : typeof stepNode === "string" ? stepNode : undefined;
      if (!nodeId || !next.has(nodeId)) return [];
      const candidate = ownField(state, "approvalId"); const approvalId = typeof candidate === "string" && candidate.trim() !== "" ? candidate.trim() : nodeId;
      return [{ nodeId, approvalId }];
    });
  });
}

function pendingStates(value: unknown): readonly Record<string, unknown>[] {
  if (Array.isArray(value)) return value.flatMap(pendingStates);
  if (!isRecord(value)) return [];
  const pending = ownField(value, "pending"); return Array.isArray(pending) ? pending.flatMap(pendingStates) : [value];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { workflowRunBreakpointPause, type AgentWorkflowRunOutput } from "@omega/core";
import { maskWorkflowOutput as maskEchoedValue } from "./workflow-output.js";
import { ownField, regExpReplace, regExpTest } from "./own-fields.js"; // Own JSON fields and captured quoting decisions, including in library embedders.

/** Fixed, value-free warning; wording is provisional until the site review lands. */
export const WORKFLOW_APPROVAL_HIDDEN_CONTROL_WARNING = "this request contains hidden control characters";
export const WORKFLOW_APPROVAL_EXACT_IDS_INSTRUCTION = "Use 'omega workflow approvals --json' to obtain the exact ids; for a non-default store, supply its original --run-store path.";

/** Inspect original values before secret masking can obscure the reason for the warning. */
export function workflowApprovalHasHiddenCharacters(values: readonly (string | undefined)[]): boolean {
  return values.some((value) => value !== undefined && workflowApprovalTerminalText(value) !== value);
}

/** Mask first, sanitize for display only, then mask any spelling joined by stripping controls. */
export function workflowApprovalDisplayText(value: string): string {
  return maskEchoedValue(workflowApprovalTerminalText(workflowApprovalJsonField(value)));
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { workflowApprovalTerminalText } from "./chat/terminal-text-sanitizer.js";

/**
 * Inspect UTF-16 BEFORE a byte-backed masker can coalesce a lone surrogate with U+FFFD.
 * JSON.stringify's canonical spelling protects the original value first; its well-formed
 * text also permits the existing shape pass without a lossy UTF-8 conversion. Human
 * callers immediately apply workflowApprovalTerminalText; JSON callers keep exact units.
 */
export function workflowApprovalJsonField(value: string): string {
  if (!regExpTest(/[\uD800-\uDFFF]/u, value)) return maskEchoedValue(value);
  const canonical = maskWorkflowOutput(JSON.stringify(value), "json");
  const masked = maskEchoedValue(canonical);
  try {
    const result: unknown = JSON.parse(masked);
    return typeof result === "string" ? result : "[redacted]";
  } catch { return "[redacted]"; } // a shape pass cannot make malformed JSON recoverable
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskWorkflowOutput } from "./workflow-output.js";
