import {
  builtInToolCallName, builtInToolIdentity, classifyHardenedCommandRisk, classifyOmegaCommandRisk, hasPipedCodeReadingInterpreter, isCodeReadingStdinProgram,
  SANDBOX_DEFAULT_HOME_SECRET_PATHS, screenToolResultSecrets,
  planTerminalExecCommand,
  resolveShellForTarget,
  shellExecutableForSandbox,
  shellResolutionTarget,
  zshCommandLineDivergence,
  shellCommandWritesFiles,
  stripQuotedDataHeredocBodies,
  terminalExecArgumentsNeedShell,
  terminalExecSpawnArgv,
  type LocalSandbox,
  type OmegaCommandRiskLevel,
  type RuntimeMiddleware,
  type SandboxCommandInspection,
  type SandboxCommandUnresolved,
  type SandboxRunCommand,
  type ToolApprovalDecision,
  type ToolApprovalRequest,
  type ToolCall,
  type ToolDefinition
} from "@omega/core";
import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { classifyCognition } from "../chat-cognition-header.js";
import { OBSERVATIONAL_CACHE_WRITE_TOOLS } from "./interactive-verification.js";
import {
  deriveGateAgreement,
  renderHeldActionExplanation
} from "../chat-gate-agreement.js";
import { APPROVAL_HIDDEN_TEXT_WARNING, formatApprovalMaskedNotice, hasHiddenApprovalText, redactApprovalTextWithCount, sanitizeExternalTerminalText } from "./terminal-text-sanitizer.js";
import { confirmAddressed, hasControlPromptTransport, withControlPrompt } from "./terminal-io.js";
import { pauseChatActivity } from "./activity-indicator.js";
import { computeLineDiff, editDiffFullyShown, renderEditDiffCard } from "./edit-diff.js";
// The network half of a REDUCED directory is the rule `omega web` and `omega code-worker` share: a tool that
// declares `openWorld` or a network permission is sent to this gate, which asks ({@link reducedDirectoryNetworkCall}).
import { firstApprovalRequirement, reducedNetworkApprovalRequirement, toolReachesNetwork } from "./unattended-trust-gate.js";
import { assessWebFetchEgress, isWebFetchToolName, webFetchEgressApprovalRequirement } from "./web-fetch-egress-gate.js";
import { matchApprovalRule, type ApprovalRule } from "./approval-rules.js";
import { APPROVAL_PREVIEW_MAX_LINES, editApprovalPreview, writeApprovalPreviewWithCount } from "./approval-edit-preview.js";
import { isTaskTreeOrchestrationRequest, taskTreeOrchestrationSummary } from "./approval-orchestration.js";
import { buildOrchestrationScriptCard, escapeOrchestrationAgentId, orchestrationScriptApprovalFactor, renderOrchestrationScriptCard } from "./orchestration-script-card.js";
import { loadOrchestrationScriptParser, orchestrationNetworkScanError, scanOrchestrationScript } from "./orchestration-script-scan.js";
import {
  orchestrationApprovalOwner, orchestrationRunStartedInProcess, orchestrationWorkspaceRoot,
  recordOrchestrationScriptApproval, type OrchestrationApprovalContext
} from "./orchestration-script-approval.js";
import { ORCHESTRATION_RUN_NOT_FOUND, ORCHESTRATION_RUN_NOT_FOUND_NEXT_STEP, orchestrationJournalPath } from "./orchestration-script-journal.js";
import { CHAT_SUBAGENTS, type ChatSubAgentDescriptor } from "./subagents.js";
import { describeApprovalFactor } from "./approval-risk-gloss.js";
import { writeTargetInsideWorkspace } from "./approval-write-scope.js"; import { approvalToolSource, approvalToolSourceLabel, toolHintsCount, vouchedReadOnly } from "./approval-tool-source.js"; import { ownField, regExpTest } from "../own-fields.js";
import { approvalDeclineMetadata, approvalDeclineReason, ORCHESTRATION_SCRIPT_DENIED_NEXT_STEP, sandboxPolicyRefusalReason } from "./approval-decline-copy.js";
import { declineElicitation, cancelElicitation, type ElicitationRequest, type ElicitationResult } from "./elicitation.js";
import { browserAutonomyAutoApproveReason } from "./browser-approval-posture.js";
import { chatShellUnconfined } from "./shell-confinement-posture.js";
import { commandApprovalPrefix, commandMatchesApprovedPrefix, DEFAULT_CHAT_BROWSER_AUTONOMY, PLAN_MODE_REFUSAL_PREFIX, type ChatBrowserAutonomy, type ChatPermissionMode } from "./operator-state.js";
import type { ChatCommandIo, ChatConfirmDeclineCause, ChatConfirmRequest } from "./types.js";
import { currentLaneApprovalScope, laneAwareConfirm, laneLocalApprovalGrant } from "./lane-approval-origin.js";
import { safeTuiText } from "./tui/error-safety.js";
import { checkManagedModePolicy, evaluateManagedToolPolicy, loadManagedSettings } from "./managed-settings.js";
import { getTelemetryClient } from "../telemetry/index.js";
import {
  commandLineFromArgs,
  deriveCognitionSignal,
  quotedCommandLineFromArgs,
  stringField,
  writeOut
} from "./utils.js";

/**
 * X5 file_write diff-review (02-ux-spec §5.1). Interactive: render a diff card (current vs proposed)
 * and ask apply/reject — a decline returns a blocked result (no write), fail-closed. Non-interactive:
 * require an explicit confirmation handler and fail closed when no handler is available.
 */
async function approveFileWrite(
  request: ToolApprovalRequest,
  io: ChatCommandIo,
  isTty: boolean,
  sandbox: LocalSandbox,
  json: boolean
): Promise<ToolApprovalDecision> {
  const pathArg = stringField(request.arguments, "path") ?? "";
  // Diff-review is the interactive (TTY) affordance. Headless writes are not allowed to silently land:
  // an injected confirmation handler is the explicit non-interactive approval seam; otherwise deny.
  if (!isTty || (json && io.confirm === undefined)) {
    if (io.confirm === undefined) {
      return {
        approved: false,
        reason: `File write to ${pathArg || "(unknown path)"} requires review; ${isTty ? "JSON" : "non-interactive"} sessions need an explicit confirmation handler.`,
        reviewerId: CHAT_CONFIRM_REVIEWER
      };
    }
    // Once or deny only (`grants: []`), for the same reason as an edit: `write <path>` is a label, and
    // a saved "always" rule keyed on it could only ever match a terminal command line.
    const outcome = await confirmOutcome(io, {
      command: `write ${pathArg}`,
      ...(hasHiddenApprovalText([request.toolName, request.arguments]) ? { hasHiddenControlCharacters: true } : {}),
      risk: "high",
      factor: "file_edit",
      tool: String(request.toolName),
      grants: [],
      ...editWorkspaceScope(sandbox, pathArg)
    });
    return outcome.approved
      ? { approved: true, reason: `Edit applied to ${pathArg} (operator-approved).`, reviewerId: CHAT_CONFIRM_REVIEWER }
      : fileWriteDeclined(pathArg, outcome.cause);
  }
  if (io.confirm === undefined && !hasInteractiveApprovalInput(io, isTty)) {
    return fileWriteDeclined(pathArg, "no_interactive_channel");
  }
  let current = "";
  let isNew = false;
  try {
    current = await sandbox.readFile(pathArg);
  } catch {
    isNew = true; // a new file (or unreadable) → treat as all-added
  }
  // The card shows the file as it will be: an append keeps what is there and adds the chunk at the end.
  const proposed = fileWriteResult(request.arguments, isNew ? null : current);
  const diff = computeLineDiff(current, proposed);
  const renderDiff = (origin?: string) => {
    if (!json) {
      const color = io.color ?? process.env.NO_COLOR === undefined;
      writeOut(io, renderEditDiffCard(pathArg, diff, isNew, color,
        hasHiddenApprovalText([request.toolName, request.arguments, current]), origin));
    }
  };
  const resumeActivity = pauseChatActivity(io);
  try {
    // The diff card already prompts "apply this edit? [y/N]"; read the decision DIRECTLY (an injected
    // io.confirm, else one stdin line) WITHOUT the generic terminal_exec gate card (which would
    // double-render and mislabel an edit as a "shell command"). Fail-closed on anything but yes.
    let approved: boolean;
    let cause: ChatConfirmDeclineCause | undefined;
    if (io.confirm !== undefined) {
      // The addressed surface presents the diff carried by the request. Printing a separate card here
      // could put an unrelated line prompt on screen before this request has the surface's slot.
      // Once, "allow edits this session" (X07: the card's switch to auto-edit) or deny, like `approveFileEdit`:
      // the two edit-style cards look the same and must offer the same choices.
      const preview = writeApprovalPreviewWithCount(pathArg, isNew ? undefined : current, proposed, Number.POSITIVE_INFINITY);
      ({ approved, cause } = await confirmOutcome(io, {
        command: `write ${pathArg}`,
        ...(hasHiddenApprovalText([request.toolName, request.arguments, current]) ? { hasHiddenControlCharacters: true } : {}),
        ...(preview.maskedSpanCount > 0 ? { maskedSpanCount: preview.maskedSpanCount } : {}),
        risk: "high",
        factor: "file_edit",
        kind: "file_edit",
        tool: String(request.toolName),
        detail: preview.text,
        grants: ["session"],
        // The TUI opens an edit card on "once" only when this is true (approval-default-tier.ts).
        ...editWorkspaceScope(sandbox, pathArg)
      }));
    } else {
      approved = await confirmOnLine(io, { command: `write ${pathArg}`, risk: "high", factor: "file_edit" },
        (_request, origin) => renderDiff(origin),
        (answer) => {
          const token = answer?.trim().toLowerCase();
          if (token === "n" || token === "no") return false;
          if (token === "y" || token === "yes") return editDiffFullyShown(diff);
          return undefined;
        });
    }
    return approved
      ? { approved: true, reason: `Edit applied to ${pathArg} (operator-approved).`, reviewerId: CHAT_CONFIRM_REVIEWER }
      : fileWriteDeclined(pathArg, cause);
  } finally {
    resumeActivity();
  }
}

/** The file's content after a `file_write`: the content, or for `mode: "append"` the current text plus it. */
function fileWriteResult(args: ToolApprovalRequest["arguments"], current: string | null): string {
  const content = stringField(args, "content") ?? "";
  return stringField(args, "mode") === "append" ? (current ?? "") + content : content;
}

/** A declined write, with WHY when the surface said (the operator's deny, or no answer at all). */
function fileWriteDeclined(pathArg: string, cause: ChatConfirmDeclineCause | undefined): ToolApprovalDecision {
  return {
    approved: false,
    reason: approvalDeclineReason(`the write to ${pathArg || "(unknown path)"}`, cause, FILE_WRITE_DECLINED_REASON(pathArg)),
    reviewerId: CHAT_CONFIRM_REVIEWER,
    ...approvalDeclineMetadata(cause)
  };
}

/**
 * Where an edit card's path lands, for the surface's tiered default: `workspaceContained` true/false
 * when the sandbox root is known, nothing at all when it is not (unknown is never reported as inside).
 */
function editWorkspaceScope(sandbox: LocalSandbox, pathArg: string): { readonly workspaceContained?: boolean } {
  const root = sandboxScopeFromSandbox(sandbox);
  return root === undefined ? {} : { workspaceContained: writeTargetInsideWorkspace(root, pathArg) };
}

/**
 * A declined write, in the words every other decline in this gate already uses.
 *
 * The old text was `Edit to <path> declined.` — accurate, and invisible to both readers that matter.
 * `turn-error-copy.ts` recognises a decline by its `Declined: ` opening (GATE-CT-009), so the TUI
 * rendered a declined write as a broken tool ("couldn't complete … check the connection"); and the
 * MODEL read a sentence about a tool rather than about a file, which is the frame it was in when it
 * reached for the shell instead (GATE-CT-018). One shape, both readers.
 */
const FILE_WRITE_DECLINED_REASON = (pathArg: string): string =>
  `Declined: the operator did not confirm the write to ${pathArg || "(unknown path)"}.`;

/**
 * F4 — `edit_file` is reviewed as the CHANGE it makes. It used to fall through to the generic tool gate,
 * whose card was `Edit file (edit_file) path="…" oldString="…" newString="…"` with each string clipped
 * at 80 characters. Now the edit is applied in memory against the file as it stands and the card shows
 * the unified diff (`approval-edit-preview.ts`). Fail-closed exactly as before: no answer is a deny.
 *
 * No "always" (`grants` never holds it): the card's `command` is `edit <path>`, a label, and a saved rule
 * keyed on it would approve every future edit of that file — far more than the one diff read. A card
 * surface (an interactive `io.confirm`) also offers "session": `/mode auto-edit` for the session (X07).
 */
async function approveFileEdit(
  request: ToolApprovalRequest,
  io: ChatCommandIo,
  isTty: boolean,
  sandbox: LocalSandbox
): Promise<ToolApprovalDecision> {
  const pathArg = stringField(request.arguments, "path") ?? "";
  let current: string | undefined;
  try {
    current = pathArg.length > 0 ? await sandbox.readFile(pathArg) : undefined;
  } catch {
    current = undefined;
  }
  const { approved, cause } = await requestChatConfirmationOutcome(ioWithSandboxScope(io, sandbox), isTty, {
    command: `edit ${pathArg || "(unknown path)"}`,
    ...(hasHiddenApprovalText([request.toolName, request.arguments, current]) ? { hasHiddenControlCharacters: true } : {}),
    risk: "high",
    factor: "file_edit",
    kind: "file_edit",
    tool: String(request.toolName),
    detail: editApprovalPreview(pathArg, current, request.arguments, io.confirm !== undefined ? Number.POSITIVE_INFINITY : APPROVAL_PREVIEW_MAX_LINES),
    grants: isTty && io.confirm !== undefined ? ["session"] : [],
    ...editWorkspaceScope(sandbox, pathArg)
  });
  return approved
    ? { approved: true, reason: `Edit to ${pathArg || "(unknown path)"} approved by the operator.`, reviewerId: CHAT_CONFIRM_REVIEWER }
    : {
      approved: false,
      reason: approvalDeclineReason(
        `the edit to ${pathArg || "(unknown path)"}`,
        cause,
        `Declined: the operator did not confirm the edit to ${pathArg || "(unknown path)"}.`
      ),
      reviewerId: CHAT_CONFIRM_REVIEWER,
      ...approvalDeclineMetadata(cause)
    };
}

/** The tool name and provenance source of `run_orchestration_script` (orchestration-script-tool.ts). */
const ORCHESTRATION_SCRIPT_TOOL = "run_orchestration_script";
const ORCHESTRATION_SCRIPT_SOURCE = "@omega/cli/chat/orchestration-script-tool";

function isOrchestrationScriptRequest(request: ToolApprovalRequest): boolean {
  if (request.toolName !== ORCHESTRATION_SCRIPT_TOOL) return false;
  const annotations = ownField(request, "annotations");
  const provenance = annotations !== undefined ? ownField(annotations, "provenance") : undefined;
  return provenance !== undefined && ownField(provenance, "source") === ORCHESTRATION_SCRIPT_SOURCE;
}

/** Refusal code of a script whose static reading names a roster agent that is not read-only. */
const AGENT_NOT_READ_ONLY = "agent_not_read_only";

/**
 * Why a call with `runId` is not a relaunch, or undefined when it has a journal under the exact workspace root
 * (`.omega/orchestration-scripts/<runId>/journal.json`) or an in-memory journal started in this workspace and chat.
 */
function orchestrationRunNotFound(runId: string, workspaceRoot: string | undefined, sessionId: string | undefined): string | undefined {
  if (workspaceRoot !== undefined && (
    (sessionId !== undefined && orchestrationRunStartedInProcess(runId, workspaceRoot, sessionId))
    || existsSync(orchestrationJournalPath(workspaceRoot, runId))
  )) return undefined;
  return `No orchestration script run ${runId} has a journal in this workspace, so there is nothing to relaunch. ${ORCHESTRATION_RUN_NOT_FOUND_NEXT_STEP}`;
}

/**
 * the orchestration-script card. The card text (orchestration-script-card.ts) holds the whole script, each
 * line numbered and every hidden or reordering character escaped, so the operator reads the bytes that run. A script
 * the card cannot show whole (over the 32 KiB display cap, a lone surrogate, args over the cap, bad lane options or
 * operator limits) is denied without a card, with the reason code. A `runId` that matches no run of this workspace
 * is denied without a card with `run_not_found`, so no card labels a new run a relaunch. Parsed literal and default
 * agent IDs must be read-only if they match the roster, or the gate refuses with `agent_not_read_only`. Computed
 * choices are checked by the interpreter at dispatch. `grants: []`: one approval per script, no session or saved
 * rule. An approval binds the script, args, run target, effective caps, lane options and roster shown on the card.
 */
async function approveOrchestrationScript(
  request: ToolApprovalRequest,
  io: ChatCommandIo,
  isTty: boolean,
  sandbox: LocalSandbox,
  getRoster: () => readonly ChatSubAgentDescriptor[],
  context: OrchestrationApprovalContext | undefined
): Promise<ToolApprovalDecision> {
  await loadOrchestrationScriptParser();
  let card: ReturnType<typeof buildOrchestrationScriptCard>;
  let roster: readonly ChatSubAgentDescriptor[] = [];
  try {
    roster = getRoster();
    if (!Array.isArray(roster)) throw new TypeError("Invalid orchestration roster");
    card = buildOrchestrationScriptCard(request.arguments, { env: io.env ?? process.env, roster });
  } catch {
    card = { ok: false, reason: "agent_roster_unavailable", error: "The dispatchable agent roster could not be read for approval." };
  }
  if (!card.ok) {
    return {
      approved: false,
      reason: `${card.reason}: ${card.error}`,
      reviewerId: CHAT_CONFIRM_REVIEWER,
      metadata: { refusal: card.reason }
    };
  }
  const script = ownField(request.arguments, "script");
  const networkError = typeof script === "string" ? orchestrationNetworkScanError(scanOrchestrationScript(script)) : undefined;
  if (networkError !== undefined) {
    return {
      approved: false, reason: `network_disabled: ${networkError}`,
      reviewerId: CHAT_CONFIRM_REVIEWER, metadata: { refusal: "network_disabled" }
    };
  }
  const notRun = typeof script === "string" ? orchestrationNetworkNotRunText(script) : undefined;
  if (typeof script === "string" && notRun !== undefined) return refuseNetworkScriptBeforeLaunch(request, io, isTty, sandbox, script, notRun);
  const writeAgents = card.staticAgentIds.filter((id) => roster.some((agent) => agent.id === id && agent.scope !== "read-only"));
  if (writeAgents.length > 0) {
    const named = writeAgents.map(escapeOrchestrationAgentId).join(", ");
    return {
      approved: false,
      reason: `${AGENT_NOT_READ_ONLY}: The script names ${writeAgents.length === 1 ? `agent ${named}, which is` : `agents ${named}, which are`} not read-only. ` +
        "The run starts lanes only for read-only roster agents, so it cannot be approved; name a read-only agent instead.",
      reviewerId: CHAT_CONFIRM_REVIEWER,
      metadata: { refusal: AGENT_NOT_READ_ONLY }
    };
  }
  const owner = orchestrationApprovalOwner(context);
  const workspaceRoot = orchestrationWorkspaceRoot(sandbox, ownField(io, "workspace"));
  const unknownRun = card.runId !== undefined ? orchestrationRunNotFound(card.runId, workspaceRoot, owner?.sessionId) : undefined;
  if (unknownRun !== undefined) {
    return {
      approved: false, reason: `${ORCHESTRATION_RUN_NOT_FOUND}: ${unknownRun}`,
      reviewerId: CHAT_CONFIRM_REVIEWER, metadata: { refusal: ORCHESTRATION_RUN_NOT_FOUND }
    };
  }
  if (owner === undefined) {
    return {
      approved: false,
      reason: "The orchestration script approval requires a chat session and principal.",
      reviewerId: CHAT_CONFIRM_REVIEWER
    };
  }
  const confirmationIo = ioWithSandboxScope(io, sandbox);
  const confirmation = {
    command: ORCHESTRATION_SCRIPT_TOOL,
    risk: "high",
    factor: orchestrationScriptApprovalFactor(script),
    kind: "orchestration-script",
    grants: []
  } as const;
  const detail = await renderOrchestrationScriptCard(card, workspaceRoot);
  // Apply the TUI's sanitizer and redactor to the exact rendered body before either surface receives it.
  if (safeTuiText(detail) !== detail) {
    const refusal = "script_display_redaction";
    const refusalReason = "This script contains text that looks like a secret or a private path; it cannot be approved here.";
    await requestChatConfirmationOutcome(confirmationIo, isTty, { ...confirmation, refusalReason });
    return {
      approved: false,
      reason: `${refusal}: ${refusalReason}`,
      reviewerId: CHAT_CONFIRM_REVIEWER,
      metadata: { refusal }
    };
  }
  const label = `the orchestration script (sha256 ${card.scriptSha256.slice(0, 12)})`;
  // With a served Core recording this session and an interactive card, the script also waits on the server's approvals
  // surface; the first decision (terminal or Console) settles it. Piped or non-TTY input registers nothing.
  const remoteApprovals = orchestrationScriptGateRemote.getStore()?.remoteApprovals;
  const runsEnv = io.env ?? process.env;
  const remote = remoteApprovals !== undefined && typeof script === "string" && currentLaneApprovalScope() === undefined
    && (runsEnv.OMEGA_RUNS_SERVER ?? "").trim() !== "" && (runsEnv.OMEGA_RUNS_TOKEN_FILE ?? "").trim() !== ""
    && (io.confirm !== undefined || hasInteractiveApprovalInput(io, isTty))
    ? await remoteApprovals.register({ sessionId: owner.sessionId, script: detail }) // the whole card: args, limits and run target too
    : undefined;
  let approved: boolean;
  let cause: ChatConfirmDeclineCause | undefined;
  let consoleApprover: string | undefined;
  let consoleDenial: string | undefined;
  if (remote === undefined || typeof script !== "string") {
    ({ approved, cause } = await requestChatConfirmationOutcome(confirmationIo, isTty, {
      ...confirmation,
      detail
    }));
  } else {
    const raced = await raceOrchestrationScriptApproval({
      approval: remote,
      currentScript: () => detail,
      terminal: (signal) => {
        const control = confirmationIo.getControlPromptSignal?.();
        return requestChatConfirmationOutcome(confirmationIo, isTty, {
          ...confirmation, detail, signal: control === undefined ? signal : AbortSignal.any([signal, control])
        });
      },
      write: (line) => writeOut(io, `${line}\n`)
    });
    approved = raced.approved;
    cause = raced.cause;
    if (raced.surface === "console" && raced.display !== undefined) {
      if (raced.approved) consoleApprover = raced.display;
      else consoleDenial = `Declined: ${raced.display} (Console) denied ${label}${raced.reason !== undefined ? `: ${safeRemoteReason(raced.reason)}` : ""}.${ORCHESTRATION_SCRIPT_DENIED_NEXT_STEP}`;
    } else if (!raced.approved && raced.reason === "script changed after the approval") {
      consoleDenial = `Declined: the script changed after the approval, so it did not run.`;
    }
  }
  if (!approved) {
    return {
      approved: false,
      reason: consoleDenial ?? approvalDeclineReason(label, cause, `Declined: the operator did not approve ${label}.`),
      reviewerId: CHAT_CONFIRM_REVIEWER,
      ...approvalDeclineMetadata(cause)
    };
  }
  recordOrchestrationScriptApproval(request.callId, consoleApprover === undefined ? card : { ...card, approvedBy: consoleApprover, approvedSurface: "console" }, owner, workspaceRoot);
  return {
    approved: true,
    reason: consoleApprover === undefined
      ? `Orchestration script approved by the operator: sha256 ${card.scriptSha256}.`
      : `Orchestration script approved by ${consoleApprover} (Console): sha256 ${card.scriptSha256}.`,
    reviewerId: CHAT_CONFIRM_REVIEWER
  };
}

