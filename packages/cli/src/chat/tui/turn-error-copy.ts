/**
 * Operator-facing copy for a failed TUI turn.
 *
 * `safeTuiError` keeps a stable code and redacts secrets, but its one-size tail
 * ("Check the connection and configuration") is wrong for auth, unknown models,
 * and sandbox denials. Line-mode already classifies those via `decorateTurnError`;
 * this module is the TUI wrapper so the transcript and the failure notification
 * share one honest "what happened + what to do next".
 */
import {
  isUnknownModelResolutionMessage,
  UNKNOWN_MODEL_FIX,
} from "../backend-resolution.js";
import { DECLINED_WRITE_REFUSAL_PREFIX, ModelRequestTooLargeError } from "@omega/core";
import { APPROVAL_CHOSE_DENY_MARK, APPROVAL_NO_ANSWER_MARK, HOOK_REFUSAL_PREFIX, MANAGED_HOOK_REFUSAL_PREFIX, SANDBOX_REFUSED_BEFORE_PROMPT, withoutScriptDeniedNextStep } from "../approval-decline-copy.js";
import {
  decorateTurnError,
  formatTlsSetupCard,
  isNetworkError,
  isTlsCertificateVerificationError,
  providerTurnDiagnostic,
  providerUsageStatusFromError,
} from "../auth-error-hint.js";
import { PLAN_MODE_REFUSAL_PREFIX } from "../operator-state.js";
import { ORCHESTRATION_OUTCOME_TOOL_NAME, orchestrationScriptGateRefusal } from "../orchestration-script-outcome.js";
import { loadSkillTrustRefusal } from "../load-skill-trust-refusal.js";
import { toolAllowlistRefusal } from "../tool-allowlist-refusal.js";
import { safeTuiDetailText, safeTuiErrorDetail } from "./error-safety.js";
import { isGatewayInsufficientCreditsError } from "../gateway-billed-cost.js";

export const UNKNOWN_MODEL_TURN_HEADLINE = "Message failed: that model isn't available.";
export const SANDBOX_TURN_HEADLINE = "Message failed: the sandbox blocked this action.";
export const CONTEXT_LENGTH_TURN_HEADLINE = "Message stopped: the model context is full.";

// This template interpolates only the producer's digit-only repair count, never a provider detail.
export const VERIFICATION_EXHAUSTED_HEADLINE_RE = Object.freeze(
  /^Message stopped: an independent check rejected the final answer after (\d+) repair attempts?\.$/u,
);
export type VerificationExhaustedHeadline =
  `Message stopped: an independent check rejected the final answer after ${number} repair ${"attempt" | "attempts"}.`;
export function verificationExhaustedHeadline(retries: string): VerificationExhaustedHeadline {
  return `Message stopped: an independent check rejected the final answer after ${retries} repair ${retries === "1" ? "attempt" : "attempts"}.` as VerificationExhaustedHeadline;
}

const TUI_TURN_CODE = "TUI-TURN-001";

/** `AdversarialVerificationExhaustedError`'s own message (core adversarial-verify.ts), label stripped. */
const VERIFICATION_EXHAUSTED_RE =
  /^Adversarial verification rejected the final solution after (\d+) repair retr(?:y|ies):\s*(.*)$/su;

function causeText(error: unknown): string {
  const labelled = typeof error === "string" ? safeTuiDetailText(error) : safeTuiErrorDetail(error);
  // `safeTuiErrorDetail` labels every thrown value `${error.name}: ${message}` (`Error:`,
  // `UnknownError:`, or a class name like `AdversarialVerificationExhaustedError:`). Every one of
  // those is an internal implementation detail, not something an operator should read as the
  // headline, so strip any leading `<Identifier>Error:` label, not just the two literal ones.
  return labelled.replace(/^[A-Za-z_$][\w$]*Error:\s*/u, "");
}

export function isUnknownModelError(message: string): boolean {
  return /unknown model|model not found|invalid model|no such model/iu.test(message);
}

export function isSandboxError(message: string): boolean {
  return (
    /\bsandbox\b/iu.test(message)
    || /\bEPERM\b/u.test(message)
    || /operation not permitted/iu.test(message)
    || /denied by sandbox/iu.test(message)
    || /forbidden path/iu.test(message)
  );
}

function isContextLengthError(error: unknown, message: string): boolean {
  return error instanceof ModelRequestTooLargeError
    ? error.reason === "context_length"
    : /context_length_exceeded|maximum context length|prompt is too long|exceeds the context window|context window exceeded|model_context_window_exceeded/iu.test(message);
}

/**
 * Classified turn-failure copy: stable code, plain-words cause, one next step,
 * redacted details. Unclassified failures keep the line-mode decorator (auth,
 * quota, rate-limit, network) plus the TUI code.
 */
export function formatTuiTurnError(error: unknown): string {
  if (isGatewayInsufficientCreditsError(error)) {
    return [
      `Insufficient Future AGI Gateway credits (balance: $${error.balanceUsd.toFixed(4)}, required: $${error.requiredUsd.toFixed(4)}).`,
      `Top up: ${error.topUpUrl} — or type /credits to refresh, or /login to switch to BYOK.`,
      "[TUI-CREDITS-402]"
    ].join("\n");
  }
  const cause = causeText(error);
  const diagnostic = providerTurnDiagnostic(error);
  const addDiagnostic = (text: string): string => {
    if (diagnostic === undefined) return text;
    const detailsMarker = "\nDetails withheld.";
    if (text.includes(detailsMarker)) return text.replace(detailsMarker, `\n${diagnostic}${detailsMarker}`);
    const codeMarker = `\n[${TUI_TURN_CODE}]`;
    if (text.includes(codeMarker)) return text.replace(codeMarker, `\n${diagnostic}${codeMarker}`);
    return `${text}\n${diagnostic}`;
  };
  const exhausted = VERIFICATION_EXHAUSTED_RE.exec(cause);
  if (exhausted !== null) {
    // TUI-RR F14 — only a fail-closed posture (an isolated executed-spec verifier) still ends a turn
    // here; the interactive skeptic delivers with a caveat instead. Either way the edits and
    // commands that ran BEFORE the rejection are on disk, and "Message failed" read as "nothing
    // happened". Say what the check did, and where the changes are.
    const retries = exhausted[1] ?? "?";
    return [
      verificationExhaustedHeadline(retries),
      "Changes the agent made before that are still in place — /diff shows them, /undo reverts the last edit.",
      `details: ${exhausted[2]?.trim() || "no flaw was stated"}`,
      `[${TUI_TURN_CODE}]`
    ].join("\n");
  }
  if (isContextLengthError(error, cause)) {
    return [
      CONTEXT_LENGTH_TURN_HEADLINE,
      "Next: type /compact to fold older turns; if that cannot run, use /rewind or /new to continue with less context.",
      `details: ${cause}`,
      `[${TUI_TURN_CODE}]`
    ].join("\n");
  }
  if (isUnknownModelError(cause)) {
    return `${addDiagnostic([
      UNKNOWN_MODEL_TURN_HEADLINE,
      "Fix: type /model to pick one, or run `omega models` to see the catalog.",
      `details: ${cause}`,
      `[${TUI_TURN_CODE}]`
    ].join("\n"))}`;
  }
  if (isSandboxError(cause)) {
    return `${addDiagnostic([
      SANDBOX_TURN_HEADLINE,
      "Fix: type /sandbox to see what's allowed, or /mode to change permission posture.",
      `details: ${cause}`,
      `[${TUI_TURN_CODE}]`
    ].join("\n"))}`;
  }
  if (isTlsCertificateVerificationError(error)) {
    return formatTlsSetupCard("turn", TUI_TURN_CODE);
  }
  return `${addDiagnostic(decorateTurnError(cause, providerUsageStatusFromError(error)))}\n[${TUI_TURN_CODE}]`;
}

const TUI_CRASH_CODE = "TUI-CRASH-001";