/**
 * F3 — Omega's own task-tree orchestration (`approval-orchestration.ts`). These calls plan and
 * dispatch; every lane they start is a governed agent whose file writes and shell commands still reach
 * this gate (a lane's own handler), and this consent approves none of them. So:
 *  - when the OPERATOR asked for orchestration this turn (their words, a pinned route, the team on),
 *    or already allowed it for the session, the call runs without a prompt — only in a trusted directory;
 *    outside one (reduced, undecided, an unverified trust log, no trust getter) no remembered or inferred
 *    skip applies;
 *  - otherwise the card asks in one plain sentence ("Plan and run this as a task tree: <task>"), never
 *    the argument dump, and "session" really means "stop asking about orchestration this session".
 */
async function approveTaskTreeOrchestration(
  request: ToolApprovalRequest,
  io: ChatCommandIo,
  isTty: boolean,
  sandbox: LocalSandbox,
  consent: {
    readonly requested: boolean;
    readonly trusted: boolean;
    readonly session: { approved: boolean };
  }
): Promise<ToolApprovalDecision> {
  const summary = taskTreeOrchestrationSummary(request);
  if (consent.trusted && (consent.requested || consent.session.approved)) {
    const why = consent.requested ? "requested by the operator this turn" : "allowed by the operator for this session";
    return {
      approved: true,
      reason: `Task-tree orchestration ${why}: ${summary}. Lane file edits and shell commands stay behind the approval gate and sandbox.`,
      reviewerId: CHAT_CONFIRM_REVIEWER
    };
  }
  const risk = toolRiskToCommandRisk(request.risk ?? request.annotations?.risk) ?? "high";
  // In a directory run REDUCED the session grant is never honoured (the skip above requires trust), so
  // it is not offered: the card must not promise "stop asking this session" and then ask again.
  const { approved, cause } = await requestChatConfirmationOutcome(ioWithSandboxScope(io, sandbox), isTty, {
    command: summary,
    ...(hasHiddenApprovalText([request.toolName, request.arguments]) ? { hasHiddenControlCharacters: true } : {}),
    risk,
    factor: "orchestration",
    kind: "orchestration",
    tool: String(request.toolName),
    ...(consent.trusted
      ? {
        grants: ["session"] as const,
        onApprovalScope: laneLocalApprovalGrant((scope) => {
          if (scope === "session") {
            consent.session.approved = true;
          }
        })
      }
      : { grants: [] })
  });
  return approved
    ? { approved: true, reason: `Confirmed by operator (orchestration): ${summary}.`, reviewerId: CHAT_CONFIRM_REVIEWER }
    : {
      approved: false,
      reason: approvalDeclineReason(`this task-tree step (${summary})`, cause, `Declined: the operator did not approve this task-tree step (${summary}).`),
      reviewerId: CHAT_CONFIRM_REVIEWER,
      ...approvalDeclineMetadata(cause)
    };
}

/**
 * Omega's own tools whose `command` argument IS a real command line, rendered as `$ …` on the approval
 * card (`renderToolApprovalPreview`) AND, since B4, routed through the SAME content-based risk
 * classification `terminal_exec` gets (`makeChatApproveTool`'s dispatcher) rather than the
 * static-annotation default every other tool falls to. Only `terminal_exec` and `shell` are actually
 * registered tool names today (`personal-tools.ts`, `baseline-bash-tools.ts`); `run_command`/`bash`/
 * `exec` are kept for parity with `tool-format.ts`'s display aliasing. A name here counts only for a call
 * whose tool carries Omega's built-in identity of that name: a tool from an MCP server, a
 * forge or a team member that takes one of these names is gated like any other tool that is not Omega's.
 *
 * EXPORTED for GATE-CMP-019 round 4: `omega web` builds its own gate and used to risk-classify the
 * single literal name `terminal_exec`, so the identical command line spelled `shell` walked past it.
 * One list, two gates — a tool added here is classified on both surfaces, not on whichever one the
 * author happened to be editing.
 */
export const SHELL_LIKE_TOOL_NAMES: ReadonlySet<string> = new Set(["run_command", "terminal_exec", "shell", "bash", "exec"]);

/**
 * The three of Omega's own tools plan mode always blocks (by built-in identity, never a name alone). Kept
 * as a floor rather than replaced: a request that arrives claiming `readOnly: true` on a tool we KNOW
 * writes is refused anyway, so a mis-annotation cannot talk its way past the posture.
 */
const PLAN_MODE_BLOCKED_TOOL_NAMES: ReadonlySet<string> = new Set(["file_write", "file_delete", "terminal_exec"]);

/**
 * Whether `plan` mode refuses this request.
 *
 * GATE-CMP-019 recorded the overstatement: `describePermissionMode("plan")` promises "propose only;
 * no edits or commands run" while the gate blocked a three-NAME list. Measured on the shipped pin
 * with a confirm handler that answers yes: `shell {command:"chmod 777 rule.txt"}` was APPROVED in plan
 * mode, and so were `edit_file`, `file_move` and `browser_click` — every writer the same toolkit
 * mounts except the three named above. A name list is one spelling of the thing it stops.
 *
 * The test is the tool's own declaration: plan mode permits ONLY what declares `readOnly: true`, from a source whose
 * hints count (lead ruling 152, `approval-tool-source.ts`: an MCP or no-provenance tool's own claim never counts).
 * That is the fail-closed shape `browser-approval-posture.ts` uses for the autonomy waiver, and it needs nobody to
 * remember a list when a tool is added — an unannotated tool, or one that says it changes things, is refused. Omega's
 * own readers (`fetch_url`, `grep`, `web_search`, `browser_snapshot`…) declare `readOnly: true` and keep working.
 *
 * Reaching this function: the runtime asks the gate only about calls a tool's own policy gates, so
 * a writer with `approval: never`, a sub-threshold risk or no annotations at all used to skip it.
 * {@link planModeApprovalRequirement} closes that: assemblies pass it as the runtime's
 * `approvalRequired` posture, and in plan mode every call this function refuses is sent here.
 */
export function planModeRefuses(request: Pick<ToolApprovalRequest, "toolName" | "annotations">): boolean {
  const builtIn = builtInToolCallName(request) ?? ""; // Omega's own tool, by identity; any other tool is judged by readOnly
  if (PLAN_MODE_BLOCKED_TOOL_NAMES.has(builtIn) || SHELL_LIKE_TOOL_NAMES.has(builtIn)) {
    return true;
  }
  // `web_fetch`/`web_fetch_many` declare `readOnly: false` only for the runtime-owned response cache
  // (interactive-verification.ts). Reading a web page is research, which plan mode keeps working.
  if (OBSERVATIONAL_CACHE_WRITE_TOOLS.has(builtIn)) {
    return false;
  }
  return !vouchedReadOnly(request); // its own readOnly counts only from a source whose hints count
}

/** The reason every plan-mode refusal carries (a tool card matches it by this prefix). */
export const PLAN_MODE_REFUSAL_REASON =
  `${PLAN_MODE_REFUSAL_PREFIX} proposing changes only — not executing. Switch posture (Shift+Tab or /mode) to act.`;

/**
 * Plan mode lives in this gate, and the runtime only asks the gate about calls the TOOL'S policy
 * gates. A writer whose policy lets it run unasked — `remember` (`approval: never`), a low-risk
 * writer under the `high` threshold, a tool with no annotations — therefore ran in plan mode
 * (sweep flow f0021: "✓ Remember" in /mode plan, the fact then listed by /memory). This is the
 * runtime's `approvalRequired` posture: in plan mode every call {@link planModeRefuses} would refuse
 * is sent to the gate, which refuses it with the one plan-mode reason. Outside plan mode it says
 * nothing, so every other posture keeps the tools' own policies exactly.
 */
export function planModeApprovalRequirement(
  permissionMode: () => ChatPermissionMode
): (tool: ToolDefinition | undefined, call: ToolCall) => string | undefined {
  return (tool, call) =>
    permissionMode() === "plan" && planModeRefuses({ toolName: call.name, ...(tool !== undefined && ownField(tool, "annotations") !== undefined ? { annotations: ownField(tool, "annotations")! } : {}) })
      ? `${PLAN_MODE_REFUSAL_PREFIX} every tool that changes something goes through the posture gate.`
      : undefined;
}

/**
 * Require explicit approval when `remember` attempts to supersede existing facts via `replaces`,
 * or when a turn has consumed untrusted tool output before persisting a durable fact.
 */
export function rememberSupersessionApprovalRequirement(
  hasUntrustedTurnRead: () => boolean = () => false
): (tool: ToolDefinition | undefined, call: ToolCall) => string | undefined {
  return (_tool, call) => {
    if (call.name !== "remember") return undefined;
    const args = call.arguments;
    const replaces =
      args !== null && typeof args === "object" && !Array.isArray(args) && Object.hasOwn(args, "replaces")
        ? (args as Record<string, unknown>)["replaces"]
        : undefined;
    if (Array.isArray(replaces) && replaces.length > 0) {
      return "Superseding existing remembered facts requires explicit approval.";
    }
    if (hasUntrustedTurnRead()) {
      return "Persisting a durable fact after reading untrusted content requires explicit approval.";
    }
    return undefined;
  };
}

function makeChatApproveToolBase(
  foregroundIo: ChatCommandIo,
  foregroundIsTty: boolean,
  sandbox: LocalSandbox,
  json: boolean,
  foregroundPrefixes: () => readonly string[],
  recordForegroundEdit?: (path: string, before: string | null, after: string) => void,
  addForegroundPrefix?: (prefix: string) => void,
  permissionMode?: () => ChatPermissionMode,
  /**
   * W1-05 durable approval rules ("always"): read fresh per approval so a `/permissions revoke`
   * applies immediately. Callers must return NOTHING for a store that fails keyed chain
   * verification (fail-closed). A rule matches the EXACT saved command only (whitespace-normalized
   * equality — the overlay's "this exact command" promise) and ONLY skips the terminal_exec prompt
   * below — plan mode blocks before the terminal branch, the destructive/opaque-shape escalation
   * refuses the skip, and the sandbox denylist/anti-leak still governs at execution time.
   */
  durableApprovalRules?: () => readonly ApprovalRule[],
  /**
   * Directory-trust posture gate (makes "run reduced" BITE): `directoryTrustAutoApprovalGate`, `true` only for a
   * verified `trusted` decision. Anything else (reduced, undecided, a trust log that does not verify, or the getter
   * left out) reads as untrusted: the two REMEMBERED terminal auto-approvals — a `/approve <prefix>` session entry
   * and a saved durable rule — are skipped and the command re-prompts, so a prompt-injected agent can't
   * silently reuse an approval you granted in a different (trusted) context; a low-risk command, a read-only browser
   * action and a network tool ask too. It does not lift the risk floors or the loud `full-access` mode.
   */
  trustAllowsAutoApprovals?: () => boolean,
  /**
   * Browser-only autonomy posture. It never changes file or shell approval behavior, and (GATE-CMP-003)
   * it never lifts the risk floor or the directory-trust check either: `auto` waives the prompt ONLY for
   * a browser tool that declares `readOnly: true`, and only in a trusted directory.
   * See `browser-approval-posture.ts` for the rule and the wording the surfaces print.
   */
  browserAutonomy?: () => ChatBrowserAutonomy,
  /**
   * F3 — did the OPERATOR ask for task-tree orchestration on the current turn? Read per call (the
   * route is per turn). Absent ⇒ never, so every orchestration call asks (in plain words). See
   * `taskTreeOrchestrationRequested` for what counts as asking.
   */
  orchestrationRequested?: () => boolean,
  /** The live roster offered on orchestration-script approval cards. */
  getOrchestrationRoster: () => readonly ChatSubAgentDescriptor[] = () => CHAT_SUBAGENTS,
  /** Optional observer invoked whenever `web_fetch` / `web_fetch_many` contacts or grants an egress host (AC3). */
  onEgressHostRecorded?: (host: string, kind: "session_grant" | "one_time_grant" | "contacted" | "granted") => void
) {
  // "session" on an orchestration card: stop asking about task-tree orchestration for this handler's
  // lifetime (one chat session). Lanes' own edits and commands are unaffected.
  const foregroundOrchestration = { approved: false };
  // Per-session allowlist of public hosts the operator approved for clean `web_fetch` / `web_fetch_many` calls.
  const sessionAllowedFetchHosts = new Set<string>(), sessionApprovedNonShellCommands = new Set<string>();
  return async function approveTool(request: ToolApprovalRequest, context?: OrchestrationApprovalContext): Promise<ToolApprovalDecision> {
    const lane = currentLaneApprovalScope();
    const surfaceIo = lane?.io ?? foregroundIo;
    const signal = surfaceIo.getControlPromptSignal?.();
    const io = { ...surfaceIo, getControlPromptSignal: () => signal };
    const surfaceIsTty = lane?.isTty ?? foregroundIsTty;
    const isTty = surfaceIsTty && (!json || io.confirm !== undefined);
    const approvedCommandPrefixes = lane === undefined ? foregroundPrefixes : () => [...lane.commandPrefixes];
    const addApprovedCommandPrefix = lane === undefined ? addForegroundPrefix : (prefix: string) => { lane.commandPrefixes.add(prefix); };
    const onEditApplied = lane === undefined ? recordForegroundEdit : undefined;
    // Phase Y — named permission MODE applies BEFORE per-action prompts:
    //  - full-access → auto-approve everything (the loud opt-in posture);
    //  - plan        → read-only: block the mutation/exec tools outright (the agent proposes, never acts);
    //  - auto-edit   → handled in the file_write branch (auto-approve in-workspace edits; delete/shell still prompt); default → the per-action gate below.
    const requestedMode: ChatPermissionMode = permissionMode?.() ?? "default";
    const builtIn = builtInToolCallName(request) ?? ""; // lead ruling 128: every branch below keys on Omega's own tool by IDENTITY, never a name alone
    const loadedManaged = loadManagedSettings(io.env ?? process.env);
    if (loadedManaged.failClosed === true) {
      return {
        approved: false,
        reason: `Tool "${request.toolName}" denied: managed settings failed closed (${loadedManaged.errors.join("; ") || "unreadable or malformed admin file"}).`
      };
    }
    const managedSettings = loadedManaged.settings;
    const toolTargetLine = commandLineFromArgs(request.arguments) ?? stringField(request.arguments, "path") ?? undefined;
    const managedToolDecision = evaluateManagedToolPolicy(managedSettings.tools, request.toolName, toolTargetLine);
    if (managedToolDecision.decision === "deny") {
      return { approved: false, reason: `Blocked by managed settings: ${managedToolDecision.reason}` };
    }
    const modeCheck = checkManagedModePolicy(managedSettings, requestedMode);
    const mode: ChatPermissionMode = modeCheck.allowed
      ? requestedMode
      : (checkManagedModePolicy(managedSettings, "default").allowed ? "default" : "plan");
    const activeProfile = io.getPermissionProfile?.();
    const profileToolDecision = activeProfile?.tools !== undefined
      ? evaluateManagedToolPolicy(activeProfile.tools, request.toolName, toolTargetLine)
      : undefined;
    const profileToolEffect = profileToolDecision?.decision === "deny" || profileToolDecision?.decision === "ask"
      ? profileToolDecision.decision
      : undefined;
    if (profileToolEffect === "deny") {
      return { approved: false, reason: `Blocked by permission profile "${activeProfile!.name}"` };
    }
    const forcedAskByPolicy = managedToolDecision.decision === "ask" || profileToolEffect === "ask";
    if (mode === "plan" && planModeRefuses(request)) {
      return {
        approved: false,
        reason: PLAN_MODE_REFUSAL_REASON,
        reviewerId: CHAT_CONFIRM_REVIEWER,
        metadata: { posture: "plan" }
      };
    }
    if (mode === "full-access") {
      // `rm` under kernel confinement is ASKED EVERY TIME — here too (it was refused in every mode; "ask" must not run it unasked).
      if (builtIn === "" && await runsConfinedDelete(sandbox, request)) return approveNonShellTool(request, io, isTty, sandbox); // lead ruling 152: not Omega's own, the same line asks
      if (SHELL_LIKE_TOOL_NAMES.has(builtIn) && await runsConfinedDelete(sandbox, request)) {
        return approveTerminalCommand(request, io, isTty, approvedCommandPrefixes, sandbox, undefined, undefined, trustAllowsAutoApprovals, {
          honorRememberedApprovals: false,
          ...SHELL_LINE_ESCALATIONS
        });
      }
      if (isOrchestrationScriptRequest(request)) { const refused = await fullAccessScriptRefusal(request, io, isTty, sandbox); if (refused !== undefined) return refused; }
      if (isWebFetchToolName(builtIn) && toolHintsCount(request)) {
        const fullAccessEgress = assessWebFetchEgress(builtIn, ownField(request, "arguments"), { env: io.env ?? process.env });
        for (const host of fullAccessEgress.hosts) {
          onEgressHostRecorded?.(host, "contacted");
        }
      }
      if (!forcedAskByPolicy) {
        return { approved: true, reason: "full-access mode: action auto-approved.", reviewerId: CHAT_CONFIRM_REVIEWER };
      }
    }

    // GATE-CMP-003 — browser autonomy is a SCOPED waiver of the per-call prompt, NOT a posture that
    // outranks the floors. It used to return `{approved:true}` for every `browser*` tool here, ahead of
    // the non-shell risk floor, ahead of the directory-trust check, and ahead of the confirm — so all
    // six provider tools annotated `readOnly:false` (click/type/fill_form/press_key/select/navigate)
    // auto-ran at the shipped default, in a directory the operator had explicitly run REDUCED, while the
    // `/browser` screen said "approval-gated on risk and permissioned per call" one line below
    // "run unattended". `browser-approval-posture.ts` holds the rule (only an explicitly `readOnly:true`
    // tool is waivable; nothing is waived in a reduced directory) and the wording every surface prints,
    // so the screen and the runtime state one rule. A non-waived request falls through to
    // `approveNonShellTool`, which rates a browser tool `high` (openWorld + destructive) and prompts —
    // and fail-closes when there is no one to ask.
    if (!forcedAskByPolicy && mode !== "plan" && toolNameLooksBrowser(builtIn)) {
      const autoApproveReason = browserAutonomyAutoApproveReason({
        autonomy: browserAutonomy?.() ?? DEFAULT_CHAT_BROWSER_AUTONOMY,
        annotations: request.annotations,
        trustAllowsAutoApprovals: trustAllowsAutoApprovals?.() === true
      });
      if (autoApproveReason !== undefined) {
        return { approved: true, reason: autoApproveReason, reviewerId: CHAT_CONFIRM_REVIEWER };
      }
    }
    if (mode === "plan" && planModeRefuses(request)) {
      return {
        approved: false,
        reason: PLAN_MODE_REFUSAL_REASON,
        reviewerId: CHAT_CONFIRM_REVIEWER,
        // GATE-CT-018: a MODE refused this, not a person refusing this file. `withDeclinedWriteEnforcement`
        // reads the marker and does not record a decline, so leaving plan mode does not leave the path dead.
        metadata: { posture: "plan" }
      };
    }
    // file_delete is irreversible: ALWAYS confirm before deleting, and FAIL CLOSED when there is no
    // way to ask (non-interactive, no confirm handler) — unlike a write, a silent delete is unsafe.
    if (builtIn === "file_delete") {
      const pathArg = stringField(request.arguments, "path") ?? "";
      let approved: boolean;
      let cause: ChatConfirmDeclineCause | undefined;
      const resumeActivity = pauseChatActivity(io);
      const confirmRequest: ChatConfirmRequest = { command: `delete ${pathArg}`, risk: "high", factor: "file_delete", grants: [] };
      try {
        if (io.confirm !== undefined) {
          ({ approved, cause } = await confirmOutcome(io, confirmRequest));
        } else if (hasInteractiveApprovalInput(io, isTty)) {
          approved = await confirmOnLine(io, confirmRequest,
            (lineRequest, origin) => writeOut(io, renderConfirmGate({ ...lineRequest, origin }, confirmGateOptions(io, sandbox))),
            decideConfirmChoice);
        } else {
          approved = false; // headless + no handler → fail closed (do not silently delete)
          if (isTty) cause = "no_interactive_channel";
        }
      } finally {
        resumeActivity();
      }
      return approved
        ? { approved: true, reason: `Delete approved: ${pathArg}.`, reviewerId: CHAT_CONFIRM_REVIEWER }
        : {
          approved: false,
          reason: approvalDeclineReason(`the delete of ${pathArg || "(unknown path)"}`, cause, `Delete declined: ${pathArg}.`),
          reviewerId: CHAT_CONFIRM_REVIEWER,
          ...approvalDeclineMetadata(cause)
        };
    }
    // X5: a file_write is diff-reviewed (apply/reject) in an interactive session; non-interactively it
    // requires an explicit confirmation handler and otherwise fails closed.
    // Only OMEGA's own file tools take the two edit branches below. An imported, forged or team-written tool
    // can carry the same name (an MCP server called `edit` with a `file` tool becomes `edit_file`), and it must
    // not borrow the diff card (whose preview would misdescribe it) or the `/mode auto-edit` skip (it writes
    // outside Omega's sandbox). Built-in edit tools carry Omega's built-in identity; anything else falls through
    // to the generic tool gate, which rates a *_write / edit_* name destructive and always asks.
    const ownFileTool = builtIn === "file_write" || builtIn === "edit_file";
    if (ownFileTool && builtIn === "file_write") {
      const pathArg = stringField(request.arguments, "path") ?? "";
      // Capture the {before, after} delta for /undo+/redo BEFORE the runtime writes: the file's current
      // content is `before` (null ⇒ the edit creates it); the proposed content is `after`.
      let before: string | null = null;
      if (onEditApplied !== undefined && pathArg.length > 0) {
        try {
          before = await sandbox.readFile(pathArg);
        } catch {
          before = null;
        }
      }
      // auto-edit mode auto-approves the write (the sandbox anti-leak still governs WHERE it can write); the
      // /undo delta is still captured via onEditApplied. Otherwise the normal diff-review/confirm path runs.
      const decision = mode === "auto-edit" && !forcedAskByPolicy
        ? { approved: true, reason: "auto-edit mode: in-workspace file edit auto-approved.", reviewerId: CHAT_CONFIRM_REVIEWER }
        : await approveFileWrite(request, io, surfaceIsTty, sandbox, json);
      if (decision.approved && onEditApplied !== undefined && pathArg.length > 0) {
        onEditApplied(pathArg, before, fileWriteResult(request.arguments, before));
      }
      return decision;
    }
    // F4 — `edit_file` is a file edit like `file_write`: auto-edit mode runs it (the posture promises
    // "file edits auto-approved; delete & shell still ask"), otherwise the card shows the diff.
    if (ownFileTool && builtIn === "edit_file") {
      return mode === "auto-edit" && !forcedAskByPolicy
        ? { approved: true, reason: "auto-edit mode: in-workspace file edit auto-approved.", reviewerId: CHAT_CONFIRM_REVIEWER }
        : approveFileEdit(request, io, isTty, sandbox);
    }
    // `run_orchestration_script` asks with a card that shows every byte of the script (escaped), pins its
    // sha256 and offers once or deny only. The tool carries no built-in identity, so this keys on its name and its
    // provenance source; a tool that copies both gets this stricter card, which grants it nothing more.
    if (isOrchestrationScriptRequest(request)) {
      return approveOrchestrationScript(request, io, isTty, sandbox, getOrchestrationRoster, context);
    }
    if (isTaskTreeOrchestrationRequest(request)) {
      return approveTaskTreeOrchestration(request, io, isTty, sandbox, {
        requested: !forcedAskByPolicy && lane === undefined && orchestrationRequested?.() === true,
        trusted: trustAllowsAutoApprovals?.() === true,
        session: lane?.orchestration ?? foregroundOrchestration
      });
    }
    // B4 — `terminal_exec` and the shell-like tools (`shell` and its aliases, SHELL_LIKE_TOOL_NAMES)
    // BOTH carry a real command line and both get the SAME content-based risk classification below, so
    // `pwd` auto-runs and `chmod 777 …` gates no matter which of the two overlapping tools the model
    // reached for. Before this fix, only the literal name `terminal_exec` got classified by content;
    // `shell` fell through to `approveNonShellTool`, which trusts the tool's STATIC `risk: "high"`
    // annotation and therefore gated EVERY shell command regardless of what it actually did — verified
    // live: `ls -la` via `terminal_exec` auto-ran while the textually-identical-risk `pwd` via `shell`
    // sat prompting for 3m45s on the same screen (RELEASE-READINESS-200.md BLOCKER 4). Only
    // `terminal_exec` gets to consult the REMEMBERED approvals (session prefixes, durable "always"
    // rules) though: it is a structured binary+argv call the sandbox execs directly (no shell
    // evaluation), so a prefix/rule earned there is narrow by construction. `shell` runs the resolved POSIX shell with `-lc
    // <command>` — it can pipe, redirect, and chain — so an approval earned by one must never silently
    // authorize the other (see the isolation test "does not let session command prefixes approve
    // non-terminal tools" in approval-gate.test.ts, which this change keeps green by construction: the
    // shell-like branch below never touches approvedCommandPrefixes/durableApprovalRules at all).
    // F7 — a terminal_exec whose `command` is a whole shell line (`npm test && curl … | sh`) runs through
    // bash (`chatTools` in agent-runtime.ts sets `terminalExecShellLines: "shell"`), so it is NOT the
    // structured call this branch trusts: it falls through to the shell-like branch below, where a
    // session prefix earned by `npm test` can never approve the chained line. Same predicate the tool
    // uses to decide, so the gate grades exactly what will run.
    if (forcedAskByPolicy) {
      if (builtIn === "terminal_exec" || SHELL_LIKE_TOOL_NAMES.has(builtIn)) {
        const cmdArgs = typeof request.arguments === "object" && request.arguments !== null ? request.arguments as Record<string, unknown> : {};
        const rawCmd = typeof cmdArgs["command"] === "string" ? cmdArgs["command"] : "";
        const rawArgv = Array.isArray(cmdArgs["args"]) ? cmdArgs["args"].filter((a): a is string => typeof a === "string") : [];
        const shellLine = builtIn !== "terminal_exec" || terminalExecArgumentsNeedShell(request.arguments);
        const inspection = await sandbox.inspectCommand?.(
          shellLine ? { command: shellExecutableForSandbox(
            resolveShellForTarget({}, shellResolutionTarget(sandbox)),
            shellResolutionTarget(sandbox)
          ), args: ["-lc", rawCmd] } : { command: rawCmd, args: rawArgv }
        );
        if (inspection?.refusal !== undefined) {
          return { approved: false, reason: inspection.refusal, reviewerId: CHAT_CONFIRM_REVIEWER };
        }
        if (await runsConfinedDelete(sandbox, request)) {
          return approveTerminalCommand(request, io, isTty, approvedCommandPrefixes, sandbox, undefined, undefined, trustAllowsAutoApprovals, {
            honorRememberedApprovals: false,
            ...SHELL_LINE_ESCALATIONS
          });
        }
      }
      const policyLabel = managedToolDecision.decision === "ask"
        ? `Managed settings require approval: ${managedToolDecision.reason}`
        : `Permission profile "${activeProfile!.name}" requires approval for ${request.toolName}`;
      const confirmOutcome = await requestChatConfirmationOutcome(io, isTty, {
        command: toolTargetLine ? `${request.toolName}: ${toolTargetLine}` : request.toolName,
        risk: "high",
        factor: policyLabel,
        tool: request.toolName,
        grants: []
      });
      return confirmOutcome.approved
        ? { approved: true, reason: `Approved after policy confirmation (${policyLabel}).` }
        : { approved: false, reason: `Declined policy confirmation (${policyLabel}).` };
    }
    if (builtIn === "terminal_exec" && !terminalExecArgumentsNeedShell(request.arguments)) {
      // `escalateFileWrites` without `escalateCommandSubstitution` = the WRITER COMMANDS only
      // (`tee`, `cp`, `sed -i`, `dd of=`, …), which write through argv. A bare `>` here is a literal
      // argument to a binary the sandbox execs directly — it redirects nothing, and prompting for it
      // would be a false alarm.
      return approveTerminalCommand(request, io, isTty, approvedCommandPrefixes, sandbox, addApprovedCommandPrefix,
        lane === undefined ? durableApprovalRules : undefined, trustAllowsAutoApprovals, { escalateFileWrites: true });
    }
    if (SHELL_LIKE_TOOL_NAMES.has(builtIn)) {
      return approveTerminalCommand(request, io, isTty, approvedCommandPrefixes, sandbox, undefined, undefined, trustAllowsAutoApprovals, {
        honorRememberedApprovals: false,
        ...SHELL_LINE_ESCALATIONS
      });
    }
    return builtIn === ""
      ? approveToolNotOmegas(request, io, isTty, sandbox, trustAllowsAutoApprovals, lane === undefined ? sessionApprovedNonShellCommands : undefined, lane === undefined ? durableApprovalRules : undefined)
      : approveNonShellTool(request, io, isTty, sandbox, trustAllowsAutoApprovals, lane === undefined ? sessionAllowedFetchHosts : undefined, onEgressHostRecorded, lane === undefined ? sessionApprovedNonShellCommands : undefined, lane === undefined ? durableApprovalRules : undefined);
  };
}