/**
 * Operator-facing copy for a RENDER crash — Ink rejects `waitUntilExit()` when a component throws.
 * The old entry answered that with `finally { exitProcess(0) }`: the UI vanished and the shell saw
 * success. This copy is what stderr (and the crash boundary's card) shows instead: what happened,
 * the redacted one-line cause, and one next step. The same text backs the boundary card and the
 * unhandledRejection log so the three surfaces can never drift apart.
 */
export function formatTuiRenderCrash(error: unknown): string {
  return [
    "The chat UI hit an internal error and had to exit.",
    "Fix: start omega again; if it repeats, type /bug to report it.",
    `details: ${causeText(error)}`,
    `[${TUI_CRASH_CODE}]`
  ].join("\n");
}

const TUI_STARTUP_EXCEPTION_CODE = "TUI-STARTUP-002";

/**
 * X-6 (c) — A STARTUP FAILURE MUST SAY WHAT HAPPENED AND WHAT TO DO.
 *
 * `resolveChatStartupRuntime` failures are classified above, but everything else thrown while the
 * session is being built (session store, MCP bridge, workspace, tool runtime, background runtime)
 * fell through to `safeTuiError`'s one-size tail — "Check the connection and configuration, then
 * retry." — which names neither the failure nor an action. On a first run that is the difference
 * between a fixable problem and a dead terminal.
 *
 * Each branch states the cause in plain words and gives ONE next step that exists in this product.
 * The unclassified branch is deliberately honest: it says the cause was not recognised and points at
 * `/debug` (this session's redacted failures) rather than inventing a diagnosis.
 */
export function formatTuiStartupException(error: unknown): string {
  const cause = causeText(error);
  const line = (headline: string, fix: string): string =>
    [headline, fix, `details: ${cause}`, `[${TUI_STARTUP_EXCEPTION_CODE}]`].join("\n");

  if (isUnknownModelError(cause) || isUnknownModelResolutionMessage(cause)) {
    return line("Startup failed: that model isn't available.", UNKNOWN_MODEL_FIX);
  }
  if (isStartupPermissionError(cause)) {
    return line(
      "Startup failed: the OS refused access to a file this session needs.",
      "Fix: check the permissions on this folder and on ~/.omega, then start omega again.",
    );
  }
  if (isStartupDiskFullError(cause)) {
    return line(
      "Startup failed: there is no free disk space left to write the session store.",
      "Fix: free some disk space, then start omega again.",
    );
  }
  if (isStartupMissingPathError(cause)) {
    return line(
      "Startup failed: a file or folder this session needs is missing.",
      "Fix: run omega from a folder that exists, or run `omega setup` to rebuild the missing configuration.",
    );
  }
  if (isStartupPortInUseError(cause)) {
    return line(
      "Startup failed: a local port this session needs is already taken by another process.",
      "Fix: close the other omega process (or free the port) and start omega again.",
    );
  }
  if (isStartupConfigParseError(cause)) {
    return line(
      "Startup failed: the omega configuration could not be read.",
      "Fix: check ~/.omega/config.json for a syntax error, or run `omega setup` to rewrite it.",
    );
  }
  if (isStartupEndpointSelectionError(cause)) {
    return line(
      "Startup failed: no endpoint is selected for the requested provider.",
      "Fix: set OMEGA_MODEL_BASE_URL (with OMEGA_MODEL and OMEGA_MODEL_API_KEY), or choose another backend.",
    );
  }
  if (isStartupCredentialError(cause)) {
    return line(
      "Startup failed: no usable credential for the selected provider.",
      "Fix: run `omega auth login` (or start omega and type /login) to connect a provider.",
    );
  }
  if (isTlsCertificateVerificationError(error)) {
    return formatTlsSetupCard("startup", TUI_STARTUP_EXCEPTION_CODE);
  }
  if (isNetworkError(cause)) {
    return line(
      "Startup failed: couldn't reach the network while preparing the session.",
      "Fix: check your internet connection, then start omega again.",
    );
  }
  if (isSandboxError(cause)) {
    return line(
      "Startup failed: the sandbox blocked part of the session setup.",
      "Fix: start omega from a folder you own, or relaunch with a workspace you can write to.",
    );
  }
  return line(
    "Startup failed while preparing this session, and the cause is not one omega recognises.",
    "Fix: start omega again; if it repeats, type /debug for this session's redacted failures and /bug to report it.",
  );
}

/** OS refused access (EACCES/EPERM outside a sandbox denial). */
function isStartupPermissionError(message: string): boolean {
  return /\bEACCES\b/u.test(message) || /permission denied/iu.test(message);
}

function isStartupDiskFullError(message: string): boolean {
  return /\bENOSPC\b/u.test(message) || /no space left on device/iu.test(message);
}

function isStartupMissingPathError(message: string): boolean {
  return /\bENOENT\b/u.test(message) || /no such file or directory/iu.test(message);
}

function isStartupPortInUseError(message: string): boolean {
  return /\bEADDRINUSE\b/u.test(message) || /address already in use/iu.test(message);
}

/** A malformed config/state file: JSON.parse failures and explicit config-read errors. */
function isStartupConfigParseError(message: string): boolean {
  return (
    /unexpected token .* in json/iu.test(message)
    || /is not valid json/iu.test(message)
    || /unexpected end of json input/iu.test(message)
    || /(?:failed|unable) to (?:parse|read) .*config/iu.test(message)
  );
}

/** A selected gateway/provider route cannot run until it has an endpoint. */
function isStartupEndpointSelectionError(message: string): boolean {
  return /gateway backend needs .* endpoint/iu.test(message)
    || /(?:no|missing|unset) (?:selected |configured )?endpoint/iu.test(message)
    || /endpoint (?:is )?(?:missing|required|not configured)/iu.test(message);
}

/** No credential at all for the chosen vendor (distinct from a rejected one — nothing to reject). */
function isStartupCredentialError(message: string): boolean {
  return (
    /no (?:api )?(?:key|credential|token)/iu.test(message)
    || /missing (?:api )?(?:key|credential|token)/iu.test(message)
    || /credential not found/iu.test(message)
    || /not (?:signed|logged) in/iu.test(message)
    || /setup required/iu.test(message)
  );
}

/** An operator decline, as `approval-gate.ts` writes it on a `ToolResult.error`. */
const DECLINED_RE = /^Declined:\s/u;

/** A tool the RUNTIME chose not to run — budget exhausted, or a final-response turn. */
const SKIPPED_RE = /^Tool call skipped:\s/u;

/**
 * A sandbox POLICY refusal, exactly as `core/sandbox.ts` throws it. Deliberately an enumeration of
 * the policy families rather than this module's broad {@link isSandboxError}: that predicate also
 * matches a bare `EPERM` from the OS, and labelling a real permission failure "the sandbox blocked
 * it" would send the operator to `/sandbox` for a problem `/sandbox` cannot fix. The sandbox's other
 * messages — `Sandbox byte-read maxBytes must be…`, `Sandbox destination already exists…`,
 * `Sandbox copy source is a directory…` — are genuine failures and keep the failure card.
 */
const SANDBOX_DENIED_RE = /^Sandbox (?:anti-leak policy\b|path escapes root\b|command is denied by policy\b|command is not in commandAllowlist\b|command-approval\b)/u;

/** A sandbox rule that kept a READ outside the folder: the only refusal a granted read directory can change. */
const SANDBOX_READ_OUTSIDE_RE = /^Sandbox path escapes root\b/u;
const WRITING_OR_COMMAND_TOOL_RE = /write|edit|patch|delete|move|copy|shell|exec|bash/iu;

/** `sandboxNetworkRefusedError` (core): the host cannot enforce the network rule, so no command was started. */
const SANDBOX_NETWORK_REFUSED_RE = /^Sandbox network '(none|egress)' cannot be enforced\b/u;