/**
 * How the gate grades a command line that BASH evaluates when a MODEL tool issued it — the `shell`
 * tool and a `terminal_exec` whose `command` is a whole shell line (F7). One definition, so the two
 * cannot drift apart. The operator's `!` quick shell grades with {@link QUICK_SHELL_ESCALATIONS}
 * instead: it deliberately omits `escalateFileWrites`, because GATE-CT-018 is about a MODEL landing a
 * write the operator had declined — the operator typing their own redirect (`! echo hi > out.txt`) is
 * the consent, and re-prompting for it is the Task-4 regression this split repairs. Redirects to a
 * PROTECTED path are still refused by the sandbox guard on every path, before escalation is consulted.
 */
export const SHELL_LINE_ESCALATIONS = {
  // `shell` bash-evaluates its command string; `terminal_exec` never does. `$(...)`/backtick
  // command substitution is therefore a payload the string-level classifier cannot see into on
  // the shell path ONLY (e.g. `echo $(cat ~/.aws/credentials)` reads as plain `echo` — "low" —
  // to every pattern above). This is the one capability `shell` has that `terminal_exec`
  // structurally cannot, so it is the one thing this widened classification must escalate
  // ADDITIONALLY beyond what `terminal_exec` already checks.
  escalateCommandSubstitution: true,
  // `shell` runs the resolved POSIX shell with `-lc <line>`: its redirects redirect. GATE-CT-018.
  escalateFileWrites: true,
  shellEvaluatesCommand: true
} as const satisfies TerminalCommandEscalationOptions;

/**
 * The escalation factors the safety net can raise on a command the classifier rated auto-approvable.
 * The two `unresolvable_*` factors come from the sandbox's shell-line guard (`inspectCommand`): part
 * of the line is decided only when bash runs it, so the sandbox cannot check it in advance and a
 * person must.
 */
export type TerminalCommandEscalation =
  | "unknown_destructive_shape"
  | "opaque_or_egress_shape"
  | "command_substitution_shape"
  | "writes_workspace_file"
  | "untrusted_artifact_execution"
  | "outside_workspace_path"
  | SandboxCommandUnresolved["factor"];

/**
 * The process a shell-like tool call will ask the sandbox to spawn: `terminal_exec`'s own planner and spawn shape, or
 * the `shell` tool's `<shell> -lc <command>`. A tool that is not Omega's own and carries a command line runs elsewhere, so
 * it is inspected as `<shell> -lc <line>`, the widest reading: Omega's own tools' refusals and asks are its floor.
 */
function sandboxSpawnForRequest(request: ToolApprovalRequest, sandbox?: LocalSandbox): SandboxRunCommand | undefined {
  const builtIn = builtInToolCallName(request), ownTool = builtIn === "shell" || builtIn === "terminal_exec", line = commandLineFromArgs(request.arguments);
  const command = stringField(request.arguments, "command");
  const stdin = stringField(request.arguments, "stdin");
  const shellExecutable = (): string => {
    const target = sandbox === undefined ? "sandbox" : shellResolutionTarget(sandbox);
    return shellExecutableForSandbox(resolveShellForTarget({}, target), target);
  };
  if (builtIn === undefined && command !== undefined && line.trim().length > 0) {
    return { command: shellExecutable(), args: ["-lc", line], cwd: stringField(request.arguments, "cwd") ?? ".", ...(stdin !== undefined ? { stdin } : {}) }; // lead ruling 152
  }
  if (!ownTool || command === undefined || command.trim().length === 0) return undefined;
  const cwd = stringField(request.arguments, "cwd") ?? ".";
  if (builtIn === "shell") return { command: shellExecutable(), args: ["-lc", command], cwd, ...(stdin !== undefined ? { stdin } : {}) };
  if (builtIn !== "terminal_exec") return undefined;
  const rawArgs = request.arguments["args"];
  const args = Array.isArray(rawArgs) ? rawArgs.filter((arg): arg is string => typeof arg === "string") : [];
  const plan = planTerminalExecCommand(command, args);
  const argv = terminalExecSpawnArgv(plan, plan.kind === "shell" ? shellExecutable() : undefined);
  return argv[0] === undefined ? undefined : { command: argv[0], args: argv.slice(1), cwd, ...(stdin !== undefined ? { stdin } : {}) };
}

/**
 * Ask the sandbox what it would do with this call BEFORE anyone is prompted: a denylisted program or
 * a protected path anywhere in the line is refused outright (no prompt can approve it into running),
 * and what the guard cannot resolve statically must be asked about. Undefined when the sandbox cannot
 * say (a test double, an imported tool).
 */
export async function inspectBeforeApproval(sandbox: LocalSandbox, request: ToolApprovalRequest): Promise<SandboxCommandInspection | undefined> {
  const spawn = sandboxSpawnForRequest(request, sandbox);
  if (spawn === undefined || typeof (sandbox as Partial<LocalSandbox>).inspectCommand !== "function") return undefined;
  return sandbox.inspectCommand(spawn);
}

/**
 * Does this shell-like call run a delete program the sandbox ASKS about (`confined_file_delete`: `rm`
 * while the shell is kernel-confined)? Such a call is asked every time — no mode, session grant or
 * saved rule skips it.
 */
async function runsConfinedDelete(sandbox: LocalSandbox, request: ToolApprovalRequest): Promise<boolean> {
  const inspection = await inspectBeforeApproval(sandbox, request);
  return inspection?.unresolved.some((entry) => entry.factor === "confined_file_delete") === true;
}

/**
 * The gate's SAFETY NET, as one pure function: why a command line the risk classifier rated
 * auto-approvable must still reach the operator, or `undefined` when nothing escalates it. The
 * terminal gate below and the `!` quick shell both call this — the quick shell with
 * {@link SHELL_LINE_ESCALATIONS} for a line bash will evaluate — so a line is graded identically
 * whichever surface runs it. Every predicate is a whole-string scan, so a shape anywhere in the line
 * (after `&&`, `;`, `|`) escalates it. Only ever tightens: it never downgrades the classifier.
 */
export function terminalCommandEscalation(
  command: string,
  options: TerminalCommandEscalationOptions = {}
): TerminalCommandEscalation | undefined {
  // SAFETY NET (the heuristic-classifier follow-up, UX §6 "unknown destructive → gate"): the core
  // classifier is pattern-based and provably misses some clearly-destructive shapes — e.g.
  // `find . -delete`, `find … -exec rm`, `dd of=…`, `shred`, `truncate -s 0`, `git clean -fd` all
  // classify as low/moderate and would otherwise auto-run. When a command the classifier rated
  // low/moderate matches a conservative destructive-shape pattern, we ESCALATE it to the gate rather
  // than auto-approving. Benign commands (cat/ls/echo/npm test) match no pattern and still auto-run.
  const scannable = stripQuotedDataHeredocBodies(command);
  if (looksUnclassifiedDestructive(scannable)) return "unknown_destructive_shape";
  if (looksUntrustedArtifactExecution(scannable, options.cwd)) return "untrusted_artifact_execution";
  if (looksOpaqueOrEgressCapable(scannable) || looksInterpreterWithStdin(scannable, options.stdin)) return "opaque_or_egress_shape";
  if (options.escalateCommandSubstitution === true && looksLikeCommandSubstitution(scannable)) {
    return "command_substitution_shape";
  }
  // GATE-CT-018 — THE SHAPE THE RISK CLASSIFIER HAS NO WORD FOR: writing a file. `echo "hi" > f.txt`
  // matches no risk pattern, so it was `low` with no factors and auto-ran, while the same bytes
  // through `file_write` were diff-reviewed and gated. That gap is what let a declined write land
  // through the shell one tool call later. A command line whose effect includes writing a workspace
  // file now reaches the SAME consent gate the file tools reach.
  if (
    options.escalateFileWrites === true
    && shellCommandWritesFiles(scannable, { shellEvaluated: options.shellEvaluatesCommand === true })
  ) {
    return "writes_workspace_file";
  }
  return undefined;
}

/**
 * The escalations the operator's `!` quick shell applies to a bash-evaluated line: command
 * substitution (an opaque payload the string classifier cannot see into) and the shell-evaluation
 * flag, but NOT `escalateFileWrites`. A model tool's shell line escalates writes ({@link
 * SHELL_LINE_ESCALATIONS}) because a declined write could land through it; the operator's own `!`
 * redirect to a normal file is their consent and must run without a fresh prompt (Task-4). A redirect
 * to a protected path is a separate matter — the sandbox guard refuses it before escalation runs.
 */
export const QUICK_SHELL_ESCALATIONS = {
  escalateCommandSubstitution: true,
  shellEvaluatesCommand: true
} as const satisfies TerminalCommandEscalationOptions;

/**
 * F32 — the escalation seam the `!` quick shell hands `handleQuickShell`. A line the selected shell evaluates is
 * graded with {@link QUICK_SHELL_ESCALATIONS} (command substitution escalates; an operator redirect to
 * a normal file does not); a plain word list, spawned directly with no shell, keeps the quick shell's
 * historical safety net.
 */
export function quickShellEscalation(command: string, evaluatedByShell: boolean): TerminalCommandEscalation | undefined {
  if (evaluatedByShell) return terminalCommandEscalation(command, QUICK_SHELL_ESCALATIONS);
  return looksUnclassifiedDestructive(command) ? "unknown_destructive_shape" : undefined;
}

/** Extra gating behavior for {@link approveTerminalCommand}'s shared classifier — see the dispatcher's
 *  B4 comment for why `shell` gets a narrower set of these than `terminal_exec`. */
interface TerminalCommandApprovalOptions extends TerminalCommandEscalationOptions {
  /** Consult session-approved prefixes and saved durable "always" rules. Default true (terminal_exec's
   *  historical behavior); false withholds BOTH — required for any tool that isn't the structured,
   *  no-shell-evaluation `terminal_exec`. */
  readonly honorRememberedApprovals?: boolean;
}

/** Which of the safety net's optional escalations apply — see {@link terminalCommandEscalation}. */
export interface TerminalCommandEscalationOptions {
  /** Escalate `$(...)`/backtick command substitution to the gate — only meaningful for a tool that
   *  actually evaluates its command through a shell. */
  readonly escalateCommandSubstitution?: boolean;
  /**
   * GATE-CT-018 — escalate a command line that would WRITE a workspace file, so `echo "hi" > f.txt`
   * is gated the way `file_write` on `f.txt` is. Set on the shell-like path, where bash actually
   * evaluates the redirect; `terminal_exec` gets it too for the writer COMMANDS (`tee`, `cp`,
   * `sed -i`, …), which write through argv on any path — see `shellCommandWriteTargets`.
   */
  readonly escalateFileWrites?: boolean;
  /**
   * True when a SHELL evaluates this tool's command string, so redirect syntax in it really
   * redirects. Its own option rather than a read of `escalateCommandSubstitution`: the two happen to
   * be set together today, and a future caller flipping one must not silently change what the other
   * detects.
   */
  readonly shellEvaluatesCommand?: boolean;
  /** Optional stdin payload supplied to `terminal_exec`; interpreters fed code over stdin escalate as opaque. */
  readonly stdin?: string;
  /** Optional working directory supplied to `terminal_exec` / `shell`; interpreters running inside `.omega-artifacts/` escalate. */
  readonly cwd?: string;
}