/** The approval gate's refusals by rule, which no person answered (approval-gate.ts). */
const PROFILE_REFUSED_RE = /^Blocked by permission profile "([^"]*)"/u;
const MANAGED_REFUSED_RE = /^(?:Blocked by managed settings: |Tool "[^"]*" denied: managed settings\b)/u;

const TUI_TOOL_DECLINED_CODE = "TUI-TOOL-002";
const TUI_TOOL_DECLINED_WRITE_CODE = "TUI-TOOL-005";
const TUI_TOOL_SKIPPED_CODE = "TUI-TOOL-003";
const TUI_TOOL_SANDBOX_CODE = "TUI-TOOL-004";
const TUI_TOOL_NO_ANSWER_CODE = "TUI-TOOL-006";
const TUI_TOOL_PLAN_MODE_CODE = "TUI-TOOL-007";
const TUI_TOOL_TRUST_WITHHELD_CODE = "TUI-TOOL-008";
const TUI_TOOL_NOT_IN_SESSION_CODE = "TUI-TOOL-009";
const TUI_TOOL_HOOK_CODE = "TUI-TOOL-011";
const TUI_TOOL_RULE_CODE = "TUI-TOOL-012";
const TUI_TOOL_NETWORK_RULE_CODE = "TUI-TOOL-013";

/**
 * The choice that allows a declined tool the next time its card shows. An orchestration-script card offers once or
 * deny only (one approval per script), so it names once alone; other cards offer once or session.
 */
function declinedAllowChoice(toolName: string): string {
  return toolName === ORCHESTRATION_OUTCOME_TOOL_NAME ? "choose once (the script card offers once or deny)" : "choose once or session";
}

/**
 * The next step on a tool's FAILURE card, by cause. A bad selector, a missing file or an error the MCP server
 * itself reported has none to add: the reason is the whole answer, and connection advice sent people to the wrong place.
 */
export function toolFailureNextStep(error: string): string | undefined {
  if (/\b(?:EACCES|EPERM)\b/u.test(error)) return "The operating system refused access. Check the permissions of that file or folder.";
  // A slow local command also says "timed out"; only a timed-out connection is about the network.
  return isNetworkError(error.replace(/(?<!\bconnect(?:ion)? )\btimed out\b/giu, ""))
    ? "Check the connection and configuration, then retry."
    : undefined;
}

/**
 * GATE-CT-009 — A TOOL THAT DID NOT RUN IS NOT A TOOL THAT FAILED.
 *
 * Both of these arrived as a `ToolResult.error` and so were rendered by the generic failure card:
 * "Tool run_task_tree couldn't complete. [TUI-TOOL-001] … Check the connection and configuration,
 * then retry." Nothing was broken in either case. The operator declined the request, or the runtime
 * declined to spend a tool call — and telling someone who just pressed Esc to check their connection
 * is the same one-size tail this module's docstring already rejects for auth, unknown models and
 * sandbox denials.
 *
 * GATE-CT-016 added the third producer: a sandbox POLICY refusal. Same principle, different rule —
 * the sandbox stopped it on purpose, and the next step is `/sandbox`, not the connection.
 *
 * Returns undefined for a real failure, which keeps that path byte-identical.
 */
export function formatTuiToolNotRun(toolName: string, error: string, content?: unknown, runtimeToolDenied = false): string | undefined {
  const detail = safeTuiDetailText(withoutScriptDeniedNextStep(error));
  // GATE-CT-018 — a decline the operator gave EARLIER IN THIS TURN, enforced now against a different
  // tool. It binds the rest of the turn only: the operator's next message lifts it, and the next
  // attempt goes back through the approval gate (declined-write-ledger.ts) — a prompt, unless the
  // chosen /mode auto-approves that kind of action. So the card says exactly that, and says how.
  if (error.startsWith(DECLINED_WRITE_REFUSAL_PREFIX)) {
    // A test run or a script is refused because its writes are unknown, not because it named the declined path.
    const unproven = error.includes("can't prove this command avoids");
    return [
      `Tool ${toolName} was refused — you declined a write ${unproven ? "earlier in this turn, and Omega can't prove this command leaves that path alone" : "to this path earlier in this turn"}. [${TUI_TOOL_DECLINED_WRITE_CODE}]`,
      detail,
      "Nothing was written. Send a new message asking for it and the write goes back through the approval gate (it asks you, unless your /mode auto-approves it); /mode full-access lifts every gate."
    ].join("\n");
  }
  // Honest decline copy — the gate now says WHY a card came back "no" (approval-decline-copy.ts), and
  // the card says it back: the operator's own deny, or no answer at all (a stopped turn, an unattended
  // timeout). A card that did not say keeps the neutral sentence.
  if (DECLINED_RE.test(error) && error.includes(APPROVAL_NO_ANSWER_MARK)) {
    return [
      `Tool ${toolName} did not run — its approval card got no answer (the turn was stopped, or the card timed out). [${TUI_TOOL_NO_ANSWER_CODE}]`,
      detail,
      "Nobody declined it and nothing was changed. Ask again when you can answer the prompt."
    ].join("\n");
  }
  // Sweep flow f0021 — plan mode refusing a tool is the posture doing its job. It rendered as
  // "Tool shell couldn't complete. [TUI-TOOL-001] plan mode (read-only)… Check the connection and
  // configuration, then retry." The next step that is true is leaving plan mode.
  if (error.startsWith(PLAN_MODE_REFUSAL_PREFIX)) {
    return [
      `Tool ${toolName} was not run — plan mode is read-only, so Omega proposes changes instead of making them. [${TUI_TOOL_PLAN_MODE_CODE}]`,
      "Nothing failed and nothing was changed. Press Shift+Tab or type /mode default to let Omega act (it will ask first)."
    ].join("\n");
  }
  // S6 — `load_skill` refused a project skill because this directory runs reduced. The tool did what directory
  // trust asks of it; the step that helps is trusting the folder. Its code, cause and next are line mode's (load-skill-trust-refusal.ts).
  const trustRefusal = loadSkillTrustRefusal(toolName, error, "tui"); if (trustRefusal !== undefined) {
    return [
      `Tool ${toolName} did not load that skill [${trustRefusal.code}] [${TUI_TOOL_TRUST_WITHHELD_CODE}]`, trustRefusal.cause,
      detail,
      `Nothing failed and no skill text was read. Next: ${trustRefusal.next}`
    ].join("\n");
  }
  // A tool that is not in this session's tool list (the runtime's allowlist): nothing failed and no connection is
  // involved, so the card names why the tool is not offered and the command that helps, with no connection tail.
  const notInSession = runtimeToolDenied ? toolAllowlistRefusal(toolName, error) : undefined; if (notInSession !== undefined) {
    return [
      `Tool ${toolName} was not run [${notInSession.code}] [${TUI_TOOL_NOT_IN_SESSION_CODE}]`, notInSession.cause,
      `Next: ${notInSession.next}`
    ].join("\n");
  }
  if (DECLINED_RE.test(error)) {
    const headline = error.includes(APPROVAL_CHOSE_DENY_MARK)
      ? `Tool ${toolName} was declined — you chose deny on its approval card. [${TUI_TOOL_DECLINED_CODE}]`
      : `Tool ${toolName} was declined — it asked for your confirmation and did not get it. [${TUI_TOOL_DECLINED_CODE}]`;
    return [
      headline,
      detail,
      `It did not run and nothing was changed. Ask again to bring the prompt back, then ${declinedAllowChoice(toolName)} to allow it.`
    ].join("\n");
  }
  if (SKIPPED_RE.test(error)) {
    return [
      `Tool ${toolName} was not run — this turn had no tool call left to spend. [${TUI_TOOL_SKIPPED_CODE}]`,
      detail,
      "Nothing failed and nothing was changed. Ask again if the tool still needs to run."
    ].join("\n");
  }
  // GATE-CT-016 — the THIRD producer of a tool that did not run: the sandbox refused it by policy.
  // This module's own docstring already names sandbox denials as a case the one-size tail is wrong
  // for, and `formatTuiTurnError` classifies them for the TURN card, but the per-TOOL card kept
  // sending an operator whose agent had just reached outside the workspace to "check the connection
  // and configuration". Nothing was wrong with the connection; a rule did exactly what it exists to
  // do, and the two commands that can change that rule are the ones worth naming.
  if (SANDBOX_DENIED_RE.test(error)) {
    const readGrantHelps = SANDBOX_READ_OUTSIDE_RE.test(error) && !WRITING_OR_COMMAND_TOOL_RE.test(toolName);
    return [
      `Tool ${toolName} was blocked by the sandbox — a policy rule refused it before any approval prompt, so you were not asked and it did not run. [${TUI_TOOL_SANDBOX_CODE}]`,
      detail,
      `Nothing failed and nothing was changed. Type /sandbox to see what this session may read, write and run${readGrantHelps ? ", or /sandbox-add-read-dir <path> to grant a directory it may read" : ""}.`
    ].join("\n");
  }
  // The rest of the rules that stop a tool before it starts. The fix comes last in the reason, after a long probe
  // report, so it gets its own line and is not cut.
  const network = SANDBOX_NETWORK_REFUSED_RE.exec(error);
  if (network !== null) {
    const [why = "", ...fix] = error.replace(SANDBOX_REFUSED_BEFORE_PROMPT, "").trimEnd().split(" Fix: ");
    return [
      `Tool ${toolName} was not run — ${network[1] === "none" ? "the sandbox network is off" : "the sandbox limits commands to an allowed list of hosts"}, and this computer can't enforce that for a command. [${TUI_TOOL_NETWORK_RULE_CODE}]`,
      safeTuiDetailText(why),
      ...(fix.length > 0 ? [`Fix: ${safeTuiDetailText(fix.join(" Fix: "), Number.POSITIVE_INFINITY)}`] : []),
      "Nothing failed and nothing was changed. Start the chat with --sandbox-network full to run commands without this rule."
    ].join("\n");
  }
  const managedHook = error.startsWith(MANAGED_HOOK_REFUSAL_PREFIX);
  if (managedHook || error.startsWith(HOOK_REFUSAL_PREFIX)) {
    return [
      `Tool ${toolName} was not run — a hook refused it. [${TUI_TOOL_HOOK_CODE}]`,
      safeTuiDetailText(error, Number.POSITIVE_INFINITY),
      managedHook ? "Nothing failed. Ask whoever manages these settings if you need it." : "Nothing failed. The rule is in this folder's .omega/hooks.json."
    ].join("\n");
  }
  const profile = PROFILE_REFUSED_RE.exec(error);
  if (profile !== null) {
    const name = safeTuiDetailText(profile[1] ?? "");
    return [
      `Tool ${toolName} was not run — the permission profile "${name}" does not allow it. [${TUI_TOOL_RULE_CODE}]`,
      `Nothing failed and nothing was changed. /permission-profile show ${name} lists its rules, and /permission-profile use <name> switches to another one.`
    ].join("\n");
  }
  if (MANAGED_REFUSED_RE.test(error)) {
    return [
      `Tool ${toolName} was not run — the managed settings on this computer do not allow it. [${TUI_TOOL_RULE_CODE}]`,
      detail,
      "Nothing failed and nothing was changed. Ask whoever manages these settings if you need it."
    ].join("\n");
  }
  // the approval gate refused an orchestration script before or instead of its card (script_too_large,
  // run_not_found, …). The connection is fine; the gate's own code and whole reason carry what happened and the next
  // step, so the reason is redacted but not cut.
  const scriptRefusal = orchestrationScriptGateRefusal(toolName, content);
  if (scriptRefusal !== undefined) {
    return [
      `Tool ${toolName} was refused and did not run. [${scriptRefusal.code}]`,
      safeTuiDetailText(scriptRefusal.message, Number.POSITIVE_INFINITY)
    ].join("\n");
  }
  return undefined;
}