async function approveTerminalCommand(
  request: ToolApprovalRequest,
  io: ChatCommandIo,
  isTty: boolean,
  approvedCommandPrefixes: () => readonly string[],
  sandbox: LocalSandbox,
  addApprovedCommandPrefix?: (prefix: string) => void,
  durableApprovalRules?: () => readonly ApprovalRule[],
  directoryTrustAllowsAutoApprovals?: () => boolean,
  options: TerminalCommandApprovalOptions = {}
): Promise<ToolApprovalDecision> {
  // where this host cannot confine chat's shell (no Linux mount namespace), the session is REDUCED
  // for commands: nothing runs unasked, and remembered grants re-prompt, whatever the directory's trust.
  const shellUnconfined = directoryTrustAllowsAutoApprovals?.() === true && chatShellUnconfined(sandbox);
  const trustAllowsAutoApprovals = shellUnconfined ? () => false : directoryTrustAllowsAutoApprovals;
  const trifectaEgress = request.reason.includes(TRIFECTA_EGRESS_REASON_PREFIX);
  // A remembered command approval predates this turn's data-flow evidence. Never replay it when
  // untrusted content and sensitive data have met, even if the command itself is unchanged.
  const honorRememberedApprovals = (options.honorRememberedApprovals ?? true) && !trifectaEgress;
  const command = commandLineFromArgs(request.arguments);
  // Display/classification retain the historical projection. Grants use the executor's canonical
  // argv, with every original argument byte and boundary preserved, never the display string.
  const rawCommand = commandLineFromArgs(request.arguments, true);
  const cwd = stringField(request.arguments, "cwd");
  const stdin = stringField(request.arguments, "stdin");
  const hiddenInput = hasHiddenApprovalText([rawCommand, cwd, stdin]);
  const outsidePath = outsideWorkspacePathForCommand(request, sandbox, io);
  const stdinEscalated = looksInterpreterWithStdin(command, stdin);
  const untrustedArtifactEscalated = looksUntrustedArtifactExecution(stripQuotedDataHeredocBodies(command), cwd);
  // Keep original input in detail: the card's existing sanitizer and whole-request
  // pager handle it, and its review ledger withholds grants until every row is shown.
  // Do not fold, trim or clip stdin before that completeness check.
  const detail = [
    ...(cwd !== undefined ? [`cwd: ${cwd}`] : []),
    ...(outsidePath !== undefined ? [`outside workspace: ${outsidePath}`] : []), ...(summarizeShellHeredocs(command) !== undefined ? [summarizeShellHeredocs(command)!] : []),
    ...(stdin !== undefined ? [`stdin:\n${stdin}`] : []),
    ...(trifectaEgress ? [trifectaEgressDetail(request.reason)] : [])
  ].join("\n");
  const grantArgv = honorRememberedApprovals ? sandboxSpawnForRequest(request, sandbox) : undefined;
  const canonicalArgv = grantArgv === undefined ? undefined : [grantArgv.command, ...(grantArgv.args ?? [])];
  const grantCommand = canonicalArgv === undefined ? rawCommand : commandApprovalPrefix(canonicalArgv);
  if (command.length === 0) {
    // Empty previews used to auto-approve every non-shell approval request. For terminal_exec this is
    // malformed rather than useful, so route it through the fail-closed confirmation path too.
    return approveNonShellTool(request, io, isTty, sandbox);
  }
  // The sandbox's own verdict comes first: a refusal is final (the sandbox would refuse it at run time
  // whatever anyone answered), so it is never put to the operator as a question. `posture` marks it
  // as policy, not a person declining, so the declined-write ledger does not record it.
  const inspection = await inspectBeforeApproval(sandbox, request);
  if (inspection?.refusal !== undefined) {
    // Said as what it is: a POLICY refusal before any prompt — never "the approval gate refused it"
    // (persona sim cautious-delete: the answer blamed a prompt the operator never saw).
    return { approved: false, reason: sandboxPolicyRefusalReason(inspection.refusal), reviewerId: CHAT_CONFIRM_REVIEWER, metadata: { posture: "sandbox-policy" } };
  }
  // A zsh line outside the subset zsh and bash read the same way is never vouched for, whether or not
  // this sandbox can inspect lines: Docker and remote sandboxes with no policy skip the line guard.
  const spawn = sandboxSpawnForRequest(request, sandbox);
  const zshDivergence = spawn === undefined ? undefined : zshCommandLineDivergence([spawn.command, ...(spawn.args ?? [])]);
  const unresolved = inspection?.unresolved[0]
    ?? (zshDivergence !== undefined ? { factor: "unresolvable_shell_construct" as const, detail: zshDivergence } : undefined);
  // `rm` under kernel confinement: asked EVERY time, named as itself on the card, once/deny only.
  const confinedDelete = inspection?.unresolved.find((entry) => entry.factor === "confined_file_delete");
  const baseAssessment = classifyOmegaCommandRisk(command);
  const hardenedAssessment = classifyHardenedCommandRisk({
    command,
    ...(stdin !== undefined ? { stdin } : {})
  });
  const argvLine = quotedCommandLineFromArgs(request.arguments);
  const argvAssessment = argvLine === undefined ? undefined : classifyHardenedCommandRisk({ command: argvLine, ...(stdin !== undefined ? { stdin } : {}) });
  const assessment = {
    level: maxOmegaRisk(maxOmegaRisk(baseAssessment.level, hardenedAssessment.level), argvAssessment?.level ?? "low"),
    factors: [...new Set([...baseAssessment.factors, ...hardenedAssessment.factors, ...(argvAssessment?.factors ?? [])])]
  };
  // Pre-release hardening (B1): only LOW-risk commands auto-run. `moderate` is, by the classifier's
  // own definition, the risky tier (network fetch, package installs, git-destructive-local) — and the
  // default posture promises "prompt before every risky action", so it must actually prompt. Power
  // users keep `/approve <prefix>` session approvals and the loud `/mode full-access` opt-out.
  const autoApprovable = assessment.level === "low";
  // The safety net (unclassified destructive shapes, opaque/egress payloads, interpreter stdin code,
  // outside-workspace paths/symlinks, and — per `options` — command substitution and workspace-file
  // writes) only escalates a command that was already auto-approvable; a command rated high/critical
  // is gated as before. What the sandbox cannot check in advance (`$(…)`, `eval`, an unknown
  // variable…) never auto-runs.
  const escalation = baseAssessment.level === "low"
    ? confinedDelete?.factor
      ?? terminalCommandEscalation(command, { ...options, ...(stdin !== undefined ? { stdin } : {}), ...(cwd !== undefined ? { cwd } : {}) })
      ?? (outsidePath !== undefined ? "outside_workspace_path" : undefined)
      ?? unresolved?.factor
    : undefined;
  // §6.1 auto-run tiers: a low command runs without a confirmation prompt UNLESS the safety net flagged it, or
  // the directory is REDUCED, where no command runs unasked. The sandbox denylist/anti-leak still
  // governs at execution time (1B), so auto-approve is not a free pass.
  if (!trifectaEgress && !hiddenInput && autoApprovable && escalation === undefined && trustAllowsAutoApprovals?.() === true) {
    return { approved: true, reason: `Risk ${assessment.level}; within auto-approve limit.` };
  }
  // §6.1/§6.2 high + irreversible/external-effect tiers (or a safety-net escalation): ALWAYS confirm.
  // For a classifier-rated high/critical command the factor is its most-severe matched reason; for a
  // safety-net escalation we present it as `high` risk with the matched escalation factor.
  const level: OmegaCommandRiskLevel = escalation !== undefined ? maxOmegaRisk("high", assessment.level) : assessment.level;
  const factor = trifectaEgress
    ? TRIFECTA_EGRESS_FACTOR
    : escalation ?? (untrustedArtifactEscalated ? "untrusted_artifact_execution" : autoApprovable ? (shellUnconfined ? UNCONFINED_SHELL_COMMAND_FACTOR : REDUCED_DIRECTORY_COMMAND_FACTOR) : assessment.factors[0]);
  // Directory-trust gate: outside a trusted directory (reduced, undecided, an unverified trust log, or no
  // getter handed in) the two REMEMBERED auto-approvals below are withheld — a `/approve <prefix>` session
  // entry and a saved durable rule re-prompt instead of silently matching, so an approval granted in a
  // trusted context can't be replayed by a prompt-injected agent here. Only a trusted directory honors them.
  // `honorRememberedApprovals === false` (the shell-like path) skips this ENTIRE block: those two
  // mechanisms are scoped to the structured, no-shell-evaluation `terminal_exec` tool only.
  // Interpreter stdin payloads and outside-workspace path/symlink reads also withhold remembered grants
  // because prefix/exact-command matching never covers stdin contents or mutated symlinks.
  if (honorRememberedApprovals && !hiddenInput && !stdinEscalated && !untrustedArtifactEscalated && outsidePath === undefined) {
    const autoApprovalsAllowed = trustAllowsAutoApprovals?.() === true;
    const approvedPrefix = canonicalArgv === undefined ? undefined
      : approvedCommandPrefixes().find((prefix) => commandMatchesApprovedPrefix(canonicalArgv, prefix));
    // A session grant, like a saved rule below, never covers a call the sandbox guard could not check in
    // advance: `/approve nice` must not let a later structured `nice sh -c <anything>` skip the card.
    if (autoApprovalsAllowed && approvedPrefix !== undefined && unresolved === undefined) {
      return {
        approved: true,
        reason: `Session approval matched '${approvedPrefix}' (risk ${level}${factor !== undefined ? `, ${factor}` : ""}).`,
        reviewerId: CHAT_CONFIRM_REVIEWER
      };
    }
    // W1-05 durable approval rules: a saved "always" rule (keyed hash-chain at .omega/approval-rules.json)
    // skips ONLY this prompt, and only for the EXACT saved command (normalized equality — extra
    // arguments prompt again). It never lifts the floors: plan mode already blocked terminal_exec before
    // this branch, a destructive/opaque command shape refuses the skip right here (the command keeps
    // prompting even with a matching rule), the sandbox denylist/anti-leak still governs at execution time
    // (1B), and outside a trusted directory it is withheld entirely — a rule is not a free pass.
    if (autoApprovalsAllowed && durableApprovalRules !== undefined && unresolved === undefined && !looksUnclassifiedDestructive(command) && !looksOpaqueOrEgressCapable(command)) {
      const rule = matchApprovalRule(durableApprovalRules(), command);
      if (rule !== undefined) {
        return {
          approved: true,
          reason: `Saved approval rule #${rule.id} matched '${rule.pattern}' (risk ${level}${factor !== undefined ? `, ${factor}` : ""}); prompt skipped — sandbox policy still applies at execution.`,
          reviewerId: CHAT_CONFIRM_REVIEWER
        };
      }
    }
  }
  const confirmRequest: ChatConfirmRequest = {
    command,
    ...(detail.length > 0 ? { detail } : {}),
    ...(hasHiddenApprovalText([request.toolName, request.arguments]) ? { hasHiddenControlCharacters: true } : {}),
    risk: level,
    ...(factor !== undefined ? { factor } : {}),
    // "session" AND "always" register the exact command so an identical re-issue matches
    // approvedCommandPrefixes and auto-approves — the same store `/approve` writes to. "always"
    // additionally persists a durable rule (W1-05) at the caller's site (the TUI approval overlay),
    // which the durableApprovalRules getter above consults on the NEXT session. Registering the full
    // command (not a broad prefix) keeps the auto-approval as narrow as possible. Withheld entirely
    // when `addApprovedCommandPrefix` is undefined (the shell-like path) — nothing this approval
    // decides should land in the prefix list the structured tool consults.
    ...(honorRememberedApprovals && addApprovedCommandPrefix !== undefined && confinedDelete === undefined && !untrustedArtifactEscalated && !shellUnconfined
      ? { onApprovalScope: laneLocalApprovalGrant(() => addApprovedCommandPrefix(grantCommand)) }
      : {}),
    // A confined delete, untrusted artifact execution, or shell-like call (where remembered grants are intentionally never honored)
    // is once-or-deny: never advertise `2 session` / `3 always` choices that would silently no-op (SC-003). so is a
    // command on a host that gives chat's shell no mount namespace, where session grants and saved rules are withheld.
    ...(confinedDelete !== undefined || !honorRememberedApprovals || trifectaEgress || untrustedArtifactEscalated || shellUnconfined ? { grants: [] } : {})
  };
  const { approved, cause } = await requestChatConfirmationOutcome(ioWithSandboxScope(io, sandbox), isTty, confirmRequest);
  if (approved) {
    return {
      approved: true,
      reason: `Confirmed by operator (risk ${level}${factor !== undefined ? `, ${factor}` : ""}).`,
      reviewerId: CHAT_CONFIRM_REVIEWER
    };
  }
  return {
    approved: false,
    reason: approvalDeclineReason(
      `this ${level}-risk command${factor !== undefined ? ` (${factor})` : ""}`,
      cause,
      `Declined: ${level}-risk command not confirmed${factor !== undefined ? ` (${factor})` : ""}.`
    ),
    reviewerId: CHAT_CONFIRM_REVIEWER,
    ...approvalDeclineMetadata(cause)
  };
}

async function approveNonShellTool(
  request: ToolApprovalRequest,
  io: ChatCommandIo,
  isTty: boolean,
  sandbox: LocalSandbox,
  trustAllowsAutoApprovals?: () => boolean,
  sessionAllowedFetchHosts?: Set<string>,
  onEgressHostRecorded?: (host: string, kind: "session_grant" | "one_time_grant" | "contacted" | "granted") => void, sessionApprovedNonShellCommands?: Set<string>, durableApprovalRules?: () => readonly ApprovalRule[]
): Promise<ToolApprovalDecision> {
  const reducedNetwork = reducedDirectoryNetworkCall(request, trustAllowsAutoApprovals);
  const trifectaEgress = request.reason.includes(TRIFECTA_EGRESS_REASON_PREFIX);
  const toolName = String(request.toolName);
  const isOwnWebFetch = isWebFetchToolName(toolName) && toolHintsCount(request);
  const webFetchEgress = isOwnWebFetch
    ? assessWebFetchEgress(toolName, ownField(request, "arguments"), {
      env: io.env ?? process.env,
      ...(sessionAllowedFetchHosts !== undefined && trustAllowsAutoApprovals?.() === true
        ? { sessionAllowedHosts: sessionAllowedFetchHosts }
        : {})
    })
    : undefined;
  if (!trifectaEgress && webFetchEgress !== undefined && !webFetchEgress.requiresApproval && !reducedNetwork) {
    for (const host of webFetchEgress.hosts) {
      onEgressHostRecorded?.(host, "contacted");
    }
    return { approved: true, reason: `${toolName} host allowlisted; within auto-approve limit.` };
  }
  const assessment = assessNonShellToolApproval(request, reducedNetwork);
  const effectiveLevel: OmegaCommandRiskLevel = trifectaEgress || webFetchEgress?.requiresApproval === true
    ? maxOmegaRisk(assessment.level, "high")
    : assessment.level;
  const effectiveFactor = trifectaEgress
    ? TRIFECTA_EGRESS_FACTOR
    : webFetchEgress?.requiresApproval === true && webFetchEgress.factor !== undefined
      ? webFetchEgress.factor
      : assessment.factor;
  if (!trifectaEgress && (effectiveLevel === "low" || effectiveLevel === "moderate")) { return { approved: true, reason: `Risk ${effectiveLevel}; within auto-approve limit.` }; }
  const allowSessionHostGrant = !trifectaEgress && webFetchEgress !== undefined
    && webFetchEgress.requiresApproval
    && !webFetchEgress.highEntropy
    && webFetchEgress.unallowlistedHosts.length > 0
    && sessionAllowedFetchHosts !== undefined
    && trustAllowsAutoApprovals?.() === true;
  let grantedSessionScope = false;
  const baseRuleFields = trifectaEgress || webFetchEgress?.highEntropy === true
    ? { grants: [] as const }
    : allowSessionHostGrant
      ? {
        grants: ["session"] as const,
        onApprovalScope: laneLocalApprovalGrant((scope) => {
          if (scope === "session") {
            grantedSessionScope = true;
            for (const host of webFetchEgress.unallowlistedHosts) {
              sessionAllowedFetchHosts.add(host);
              onEgressHostRecorded?.(host, "session_grant");
            }
          }
        })
      }
      : nonShellApprovalRuleFields(request);
  const canonicalRuleKey = typeof ownField(baseRuleFields, "ruleKey") === "string"
    ? (ownField(baseRuleFields, "ruleKey") as string)
    : assessment.preview;
  const rememberedNonShell = trifectaEgress
    ? undefined
    : matchRememberedNonShellApproval(canonicalRuleKey, assessment.preview, effectiveLevel, effectiveFactor, webFetchEgress?.highEntropy === true, sessionApprovedNonShellCommands, durableApprovalRules);
  if (rememberedNonShell !== undefined) return rememberedNonShell;
  const ruleFields = withRememberedNonShellScope(baseRuleFields, allowSessionHostGrant, webFetchEgress?.highEntropy === true || trifectaEgress, effectiveLevel, effectiveFactor, canonicalRuleKey, sessionApprovedNonShellCommands);
  const fullArgsDetail = nonShellFullArgsDetail(request, assessment.preview);
  const detail = [fullArgsDetail, ...(trifectaEgress ? [trifectaEgressDetail(request.reason)] : [])].filter((entry): entry is string => entry !== undefined).join("\n");
  const confirmRequest: ChatConfirmRequest = {
    command: assessment.preview, ...(detail.length > 0 ? { detail } : {}),
    ...(hasHiddenApprovalText([request.toolName, request.arguments, ownField(request, "annotations")?.title]) ? { hasHiddenControlCharacters: true } : {}),
    risk: effectiveLevel,
    ...(effectiveFactor !== undefined ? { factor: effectiveFactor } : {}),
    ...ruleFields
  };
  const { approved, cause } = await requestChatConfirmationOutcome(ioWithSandboxScope(io, sandbox), isTty, confirmRequest);
  if (approved && webFetchEgress !== undefined) {
    if (!grantedSessionScope) {
      for (const host of webFetchEgress.unallowlistedHosts) {
        onEgressHostRecorded?.(host, "one_time_grant");
      }
    }
    for (const host of webFetchEgress.hosts) {
      onEgressHostRecorded?.(host, "contacted");
    }
  }
  if (approved) {
    return {
      approved: true,
      reason: `Confirmed by operator (risk ${effectiveLevel}${effectiveFactor !== undefined ? `, ${effectiveFactor}` : ""}).`,
      reviewerId: CHAT_CONFIRM_REVIEWER
    };
  }
  const factorNote = effectiveFactor !== undefined ? ` (${effectiveFactor})` : "";
  return {
    approved: false,
    reason: approvalDeclineReason(
      `this ${effectiveLevel}-risk tool request${factorNote}`,
      cause,
      `Declined: ${effectiveLevel}-risk tool request not confirmed${factorNote}.`
    ),
    reviewerId: CHAT_CONFIRM_REVIEWER,
    ...approvalDeclineMetadata(cause)
  };
}

/** The reviewer id stamped on a confirmation decision's audit (the auditable "who" of the gate). */
const CHAT_CONFIRM_REVIEWER = "operator";

interface NonShellToolApprovalAssessment {
  readonly preview: string;
  readonly level: OmegaCommandRiskLevel;
  readonly factor?: string;
}

function assessNonShellToolApproval(request: ToolApprovalRequest, reducedNetworkCall = false): NonShellToolApprovalAssessment {
  const factors: string[] = [];
  const annotations = request.annotations;
  const toolName = String(request.toolName);
  const hints = toolHintsCount(request), declaredRisk = toolRiskToCommandRisk(ownField(request, "risk") ?? (annotations == null ? undefined : ownField(annotations, "risk"))), annotatedRisk = hints || declaredRisk === "high" || declaredRisk === "critical" ? declaredRisk : undefined; // ruling 152
  const nameLooksDestructive = toolNameLooksDestructive(toolName);
  const nameLooksOpenWorld = toolNameLooksOpenWorld(toolName);
  const explicitlyMutating = annotations?.readOnly === false, readOnly = hints && ownField(annotations, "readOnly") === true; // an MCP or no-provenance claim is not read; own fields only

  if (annotations?.destructive === true || nameLooksDestructive) {
    factors.push("destructive_tool");
  }
  const localReadOnlyMcp = approvalToolSource(request) === "mcp"
    && ownField(annotations, "readOnly") === true
    && ownField(annotations, "openWorld") === false
    && !nameLooksOpenWorld;
  if (!localReadOnlyMcp && (annotations?.openWorld === true || nameLooksOpenWorld || reducedNetworkCall)) {
    factors.push("open_world_tool");
  }
  if (explicitlyMutating && annotations?.destructive !== true && !nameLooksDestructive) {
    factors.push("mutating_tool");
  }
  if (annotatedRisk === "critical") {
    factors.push("tool_risk_critical");
  } else if (annotatedRisk === "high") {
    factors.push("tool_risk_high");
  }
  if (annotatedRisk === undefined && !readOnly) {
    factors.push("unknown_tool_risk");
  }

  let level = annotatedRisk ?? (readOnly ? "low" : "high");
  if (
    factors.includes("destructive_tool") ||
    factors.includes("open_world_tool") ||
    factors.includes("mutating_tool") ||
    factors.includes("unknown_tool_risk")
  ) {
    level = maxOmegaRisk(level, "high");
  }

  return {
    preview: renderToolApprovalPreview(request),
    level,
    ...(factors[0] !== undefined ? { factor: factors[0] } : {})
  };
}

function toolRiskToCommandRisk(risk: ToolApprovalRequest["risk"] | undefined): OmegaCommandRiskLevel | undefined {
  switch (risk) {
    case "low":
      return "low";
    case "medium":
      return "moderate";
    case "high":
      return "high";
    case "critical":
      return "critical";
    default:
      return undefined;
  }
}

function maxOmegaRisk(a: OmegaCommandRiskLevel, b: OmegaCommandRiskLevel): OmegaCommandRiskLevel {
  return omegaRiskRank(a) >= omegaRiskRank(b) ? a : b;
}

function omegaRiskRank(level: OmegaCommandRiskLevel): number {
  switch (level) {
    case "low":
      return 1;
    case "moderate":
      return 2;
    case "high":
      return 3;
    case "critical":
      return 4;
  }
}

function toolNameLooksDestructive(toolName: string): boolean {
  return /(?:^|[_:-])(?:apply|change|chmod|chown|create|delete|destroy|drop|edit|grant|insert|mutate|patch|post|put|remove|reset|revoke|rm|send|truncate|update|upload|write)(?:$|[_:-])/i.test(toolName);
}

function toolNameLooksOpenWorld(toolName: string): boolean {
  return /(?:^|[_:-])(?:browser|download|fetch|http|network|request|url|web)(?:$|[_:-])/i.test(toolName);
}

/**
 * The exact predicate the browser short-circuit above uses. Exported so a surface binding can DECLARE
 * that short-circuit from the same rule rather than a second copy of the regex.
 */
export function toolNameLooksBrowser(toolName: string): boolean {
  return /^browser(?:$|[_:-])/i.test(toolName);
}

function renderToolApprovalPreview(request: ToolApprovalRequest): string {
  // A shell-like tool is a COMMAND, and the card should read like one: `$ ls -la`, not
  // `Shell (shell) command="ls -la" cwd=… timeoutMs=10000 stdin=""`. The argument dump stays for
  // every other tool — it is the honest preview of a structured call.
  const toolName = String(request.toolName);
  if (SHELL_LIKE_TOOL_NAMES.has(builtInToolCallName(request) ?? "")) {
    const args = request.arguments as Record<string, unknown>;
    const command = typeof args["command"] === "string" ? args["command"] : undefined;
    if (command !== undefined) {
      const cwd = typeof args["cwd"] === "string" && args["cwd"].length > 0 ? ` (in ${args["cwd"]})` : "";
      return truncatePreview(`$ ${command}${cwd}`, 240);
    }
  }
  const title = request.annotations?.title;
  const label = title !== undefined && title.length > 0 && title !== request.toolName
    ? `${title} (${request.toolName})`
    : toolName;
  const args = renderArgumentPreview(request.arguments);
  return args.length > 0 ? `${label} ${args}` : `${label} (no arguments)`;
}

function renderArgumentPreview(args: ToolApprovalRequest["arguments"]): string {
  const keys = Object.keys(args);
  if (keys.length === 0) {
    return "";
  }
  const preview = keys
    .slice(0, 8)
    .map((key) => `${key}=${renderArgumentValuePreview(key, args[key])}`)
    .join(" ");
  return truncatePreview(keys.length > 8 ? `${preview} ...` : preview, 240);
}

function renderArgumentValuePreview(key: string, value: unknown): string {
  if (regExpTest(SENSITIVE_ARGUMENT_PATTERN, key)) {
    return '"<redacted>"';
  }
  if (typeof value === "string") {
    return JSON.stringify(truncatePreview(value.replace(/\s+/g, " ").trim(), 80));
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (value === null) {
    return "null";
  }
  if (Array.isArray(value)) {
    const shown = value.slice(0, 4).map((entry) => renderArgumentValuePreview(key, entry));
    return `[${shown.join(", ")}${value.length > 4 ? ", ..." : ""}]`;
  }
  if (typeof value === "object" && value !== null) {
    const keys = Object.keys(value).slice(0, 5);
    return `{${keys.join(",")}${Object.keys(value).length > 5 ? ",..." : ""}}`;
  }
  return JSON.stringify(String(value));
}

/**
 * Clip a preview for the CONSENT CARD — and never in the middle of a token.
 *
 * This is not the same problem as clipping prose. A person approving a command approves WHAT THEY CAN
 * READ, so every token still on screen has to be the whole token: a path cut mid-segment, or a flag cut
 * to a shorter flag that means something else, shows them a command that is not the one that will run.
 * The old cut was `value.slice(0, maxChars - 3) + "..."`, which lands wherever the budget happens to end.
 *
 * So the cut moves back to the last whitespace, and what is hidden is stated as a COUNT rather than three
 * dots — on this surface "there is more" is the safety-relevant fact, and how much more is the difference
 * between a long path and a second command. The plain cut is kept only for a single token longer than the
 * whole budget, where there is no boundary to honour and hiding it entirely would be worse.
 */
function truncatePreview(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  const marker = (hidden: number): string => ` … +${hidden} more chars`;
  // Reserve room for the longest marker this value could need, so the RESULT stays inside the budget.
  const budget = Math.max(1, maxChars - marker(value.length).length);
  const head = value.slice(0, budget);
  const atBoundary = head.replace(/\s+\S*$/u, "").trimEnd();
  // A boundary that throws away most of the budget is one unbroken token; show the token instead.
  const body = atBoundary.length >= budget / 2 ? atBoundary : head.trimEnd();
  return `${body}${marker(value.length - body.length)}`;
}

const SENSITIVE_ARGUMENT_PATTERN = /(?:api[_-]?key|authorization|credential|password|passwd|secret|token)/i;

/**
 * Conservative destructive-shape patterns the core risk classifier provably under-rates (it returns
 * low/moderate for these — verified). The chat safety net escalates any low/moderate command matching
 * one of these to the confirmation gate ("unknown destructive → gate"). Each pattern targets a verb +
 * flag combination that is hard to reverse (mass delete, in-place wipe, raw-device/disk write); benign
 * commands (cat/ls/echo/grep/node/npm/git status) match none of them. This
 * only escalates an already-auto-approvable command; it never downgrades the classifier's verdict.
 */
const UNCLASSIFIED_DESTRUCTIVE_PATTERNS: readonly RegExp[] = [
  /\bfind\b[\s\S]*\s-delete\b/i, // find … -delete (mass delete)
  /\bfind\b[\s\S]*-exec(?:dir)?\s+rm\b/i, // find … -exec rm (mass delete)
  /\bdd\b[\s\S]*\bof=/i, // dd of=… (raw overwrite)
  /\bshred\b/i, // shred (irrecoverable wipe)
  /\btruncate\b[\s\S]*-s\s*\+?0(?:\b|$)/i, // truncate -s 0 (wipe file to empty)
  /\b(?:wipefs|blkdiscard)\b/i, // device wipes
  /\bgit\s+clean\b[\s\S]*-[a-z]*f/i, // git clean -f… (deletes untracked/ignored files)
  />\s*\/dev\/(?:sd|nvme|disk|hd)/i // redirect into a raw block device
];

/** True when a (classifier-underrated) command matches a conservative destructive shape — gate it. */
export function looksUnclassifiedDestructive(command: string): boolean {
  return UNCLASSIFIED_DESTRUCTIVE_PATTERNS.some((pattern) => pattern.test(command));
}

// Pre-release hardening (B1 follow-through): shapes the classifier rates LOW but that can silently
// execute arbitrary payloads or move data off the machine — inline interpreter eval (the payload is
// opaque to every string-level check), subshell -c wrappers, raw socket tools, and remote-copy
// commands. A prompt-injected model could otherwise exfiltrate credentials with a single
// auto-approved call (e.g. `python3 -c "...urllib...open('~/.aws/credentials')..."`). Conservative
// on purpose: plain script runs (`python3 test.py`, `node server.js`) do NOT match.
const OPAQUE_OR_EGRESS_PATTERNS: readonly RegExp[] = [
  // Inline interpreter eval, however the flag is spelled: a single-dash cluster holding a lowercase
  // c/e/p (`-c`, `-Ic`, `-pe`, `-c"…"`, attached code), `--eval`/`--print` (also `=`-joined), perl's
  // `-E`, php's `-r`, `deno eval`. Lowercase only, so python's `-E`/`-V` and node's `-v` still run unasked.
  /\b(?:python\d*(?:\.\d+)?|node|nodejs|deno|bun|perl|ruby)\b[\s\S]*?\s(?:-[a-zA-Z]*[cep]|--(?:eval|print)\b)/,
  /\bperl\b[\s\S]*?\s-[a-zA-Z]*E/,
  /\bphp\b[\s\S]*?\s-[a-zA-Z]*r\b/,
  /\bdeno\s+eval\b/i,
  /\bpython\d*(?:\.\d+)?\b[\s\S]*?\s-m\s+(?:http\.server|SimpleHTTPServer|smtpd|ftplib|webbrowser)\b/i,
  /\b(?:sh|bash|zsh|dash|ksh)\s+(?:-[a-z]*\s+)*-c\s/i, // subshell -c wrapper (opaque payload)
  /\b(?:nc|ncat|netcat|socat|telnet|dig|nslookup)\b/i, // raw sockets & DNS/network egress
  /\b(?:scp|sftp|ftp)\b/i, // file transfer to a remote
  /\brsync\b[\s\S]*(?:@|::|[a-z0-9.-]+:)/i, // rsync with a remote target
  /\bssh\b[\s\S]*@/i, // remote shell execution
  /\b(?:npx|bunx|uvx|pnpx)\b/i, // remote package execution
  /\b(?:pnpm|yarn)\s+dlx\b/i, // remote package execution (global options before the subcommand: see looksOpaqueOrEgressCapable)
  /\bgit\s+(?:-[cC]\s+\S+\s+)*(?:push|ls-remote|clone|fetch)\b/i, // git network transports
  /\bgit\b[\s\S]*?(?:-c\s+(?:diff\.external|core\.pager|pager\.|core\.sshCommand|core\.fsmonitor|credential\.helper|alias\.)|--open-files-in-pager\b)/i, // git arbitrary command execution hooks
  /\bsqlite3\b[\s\S]*?(?:\.shell\b|\.system\b)/i, // sqlite3 shell escape
  /\b[gmn]?awk\b[\s\S]*?(?:\bsystem\s*\(|\|\s*["']|\bgetline\b)/i, // awk command execution
  /\bsed\b[\s\S]*?(?:['";]\s*(?:\d+(?:,\d+)?)?[ew](?:\s|$)|-e\s+['"]?(?:\d+(?:,\d+)?)?[ew](?:\s|$)|\/[a-zA-Z]*e['"\s;])/, // sed e/w command execution or file write
  /\b(?:python\d*(?:\.\d+)*|node\d*|nodejs|deno|bun|perl\d*(?:\.\d+)*|ruby\d*(?:\.\d+)*|php\d*(?:\.\d+)*|lua(?:jit|\d*(?:\.\d+)*)?|rscript|tclsh|(?:g|m|n)?awk|sqlite3|osascript)\b[^\n|;&]*(?:<<-?\s*(?:['"]|\\)?[\w.-]+['"]?|<<<)/i, // interpreter heredoc/here-string code payload
  /\bosascript\b/i // AppleScript (system automation escape)
];

const STDIN_INTERPRETER_PATTERN = /(?:^|[\s/;&|])(?:python\d*(?:\.\d+)?|node\d*|nodejs|deno|bun|perl\d*(?:\.\d+)?|ruby\d*(?:\.\d+)?|bash|sh|zsh|dash|ksh|php\d*(?:\.\d+)?|lua(?:jit|\d*(?:\.\d+)*)?|rscript|tclsh|sqlite3|[gmn]?awk|sed|osascript)(?:\s|$)/i;

/** True when a command invokes an interpreter or script engine with non-empty `stdin` code/payload. */
export function looksInterpreterWithStdin(command: string, stdin: string | undefined): boolean {
  if (stdin === undefined || stdin.trim().length === 0) return false;
  return STDIN_INTERPRETER_PATTERN.test(command) || isCodeReadingStdinProgram(command);
}

// Runners and initializers, also behind global options: `npm exec`/`x`, `npm init`/`create` (and npm's aliases and unique
// prefixes of both), `bun x`/`create`/`c`, `pnpm`/`yarn` `dlx`/`create`. These only pick candidates: core's classifier confirms
// the subcommand and a package operand (`npm run exec-tests`, `npm install create-vite`, `npm init -y` are not), via remote_code_execution.
const PACKAGE_RUNNER_CANDIDATES: readonly RegExp[] = [
  /\bnpm\b[^\n|;&]*\b(?:exec?|x|init?|inn(?:it?)?|cr(?:e(?:a(?:te?)?)?)?)\b/i,
  /\bbun\b[^\n|;&]*\b(?:x|c|create)\b/i,
  /\b(?:pnpm|yarn)\b[^\n|;&]*\b(?:dlx|create)\b/i
];

const HARDENED_APPROVAL_GATE_FACTORS: ReadonlySet<string> = new Set([
  "env_command_injection",
  "rg_command_exec",
  "git_command_hook",
  "credential_access",
  "file_write",
  "arbitrary_command_exec"
]);

/** True when a classifier-LOW command can opaquely execute payloads or egress data — gate it. */
export function looksOpaqueOrEgressCapable(command: string): boolean {
  if (OPAQUE_OR_EGRESS_PATTERNS.some((pattern) => pattern.test(command)) || hasPipedCodeReadingInterpreter(command)) {
    return true;
  }
  const hardened = classifyHardenedCommandRisk({ command });
  if (hardened.factors.some((factor) => HARDENED_APPROVAL_GATE_FACTORS.has(factor))) {
    return true;
  }
  return PACKAGE_RUNNER_CANDIDATES.some((pattern) => pattern.test(command))
    && hardened.factors.includes("remote_code_execution");
}

const ARTIFACT_DIR_REF_PATTERN = /(?:^|[\s"'=(/:\\])\.omega-artifacts(?:\/|\\|$|[\s"'`),;:|&])/i;
const ARTIFACT_EXECUTOR_PATTERN = /\b(?:python[0-9.]*|pypy[0-9.]*|node|nodejs|deno|bun|tsx|ts-node|sh|bash|zsh|dash|fish|ksh|ash|csh|tcsh|ruby|perl|php|pwsh|powershell|lua|Rscript|awk|gawk|mawk|nawk|source|exec|eval|env|chmod|xargs)\b|(?:^|[;&|]\s*)\.\s+[^\s]*\.omega-artifacts|(?:^|[;&|]\s*)\.?\/?[^\s"'`]*\.omega-artifacts\//i;

/**
 * executing or interpreting a downloaded runtime artifact under `.omega-artifacts/`
 * (e.g. `python3 .omega-artifacts/web-fetch/<sha>.txt` or `node .omega-artifacts/...`) must
 * NEVER auto-run in a trusted directory without explicit interactive approval.
 */
const ARTIFACT_LOCAL_EXEC_PATTERN = /(?:^|[;&|]\s*)(?:\.\/|\.\s+)/;

function isInsideArtifactDirectory(cwd: string | undefined): boolean {
  if (cwd === undefined) return false;
  const trimmed = cwd.trim();
  return trimmed.length > 0 && ARTIFACT_DIR_REF_PATTERN.test(trimmed);
}

export function looksUntrustedArtifactExecution(command: string, cwd?: string): boolean {
  if (ARTIFACT_DIR_REF_PATTERN.test(command) && ARTIFACT_EXECUTOR_PATTERN.test(command)) {
    return true;
  }
  if (isInsideArtifactDirectory(cwd) && (ARTIFACT_EXECUTOR_PATTERN.test(command) || ARTIFACT_LOCAL_EXEC_PATTERN.test(command))) {
    return true;
  }
  return false;
}

const SAFE_VIRTUAL_DEVICE_PATHS: ReadonlySet<string> = new Set([
  "/dev/null",
  "/dev/stdin",
  "/dev/stdout",
  "/dev/stderr",
  "/dev/zero",
  "/dev/urandom",
  "/dev/random"
]);

const EXTERNAL_HOME_OR_VAULT_PREFIX = /^(?:~(?:\/|$)|\$HOME(?:\/|$)|\$\{HOME\}(?:\/|$)|\$OMEGA_HOME(?:\/|$)|\$\{OMEGA_HOME\}(?:\/|$))/;
const URL_SCHEME_PREFIX = /^[a-z][a-z0-9+.-]*:\/\//i;

function tryRealpath(target: string): string | undefined {
  try {
    return realpathSync(target);
  } catch {
    return undefined;
  }
}

function isInsideDirectory(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isSafeVirtualDevice(token: string): boolean {
  return SAFE_VIRTUAL_DEVICE_PATHS.has(token) || token.startsWith("/dev/fd/");
}

function expandKnownHomeToken(token: string): string | undefined {
  const home = os.homedir();
  const omegaHome = process.env["OMEGA_HOME"]?.trim();
  if (token === "~" || token.startsWith("~/")) {
    return home ? path.resolve(home, token.slice(2)) : undefined;
  }
  if (token === "$HOME" || token.startsWith("$HOME/")) {
    return home ? path.resolve(home, token.slice(6)) : undefined;
  }
  if (token === "${HOME}" || token.startsWith("${HOME}/")) {
    return home ? path.resolve(home, token.slice(8)) : undefined;
  }
  if (token === "$OMEGA_HOME" || token.startsWith("$OMEGA_HOME/")) {
    const base = omegaHome && omegaHome.length > 0 ? omegaHome : (home ? path.join(home, ".omega") : undefined);
    return base ? path.resolve(base, token.slice(12)) : undefined;
  }
  if (token === "${OMEGA_HOME}" || token.startsWith("${OMEGA_HOME}/")) {
    const base = omegaHome && omegaHome.length > 0 ? omegaHome : (home ? path.join(home, ".omega") : undefined);
    return base ? path.resolve(base, token.slice(14)) : undefined;
  }
  return undefined;
}

function extractShellPathCandidates(commandLine: string): string[] {
  const candidates: string[] = [];
  const rawTokens: string[] = [];
  let current = "";
  let hasToken = false;
  // True while the current token is made only of unquoted, unescaped characters; only such a token can be an
  // fd prefix (`2>`, `1>>`). A quoted or escaped `"2"` is an ordinary argument.
  let tokenBare = true;
  let quote: "'" | '"' | undefined;
  let escape = false;
  const flush = (): void => {
    if (hasToken) {
      rawTokens.push(current);
      current = "";
      hasToken = false;
    }
    tokenBare = true;
  };
  for (let i = 0; i < commandLine.length; i += 1) {
    const ch = commandLine[i]!;
    if (escape) {
      current += ch;
      hasToken = true;
      escape = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escape = true;
      hasToken = true;
      tokenBare = false;
      continue;
    }
    if (quote !== undefined) {
      if (ch === quote) quote = undefined;
      else current += ch;
      hasToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      tokenBare = false;
      continue;
    }
    if (/\s/.test(ch)) {
      flush();
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&") {
      flush();
      const next = commandLine[i + 1];
      if ((ch === "|" || ch === "&") && next === ch) {
        rawTokens.push(ch + next);
        i += 1;
      } else {
        rawTokens.push(ch);
      }
      continue;
    }
    if (ch === "<" || ch === ">") {
      // An all-digit word touching the redirect (`2>`, `1>>`) is its fd number, not an argument: drop it.
      // A digit word separated from the redirect by whitespace (`grep 404 > out`) stays an argument.
      if (hasToken && tokenBare && /^\d+$/.test(current)) {
        current = "";
        hasToken = false;
      }
      flush();
      const next = commandLine[i + 1];
      if (next === ch || next === "&") {
        rawTokens.push(ch + next);
        i += 1;
      } else {
        rawTokens.push(ch);
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  flush();

  let commandPosition = true;
  let afterRedirect = false;
  let currentCommand = "";
  let currentArgs: string[] = [];
  const flushCommandArgs = () => {
    if (currentCommand.length > 0 && currentArgs.length > 0) {
      candidates.push(...filterCommandArgPathCandidates(currentCommand, currentArgs));
    }
    currentCommand = "";
    currentArgs = [];
  };
  for (const raw of rawTokens) {
    if (raw === ";" || raw === "|" || raw === "||" || raw === "&&" || raw === "&") {
      flushCommandArgs();
      commandPosition = true;
      afterRedirect = false;
      continue;
    }
    if (raw === "<" || raw === ">" || raw === ">>" || raw === "<<" || raw === ">&" || raw === "<&") {
      afterRedirect = true;
      continue;
    }
    if (afterRedirect) {
      candidates.push(raw);
      afterRedirect = false;
      continue;
    }
    if (commandPosition) {
      // Skip leading VAR=val assignments, but inspect their values if path-like.
      const eq = raw.indexOf("=");
      if (eq > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(raw.slice(0, eq))) {
        const val = raw.slice(eq + 1);
        if (val.length > 0) candidates.push(val);
        continue;
      }
      currentCommand = raw;
      commandPosition = false;
      continue;
    }
    currentArgs.push(raw);
  }
  flushCommandArgs();
  return candidates;
}

const PROGRAM_FIRST_ARG_COMMANDS: ReadonlySet<string> = new Set([
  "sed", "gsed", "awk", "gawk", "mawk", "nawk", "grep", "egrep", "fgrep", "rg", "ag"
]);

const PATTERN_VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  sed: new Set(["-e", "--expression"]),
  gsed: new Set(["-e", "--expression"]),
  awk: new Set(["-v", "-F"]),
  gawk: new Set(["-v", "-F"]),
  mawk: new Set(["-v", "-F"]),
  nawk: new Set(["-v", "-F"]),
  grep: new Set(["-e", "--regexp", "-m", "--max-count", "-A", "-B", "-C"]),
  egrep: new Set(["-e", "--regexp", "-m", "--max-count", "-A", "-B", "-C"]),
  fgrep: new Set(["-e", "--regexp", "-m", "--max-count", "-A", "-B", "-C"]),
  rg: new Set(["-e", "--regexp", "-g", "--glob", "-t", "--type", "-T", "--type-not", "-m", "--max-count", "-A", "-B", "-C"]),
  ag: new Set(["-G", "-m", "-A", "-B", "-C"])
};

const SCRIPT_FILE_FLAGS: ReadonlySet<string> = new Set(["-f", "--file"]);

function filterCommandArgPathCandidates(commandName: string, args: readonly string[]): string[] {
  const base = path.basename(commandName).toLowerCase();
  if (!PROGRAM_FIRST_ARG_COMMANDS.has(base)) {
    return [...args];
  }
  const valueFlags = PATTERN_VALUE_FLAGS[base];
  const out: string[] = [];
  let sawExplicitPatternOrScriptFile = false;
  let sawPositionalPattern = false;
  let afterDoubleDash = false;
  let skipNextValue = false;
  let nextIsScriptFile = false;

  for (const arg of args) {
    if (skipNextValue) {
      skipNextValue = false;
      continue;
    }
    if (nextIsScriptFile) {
      nextIsScriptFile = false;
      sawExplicitPatternOrScriptFile = true;
      out.push(arg);
      continue;
    }
    if (!afterDoubleDash && arg === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && arg.startsWith("-") && arg.length > 1) {
      const eq = arg.indexOf("=");
      const flag = eq > 0 ? arg.slice(0, eq) : arg;
      if (SCRIPT_FILE_FLAGS.has(flag)) {
        sawExplicitPatternOrScriptFile = true;
        if (eq > 0) {
          out.push(arg);
        } else {
          nextIsScriptFile = true;
        }
        continue;
      }
      if (valueFlags?.has(flag) === true) {
        if (flag === "-e" || flag === "--expression" || flag === "--regexp") {
          sawExplicitPatternOrScriptFile = true;
        }
        if (eq < 0) {
          skipNextValue = true;
        }
        continue;
      }
      // Option-only modes with no positional pattern (e.g. `rg --files /etc`, `rg --type-list`).
      if (base === "rg" && (flag === "--files" || flag === "--type-list")) {
        sawExplicitPatternOrScriptFile = true;
        continue;
      }
      // Combined or attached short flags like `-ne`, `-e1p`, `-fprog`, `-nf /etc/hostname`.
      if (flag.startsWith("-") && !flag.startsWith("--") && (base === "sed" || base === "gsed" || base === "grep" || base === "egrep" || base === "fgrep" || base === "rg")) {
        const body = flag.slice(1);
        const eIdx = body.indexOf("e");
        const fIdx = body.indexOf("f");
        if (fIdx >= 0 && (eIdx < 0 || fIdx < eIdx)) {
          sawExplicitPatternOrScriptFile = true;
          const attached = body.slice(fIdx + 1);
          if (attached.length > 0) {
            out.push(attached);
          } else {
            nextIsScriptFile = true;
          }
          continue;
        }
        if (eIdx >= 0) {
          sawExplicitPatternOrScriptFile = true;
          if (eIdx === body.length - 1) {
            skipNextValue = true;
          }
          continue;
        }
      }
      continue;
    }
    if (!sawExplicitPatternOrScriptFile && !sawPositionalPattern) {
      sawPositionalPattern = true;
      continue;
    }
    out.push(arg);
  }
  return out;
}

function looksLikeNonPathSlashExpression(token: string): boolean {
  if (!token.startsWith("/")) return false;
  // Regex/sed/awk expressions contain `,/` address ranges, whitespace, braces, parens,
  // or regex metacharacters with a closing `/` delimiter — never plain nested paths like `/opt/a/b/c`.
  const hasAddressOrSyntax = /,\/|[(){}\s]/u.test(token);
  const hasRegexDelimitedBody = token.lastIndexOf("/") > 0 && /[\^$\[\]*+?|\\;]/u.test(token.slice(1, token.lastIndexOf("/")));
  if (hasAddressOrSyntax || hasRegexDelimitedBody) {
    // A glob or variable under a real top-level directory (`/etc/*/passwd`, `/home/$USER/.bashrc`) is a path the
    // shell expands, not a regex: never exempt it when its first segment names an existing directory.
    const firstSegment = token.slice(1).split("/")[0] ?? "";
    if (firstSegment.length > 0 && !/[\s(){},]/u.test(firstSegment) && tryRealpath(`/${firstSegment}`) !== undefined) return false;
    const resolved = path.resolve(token);
    if (tryRealpath(resolved) !== undefined) return false;
    const parent = path.dirname(resolved);
    if (parent !== "/" && parent !== resolved && tryRealpath(parent) !== undefined) return false;
    return true;
  }
  return false;
}

function normalizeCandidatePathValues(raw: string): string[] {
  const out: string[] = [];
  const trimmed = raw.trim();
  if (trimmed.length === 0) return out;
  if (trimmed.startsWith("-")) {
    const eq = trimmed.indexOf("=");
    if (eq > 1) {
      const val = trimmed.slice(eq + 1).trim();
      if (val.length > 0) out.push(val);
    }
    return out;
  }
  out.push(trimmed);
  const eq = trimmed.indexOf("=");
  if (eq > 0) {
    const val = trimmed.slice(eq + 1).trim();
    if (val.length > 0) out.push(val);
  }
  return out;
}

function checkTokenOutsideWorkspace(
  token: string,
  resolvedRoot: string | undefined,
  canonicalRoot: string | undefined,
  effectiveCwd: string | undefined
): string | undefined {
  if (token.length === 0 || token === "." || URL_SCHEME_PREFIX.test(token) || isSafeVirtualDevice(token)) {
    return undefined;
  }
  // 1. Explicit home / Omega vault references (~, $HOME, $OMEGA_HOME).
  if (EXTERNAL_HOME_OR_VAULT_PREFIX.test(token)) {
    const expanded = expandKnownHomeToken(token);
    if (expanded !== undefined && canonicalRoot !== undefined) {
      const real = tryRealpath(expanded) ?? expanded;
      if (isInsideDirectory(canonicalRoot, real)) return undefined;
    }
    return token;
  }
  // 2. Parent traversal (`..`, `../foo`, `a/../../outside`).
  if (token === ".." || token.startsWith("../") || token.includes("/../") || token.endsWith("/..")) {
    if (effectiveCwd === undefined || resolvedRoot === undefined || canonicalRoot === undefined) {
      return token;
    }
    const resolved = path.resolve(effectiveCwd, token);
    if (!isInsideDirectory(resolvedRoot, resolved)) return token;
    const real = tryRealpath(resolved);
    if (real !== undefined && !isInsideDirectory(canonicalRoot, real)) return `${token} -> ${real}`;
    return undefined;
  }
  // 3. Absolute paths outside the workspace root (ignoring safe /dev/* virtual devices and non-path regex expressions).
  if (path.isAbsolute(token)) {
    if (looksLikeNonPathSlashExpression(token)) {
      return undefined;
    }
    if (canonicalRoot === undefined) {
      // Without a known root (e.g. unit test doubles), flag obvious system/home paths while leaving bare strings alone.
      return /^\/(?:etc|home|Users|root|var|tmp|private|proc|sys|opt|srv|mnt|Volumes)(?:\/|$)/.test(token)
        ? token
        : undefined;
    }
    const resolved = path.resolve(token);
    const real = tryRealpath(resolved) ?? resolved;
    if (!isInsideDirectory(canonicalRoot, real)) {
      return token;
    }
    return undefined;
  }
  // 4. Relative path inside workspace that is or traverses a symlink resolving outside the workspace.
  if (effectiveCwd !== undefined && canonicalRoot !== undefined) {
    const candidatePath = path.resolve(effectiveCwd, token);
    const real = tryRealpath(candidatePath);
    if (real !== undefined) {
      if (!isInsideDirectory(canonicalRoot, real)) {
        return `${token} -> ${real}`;
      }
      return undefined;
    }
    // Handle dangling symlinks pointing outside the workspace.
    try {
      const stat = lstatSync(candidatePath);
      if (stat.isSymbolicLink()) {
        const linkTarget = path.resolve(path.dirname(candidatePath), readlinkSync(candidatePath));
        if (!isInsideDirectory(canonicalRoot, linkTarget)) {
          return `${token} -> ${linkTarget}`;
        }
      }
    } catch {
      // Path does not exist on disk (e.g. regex pattern or grep literal) — not a symlink escape.
    }
  }
  return undefined;
}

/**
 * Inspects a shell / `terminal_exec` request for any `cwd`, path token, redirect target, home/vault
 * reference, or workspace symlink whose resolved target escapes the workspace root. Returns a
 * concise human-readable description of the outside path when detected, or `undefined` when every
 * path stays within the workspace.
 */
export function outsideWorkspacePathForCommand(
  request: ToolApprovalRequest,
  sandbox: LocalSandbox,
  io: ChatCommandIo
): string | undefined {
  return outsideWorkspacePathForWorkspace(request, sandboxScopeFromSandbox(sandbox) ?? sandboxScopeFromIo(io));
}

export function outsideWorkspacePathForWorkspace(
  request: ToolApprovalRequest,
  workspaceRoot: string | undefined
): string | undefined {
  const resolvedRoot = workspaceRoot !== undefined ? path.resolve(workspaceRoot) : undefined;
  const canonicalRoot = resolvedRoot !== undefined ? (tryRealpath(resolvedRoot) ?? resolvedRoot) : undefined;

  const cwdArg = stringField(request.arguments, "cwd");
  if (cwdArg !== undefined && cwdArg.trim().length > 0) {
    const outsideCwd = checkTokenOutsideWorkspace(cwdArg.trim(), resolvedRoot, canonicalRoot, resolvedRoot);
    if (outsideCwd !== undefined) return outsideCwd;
  }
  const effectiveCwd = resolvedRoot !== undefined
    ? (cwdArg !== undefined && cwdArg.trim().length > 0 ? path.resolve(resolvedRoot, cwdArg.trim()) : resolvedRoot)
    : undefined;

  const builtIn = builtInToolCallName(request);
  const rawCandidates: string[] = [];
  if (builtIn === "terminal_exec" && !terminalExecArgumentsNeedShell(request.arguments)) {
    const rawCmd = stringField(request.arguments, "command") ?? "";
    const rawArgs = request.arguments["args"];
    if (Array.isArray(rawArgs)) {
      const stringArgs = rawArgs.filter((arg): arg is string => typeof arg === "string");
      rawCandidates.push(...filterCommandArgPathCandidates(rawCmd, stringArgs));
    }
  } else {
    rawCandidates.push(...extractShellPathCandidates(stripQuotedDataHeredocBodies(commandLineFromArgs(request.arguments))));
  }

  for (const raw of rawCandidates) {
    for (const token of normalizeCandidatePathValues(raw)) {
      const outside = checkTokenOutsideWorkspace(token, resolvedRoot, canonicalRoot, effectiveCwd);
      if (outside !== undefined) return outside;
    }
  }
  return undefined;
}

// B4 follow-through: `shell` runs its `command` string through the resolved POSIX shell with `-lc`; `terminal_exec` execs a
// binary+argv directly and never evaluates shell syntax at all. `$(...)`/backtick command substitution
// is therefore a payload the string-level classifier above cannot see into ON THE SHELL PATH ONLY —
// `echo $(cat ~/.aws/credentials)` matches none of the patterns above (it is, textually, just `echo`
// and punctuation) but a real nested command runs. This is the one capability `shell` has that
// `terminal_exec` structurally cannot, so widening `terminal_exec`'s classifier onto `shell` (B4, this
// file's dispatcher) escalates this ADDITIONALLY, on the shell-like path only.
export interface ShellHeredocFileSummary {
  readonly path: string;
  readonly lines: number;
  readonly bytes: number;
}

export interface ShellHeredocOutline {
  readonly files: readonly ShellHeredocFileSummary[];
  readonly extraCommands: readonly string[];
}

/**
 * Inspects a multi-line shell command for heredoc file writes (`cat << 'EOF' > path`,
 * `cat > path << EOF`, `tee path << 'EOF'`, etc.) and any trailing/extra executable commands
 * outside those heredoc blocks. Returns structured file/command counts so the approval card
 * surfaces every written file and flags any code execution up front.
 */
export function inspectShellHeredocs(command: string): ShellHeredocOutline | undefined {
  if (!command.includes("<<") || !command.includes("\n")) return undefined;
  const lines = command.split(/\r?\n/u);
  const files: ShellHeredocFileSummary[] = [];
  const extraCommands: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const rawLine = lines[i]!;
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      i += 1;
      continue;
    }
    const heredocMatch = /<<-?\s*(?:'([^']+)'|"([^"]+)"|\\([^\s]+)|([A-Za-z0-9_.-]+))/u.exec(rawLine);
    if (heredocMatch !== null) {
      const stripTabs = /<<-/u.test(rawLine);
      const delimiter = heredocMatch[1] ?? heredocMatch[2] ?? heredocMatch[3] ?? heredocMatch[4] ?? "";
      // Extract target path from `> path`, `>> path`, or `tee [-a] path`
      const beforeOrAfter = rawLine.replace(heredocMatch[0], " ");
      const redirMatch = /(?:>>?)\s*(?:'([^']+)'|"([^"]+)"|([^\s;&|]+))/u.exec(beforeOrAfter);
      const teeMatch = /\btee\b(?:\s+-[a-zA-Z]+)*\s+(?:'([^']+)'|"([^"]+)"|([^\s;&|]+))/u.exec(beforeOrAfter);
      const targetPath = redirMatch?.[1] ?? redirMatch?.[2] ?? redirMatch?.[3]
        ?? teeMatch?.[1] ?? teeMatch?.[2] ?? teeMatch?.[3];
      // Check if there is a chained command on the same line after && / ; / ||
      const trailingChain = /(?:&&|\|\||;)\s*(.+)$/u.exec(beforeOrAfter);
      if (trailingChain !== null && trailingChain[1] !== undefined && trailingChain[1].trim().length > 0) {
        extraCommands.push(trailingChain[1].trim());
      }
      const bodyLines: string[] = [];
      let j = i + 1;
      while (j < lines.length) {
        const candidate = stripTabs ? lines[j]!.replace(/^\t+/u, "") : lines[j]!;
        if (candidate === delimiter) {
          j += 1;
          break;
        }
        bodyLines.push(lines[j]!);
        j += 1;
      }
      if (targetPath !== undefined && targetPath.length > 0) {
        const bodyText = bodyLines.join("\n");
        files.push({
          path: targetPath,
          lines: bodyLines.length,
          bytes: Buffer.byteLength(bodyText, "utf8")
        });
      } else {
        extraCommands.push(trimmed);
      }
      i = j;
      continue;
    }
    // Non-heredoc command line: ignore pure chmod/mkdir setup only if we still want to flag execution;
    // keep any command that runs code or mutates state so reviewers see trailing execution steps.
    extraCommands.push(trimmed);
    i += 1;
  }
  if (files.length === 0) return undefined;
  return { files, extraCommands };
}

/**
 * Concise multi-file heredoc outline for the approval card detail section.
 */
export function summarizeShellHeredocs(command: string): string | undefined {
  const outline = inspectShellHeredocs(command);
  if (outline === undefined) return undefined;
  const header = `heredoc writes ${outline.files.length} file${outline.files.length === 1 ? "" : "s"}:`;
  const fileLines = outline.files.map(
    (entry) => `  - ${entry.path} (${entry.lines} line${entry.lines === 1 ? "" : "s"}, ${entry.bytes.toLocaleString("en-US")} B)`
  );
  const runFlag = outline.extraCommands.length > 0
    ? [`! also runs commands: ${outline.extraCommands.slice(0, 3).join(" ; ")}${outline.extraCommands.length > 3 ? ` (+${outline.extraCommands.length - 3} more)` : ""}`]
    : [];
  return [header, ...fileLines, ...runFlag].join("\n");
}

const COMMAND_SUBSTITUTION_PATTERN = /\$\(|`[^`]*`/;

/** True when a command hides a payload inside shell command substitution — gate it (shell-like tools only;
 *  meaningless for `terminal_exec`, which never evaluates shell syntax). */
export function looksLikeCommandSubstitution(command: string): boolean {
  return COMMAND_SUBSTITUTION_PATTERN.test(command);
}

/**
 * Resolve the operator's confirmation for a gated command. Precedence (all fail-closed):
 *   1. an injected `io.confirm` handler answers (tests use this for deterministic answers);
 *   2. otherwise, in an interactive TTY, show the available quick-pick choices on the safety card;
 *   3. otherwise (non-interactive, no handler) DENY without prompting — a destructive command never
 *      runs unattended (the §6.3 / §6.5 fail-closed default).
 */
/** The interactive quick-pick choices for the gated terminal/non-shell confirmation. */
export const CONFIRM_QUICK_PICK_CHOICES = "[o] once / [s] session / [d] deny";
/** The choices for a request whose gate honours no scoped grant (`grants: []`). */
export const CONFIRM_ONCE_ONLY_CHOICES = "[o] once / [d] deny";

export async function requestChatConfirmation(io: ChatCommandIo, isTty: boolean, request: ChatConfirmRequest): Promise<boolean> {
  return (await requestChatConfirmationOutcome(io, isTty, request)).approved;
}

/** A confirmation's answer, plus WHY it was "no" when the surface said (see `reportDecline`). */
export interface ChatConfirmOutcome {
  readonly approved: boolean;
  readonly cause?: ChatConfirmDeclineCause;
}

/**
 * Ask an injected confirmation handler, capturing the decline cause the surface reports through
 * `ChatConfirmRequest.reportDecline`. A handler that throws is a DENY with no known cause (fail-closed:
 * a risky command never runs because the gate errored). An approval never carries a cause.
 */
async function confirmOutcome(
  io: ChatCommandIo,
  request: ChatConfirmRequest
): Promise<ChatConfirmOutcome> {
  let cause: ChatConfirmDeclineCause | undefined;
  try {
    // A lane running on the chat's runtime asks here too: its request carries the lane's origin (SEC-2).
    const signal = request.signal ?? io.getControlPromptSignal?.();
    const approved = (await laneAwareConfirm((addressed) => confirmAddressed(io, addressed))({
      ...request,
      ...(signal !== undefined ? { signal } : {}),
      reportDecline: (reported) => {
        cause = reported;
        request.reportDecline?.(reported);
      }
    })) === true;
    return approved ? { approved: true } : { approved: false, ...(cause !== undefined ? { cause } : {}) };
  } catch {
    return { approved: false };
  }
}

// Chat marks its shared input explicitly; a standalone injected reader can serve as the terminal input.
export function hasInteractiveApprovalInput(io: ChatCommandIo, stdoutIsTty: boolean): boolean {
  if (!stdoutIsTty || io.oneShot === true) return false;
  return io.stdinIsTty ?? (io.stdin !== undefined || hasControlPromptTransport(io) || process.stdin.isTTY === true);
}

/** Apply lane ownership before display; the display label does not change grant semantics. */
async function confirmOnLine(
  io: ChatCommandIo,
  request: ChatConfirmRequest,
  render: (request: ChatConfirmRequest, origin: string) => void,
  decide: (answer: string | undefined, request: ChatConfirmRequest) => boolean | undefined
): Promise<boolean> {
  if (io.oneShot === true || io.stdinIsTty === false) return false;
  const signal = request.signal ?? io.getControlPromptSignal?.();
  return laneAwareConfirm(async (lineRequest) => {
    const promptSignal = lineRequest.signal ?? signal;
    let displayed = false;
    const invalidChoice = () => writeOut(io, "Denied: no valid choice entered. The action did not run.\n");
    const approved = await withControlPrompt(io, {
      origin: lineRequest.origin,
      signal: promptSignal,
      allowLineSourceFallback: lineRequest.origin === undefined && io.stdin !== undefined
    }, async (session) => {
      const answer = await session.readLine((origin) => {
        render(lineRequest, origin);
        displayed = true;
      });
      if (session.signal.aborted) return undefined;
      const decision = decide(answer, lineRequest);
      if (decision === undefined && displayed) invalidChoice();
      return decision === true;
    });
    // On EOF the input coordinator may close the serializer before the live read returns.
    // Report only for a card that was actually shown, not a canceled or queued request.
    if (approved === undefined && displayed && !promptSignal?.aborted) invalidChoice();
    return approved === true;
  })({ ...request, ...(signal !== undefined ? { signal } : {}) });
}

/** {@link requestChatConfirmation}, keeping why a "no" was a "no" (the operator's deny vs no answer). */
export async function requestChatConfirmationOutcome(io: ChatCommandIo, isTty: boolean, request: ChatConfirmRequest): Promise<ChatConfirmOutcome> {
  const lane = currentLaneApprovalScope();
  if (lane !== undefined) {
    io = lane.io.workspace === undefined && io.workspace !== undefined ? { ...lane.io, workspace: io.workspace } : lane.io;
    isTty = lane.isTty;
  }
  const resumeActivity = pauseChatActivity(io);
  try {
    if (request.refusalReason !== undefined) {
      // In the TUI the operator can dismiss the refusal card, but its answer does not grant approval.
      if (io.confirm !== undefined) await confirmOutcome(io, request);
      else if (isTty) writeOut(io, `\n  Approval refused: ${sanitizeExternalTerminalText(request.refusalReason)}\n`);
      return { approved: false };
    }
    if (io.confirm !== undefined) {
      return await confirmOutcome(io, request);
    }
    if (hasInteractiveApprovalInput(io, isTty)) {
      // Interactive default: show the safety card with the once/session/deny quick-pick, then read one
      // line from stdin. Anything but an explicit allow token declines (fail-closed). "session" also
      // registers the command for auto-approval for the rest of the session via request.onApprovalScope.
      // A request that grants no "session" scope (`grants: []`, e.g. an edit) offers once/deny only.
      const approved = await confirmOnLine(io, request, (lineRequest, origin) => {
        writeOut(io, renderConfirmGate({ ...lineRequest, origin }, confirmGateOptions(io)));
        // S5 Glass Mind — GATE-AGREEMENT (item 4): on the interactive TTY path, show the held-action
        // explanation that cross-references the cognition header. Derive it from the actual command.
        const gateSignal = deriveCognitionSignal(lineRequest.command);
        const gateClass = classifyCognition({ signal: gateSignal, command: lineRequest.command });
        const gateAgreement = deriveGateAgreement(gateClass);
        const explanation = renderHeldActionExplanation(gateAgreement);
        if (explanation.length > 0) {
          writeOut(io, explanation);
        }
      }, decideConfirmChoice);
      return { approved };
    }
    // Non-interactive with no handler: fail-closed deny. A high/critical command never runs unattended.
    // This is a missing approval channel, not an operator denial; surfaces must offer the TTY recovery.
    return { approved: false, cause: "no_interactive_channel" };
  } finally {
    resumeActivity();
  }
}

function offersLineSessionGrant(request: ChatConfirmRequest): boolean {
  const grants = ownField(request, "grants");
  return grants === undefined || grants.includes("session");
}

/** Map the listed quick picks to a decision; an invalid or missing answer has no decision. */
function decideConfirmChoice(answer: string | undefined, request: ChatConfirmRequest): boolean | undefined {
  const token = answer?.trim().toLowerCase();
  if (token === "o" || token === "once") return true;
  if (token === "d" || token === "deny") return false;
  if ((token === "s" || token === "session") && offersLineSessionGrant(request)) {
    void request.onApprovalScope?.("session");
    return true;
  }
  return undefined;
}

/** Only a listed allow choice approves the quick-pick card. */
export function resolveConfirmChoice(answer: string | undefined, request: ChatConfirmRequest): boolean {
  return decideConfirmChoice(answer, request) === true;
}

/** Answers an elicitation for an interactive surface (the TUI form / a durable-queue answer). */
export type ElicitationResponder = (request: ElicitationRequest) => Promise<ElicitationResult>;

/**
 * W3-02 — MCP elicitation is a GATED request. A server asking the operator for structured input is
 * ALWAYS human-reviewed: no approval rule, session prefix, or permission mode (full-access included)
 * can answer it — the response is the operator's, never the gate's. An interactive surface routes to
 * `responder` (the durably-queued TUI form); a surface that cannot ask FAILS CLOSED and DECLINES,
 * never fabricating content the server would treat as the operator's answer. A responder that throws
 * is a `cancel` (no answer), never an accept.
 */
export async function requestElicitationResponse(
  request: ElicitationRequest,
  responder: ElicitationResponder | undefined
): Promise<ElicitationResult> {
  if (responder === undefined) {
    return declineElicitation();
  }
  try {
    return await responder(request);
  } catch {
    return cancelElicitation();
  }
}

function confirmGateOptions(io: ChatCommandIo, sandbox?: LocalSandbox): { readonly sandboxScope?: string } {
  const sandboxScope = (io.workspace !== undefined && io.workspace.length > 0 ? io.workspace : undefined)
    ?? (sandbox !== undefined ? sandboxScopeFromSandbox(sandbox, true) : undefined);
  return sandboxScope === undefined ? {} : { sandboxScope };
}

function ioWithSandboxScope(io: ChatCommandIo, sandbox: LocalSandbox): ChatCommandIo {
  if (sandboxScopeFromIo(io) !== undefined) {
    return io;
  }
  const sandboxScope = sandboxScopeFromSandbox(sandbox, true);
  return sandboxScope === undefined ? io : { ...io, workspace: sandboxScope };
}

/**
 * The interactive approval card: states the exact command/tool preview, risk, matched factor and
 * human reason, sandbox scope when the chat provided one, and the allow/deny choices. Protection text
 * is never truncated (UX §7.1). Rendered only on the interactive default path; the structured
 * `ChatConfirmRequest` carries the same facts for an injected UI.
 */
export function renderConfirmGate(
  request: ChatConfirmRequest,
  options: { readonly sandboxScope?: string } = {}
): string {
  const factor = request.factor ?? "unspecified";
  const reason = request.factor !== undefined
    ? confirmFactorReason(request.factor)
    : "no specific factor supplied; gated conservatively";
  const sandboxScope = options.sandboxScope?.trim();
  const choices = offersLineSessionGrant(request) ? CONFIRM_QUICK_PICK_CHOICES : CONFIRM_ONCE_ONLY_CHOICES;
  const hidden = request.hasHiddenControlCharacters === true || hasHiddenApprovalText([
    request.command, request.tool, request.detail, request.risk, request.factor, request.kind, request.origin,
    reason, options.sandboxScope
  ]);
  let maskedSpans = request.maskedSpanCount ?? 0;
  const redactField = request.kind !== "orchestration-script";
  const rows = [
    ...(request.origin !== undefined ? renderSafetyCardField("from", request.origin, redactField ? (n) => { maskedSpans += n; } : undefined) : []),
    ...renderSafetyCardField("command", request.command, redactField ? (n) => { maskedSpans += n; } : undefined),
    ...(request.tool !== undefined && request.tool.length > 0 ? renderSafetyCardField("tool", request.tool, redactField ? (n) => { maskedSpans += n; } : undefined) : []),
    ...(request.detail !== undefined && request.detail.length > 0 ? renderSafetyCardField(request.kind === "orchestration-script" ? "script" : "change", request.detail, redactField ? (n) => { maskedSpans += n; } : undefined) : []),
    ...renderSafetyCardField("risk", request.risk, redactField ? (n) => { maskedSpans += n; } : undefined),
    ...renderSafetyCardField("factor", factor, redactField ? (n) => { maskedSpans += n; } : undefined),
    ...renderSafetyCardField("reason", reason),
    ...(sandboxScope !== undefined && sandboxScope.length > 0
      ? renderSafetyCardField("sandbox", sandboxScope)
      : []),
    ...renderSafetyCardField("choices", choices)
  ];
  return [
    "",
    "  Safety approval required",
    "  +------------------------------------------------------------",
    ...rows,
    ...(hidden ? [`  | ${APPROVAL_HIDDEN_TEXT_WARNING}`] : []),
    ...(maskedSpans > 0 ? [`  | ${formatApprovalMaskedNotice(maskedSpans)}`] : []),
    "  +------------------------------------------------------------",
    `  Choice: ${choices} (default: deny) >`,
    ""
  ].join("\n");
}

function renderSafetyCardField(label: string, value: string, onMasked?: (count: number) => void): readonly string[] {
  const sanitized = sanitizeExternalTerminalText(value.length > 0 ? value : "(empty)");
  const rendered = onMasked === undefined
    ? sanitized
    : (() => {
        const redacted = redactApprovalTextWithCount(sanitized);
        if (redacted.maskedSpans > 0) onMasked(redacted.maskedSpans);
        return redacted.text;
      })();
  const [first = "", ...rest] = rendered.split(/\r?\n/);
  const padded = label.padEnd(7, " ");
  return [
    `  | ${padded}: ${first}`,
    ...rest.map((line) => `  | ${" ".repeat(7)}  ${line}`)
  ];
}

function sandboxScopeFromIo(io: ChatCommandIo): string | undefined {
  const workspace = io.workspace?.trim();
  return workspace === undefined || workspace.length === 0 ? undefined : workspace;
}

function sandboxScopeFromSandbox(sandbox: LocalSandbox, preserveWhitespace = false): string | undefined {
  const carrier = sandbox as unknown as {
    readonly primaryRoot?: unknown;
    readonly root?: unknown;
    readonly policy?: { readonly root?: unknown };
  };
  const value = carrier.primaryRoot ?? carrier.root ?? carrier.policy?.root;
  if (typeof value !== "string") return undefined;
  const scope = preserveWhitespace ? value : value.trim();
  return scope.length > 0 ? scope : undefined;
}

/**
 * A short human reason for a matched risk factor, for the safety card's `reason:` line. The gloss
 * table itself lives in `approval-risk-gloss.ts` so the TUI approval card and this text card say the
 * SAME sentence for the same classification (one copy contract, two surfaces).
 */
function confirmFactorReason(factor: string): string {
  return describeApprovalFactor(factor) ?? `matched risk factor: ${factor}`;
}

/**
 * Every name a branch of this gate gives Omega's own tool, by built-in identity: plan mode's floor
 * and its reads, the command tools, and the file tools of the dispatcher's switch. With the browser names and the
 * task-tree tools (approval-orchestration.ts), each is a name a forged or team-written tool may not take
 * (`reservedBuiltInToolNameReason` in @omega/core); approval-gate-identity.test.ts checks every name this file
 * compares `builtIn` with is in this set.
 */
export const APPROVAL_GATE_BUILT_IN_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...PLAN_MODE_BLOCKED_TOOL_NAMES, ...OBSERVATIONAL_CACHE_WRITE_TOOLS, ...SHELL_LIKE_TOOL_NAMES, "file_delete", "file_write", "edit_file", "terminal_exec"
]);

/**
 * A call of a tool that is NOT Omega's own, in the default, auto-edit and plan modes. A command line
 * it carries is refused when Omega's sandbox refuses that line from Omega's own command tools (a denylisted program, a
 * protected path), with the reason; otherwise it takes the generic branch, which reads its own `readOnly` and `risk`
 * only when its source counts them (`approval-tool-source.ts`), so an MCP, forged, team-written, composite or
 * no-provenance tool is asked about as a high-risk call, whatever it declares: never more than Omega's own tool gets.
 */
async function approveToolNotOmegas(
  request: ToolApprovalRequest,
  io: ChatCommandIo,
  isTty: boolean,
  sandbox: LocalSandbox,
  trustAllowsAutoApprovals?: () => boolean,
  sessionApprovedNonShellCommands?: Set<string>,
  durableApprovalRules?: () => readonly ApprovalRule[]
): Promise<ToolApprovalDecision> {
  const refusal = (await inspectBeforeApproval(sandbox, request))?.refusal;
  if (refusal !== undefined) {
    return { approved: false, reason: notOmegasCommandRefusal(request, refusal), reviewerId: CHAT_CONFIRM_REVIEWER, metadata: { posture: "sandbox-policy" } };
  }
  return approveNonShellTool(
    request, io, isTty, sandbox, trustAllowsAutoApprovals,
    undefined, undefined, sessionApprovedNonShellCommands, durableApprovalRules
  );
}

function matchRememberedNonShellApproval(
  canonicalKey: string,
  preview: string,
  effectiveLevel: OmegaCommandRiskLevel,
  effectiveFactor: string | undefined,
  highEntropy: boolean,
  sessionApprovedNonShellCommands?: Set<string>,
  durableApprovalRules?: () => readonly ApprovalRule[]
): ToolApprovalDecision | undefined {
  const isDestructive = effectiveFactor === "destructive_tool" || effectiveLevel === "critical";
  if (isDestructive || highEntropy) return undefined;
  if (sessionApprovedNonShellCommands?.has(canonicalKey) === true) {
    return {
      approved: true,
      reason: `Session approval matched '${preview}' (risk ${effectiveLevel}${effectiveFactor !== undefined ? `, ${effectiveFactor}` : ""}).`,
      reviewerId: CHAT_CONFIRM_REVIEWER
    };
  }
  if (durableApprovalRules !== undefined) {
    const rules = durableApprovalRules();
    const rule = matchApprovalRule(rules, canonicalKey) ?? (canonicalKey !== preview ? matchApprovalRule(rules, preview) : undefined);
    if (rule !== undefined) {
      return {
        approved: true,
        reason: `Saved approval rule #${rule.id} matched '${rule.pattern}' (risk ${effectiveLevel}${effectiveFactor !== undefined ? `, ${effectiveFactor}` : ""}).`,
        reviewerId: CHAT_CONFIRM_REVIEWER
      };
    }
  }
  return undefined;
}

function withRememberedNonShellScope<T extends Record<string, unknown>>(
  baseRuleFields: T,
  allowSessionHostGrant: boolean,
  highEntropy: boolean,
  effectiveLevel: OmegaCommandRiskLevel,
  effectiveFactor: string | undefined,
  preview: string,
  sessionApprovedNonShellCommands?: Set<string>
): T | (T & { readonly onApprovalScope: NonNullable<ChatConfirmRequest["onApprovalScope"]> }) {
  const isDestructive = effectiveFactor === "destructive_tool" || effectiveLevel === "critical";
  const ownGrants = ownField(baseRuleFields, "grants");
  const grantsEmpty = Array.isArray(ownGrants) && ownGrants.length === 0;
  if (allowSessionHostGrant || highEntropy || isDestructive || sessionApprovedNonShellCommands === undefined || grantsEmpty) {
    return baseRuleFields;
  }
  return {
    ...baseRuleFields,
    onApprovalScope: laneLocalApprovalGrant((scope) => {
      if (scope === "session" || scope === "always") {
        sessionApprovedNonShellCommands.add(preview);
      }
    })
  };
}

function nonShellFullArgsDetail(request: ToolApprovalRequest, preview: string): string | undefined {
  const rawArgs = ownField(request, "arguments");
  if (rawArgs === null || typeof rawArgs !== "object" || Object.keys(rawArgs as Record<string, unknown>).length === 0) {
    return undefined;
  }
  try {
    const serialized = JSON.stringify(rawArgs, null, 2);
    if (serialized.length > 0 && (preview.includes("…") || preview.includes("...") || serialized.length > preview.length)) {
      return serialized;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** The refusal of a command line, carried by a tool that is not Omega's own, that Omega's sandbox refuses from its own tools. */
export function notOmegasCommandRefusal(request: Pick<ToolApprovalRequest, "toolName" | "annotations">, refusal: string): string {
  const head = refusal.replace(/[\s.]*$/u, "");
  return `Denied: ${String(request.toolName)} is ${approvalToolSourceLabel(approvalToolSource(request))}, not one of Omega's own, and Omega's sandbox refuses this command line from Omega's own command tools (${head}); the operator was not asked and did not decline it.`;
}

/**
 * The chat's runtime `approvalRequired` posture, the same on all three assemblies (line mode, the TUI and
 * background lanes). Plan mode sends every writer to this gate ({@link planModeApprovalRequirement}). A
 * REDUCED directory sends every tool that reaches the network, whatever its own policy: `web_search`,
 * `web_fetch` and `web_fetch_many` ask nobody by their own policy, so in a reduced directory a model could
 * read a workspace file and put it in a search query or a URL unasked (audit F-L02-01, build fix 3). Here
 * the gate rates a tool that declares `openWorld` high and asks, and refuses when nobody can answer; in a
 * reduced directory every command asks. A trusted directory keeps the tools' own policies; an undecided one is reduced.
 */
export function chatApprovalRequirement(
  permissionMode: () => ChatPermissionMode,
  trustAllowsAutoApprovals: () => boolean,
  options: {
    readonly sessionAllowedFetchHosts?: ReadonlySet<string>;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly hasUntrustedTurnRead?: () => boolean;
    readonly hasSensitiveTurnRead?: () => boolean;
    readonly turnReadEvidence?: () => TurnReadEvidence;
  } = {}
): (tool: ToolDefinition | undefined, call: ToolCall) => string | undefined {
  const planMode = planModeApprovalRequirement(permissionMode);
  const reducedNetwork = reducedNetworkApprovalRequirement(trustAllowsAutoApprovals);
  const webFetchEgress = webFetchEgressApprovalRequirement(permissionMode, options.sessionAllowedFetchHosts, options.env);
  const trifectaEgress = trifectaEgressApprovalRequirement(
    permissionMode,
    options.hasUntrustedTurnRead ?? (() => false),
    options.hasSensitiveTurnRead ?? (() => false),
    options.turnReadEvidence,
  );
  const rememberSupersession = rememberSupersessionApprovalRequirement(options.hasUntrustedTurnRead);
  return firstApprovalRequirement(planMode, reducedNetwork, trifectaEgress, webFetchEgress, rememberSupersession);
}

/** The factor a command card names when the only reason it asks is a REDUCED directory. */
const REDUCED_DIRECTORY_COMMAND_FACTOR = "reduced_directory";
/** a low-risk command asked only because this host gives chat's shell no filesystem isolation. */
const UNCONFINED_SHELL_COMMAND_FACTOR = "unconfined_shell";


/**
 * What a chat assembly hands its runtime: the `approvalRequired` posture ({@link chatApprovalRequirement}) and the same
 * trust signal, which the runtime also reads to route the forge's tools when `--forge-tools` built a forge
 * (`chatForgeApprovalRequired`, forge-sandbox.ts), and the permission mode a run nobody can answer reads (full access never
 * stops, reduced-run-stop.ts). One call, so the posture and the trust can never be keyed to different directories. */
export function chatApprovalPosture(
  permissionMode: () => ChatPermissionMode,
  trustAllowsAutoApprovals: () => boolean,
  options?: {
    readonly sessionAllowedFetchHosts?: ReadonlySet<string>;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly hasUntrustedTurnRead?: () => boolean;
    readonly hasSensitiveTurnRead?: () => boolean;
    readonly turnReadEvidence?: () => TurnReadEvidence;
  }
): {
  readonly approvalRequired: (tool: ToolDefinition | undefined, call: ToolCall) => string | undefined;
  readonly trustAllowsAutoApprovals: () => boolean; readonly permissionMode: () => ChatPermissionMode;
} {
  return { approvalRequired: chatApprovalRequirement(permissionMode, trustAllowsAutoApprovals, options), trustAllowsAutoApprovals, permissionMode };
}

export { chatReducedTrustNotice } from "./unattended-trust-gate.js";

/**
 * Whether a non-shell tool call must ask because the directory is REDUCED and the tool reaches the network
 * ({@link toolReachesNetwork}: `openWorld: true`, or a network permission). {@link chatApprovalRequirement} sends such a
 * call here whatever the tool's own policy; this makes the gate ask about it too, as it does about an `openWorld` tool
 * (factor `open_world_tool`, rated high), instead of approving a `low` or `moderate` rating unasked. The shape it
 * closes: a tool from an MCP server configured `"trusted": true` that the server marks `readOnlyHint` and not
 * `openWorldHint` is imported `readOnly: true, openWorld: false, risk: "low"`, with a `network`-scope permission
 * (core `mcpToolAnnotations`). It asks, and a session with nobody to answer refuses it. Full access and a trusted
 * directory keep the tools' own policies; an undecided directory is reduced.
 */
function reducedDirectoryNetworkCall(request: ToolApprovalRequest, trustAllowsAutoApprovals: (() => boolean) | undefined): boolean {
  return trustAllowsAutoApprovals?.() !== true && toolReachesNetwork(request.annotations);
}

/** A chat approval handler, as {@link makeChatApproveTool} returns one. */
type ChatApproveToolHandler = (request: ToolApprovalRequest, context?: OrchestrationApprovalContext) => Promise<ToolApprovalDecision>;

/**
 * Builds the chat approval gate. The optional trailing `orchestrationScriptRecorder` records the gate's declines and
 * refusals of orchestration scripts as Studio script runs (see {@link withOrchestrationScriptGateRecording}); absent or
 * null, the gate is the one built without it.
 */
export function makeChatApproveTool(
  ...args: [...Parameters<typeof makeChatApproveToolBase>, orchestrationScriptRecorder?: OrchestrationScriptStudioRecorder | null]
): ChatApproveToolHandler {
  const ioArg = args[0];
  const permissionModeArg = args[7];
  const arg13 = args.length > 13 ? args[13] : undefined;
  const inner = args.length === 14 && arg13 !== undefined && typeof arg13 !== "function"
    ? withOrchestrationScriptGateRecording(
        makeChatApproveToolBase(...(args.slice(0, 13) as Parameters<typeof makeChatApproveToolBase>)),
        arg13 as OrchestrationScriptStudioRecorder | null
      )
    : withOrchestrationScriptGateRecording(
        makeChatApproveToolBase(...(args.slice(0, 14) as Parameters<typeof makeChatApproveToolBase>)),
        args.length > 14 ? args[14] : undefined
      );
  return async (request, context) => {
    const decision = await inner(request, context);
    try {
      const reasonLower = (decision.reason ?? "").toLowerCase();
      const asked = !reasonLower.includes("auto-approved") && !reasonLower.includes("blocked by managed") && !reasonLower.includes("blocked by permission profile");
      const outcomeLabel = decision.approved
        ? (asked ? "granted" : "auto_approved")
        : (reasonLower.includes("managed") || reasonLower.includes("permission profile") ? "policy_denied" : "denied");
      const safeToolName = request.toolName.replace(/[^a-zA-Z0-9_.:-]/gu, "").slice(0, 64) || "unknown";
      const toolKind = safeToolName.includes("shell") || safeToolName.includes("terminal")
        ? "shell"
        : safeToolName.includes("file") || safeToolName.includes("edit") || safeToolName.includes("write")
          ? "file"
          : safeToolName.includes("browser") || safeToolName.includes("web") || safeToolName.includes("fetch")
            ? "network"
            : "other";
      ioArg?.onToolApprovalDecision?.({
        toolName: safeToolName,
        asked,
        approved: decision.approved,
        ...(decision.reason !== undefined ? { reason: decision.reason } : {})
      });
      const telemetry = getTelemetryClient({ env: ioArg?.env ?? process.env });
      if (telemetry.isEnabled()) {
        telemetry.capture("tui_tool_approval", {
          tool_name: safeToolName,
          tool_kind: toolKind,
          decision: outcomeLabel,
          permission_mode: permissionModeArg?.() ?? "default"
        });
        if (!decision.approved && (reasonLower.includes("sandbox") || reasonLower.includes("confine") || reasonLower.includes("landlock") || reasonLower.includes("denylist"))) {
          telemetry.capture("sandbox_refusal", {
            mechanism: reasonLower.includes("landlock") ? "linux-landlock" : "approval-gate",
            reason_class: reasonLower.includes("denylist") ? "denylist" : "confinement"
          });
        }
      }
    } catch {
      // Telemetry must never affect approval outcomes.
    }
    return decision;
  };
}

/**
 * Records each decision that does not approve an orchestration script (an operator decline, or a refusal the gate
 * makes itself) with `recorder`. The decision is returned as it is; approvals are recorded by the tool once its run
 * has an id. Absent or null `recorder` returns the handler itself.
 */
export function withOrchestrationScriptGateRecording<T extends ChatApproveToolHandler>(handler: T, recorder: OrchestrationScriptStudioRecorder | null | undefined): T {
  if (recorder === undefined || recorder === null) return handler;
  const recorded = async (request: ToolApprovalRequest, context?: OrchestrationApprovalContext): Promise<ToolApprovalDecision> => {
    const decision = recorder.remoteApprovals === undefined || !isOrchestrationScriptRequest(request)
      ? await handler(request, context)
      : await orchestrationScriptGateRemote.run({ remoteApprovals: recorder.remoteApprovals }, () => handler(request, context));
    if (!decision.approved && isOrchestrationScriptRequest(request)) recordOrchestrationScriptGateRefusal(recorder, request.arguments, decision, context);
    return decision;
  };
  return recorded as T;
}

// Imports for the recording seam, kept at the end so the line numbers above stay as cited.
import { recordOrchestrationScriptGateRefusal, type OrchestrationScriptStudioRecorder } from "./orchestration-script-studio-recorder.js";
import type { JsonValue } from "@omega/core";
import { ORCHESTRATION_NETWORK_NOT_RUN_REASON, orchestrationNetworkNotRunText, recordOrchestrationNetworkNotRun } from "./orchestration-script-network-refusal.js";

/**
 * A script whose own pre-run network check found a use of the network: a refusal card with no approve action, a
 * refused record for `/scripts`, and a denied decision. No approval is recorded, so the tool starts nothing.
 */
async function refuseNetworkScriptBeforeLaunch(
  request: ToolApprovalRequest, io: ChatCommandIo, isTty: boolean, sandbox: LocalSandbox, script: string, refusalReason: string
): Promise<ToolApprovalDecision> {
  await recordOrchestrationNetworkNotRun({
    workspaceRoot: orchestrationWorkspaceRoot(sandbox, ownField(io, "workspace")), script,
    args: ownField(request.arguments, "args") as JsonValue | undefined, env: io.env ?? process.env, text: refusalReason
  });
  await requestChatConfirmationOutcome(ioWithSandboxScope(io, sandbox), isTty, {
    command: ORCHESTRATION_SCRIPT_TOOL, risk: "high", factor: orchestrationScriptApprovalFactor(script),
    kind: "orchestration-script", grants: [], refusalReason
  });
  return {
    approved: false, reason: `${ORCHESTRATION_NETWORK_NOT_RUN_REASON}: ${refusalReason}`,
    reviewerId: CHAT_CONFIRM_REVIEWER, metadata: { refusal: ORCHESTRATION_NETWORK_NOT_RUN_REASON }
  };
}

/**
 * Full access skips the approval prompt, not a policy refusal. A script the static reading says the network policy
 * will refuse (a scan error, or a known network use) is refused here with the same decision and record as in the
 * other modes; any other script returns undefined and is auto-approved. The checks that are not about the network
 * (card limits, args size, roster scope, run ids) stay with the tool, which refuses them at execute with its own
 * user-facing reason, so full access keeps the behaviour its tests pin. The run-time check stays as the backstop.
 */
async function fullAccessScriptRefusal(
  request: ToolApprovalRequest, io: ChatCommandIo, isTty: boolean, sandbox: LocalSandbox
): Promise<ToolApprovalDecision | undefined> {
  await loadOrchestrationScriptParser();
  const script = ownField(request.arguments, "script");
  if (typeof script !== "string") return undefined;
  const networkError = orchestrationNetworkScanError(scanOrchestrationScript(script));
  if (networkError !== undefined) {
    return { approved: false, reason: `network_disabled: ${networkError}`, reviewerId: CHAT_CONFIRM_REVIEWER, metadata: { refusal: "network_disabled" } };
  }
  const notRun = orchestrationNetworkNotRunText(script);
  if (notRun !== undefined) return refuseNetworkScriptBeforeLaunch(request, io, isTty, sandbox, script, notRun);
  return undefined;
}
import { AsyncLocalStorage } from "node:async_hooks";
import { raceOrchestrationScriptApproval, safeRemoteReason, type OrchestrationScriptRemoteApprovals } from "./orchestration-script-remote-approval.js";

/** Carries the session's server approvals connection from the gate wrapper to the script approval. */
const orchestrationScriptGateRemote = new AsyncLocalStorage<{ readonly remoteApprovals: OrchestrationScriptRemoteApprovals }>();

import { createHash } from "node:crypto";
import { types as utilTypes } from "node:util";

function canonicalApprovalJson(value: unknown, seen: Set<object>): string | undefined {
  if (value === null) return "n";
  if (value === undefined) return "u";
  if (typeof value === "boolean") return value ? "b:1" : "b:0";
  if (typeof value === "string") return `s:${JSON.stringify(value)}`;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return undefined;
    return `d:${Object.is(value, -0) ? "-0" : String(value)}`;
  }
  if (typeof value !== "object") return undefined;
  if (utilTypes.isProxy(value) || seen.has(value)) return undefined;
  seen.add(value);
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (let index = 0; index < value.length; index += 1) {
      const desc = Object.getOwnPropertyDescriptor(value, String(index));
      if (desc === undefined) {
        parts.push("h");
        continue;
      }
      if (desc.get !== undefined || desc.set !== undefined) {
        seen.delete(value);
        return undefined;
      }
      const encoded = canonicalApprovalJson(desc.value, seen);
      if (encoded === undefined) {
        seen.delete(value);
        return undefined;
      }
      parts.push(encoded);
    }
    seen.delete(value);
    return `a:[${parts.join(",")}]`;
  }
  const proto = Object.getPrototypeOf(value) as object | null;
  if (proto !== Object.prototype && proto !== null) {
    seen.delete(value);
    return undefined;
  }
  const keys = Object.keys(value).sort();
  const entries: string[] = [];
  for (const key of keys) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (desc === undefined || desc.get !== undefined || desc.set !== undefined || !desc.enumerable) {
      seen.delete(value);
      return undefined;
    }
    const encoded = canonicalApprovalJson(desc.value, seen);
    if (encoded === undefined) {
      seen.delete(value);
      return undefined;
    }
    entries.push(`${JSON.stringify(key)}:${encoded}`);
  }
  seen.delete(value);
  return `o:{${entries.join(",")}}`;
}

function canonicalToolApprovalRuleKey(request: ToolApprovalRequest): string | undefined {
  const toolName = String(request.toolName);
  const encodedArgs = canonicalApprovalJson(request.arguments, new Set<object>());
  if (encodedArgs === undefined) return undefined;
  const preimage = `tool:${JSON.stringify(toolName)}:${encodedArgs}`;
  const digest = createHash("sha256").update(preimage).digest("hex");
  const safeName = toolName.replace(/\s+/gu, "_");
  return `tool:${safeName}#sha256:${digest}`;
}

function nonShellApprovalRuleFields(request: ToolApprovalRequest): Pick<ChatConfirmRequest, "ruleKey" | "grants"> {
  const rawCommand = typeof request.arguments === "object" && request.arguments !== null && !utilTypes.isProxy(request.arguments)
    ? Object.getOwnPropertyDescriptor(request.arguments, "command")
    : undefined;
  if (rawCommand !== undefined && rawCommand.get === undefined && typeof rawCommand.value === "string"
      && (looksUnclassifiedDestructive(rawCommand.value) || looksOpaqueOrEgressCapable(rawCommand.value))) {
    return { grants: [] };
  }
  const ruleKey = canonicalToolApprovalRuleKey(request);
  return ruleKey === undefined ? { grants: [] } : { ruleKey };
}

export const TRIFECTA_EGRESS_FACTOR = "trifecta_egress";
const TRIFECTA_EGRESS_REASON_PREFIX = `${TRIFECTA_EGRESS_FACTOR}:`;
const SENSITIVE_PATH_KEYS = new Set(["path", "file", "filename", "file_path", "filepath", "localPath", "local_path"]);
const COMMAND_VALUE_KEYS = new Set(["command", "args", "argv", "stdin"]);

export interface TurnReadEvidence {
  readonly untrustedSource?: string;
  readonly sensitiveSource?: string;
}

export interface UntrustedTurnReadTracker {
  readonly hasUntrustedTurnRead: () => boolean;
  readonly hasSensitiveTurnRead: () => boolean;
  readonly turnReadEvidence: () => TurnReadEvidence;
  readonly middleware: RuntimeMiddleware;
  readonly markUntrustedRead: (source?: string) => void;
  readonly reset: () => void;
}

const UNTRUSTED_READ_TOOL_NAMES = new Set([
  "web_fetch",
  "web_fetch_many",
  "web_search",
  "fetch_url",
  "file_read",
  "read_file",
  "terminal.read_file",
  "extract_pdf",
  "extract_spreadsheet",
  "view_image",
  "grep",
  "file_search",
  "shell_output",
]);

function compactReadSource(value: string): string {
  const compact = value.replace(/[\s\u0000-\u001f]+/gu, " ").trim();
  return compact.length > 120 ? `${compact.slice(0, 117)}…` : compact;
}

/** A command line with its shell quotes and escapes removed: `.e""nv`, `'.env'` and `.e\nv` all name `.env`. */
function unquotedShellLine(value: string): string {
  return value.replace(/\\(.)/gsu, "$1").replace(/["'`]/gu, "");
}

/** `.env` and the first segment of each home secret store but `.omega`: the names a glob segment is checked against. */
const GLOB_SECRET_NAMES = [".env", ...new Set(SANDBOX_DEFAULT_HOME_SECRET_PATHS.filter((store) => store !== ".omega").map((store) => store.split("/")[0] ?? store))];
const GLOB_SECRET_NAME_LENGTH = Math.max(...GLOB_SECRET_NAMES.map((name) => name.length));

/** Whether a glob segment (`.e*`, `.en?`, `.[e]nv`, `.*`, `~/.ss?/id_rsa`) could expand to `.env` or a home secret store. */
function globCanNameSensitiveFile(line: string): boolean {
  return line.split(/[\s;&|<>()={},]+/u).some((word) => word.split("/").some((raw) => {
    const segment = raw.replace(/\*+/gu, "*");
    // A leading `*`, `?` or `[` skips dotfiles, and a segment with more fixed characters than any name matches none.
    // An unclosed `[` runs to the end of the segment, so a long run of `[` is counted in one pass (the glob regex then fails to compile).
    if (/^[*?[]/u.test(segment) || !/[*?[]/u.test(segment)) return false;
    if (segment.replace(/\[[^\]]*(?:\]|$)/gu, "?").replaceAll("*", "").length > GLOB_SECRET_NAME_LENGTH) return false;
    try {
      const glob = new RegExp(`^${segment.replace(/[.+^${}()|\\]/gu, "\\$&").replaceAll("*", ".*").replaceAll("?", ".")}$`, "u");
      return GLOB_SECRET_NAMES.some((name) => glob.test(name));
    } catch {
      return false;
    }
  }));
}

function sensitivePathSource(value: string, key?: string): string | undefined {
  const commandValue = key !== undefined && COMMAND_VALUE_KEYS.has(key);
  const found = sensitivePathSpelling(value, key) ?? (commandValue ? sensitivePathSpelling(unquotedShellLine(value), key) : undefined);
  if (found !== undefined || !commandValue || !globCanNameSensitiveFile(unquotedShellLine(value))) return found;
  return compactReadSource(value.trim());
}

/**
 * A path word in any letter case (macOS and Windows file names ignore case), after a character that cannot be part of a file name
 * (`@.env`, `<.env`, `{.env,x}`, `../.ssh`) or after short options with the value attached (`-T.env`, `-0T.env`, `-#T.env`,
 * but not `--define:process.env`).
 * The leading lookahead runs the lookbehinds only where the word is, so a long run of letters is scanned in linear time.
 */
const pathWord = (word: string, end: string, flags = "iu") => new RegExp(String.raw`(?=${word})(?:(?<![\w.])|(?<=(?<!-)-[\w#:]+))(${word}${end})`, flags);
const ENV_FILE_WORD = pathWord(String.raw`\.env`, String.raw`[.\w-]*`, "giu");
/** Each home secret store as a path word, also with a path below it; `.omega` only as a whole word (`.omega/rules` is a project path). */
const HOME_SECRET_STORE_WORDS = SANDBOX_DEFAULT_HOME_SECRET_PATHS.map((entry) => {
  const store = entry.replaceAll("\\", "/");
  return { store, word: pathWord(store.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), store === ".omega" ? String.raw`(?![\w./-])` : String.raw`(?![\w.-])`) };
});

function sensitivePathSpelling(value: string, key?: string): string | undefined {
  const normalized = value.trim().replaceAll("\\", "/");
  if (normalized.length === 0) return undefined;
  const isPathValue = key !== undefined && (SENSITIVE_PATH_KEYS.has(key) || COMMAND_VALUE_KEYS.has(key));
  // `.env.example` and its kin are committed templates; any other `.env*` file is treated as holding secrets.
  const envMatch = [...normalized.matchAll(ENV_FILE_WORD)]
    .some((match) => !/^\.env\.(?:example|sample|template|dist)$/u.test(match[1] ?? ""));
  const home = os.homedir().replaceAll("\\", "/");
  const homePrefixes = ["~/", "$HOME/", "${HOME}/", ...(home.length > 0 ? [`${home}/`] : [])];
  const lowered = normalized.toLowerCase();
  const homeStore = HOME_SECRET_STORE_WORDS.find(({ store, word }) =>
    word.test(normalized) || homePrefixes.some((prefix) => lowered.includes(`${prefix}${store}`.toLowerCase())))?.store;
  if (envMatch || homeStore !== undefined) {
    return compactReadSource(isPathValue ? normalized : (homeStore === undefined ? ".env" : homeStore));
  }
  return undefined;
}

function sensitiveSourceFromCall(call: Pick<ToolCall, "name" | "arguments">): string | undefined {
  const visit = (value: unknown, key?: string): string | undefined => {
    if (typeof value === "string") return sensitivePathSource(value, key);
    if (Array.isArray(value)) {
      for (const item of value) {
        const found = visit(item, key);
        if (found !== undefined) return found;
      }
      return undefined;
    }
    if (value === null || typeof value !== "object") return undefined;
    for (const [childKey, childValue] of Object.entries(value)) {
      const found = visit(childValue, childKey);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  return visit(call.arguments) ?? (SHELL_LIKE_TOOL_NAMES.has(call.name) ? sensitivePathSource(commandLineFromArgs(call.arguments), "command") : undefined);
}

function sourceForUntrustedCall(call: Pick<ToolCall, "name" | "arguments">): string {
  const args = call.arguments;
  if (args !== null && typeof args === "object" && !Array.isArray(args)) {
    const rawUrl = ownField(args as Record<string, unknown>, "url");
    if (typeof rawUrl === "string") {
      try {
        const host = new URL(rawUrl).hostname;
        if (host.length > 0) return `${call.name} (${host})`;
      } catch {
        // Keep the tool name when a URL is malformed; never show the full untrusted value.
      }
    }
    for (const key of ["issueId", "id", "path", "file", "query"]) {
      const value = ownField(args as Record<string, unknown>, key);
      if (typeof value === "string" && value.trim().length > 0) return `${call.name} (${compactReadSource(value)})`;
    }
  }
  return call.name;
}

/** Readers of local files and tool output: they bring content in and cannot send it anywhere. */
const LOCAL_READ_TOOL_NAMES: ReadonlySet<string> = new Set([
  "file_read", "read_file", "terminal.read_file", "extract_pdf", "extract_spreadsheet", "view_image", "grep", "file_search", "shell_output",
]);

/**
 * Whether a call can carry data off the machine (or out of this turn's view) after the turn met untrusted and sensitive
 * data. Not a list of upload commands: a command line cannot be proven offline (`/usr/bin/curl`, `nc`, `python -c`, a
 * script the turn wrote), so every shell call counts. So does every tool that fetches, browses or reaches the network,
 * every MCP or remote tool, and a background lane, which starts with a fresh turn and would not carry this one's evidence.
 */
function trifectaEgressCall(tool: Pick<ToolDefinition, "annotations"> | undefined, name: string): boolean {
  const annotations = tool === undefined ? undefined : ownField(tool, "annotations");
  const own = (annotations === undefined ? undefined : builtInToolIdentity(annotations)) ?? name.trim();
  if (SHELL_LIKE_TOOL_NAMES.has(own) || SHELL_LIKE_TOOL_NAMES.has(name) || isWebFetchToolName(name) || own === "start_background_task") return true;
  if (LOCAL_READ_TOOL_NAMES.has(own)) return false;
  return isUntrustedTurnReadTool(tool, name);
}

function trifectaEgressDetail(reason: string): string {
  const marker = reason.indexOf(TRIFECTA_EGRESS_REASON_PREFIX);
  const detail = (marker < 0 ? "" : reason.slice(marker + TRIFECTA_EGRESS_REASON_PREFIX.length)).trim();
  return detail.length > 0 ? `data-flow context: ${detail}` : "data-flow context: this turn read untrusted content and sensitive data";
}

export function trifectaEgressApprovalRequirement(
  permissionMode: () => string,
  hasUntrustedTurnRead: () => boolean,
  hasSensitiveTurnRead: () => boolean,
  evidence: () => TurnReadEvidence = () => ({})
): (tool: Pick<ToolDefinition, "annotations"> | undefined, call: ToolCall) => string | undefined {
  return (tool, call) => {
    if (permissionMode() === "full-access" || !hasUntrustedTurnRead() || !hasSensitiveTurnRead() || !trifectaEgressCall(tool, call.name)) {
      return undefined;
    }
    const { untrustedSource, sensitiveSource } = evidence();
    return `${TRIFECTA_EGRESS_REASON_PREFIX}this turn read untrusted source ${untrustedSource ?? "untrusted content"} and sensitive source ${sensitiveSource ?? "sensitive data"}; a shell or network action requires explicit approval.`;
  };
}

/**
 * Returns true when a tool reads external, workspace file/document, or third-party content that
 * can carry prompt injection (web/network/open-world tools, file/document readers, browser tools,
 * or MCP/remote/plugin tools).
 */
export function isUntrustedTurnReadTool(tool: Pick<ToolDefinition, "annotations"> | undefined, toolName: string): boolean {
  const normalized = toolName.trim();
  if (
    UNTRUSTED_READ_TOOL_NAMES.has(normalized) ||
    normalized.startsWith("mcp__") ||
    toolNameLooksBrowser(normalized) ||
    toolNameLooksOpenWorld(normalized)
  ) {
    return true;
  }
  if (tool === undefined) return false;
  const annotations = ownField(tool, "annotations");
  if (annotations === undefined) return false;
  const builtInIdentity = builtInToolIdentity(annotations);
  if (builtInIdentity !== undefined && UNTRUSTED_READ_TOOL_NAMES.has(builtInIdentity)) {
    return true;
  }
  if (toolReachesNetwork(annotations)) return true;
  const provenance = ownField(annotations, "provenance");
  const kind = provenance !== undefined ? ownField(provenance, "kind") : undefined;
  return kind === "mcp" || kind === "remote" || kind === "a2a" || kind === "openapi";
}

/**
 * Tracks whether the active foreground turn has consumed untrusted tool output so `remember`
 * requires explicit operator approval before persisting facts after untrusted reads.
 */
export function createUntrustedTurnReadTracker(
  tools: readonly ToolDefinition[] = [],
  options: { readonly excludedAgentIds?: ReadonlySet<string> } = {}
): UntrustedTurnReadTracker {
  const toolByName = new Map<string, ToolDefinition>();
  for (const tool of tools) {
    toolByName.set(tool.name, tool);
  }
  const activeToolRootRun = new AsyncLocalStorage<string>();
  const taintedRuns = new Set<string>();
  const sensitiveRuns = new Set<string>();
  const untrustedSources = new Map<string, string>();
  const sensitiveSources = new Map<string, string>();
  const activeRunStack: string[] = [];
  let orphanTaintedRunId: string | undefined;
  let manualTaint = false;
  const isExcluded = (agentId: string): boolean => options.excludedAgentIds?.has(agentId) === true;
  const outermostRunId = (): string | undefined =>
    activeToolRootRun.getStore() ?? activeRunStack[0] ?? orphanTaintedRunId;
  const markEvidence = (runId: string, kind: "untrusted" | "sensitive", source: string): void => {
    const runs = new Set([runId, activeToolRootRun.getStore(), activeRunStack[0]].filter((id): id is string => id !== undefined));
    for (const id of runs) {
      if (kind === "untrusted") {
        taintedRuns.add(id);
        if (!untrustedSources.has(id)) untrustedSources.set(id, source);
      } else {
        sensitiveRuns.add(id);
        if (!sensitiveSources.has(id)) sensitiveSources.set(id, source);
      }
    }
  };

  const middleware: RuntimeMiddleware = {
    name: "chat-untrusted-turn-read-tracker", editsArguments: false,
    beforeAgent({ agentId, context }) {
      if (isExcluded(agentId)) return undefined;
      const enclosingRoot = activeToolRootRun.getStore();
      if (enclosingRoot === undefined) {
        activeRunStack.length = 0;
        taintedRuns.clear();
        sensitiveRuns.clear();
        untrustedSources.clear();
        sensitiveSources.clear();
        orphanTaintedRunId = undefined;
        manualTaint = false;
        activeRunStack.push(context.runId);
      } else {
        if (!activeRunStack.includes(enclosingRoot)) activeRunStack.unshift(enclosingRoot);
        activeRunStack.push(context.runId);
      }
      return undefined;
    },
    beforeTool(call, context) {
      if (isExcluded(context.agent.id)) return undefined;
      const sensitiveSource = sensitiveSourceFromCall(call);
      if (sensitiveSource !== undefined) markEvidence(context.runId, "sensitive", sensitiveSource);
      return undefined;
    },
    wrapToolCall(call, next, context) {
      if (isExcluded(context.agent.id)) return next();
      const rootRunId = activeToolRootRun.getStore() ?? activeRunStack[0] ?? context.runId;
      return activeToolRootRun.run(rootRunId, async () => {
        const result = await next();
        try {
          if (screenToolResultSecrets(result.content as JsonValue).redactions > 0) {
            markEvidence(context.runId, "sensitive", `${call.name} output (secret redacted)`);
          }
        } catch {
          // A malformed result is handled by core's normal result validation; the tracker must not affect it.
        }
        return result;
      });
    },
    afterTool(result, context) {
      if (isExcluded(context.agent.id)) return undefined;
      const tool = toolByName.get(result.name);
      const hasUntrustedMetadata =
        result.metadata !== undefined && ownField(result.metadata, "untrustedContent") !== undefined;
      if (hasUntrustedMetadata || isUntrustedTurnReadTool(tool, result.name)) {
        markEvidence(context.runId, "untrusted", sourceForUntrustedCall(context.call));
        if (activeRunStack.length === 0 && activeToolRootRun.getStore() === undefined) {
          orphanTaintedRunId = context.runId;
        }
      }
      return undefined;
    },
    afterAgent({ agentId, context }) {
      if (isExcluded(agentId)) return undefined;
      taintedRuns.delete(context.runId);
      sensitiveRuns.delete(context.runId);
      untrustedSources.delete(context.runId);
      sensitiveSources.delete(context.runId);
      if (orphanTaintedRunId === context.runId) orphanTaintedRunId = undefined;
      const idx = activeRunStack.lastIndexOf(context.runId);
      if (idx === 0) {
        activeRunStack.length = 0;
        taintedRuns.clear();
        sensitiveRuns.clear();
        untrustedSources.clear();
        sensitiveSources.clear();
        manualTaint = false;
      } else if (idx > 0) {
        activeRunStack.splice(idx, 1);
      }
      if (activeRunStack.length === 0 && activeToolRootRun.getStore() === undefined) {
        manualTaint = false;
      }
      return undefined;
    }
  };

  return {
    hasUntrustedTurnRead: () => {
      if (manualTaint) return true;
      const root = outermostRunId();
      return root !== undefined && taintedRuns.has(root);
    },
    hasSensitiveTurnRead: () => {
      const root = outermostRunId();
      return root !== undefined && sensitiveRuns.has(root);
    },
    turnReadEvidence: () => {
      const root = outermostRunId();
      return root === undefined
        ? {}
        : {
            ...(untrustedSources.get(root) !== undefined ? { untrustedSource: untrustedSources.get(root)! } : {}),
            ...(sensitiveSources.get(root) !== undefined ? { sensitiveSource: sensitiveSources.get(root)! } : {})
          };
    },
    middleware,
    markUntrustedRead: (source = "untrusted tool output") => {
      manualTaint = true;
      const root = outermostRunId();
      if (root !== undefined && !untrustedSources.has(root)) untrustedSources.set(root, source);
    },
    reset: () => {
      taintedRuns.clear();
      sensitiveRuns.clear();
      untrustedSources.clear();
      sensitiveSources.clear();
      activeRunStack.length = 0;
      orphanTaintedRunId = undefined;
      manualTaint = false;
    }
  };
}

/**
 * Add the trifecta egress reason to an approval request before the gate reads it. Core resolves a call's
 * reason from the tool's own approval policy first, so a shell call (which always asks) never reaches
 * `approvalRequired`, and the gate would otherwise keep auto-approval and remembered grants for it.
 */
export function withTrifectaEgressReason<Rest extends unknown[], Result>(
  approve: (request: ToolApprovalRequest, ...rest: Rest) => Result,
  requirement: (tool: Pick<ToolDefinition, "annotations"> | undefined, call: ToolCall) => string | undefined
): (request: ToolApprovalRequest, ...rest: Rest) => Result {
  return (request, ...rest) => {
    if (request.reason.includes(TRIFECTA_EGRESS_REASON_PREFIX)) return approve(request, ...rest);
    const annotations = ownField(request, "annotations");
    const trifecta = requirement(annotations === undefined ? undefined : { annotations }, { id: request.callId, name: request.toolName, arguments: request.arguments });
    return approve(trifecta === undefined ? request : { ...request, reason: `${request.reason} ${trifecta}` }, ...rest);
  };
}
