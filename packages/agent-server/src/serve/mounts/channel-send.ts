import { fileNotSentNotice, sendWithRetry, SEND_RETRY_FINAL_MAX_ATTEMPTS, withNotSentNotice, type FileNotSent, type OutboundFile, type SendResult } from "@omega/gateway";
import { maskKnownCredentialValues } from "@omega/core";
import { channelFilename, ownField, withheldSummary } from "./channel-files.js";
import { replyCarryKey, replyPreviewKey, replyProgressKey, withoutRefusedAttachment, type ChannelInbox, type ChannelInboxItem } from "./channel-inbox.js";

/**
 * The reply a streamed channel (Slack, Teams, Telegram) gives a run that ended failed or cancelled when the cause is not known
 * and the run returned no file: {@link channelRunText} with no failure and no file parts. A known cause names its class, and held
 * files are named or counted, see {@link channelRunNotice}. The retry advice says to send the message the same way (a Teams
 * channel needs the mention again). Sent alone it is the whole message; after text the person already saw on Slack or Teams it
 * goes as {@link channelRunClosing}.
 */
export const CHANNEL_RUN_TEXT = Object.freeze({
  failed: "I could not finish this request because something failed partway through. Send your message again the same way to retry.",
  cancelled: "This request was stopped before it finished. Send your message again the same way to run it."
});

/** How a cancelled run's reply opens, so {@link channelRunClosing} can label it `Cancelled: `. */
const CANCELLED_OPENING = "This request was stopped before it finished";

/**
 * A run's ending as it ends text the person already saw (a kept Slack or Teams stream or preview): set apart by a plain label,
 * `Stopped: ` for a failed run's reply and `Cancelled: ` for a cancelled one's, so it does not read as part of the answer. Plain
 * text, so it reads the same on every channel. The caller puts a blank line before it; the reply sent alone carries no label.
 * A reply that leads with its file outcome (`No files were sent. ` or `None of the N files were sent. `) is labelled by what follows.
 */
export function channelRunClosing(fixed: string): string {
  return /^Stopped by \S/.test(fixed) ? fixed : fixed.replace(/^(?:No files were sent|None of the [0-9]+ files were sent)\. /, "").startsWith(CANCELLED_OPENING) ? `Cancelled: ${fixed}` : `Stopped: ${fixed}`;
}

/** A fence line as the gateway's Markdown formatters read one: up to three spaces, then three or more backticks or tildes. */
const FENCE_LINE = /^ {0,3}(`{3,}|~{3,}(?!~))([^`]*)$/;

/**
 * The line that closes a fenced code block `text` leaves open at its end, read by the gateway formatters' rule (a closing line
 * has the opening's character, at least as many, then only spaces); undefined when every block is closed.
 */
export function openFence(text: string): string | undefined {
  let open: string | undefined;
  for (const raw of text.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (open === undefined) { open = FENCE_LINE.exec(line)?.[1]; continue; }
    const body = line.trimStart();
    let count = 0;
    while (body[count] === open[0]) count += 1;
    if (count >= open.length && body.slice(count).trim() === "") open = undefined;
  }
  return open;
}

/** The kept text ready for a closing line under it: on a Markdown channel a code block it leaves open is closed first. */
const closedFor = (kept: string, markdown: boolean): string => {
  const fence = markdown ? openFence(kept) : undefined;
  return fence === undefined ? kept : `${kept}\n${fence}`;
};

/**
 * The whole reply of a run that ended failed or cancelled: the fixed sentence alone when nothing was shown (`known` empty), else
 * the kept text, a blank line and {@link channelRunClosing}. On a Markdown channel (`markdown`: Slack, Teams) a code block the kept
 * text leaves open is closed before the label, so the label and sentence do not render as code; with `markdown` false the kept text
 * stays as shown. Every join of kept text with the reply, and the recorded reply a restart re-sends, use it. Telegram replaces the
 * kept text with the reply instead (see `deliverIncomplete`'s `replace`).
 */
export function channelRunEnding(known: string | undefined, fixed: string, markdown: boolean): string {
  return known === undefined || known === "" ? fixed : `${closedFor(known, markdown)}\n\n${channelRunClosing(fixed)}`;
}

/**
 * The reply of a streamed channel (Slack, Teams, Telegram) for a run that ended `failed` or `cancelled`; undefined for every other
 * status, which keeps its own handling. It is {@link channelRunNotice} for the run's `failure` (see {@link channelRunFailure}; no
 * failure reads as a cause that is not known) and `output`, with the streamed channels' retry advice: send the message again the
 * same way. It names the cause class and the files the run held back (or counts them, as channelRunNotice does), and says nothing
 * about held text, which a stream may have shown.
 */
export function channelRunText(status: unknown, output?: unknown, failure?: ChannelRunFailure): string | undefined {
  return channelRunNotice(status, { failure, output, streamed: true });
}

/**
 * Why a run did not finish, by what its own data fields say. No error text is shown: a recorded error message is only matched
 * against the fixed openings of core's refusal messages to count the withheld files in place of naming them, and is not read for the
 * reply's reason, since a tool, a connector or a child run can give any text.
 */
export interface ChannelRunFailure {
  readonly kind: "step_limit" | "tool" | "subtask" | "step"; readonly stepLimit?: number;
  /**
   * Set when a step records a guard, policy, approval or credential refusal, or a native failed record's error (a failed agent
   * or sub-task step's `error`, or `output.error`) is refusal-like; the reply then counts the withheld files and names none.
   */
  readonly refused?: true;
  /**
   * Set when a failed agent or sub-task step (`agent`, `workflow` or `map`) has no cause of its own in `metadata.failure`:
   * such a step may hide a missing credential or a guardrail block, so a failed run's
   * reply counts the withheld files and names none.
   */
  readonly opaque?: true;
  /**
   * Set when a refusal ended the run, by its cause: a guard or policy check (`policy`) or the deployment's key or setup (`setup`).
   * The reply then says so and gives a next step that can work in place of the retry advice. `channelRunFailure` reads it from fields
   * core sets for a terminal refusal: `metadata.refusal.kind` on the failed step, or on a run record without a failed step.
   * Other refusal signals only hide withheld names; they do not select a reason.
   */
  readonly stoppedBy?: ChannelRefusalCause;
}

/** The own elements of an array, or undefined when it is not one. */
function ownElements(value: unknown): unknown[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const length = ownField(value, "length"), out: unknown[] = [];
  for (let index = 0; typeof length === "number" && index < length; index += 1) out.push(ownField(value, index));
  return out;
}
/** A guardrail outcome list that blocked an answer, or discarded a draft at a tool call. */
function guardBlocked(outcomes: unknown): boolean {
  return (ownElements(outcomes) ?? []).some(outcome => {
    const action = ownField(outcome, "action");
    return action === "blocked" || (action === "redacted" && ownField(outcome, "draftDisposition") === "discarded");
  });
}
/** A tool result's metadata that records a refusal: a rejected approval, a guardrail, allowlist, pre-action or sandbox denial, a provider decline, or a refusal marker. */
function refusedResult(metadata: unknown): boolean {
  const refusal = ownField(metadata, "refusal"), guard = ownField(metadata, "guardrailDenied");
  return ownField(ownField(metadata, "approval"), "approved") === false || refusal === true || (typeof refusal === "string" && refusal !== "") ||
    guard === true || (typeof guard === "string" && guard !== "") || ownField(metadata, "runtimeToolDenied") === true ||
    ownField(metadata, "preActionDenied") === true || ownField(metadata, "syscallDenied") === true || ownField(metadata, "runtimeNotRun") === "provider_declined";
}
/** The codes of a guard, policy or credential failure that an error handler or error edge took over (core `errorHandled.error.code`). */
const REFUSAL_CODES: ReadonlySet<string> = new Set(["guardrail_blocked", "guardrail_unenforced", "OMEGA_MODEL_REFUSAL", "OMEGA_MODEL_IMAGE_OUTPUT_REFUSED",
  "OMEGA_DENIED_TOOL_UNAVAILABLE", "managed_sandbox_credential_injection_refused"]);
/** Which refusal ended a run, for the reply's reason: a guard or policy check (`policy`), or the deployment's key or setup (`setup`). */
export type ChannelRefusalCause = "policy" | "setup";
/**
 * The fixed openings of the messages core gives a refusal or a refusal-like gateway answer: a guardrail block, a model refusal, a
 * tool denial the provider cannot honour, a gateway refusal (a permission, a rate limit, a busy provider, a timeout), a refused or
 * wrong key, a model outside the key's catalogue, a guardrail with no check, a refused sandbox credential, an unreadable model
 * catalogue or a refused image output. A native failed run records the message in the failed step's `error`, and
 * `output: { error }` for the run. It is matched on a failed agent or sub-task step's `error` and on the run's readable
 * `output.error` (a tool step's own error is not matched). A tool's error an agent step raised and a child run's error carried up
 * to its parent step are the tool's or the child's own text, so a match only hides the withheld file names (`refused`): it does not
 * choose the reply's reason, and it is not shown.
 */
const REFUSAL_MESSAGES: readonly RegExp[] = [
  /^Guardrail "[^"]*" blocked the (?:request|answer|tool call|tool result): /, // OmegaGuardrailBlockedError, guardrail_blocked
  /^Model .+ from provider .+ refused the response \(/, // OMEGA_MODEL_REFUSAL
  /^Agent \S+ denies \S+, (?:which provider .+ cannot leave out \(|but provider .+ anyway \()/, // OMEGA_DENIED_TOOL_UNAVAILABLE
  /^The gateway refused this request\./, // ONE_KEY_GATEWAY_REFUSED
  /^Agent "[^"]*" declares block guardrails? .* with no check, so nothing would enforce (?:it|them)\./, // guardrail_unenforced
  /^AGENTCC_API_KEY is set but is not a gateway key\./, /^The gateway did not accept this key\./, // ONE_KEY_NOT_A_GATEWAY_KEY, ONE_KEY_INVALID
  /^This is an EE agent key; use a Gateway API key\./, /^This model is not in the gateway catalogue for this key\./, // ONE_KEY_SCOPE_DENIED, ONE_KEY_MODEL_NOT_IN_CATALOGUE
  /^Managed sandbox broker credential injection is disabled\./, // managed_sandbox_credential_injection_refused
  /^The gateway model catalogue could not be read\./, /^Model provider \S+ returned an image it does not accept \(/
];
/** The class names of a guard, policy or credential refusal error, as an error record (`{ name, code }`) carries them. */
const REFUSAL_NAMES: ReadonlySet<unknown> = new Set(["OmegaGuardrailBlockedError", "OmegaModelRefusalError", "DeniedToolUnavailableError",
  "OmegaGuardrailUnenforcedError", "ManagedSandboxCredentialInjectionRefusedError", "OneKeyGatewayError", "OneKeyGatewayRefusalError"]);
/** The prefixes a child workflow or map run's failure gains in its parent step's error (core workflow-nested.ts), any depth. */
const CHILD_PREFIX = /^(?:(?:Workflow step \S+ failed in child workflow \S+|Map step \S+ failed at item \d+ \(child workflow \S+\)): )+/;
/**
 * A recorded error that is refusal-like, so the withheld names are hidden: a message with a refusal's opening (after any child-run
 * prefix), or an error record with a refusal's code or class name. It is not read for the reply's reason: the text, code and class
 * name of an error can be a tool's, a connector's or a child run's own.
 */
function refusalError(error: unknown): boolean {
  if (typeof error === "string") { const message = error.slice(0, 4096).replace(CHILD_PREFIX, ""); return REFUSAL_MESSAGES.some(pattern => pattern.test(message)); }
  const code = ownField(error, "code");
  return (typeof code === "string" && (REFUSAL_CODES.has(code) || code.startsWith("ONE_KEY_"))) || REFUSAL_NAMES.has(ownField(error, "name"));
}
/** The step kinds whose failure can hide a guard or credential refusal: an agent step, and a child workflow or map run. */
const OPAQUE_KINDS: ReadonlySet<unknown> = new Set(["agent", "workflow", "map"]);
/** The core `metadata.failure` causes that are not a refusal: a run limit, a routing, state or command error, a step hook or an error handler. */
const PLAIN_FAILURES: ReadonlySet<unknown> = new Set(["run_limit_exceeded", "handoff_target_not_successor", "handoff_target_ambiguous", "state_channel_undeclared",
  "state_channel_type_mismatch", "parent_command_invalid", "parent_command_conflict", "per_thread_needs_session", "stateless_child_paused", "step_hook_failed",
  "error_handler_failed", "error_handler_invalid"]);
/** A failed agent or sub-task step whose own data fields do not say why it failed. */
const opaqueFailure = (step: unknown) => ownField(step, "status") === "failed" && OPAQUE_KINDS.has(ownField(step, "kind")) &&
  !PLAIN_FAILURES.has(ownField(ownField(step, "metadata"), "failure"));
/**
 * A failed agent or sub-task step whose own `error` is refusal-like (a native error field keeps the message), which hides the
 * withheld file names. A tool step's error is the tool's own text, so it is not read.
 */
const refusedFailure = (step: unknown) => opaqueFailure(step) && refusalError(ownField(step, "error"));
/** A step's own record of a refusal: a refused tool result in its output or its own tool result, or a blocking guardrail outcome. */
function recordsRefusal(step: unknown): boolean {
  const output = ownField(step, "output");
  if ((ownElements(ownField(output, "toolResults")) ?? []).some(result => refusedResult(ownField(result, "metadata")))) return true;
  return refusedResult(ownField(output, "metadata")) || refusedResult(ownField(ownField(step, "toolResult"), "metadata")) || guardBlocked(ownField(output, "guardrails"));
}
/** A step that records a refusal, whatever its status: a rejected approval, a refused tool result, a blocking guardrail, or a handled refusal. */
function stepRefused(step: unknown): boolean {
  const metadata = ownField(step, "metadata");
  if (ownField(metadata, "refusalObserved") === true || ownField(metadata, "failure") === "approval_rejected" || refusedFailure(step)) return true;
  if (ownField(step, "status") === "failed" && refusalKind(step) !== undefined) return true;
  const code = ownField(ownField(ownField(step, "errorHandled"), "error"), "code");
  if (typeof code === "string" && (REFUSAL_CODES.has(code) || code.startsWith("ONE_KEY_"))) return true;
  return recordsRefusal(step);
}
/**
 * The refusal kind core recorded on a failed step or a failed run record: its own `metadata.refusal.kind`. Core sets that field only
 * for an error it created itself (a guardrail block, a model refusal, a tool denial the provider cannot honour, a gateway permission
 * denial, a refused key or setup), and carries it to a parent step only from a child's own field, so tool, connector or child text
 * cannot set it. Inherited and accessor values are not read.
 */
function refusalKind(record: unknown): ChannelRefusalCause | undefined {
  const kind = ownField(ownField(ownField(record, "metadata"), "refusal"), "kind");
  return kind === "policy" || kind === "setup" ? kind : undefined;
}
/** Core ends a parallel superstep with its first failed result. On resume, the same node can run again;
 * its old failure remains in the history but cannot explain a new terminal result. */
function terminalFailedStep(steps: readonly unknown[]): unknown {
  const terminal = ownField(steps.at(-1), "superstep");
  const grouped = typeof terminal === "number" && Number.isSafeInteger(terminal);
  const seen = new Set<string>();
  let selected: unknown;
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    if (grouped && ownField(step, "superstep") !== terminal) break;
    const node = ownField(step, "nodeId");
    if (typeof node === "string") {
      if (seen.has(node)) continue;
      seen.add(node);
    }
    if (ownField(step, "status") !== "failed") continue;
    if (!grouped) return step;
    selected = step;
  }
  return selected;
}

/**
 * A native failed run's `output.error` that can mark the run `refused` (count only). It is the first failed step's error; when that
 * step is a tool step (or another step whose error is not a refusal's), the same text is the tool's own and is not read. It does not
 * choose the reply's reason: a message is not read for that.
 */
function outputReadable(error: unknown, steps: readonly unknown[]): boolean {
  return error !== undefined && !steps.some(step => ownField(step, "status") === "failed" && ownField(step, "error") === error && !opaqueFailure(step));
}

/**
 * The category of a failed run, read from own data fields only (an `error` string is only matched, see {@link REFUSAL_MESSAGES}): `stopReason.kind === "step_limit"`
 * (with `stepLimit` when it is a safe integer), else `tool` for a terminal tool step, `subtask` for a workflow or map, or `step`.
 * An agent step covers hooks, model calls and tool calls, so its kind alone does not identify what failed.
 * `refused: true` is added when any step records a refusal: `metadata.failure === "approval_rejected"`, a tool result whose
 * metadata records a rejected approval or a guardrail, allowlist, pre-action or sandbox denial, a blocking guardrail outcome, or a
 * guard, policy or credential failure an error handler took over, or a failed agent or sub-task step (or the run's
 * `output.error`, when no tool step's own error gave it) whose recorded error is refusal-like as core words it.
 * `stoppedBy` comes only from the terminal failed step's `metadata.refusal.kind`, or the run's own field if steps are absent
 * or contain no failure. A plain failure or step limit takes precedence.
 * `opaque: true` is added when a failed agent or sub-task step has no cause of its own.
 */
export function channelRunFailure(run: { stopReason?: unknown; steps?: unknown; output?: unknown; metadata?: unknown }): ChannelRunFailure {
  const steps = ownElements(ownField(run, "steps")) ?? [], error = ownField(ownField(run, "output"), "error");
  const readable = outputReadable(error, steps);
  const marks = { ...(steps.some(stepRefused) || (readable && refusalError(error)) || refusalKind(run) !== undefined ? { refused: true as const } : {}),
    ...(steps.some(opaqueFailure) ? { opaque: true as const } : {}) };
  const stop = ownField(run, "stopReason");
  if (ownField(stop, "kind") === "step_limit") {
    const limit = ownField(stop, "stepLimit");
    return typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0 ? { kind: "step_limit", stepLimit: limit, ...marks } : { kind: "step_limit", ...marks };
  }
  const step = terminalFailedStep(steps);
  if (step !== undefined) {
    const kind = ownField(step, "kind");
    const cause = PLAIN_FAILURES.has(ownField(ownField(step, "metadata"), "failure")) ? undefined : refusalKind(step);
    return { kind: kind === "tool" ? "tool" : kind === "workflow" || kind === "map" ? "subtask" : "step", ...marks,
      ...(cause === undefined ? {} : { stoppedBy: cause }) };
  }
  const cause = refusalKind(run);
  return { kind: "step", ...marks, ...(cause === undefined ? {} : { stoppedBy: cause }) };
}

/** What the person is told after a run finished by approval but failed; it needs no run, so every approval continuation can use it. */
export const CHANNEL_APPROVED_FAILED = "Approved, but I could not finish this request. Send your message again to retry.";
/** What a rejected approval is told. */
export const CHANNEL_REJECTED = "Rejected; the run did not continue.";

const FAILED_REASON: Readonly<Record<ChannelRunFailure["kind"], string>> = {
  step_limit: "", tool: "I could not finish this request because one of my tools failed.",
  subtask: "I could not finish this request because one of my sub-tasks failed.", step: "I could not finish this request because something failed partway through."
};
/** The reason and next step for a run a guard or policy check stopped: a resend would meet the same check. */
export const CHANNEL_REFUSED_REASON = "I could not finish this request because a safety or policy check stopped it.";
export const CHANNEL_REFUSED_NEXT = "If you think the check is wrong, ask your admin to review it.";
/** The reason and next step for a run the deployment's key or setup stopped: neither a resend nor a changed request helps. */
export const CHANNEL_SETUP_REASON = "I could not finish this request because of a problem with how I am set up.";
export const CHANNEL_SETUP_NEXT = "Ask your admin to check my setup.";
/** `a`, `a and b`, `a, b and c`: the last two joined with "and", no comma before it. */
const listed = (items: readonly string[]) => items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
/**
 * What the run held back: its file count, the names to list (file names only, five at most, and only when `named`; each inline
 * code with `code`) and whether it held back text.
 */
function heldBack(output: unknown, named: boolean, code: boolean): { files: number; names: readonly string[]; text: boolean } {
  const held = withheldSummary(output, maskKnownCredentialValues);
  return { files: held.files, text: held.text, names: !named ? [] : code ? held.names.map(inlineCode) : held.names };
}
/**
 * The clause that ends the reason sentence when at most one file was held back: one file reads `, so <name> was not sent.`
 * (counted only, `, so the file was not sent.`); held text alone reads `, so what I had written was not sent.` except on a
 * streamed channel (`streamed`), where a stream may have shown it. With nothing held back it is `.`: the reason sentence just ends.
 */
const heldClause = (held: ReturnType<typeof heldBack>, streamed: boolean): string => held.files === 1 ? `, so ${held.names[0] ?? "the file"} was not sent.` : held.files === 0 && held.text && !streamed ? ", so what I had written was not sent." : ".";
/**
 * A listed name as inline code (`` `name` ``), for WhatsApp, which would otherwise wrap a name at the zero-width space before its
 * dot on a phone. Inside the code span a word joiner (U+2060) takes each zero-width space's place: it still keeps the name from
 * auto-linking and gives no line break. A listed name holds no backtick (`plainFilename` turns it into `-`).
 */
const inlineCode = (name: string) => `\`${name.replace(/\u200b/g, "\u2060")}\``;
/** A reason sentence without its final period, so the held-back clause can end it. */
const unended = (reason: string) => reason.replace(/\.$/, "");

/**
 * The reply for a run that ended `failed`, `refused` or `cancelled`, or undefined for every other status (which keeps its own
 * handling). It says why in the first person from the run's structured fields, what the run held back, and what to do next. A failed
 * run that a refusal ended (`stoppedBy`), and a refused run (a guard or policy check unless its cause is setup), gives {@link CHANNEL_REFUSED_REASON} and {@link CHANNEL_REFUSED_NEXT} for a guard or policy check, or
 * {@link CHANNEL_SETUP_REASON} and {@link CHANNEL_SETUP_NEXT} for the deployment's key or setup, not a retry, unless it stopped at
 * its step limit. A failure `kind` the type does not list (from an untyped caller) reads as `step`. Studio's error text is not shown.
 * Two or more held files lead the reply: `No files were sent. <reason>`, a `Not sent: a, b and c.` paragraph (five names at most,
 * then `and N more`) and the next step as its own paragraph; counted only, `None of the N files were sent. <reason>` and the next
 * step. Otherwise the reason sentence ends with what was held back (see `heldClause`; nothing held back adds no clause, so a run
 * that had no file says nothing about files) and the next step follows; a refusal stop puts its next step in a paragraph of its
 * own and, when its reason sentence gets no clause, adds `No files were sent.` (no failed, refused or cancelled run sends a file).
 * The held-back files are named (each through `plainFilename`) only when nothing points at a guard, policy or credential refusal:
 * not when the failure is `refused`, not when the output carries a blocking guardrail outcome, and not when a failed run has a
 * failed agent or sub-task step with no cause of its own (`opaque`), whose missing or refused credential, blocking guardrail or
 * child refusal looks like any other error in the structured fields. Then the files are counted only. The names are shown only
 * here, in the reply to the conversation that started the run. `codeNames` writes each listed name as inline code (WhatsApp, so a
 * phone keeps it on one line). `streamed` is the streamed channels' form ({@link channelRunText}): the retry advice says to send
 * the message again the same way, and held text alone gives no clause.
 */
export function channelRunNotice(status: unknown, details?: { readonly failure?: ChannelRunFailure | undefined; readonly output?: unknown; readonly codeNames?: boolean; readonly streamed?: boolean }): string | undefined {
  const named = details?.failure?.refused !== true && !guardBlocked(ownField(details?.output, "guardrails")), code = details?.codeNames === true;
  const streamed = details?.streamed === true, again = streamed ? "again the same way" : "again";
  let reason: string, next: string, show = named, refusal = false;
  if (status === "cancelled") { reason = `${CANCELLED_OPENING}.`; next = `Send your message ${again} to run it.`; }
  else if (status === "failed" || status === "refused") {
    const failure = details?.failure ?? { kind: "step" as const };
    // A refused run (core's own outcome for a refusal) is told as one: by its setup cause, else as a check that stopped it.
    const cause = failure.kind === "step_limit" ? undefined : failure.stoppedBy ?? (status === "refused" ? "policy" : undefined);
    reason = failure.kind === "step_limit"
      ? failure.stepLimit === undefined ? "I could not finish this request: the task needed more steps than I can take for one request."
        : `I could not finish this request: the task needed more than the ${failure.stepLimit} steps I can take for one request.`
      : cause === "policy" ? CHANNEL_REFUSED_REASON : cause === "setup" ? CHANNEL_SETUP_REASON
        : Object.hasOwn(FAILED_REASON, failure.kind) ? FAILED_REASON[failure.kind] : FAILED_REASON.step;
    next = failure.kind === "step_limit" ? `Ask for a smaller part of the task, or send your message ${again} to retry.`
      : cause === "policy" ? CHANNEL_REFUSED_NEXT : cause === "setup" ? CHANNEL_SETUP_NEXT : `Send your message ${again} to retry.`;
    show = named && failure.opaque !== true && status !== "refused"; refusal = cause !== undefined;
  } else return undefined;
  const held = heldBack(details?.output, show, code), clause = heldClause(held, streamed);
  if (held.files > 1) {
    const roll = held.names.length === 0 ? [] : [`Not sent: ${listed(held.files > held.names.length ? [...held.names, `${held.files - held.names.length} more`] : held.names)}.`];
    return [`${roll.length > 0 ? "No files were sent." : `None of the ${held.files} files were sent.`} ${reason}`, ...roll, next].join("\n\n");
  }
  return refusal ? `${unended(reason)}${clause}${clause === "." ? " No files were sent." : ""}\n\n${next}` : `${unended(reason)}${clause} ${next}`;
}

/** The longest throttle a final reply waits out on its edit path: a platform that asks for more gets the final as a new message instead. */
export const FINAL_EDIT_MAX_WAIT_MS = 30_000;
/** A final reply's retries: the first attempt and up to five more, a stated Retry-After honoured with at most 10 percent of jitter on top. */
const FINAL_RETRY = { maxAttempts: SEND_RETRY_FINAL_MAX_ATTEMPTS, retryAfterJitter: 0.1 } as const;

/** What a refused file leaves behind while a reply is sent: the notices waiting for a later file, whether any message of the reply went out,
 * and the layout an `introCaption` reply took (its text is the first file's caption, or went as its own text after that file was refused). */
interface ReplyCarry { pending: FileNotSent[]; sentAny: boolean; intro?: "caption" | "sent" }
const EMPTY_CARRY = (): ReplyCarry => ({ pending: [], sentAny: false });
function readCarry(inbox: ChannelInbox, item: ChannelInboxItem): ReplyCarry {
  const raw = inbox.getCursor(item.channel, replyCarryKey(item));
  if (raw === undefined) return EMPTY_CARRY();
  try {
    const parsed = JSON.parse(raw) as { pending?: unknown; sentAny?: unknown; intro?: unknown };
    // A carried name goes through the file-name sanitizer again: one carried by an earlier build is shown as a new one is.
    const pending = (ownElements(ownField(parsed, "pending")) ?? []).filter((entry): entry is FileNotSent => entry !== null && typeof entry === "object")
      .map(entry => ({ ...entry, filename: channelFilename(ownField(entry, "filename"), "file", typeof ownField(entry, "mimeType") === "string" ? ownField(entry, "mimeType") as string : "") }));
    return { pending, sentAny: parsed.sentAny === true, ...(parsed.intro === "caption" || parsed.intro === "sent" ? { intro: parsed.intro } : {}) };
  } catch { return EMPTY_CARRY(); }
}
const refusalReason = (sent: SendResult | undefined): FileNotSent["reason"] =>
  sent === undefined ? "no_file_support" : sent.refusal === "permission" ? "permission" : sent.refusal === "type" ? "platform_type" : sent.refusal === "size" ? "platform_size" : "upload_refused";

/**
 * Sends a final reply chunk by chunk, then the files committed with it (see {@link ChannelInbox.outputFiles}), and survives a
 * throttle or a transient failure: each chunk and file is retried with the gateway's bounded backoff (the first attempt and up
 * to five retries, Retry-After honoured up to 60 s with at most 10% jitter, the `signal` ends the wait). The number of steps
 * the platform accepted is kept in the inbox, so a retry of the whole item after a restart or a later failure resumes after
 * the last one recorded (ones accepted but not recorded can go again); a refused chunk throws `fail()` and ends the send.
 *
 * A file goes with `sendFile`. When there is no `sendFile`, or the platform refuses the file for good (not `retryable: true`,
 * such as a Slack app without `files:write`), the `Not attached:` notice goes in its place.
 *
 * Two layouts. The legacy layout sends the chunks, then the files, a refused file's notice in its place; it is used by every
 * platform without `captionMaxLength`, and by an item whose stored count is a bare integer above 0 (one in flight across an
 * upgrade, and every Slack item). The caption layout is for a platform with `captionMaxLength`: one file and text that is one
 * chunk short enough to caption it go as one message, and a refusal is carried into the caption of the next file that goes
 * out (or sent as text after the last file), so the content comes first. Its count is written `c<n>`. If a merged file is
 * refused, `mergedRefusalText` can supply the text to send with the refusal notice instead of the original caption. With
 * `introCaption`, the text of a reply with several files goes as the first file's caption the same way (see that option).
 */
export async function sendReplyChunks(options: {
  readonly inbox: ChannelInbox; readonly item: ChannelInboxItem; readonly chunks: readonly string[];
  /** The platform's display name, for the notice. */
  readonly platform: string;
  /** `index` is the chunk's place in the reply (0 for the first), the same on every retry and after a resume. `first` is true for the first message of this reply that goes out. */
  readonly send: (text: string, index: number, extra?: { readonly first: boolean }) => Promise<SendResult>; readonly signal: AbortSignal; readonly fail: () => Error;
  readonly sendFile?: (file: OutboundFile, extra: { readonly caption?: string; readonly first: boolean }) => Promise<SendResult>;
  /** The longest caption a file takes (Telegram and WhatsApp 1024); unset on a platform whose files have none. */
  readonly captionMaxLength?: number | undefined;
  /** The caption's length as the platform counts it (Telegram counts the text after formatting). */
  readonly measureCaption?: (chunk: string) => number;
  /** The formatted reply text to send with a refusal notice if the merged file is refused. */
  readonly mergedRefusalText?: string | undefined;
  /** How many of `chunks` the caller has already sent itself (Slack streams its text first); sending starts after them. */
  readonly start?: number;
  /**
   * Caption layout (WhatsApp): reply text containing a preflight refusal notice stays separate from the files. A carried notice
   * that would be the whole caption of another file goes as text right before that file instead. It quotes the inbound message
   * when it is the first message of the reply.
   */
  readonly noticeOwnMessage?: boolean;
  /**
   * Caption layout: with several files and text that is one chunk short enough to caption, the text goes as the first file's
   * caption (WhatsApp), not as a message of its own, and the count covers the files only. If the platform refuses that file,
   * the text goes as its own first message, then the other files, with that file's notice placed as for any refused file. The
   * layout is recorded with the reply, so a resumed send keeps it and does not send the text again; an item whose count was
   * recorded without it (one in flight across an upgrade) keeps text then files.
   */
  readonly introCaption?: boolean;
}): Promise<void> {
  const { inbox, item, chunks, signal, platform } = options, channel = item.channel;
  const files = inbox.outputFiles(item);
  const progress = replyProgressKey(item); let unrecorded = false;
  const raw = inbox.getCursor(channel, progress);
  const legacyCount = raw !== undefined && /^[1-9][0-9]*$/.test(raw) && Number.isSafeInteger(Number(raw));
  const captions = options.captionMaxLength !== undefined && !legacyCount && (raw === undefined || /^c[0-9]+$/.test(raw) || /^0+$/.test(raw));
  const measure = options.measureCaption ?? ((chunk: string) => chunk.length);
  // A short chunk can caption a file unless this channel keeps preflight refusal notices out of captions.
  const fits = chunks.length === 1 && (options.start ?? 0) === 0 && measure(chunks[0]!) <= options.captionMaxLength!
    && !(options.noticeOwnMessage === true && (inbox.get(item)?.outputHasFileNotice ?? raw === undefined) !== false);
  const merged = captions && files.length === 1 && fits;
  const recorded = raw === undefined ? 0 : Number(captions || /^c/.test(raw) ? raw.replace(/^c/, "") : raw);
  const from = Math.max(Number.isSafeInteger(recorded) && recorded > 0 ? recorded : 0, options.start ?? 0);
  const carry = captions ? readCarry(inbox, item) : EMPTY_CARRY();
  // Several files with text short enough to caption the first: decided when nothing is recorded, then kept from the carry. A
  // count recorded without the mark (an item in flight across an upgrade) keeps text then files.
  const intro = captions && options.introCaption === true && files.length > 1 && (carry.intro !== undefined || (from === 0 && fits));
  if (intro && carry.intro === undefined) carry.intro = "caption";
  const total = merged ? 1 : intro ? files.length : chunks.length + files.length;
  const first = (index: number) => captions ? !carry.sentAny : index === 0;
  const text = (value: string, index: number) => sendWithRetry(() => options.send(value, index, { first: first(index) }), { signal, ...FINAL_RETRY });
  const refusedEntry = (file: OutboundFile, sent: SendResult | undefined): FileNotSent => ({ filename: file.filename, mimeType: file.mimeType, bytes: file.data.byteLength, platform, reason: refusalReason(sent) });
  const attempt = async (file: OutboundFile, caption: string | undefined, index: number): Promise<{ result: SendResult; refused?: SendResult | undefined }> => {
    const sendFile = options.sendFile;
    const sent = sendFile === undefined ? undefined : await sendWithRetry(() => sendFile(file, { ...(caption === undefined ? {} : { caption }), first: first(index) }), { signal, ...FINAL_RETRY });
    if (sent !== undefined && (sent.success || sent.retryable === true)) return { result: sent }; // a transient failure still fails the send, to be retried
    return { result: { success: true }, refused: sent ?? { success: false } };
  };
  const sendOne = async (index: number): Promise<SendResult> => {
    if (!captions) {
      if (index < chunks.length) return text(chunks[index]!, index);
      const file = files[index - chunks.length]!, { result, refused } = await attempt(file, undefined, index);
      return refused === undefined ? result : text(fileNotSentNotice([refusedEntry(file, options.sendFile === undefined ? undefined : refused)]), index);
    }
    if (!merged && !intro && index < chunks.length) { const result = await text(chunks[index]!, index); if (result.success) carry.sentAny = true; return result; }
    const fileIndex = merged ? 0 : intro ? index : index - chunks.length, file = files[fileIndex]!;
    const own = merged || (intro && fileIndex === 0 && carry.intro === "caption") ? chunks[0] : undefined;
    const last = fileIndex === files.length - 1, hadPending = carry.pending.length > 0;
    const notice = hadPending ? fileNotSentNotice(carry.pending) : "";
    let caption = own, after: string | undefined;
    if (hadPending && own === undefined && options.noticeOwnMessage === true) {
      const posted = await text(notice, index);
      if (!posted.success) return posted;
      carry.sentAny = true; carry.pending = [];
      // Recorded before the file goes, so a retry of this step sends the file without the notice again.
      try { inbox.setCursor(channel, replyCarryKey(item), JSON.stringify(carry)); } catch { /* a retry may send the notice again */ }
    } else if (hadPending) {
      const joined = [own, notice].filter(part => part !== undefined && part !== "").join("\n\n");
      if (measure(joined) <= options.captionMaxLength!) caption = joined; else after = notice;
    }
    const { result, refused } = await attempt(file, caption, index);
    if (refused === undefined) {
      if (!result.success) return result;
      carry.sentAny = true;
      if (after !== undefined) { const posted = await text(after, index); if (!posted.success) return posted; }
      carry.pending = [];
      return result;
    }
    const entry = refusedEntry(file, options.sendFile === undefined ? undefined : refused);
    if (intro && fileIndex === 0 && own !== undefined) {
      // Send the rest of the intro as text and record the fallback so a retry does not send it again.
      const remaining = withoutRefusedAttachment(own, file);
      if (remaining !== "") {
        const posted = await text(remaining, 0);
        if (!posted.success) return posted;
        carry.sentAny = true;
      }
      carry.intro = "sent";
      try { inbox.setCursor(channel, replyCarryKey(item), JSON.stringify(carry)); } catch { /* a retry may send the text again */ }
    }
    if (!last) { if (!carry.pending.some(known => known.filename === entry.filename && known.reason === entry.reason)) carry.pending.push(entry); return { success: true }; }
    const remaining = merged ? options.mergedRefusalText ?? own ?? "" : "";
    const posted = await text(withNotSentNotice(remaining, fileNotSentNotice([...carry.pending, entry]), false), index);
    if (posted.success) { carry.sentAny = true; carry.pending = []; }
    return posted;
  };
  for (let index = Math.min(from, total); index < total; index += 1) {
    signal.throwIfAborted();
    const result = await sendOne(index);
    if (!result.success) throw options.fail(); // Never expose a provider body or a transport URL containing a credential.
    try {
      if (captions) inbox.setCursor(channel, replyCarryKey(item), JSON.stringify(carry)); // before the count advances, so a restart rebuilds the same caption
      inbox.setCursor(channel, progress, captions ? `c${index + 1}` : String(index + 1));
    } catch { if (!unrecorded) { unrecorded = true; process.stderr.write("omega serve: channel reply progress not recorded\n"); } }
  }
}

/** Where an item's live reply preview lives, as recorded in the inbox. */
export interface RecordedPreview {
  readonly id: string;
  readonly mode?: string | undefined;
  /** The text the live message shows, where the channel records it (a Slack stream, so a restart can finish it with the rest). */
  readonly text?: string | undefined;
  /** When the live message was opened, in epoch milliseconds, where the channel records it. */
  readonly since?: number | undefined;
  /** A replacement was accepted and the draft is owed a delete. */
  readonly deleteOwed?: true;
}

/** The preview cursor of an item, or undefined when none is recorded or it is unreadable. */
export function readReplyPreview(inbox: ChannelInbox, item: ChannelInboxItem): RecordedPreview | undefined {
  const raw = inbox.getCursor(item.channel, replyPreviewKey(item));
  if (raw === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    const field = (key: string): unknown => Object.getOwnPropertyDescriptor(parsed ?? {}, key)?.value;
    const id = field("id"), mode = field("mode"), text = field("text"), since = field("since");
    return typeof id === "string" && id !== "" ? { id, ...(typeof mode === "string" ? { mode } : {}), ...(typeof text === "string" ? { text } : {}),
      ...(typeof since === "number" && Number.isFinite(since) ? { since } : {}), ...(field("deleteOwed") === true ? { deleteOwed: true } : {}) } : undefined;
  } catch { return undefined; }
}
/** Records the live message of an item's reply preview, so a restart edits it instead of posting another. Best effort. */
export function recordReplyPreview(inbox: ChannelInbox, item: ChannelInboxItem, shown: RecordedPreview): void {
  try {
    inbox.setCursor(item.channel, replyPreviewKey(item), JSON.stringify({ id: shown.id, ...(shown.mode === undefined ? {} : { mode: shown.mode }),
      ...(shown.text === undefined ? {} : { text: shown.text }), ...(shown.since === undefined ? {} : { since: shown.since }),
      ...(shown.deleteOwed === true ? { deleteOwed: true } : {}) }));
  } catch { /* the final reply then posts fresh, as without a preview */ }
}
/** Checkpoints the accepted draft replacement before attempting deletion. A failed write throws. */
export function recordOwedPreviewDelete(inbox: ChannelInbox, item: ChannelInboxItem, preview: RecordedPreview): void {
  inbox.setCursor(item.channel, replyPreviewKey(item), JSON.stringify({ ...preview, deleteOwed: true }));
}
export function dropReplyPreview(inbox: ChannelInbox, item: ChannelInboxItem): void {
  try { inbox.deleteCursor(item.channel, replyPreviewKey(item)); } catch { /* nothing to clean up */ }
}

type RemovePreview = (preview: RecordedPreview) => Promise<SendResult | void>;
async function removePreviewWithRetry(remove: RemovePreview, preview: RecordedPreview, signal: AbortSignal): Promise<SendResult | undefined> {
  try { return await sendWithRetry(async () => (await remove(preview)) ?? { success: true }, { signal, ...FINAL_RETRY }); }
  catch { signal.throwIfAborted(); return undefined; }
}

/**
 * Sends a final reply over a live preview: with no recorded progress, one edit can turn the preview into chunk 0, and the
 * rest follow through `sendReplyChunks`. A draft that cannot become the reply is removed after the replacement goes out.
 * Editing and removing a message do not add alerts. A definitive removal refusal is tolerated; with caption-layout progress,
 * a transient failure can leave cleanup pending without resending the reply. Without a preview this is `sendReplyChunks`.
 * An empty successful reply is handled by {@link deliverIncomplete}.
 */
export async function sendFinalOverPreview(options: Parameters<typeof sendReplyChunks>[0] & {
  readonly edit: (preview: RecordedPreview, text: string) => Promise<SendResult>;
  /** Removes the draft once the final reply is sent, when the draft could not become it. */
  readonly remove?: RemovePreview;
  /** The text the live message shows, when matching it avoids a closing edit (not a Teams stream). */
  readonly unchanged?: string | undefined;
  /** The platform already refused an edit of this draft, so none is tried again: the draft is replaced by the fresh final reply. */
  readonly skipEdit?: boolean;
}): Promise<void> {
  const { inbox, item, chunks, signal } = options, preview = readReplyPreview(inbox, item);
  const progress = () => inbox.getCursor(item.channel, replyProgressKey(item));
  const hasCaptionProgress = (raw: string | undefined) => /^c[1-9][0-9]*$/.test(raw ?? "");
  const raw = progress();
  // An in-place edit records a bare count; caption progress means the preview stood beside the replacement.
  let leftover = hasCaptionProgress(raw) ? preview : undefined;
  if (preview !== undefined && Number(raw?.replace(/^c/, "") ?? 0) === 0) {
    // A reply of only files has no chunk for the draft to become: the draft goes once the files are sent.
    let edited = chunks.length > 0 && options.unchanged !== undefined && options.unchanged === chunks[0];
    if (!edited && chunks.length > 0 && options.skipEdit !== true) { try { edited = (await sendWithRetry(() => options.edit(preview, chunks[0]!), { signal, ...FINAL_RETRY, maxAskedMs: FINAL_EDIT_MAX_WAIT_MS })).success; } catch (error) { signal.throwIfAborted(); void error; } }
    if (edited) {
      try { inbox.setCursor(item.channel, replyProgressKey(item), "1"); } catch { process.stderr.write("omega serve: channel reply progress not recorded\n"); }
    } else leftover = preview;
  }
  await sendReplyChunks(options);
  if (leftover !== undefined && options.remove !== undefined) {
    const removed = await removePreviewWithRetry(options.remove, leftover, signal);
    // Keep the admission for cleanup only when replay can identify the replacement from its cursor.
    if (removed?.success === false && removed.retryable === true && hasCaptionProgress(progress())) throw options.fail();
  }
}

/** Why a reply stopped early: the run failed (or was cancelled), or it finished with no reply text. */
export type IncompleteReason = "failed" | "empty";
/** The line a shown answer ends with when it stopped early: what happened and what to do, in plain words. */
export const INCOMPLETE_FAILED = "This answer stopped early because something went wrong. Send your message again to retry.";
export const INCOMPLETE_EMPTY = "This answer stopped before it was finished. Send your message again to retry.";
/** The same rule when no text was shown yet: the line is sent alone. */
export const NO_ANSWER_FAILED = "Something went wrong before an answer was written. Send your message again to retry.";
export const NO_ANSWER_EMPTY = "No answer was written this time. Send your message again to retry.";

/** The line for a reply that stopped early: after shown text (`shown` true) or alone. */
export const incompleteLine = (reason: IncompleteReason, shown: boolean, fixed?: string): string =>
  fixed !== undefined ? fixed : shown ? (reason === "failed" ? INCOMPLETE_FAILED : INCOMPLETE_EMPTY) : (reason === "failed" ? NO_ANSWER_FAILED : NO_ANSWER_EMPTY);

/**
 * `text` without a trailing partial word. A reply streams in pieces that can end inside a word, so a preview or a kept draft
 * shows whole words only: it ends at whitespace, or after a sentence mark or a closing bracket or quote. A text with no
 * whitespace at all shows nothing while it is short (the first word is still arriving) and is kept as it is once it is long
 * enough that it can only be a script written without spaces.
 */
export function wholeWords(text: string): string {
  if (/\s$/u.test(text)) return text.trimEnd(); // a platform keeps no trailing space, so one cannot make a different preview
  if (text === "" || /[.,;:!?…)\]}"'”’»。！？、，]$/u.test(text)) return text;
  const space = /\s\S*$/u.exec(text);
  if (space === null) return text.length < 40 ? "" : text;
  return text.slice(0, space.index).trimEnd();
}

/** `text` cut to at most `max` characters at a word boundary, with "…" appended when the cut dropped words. */
export function cutAtWord(text: string, max: number): string {
  if (text.length <= max) return text;
  let cut = text.slice(0, Math.max(0, max - 1));
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1); // keep a surrogate pair whole
  const whole = /\s/u.test(text.charAt(cut.length)) ? cut : (/\s\S*$/u.exec(cut) === null ? cut : cut.slice(0, /\s\S*$/u.exec(cut)!.index));
  return `${whole.trimEnd()}…`;
}

/**
 * The text the user already saw, kept, with the incomplete line under it: `shown`, a blank line, then "— <line>" (or, for a run
 * that failed or was cancelled, the labelled fixed sentence, see {@link channelRunClosing}). The shown text is cut at its end
 * (with "…") only when both would not fit in one platform message of `maxLength` characters. On a Markdown channel (`markdown`)
 * a code block the kept text leaves open is closed before the line, as {@link channelRunEnding} does.
 */
export function markedIncomplete(shown: string, reason: IncompleteReason, maxLength: number, whole = false, fixed?: string, markdown = false): string {
  // A run that failed or was cancelled ends the shown text with the labelled fixed sentence for its status, not the incomplete line.
  const tail = fixed !== undefined ? `\n\n${channelRunClosing(fixed)}` : `\n\n— ${incompleteLine(reason, true)}`;
  // `whole`: the text is what a preview already showed, which ends at a word; trimming it again would drop a word the user saw.
  const kept = whole ? shown : wholeWords(shown);
  const closed = closedFor(kept, markdown);
  if (closed.length + tail.length <= maxLength) return closed + tail;
  // A cut can open or close a block, so the closing line is read again on the cut text and room is kept for the longer one.
  let room = closed.length - kept.length, cut = cutAtWord(kept, Math.max(1, maxLength - tail.length - room));
  if (closedFor(cut, markdown).length - cut.length > room) { room = closedFor(cut, markdown).length - cut.length; cut = cutAtWord(kept, Math.max(1, maxLength - tail.length - room)); }
  return `${closedFor(cut, markdown)}${tail}`;
}

/** Retries a recorded cleanup. A successful delete or definitive refusal ends the obligation. */
export async function finishOwedPreviewDelete(remove: RemovePreview, preview: RecordedPreview, signal: AbortSignal): Promise<boolean> {
  const result = await removePreviewWithRetry(remove, preview, signal);
  return result !== undefined && (result.success || result.retryable !== true);
}

/**
 * Ends a reply that stopped early (the run failed, or finished with no text) without erasing what the user saw. With a live
 * message whose text is known (`shown`), that message keeps its text and gains the incomplete line through ONE `edit`; when the
 * edit is refused, or the shown text is not known (a restart), the line is sent as a new message under it. With `replace`, a
 * failed or cancelled run's reply takes the live message's place instead of ending its text. With nothing shown, the no-answer
 * line is sent alone. With `retainFailedRemoval`, acceptance of a replacement is recorded before deleting the preview, so
 * recovery can retry the deletion alone. Returns false if the reply was not accepted or this cleanup needs another attempt.
 */
export async function deliverIncomplete(options: {
  readonly inbox: ChannelInbox; readonly item: ChannelInboxItem; readonly signal: AbortSignal; readonly reason: IncompleteReason;
  /** The text the live message shows, when this process showed it. */
  readonly shown: string | undefined;
  readonly maxLength: number;
  /**
   * The reply for a failed or cancelled run, used in place of the incomplete line. With shown text it carries a label (see
   * {@link channelRunClosing}) unless `replace` is enabled; without shown text it is sent alone.
   */
  readonly fixed?: string | undefined;
  /** The channel renders Markdown (Slack, Teams): a code block the shown text leaves open is closed before the line. */
  readonly markdown?: boolean;
  readonly edit: (preview: RecordedPreview, text: string) => Promise<SendResult>;
  /** Sends a message; `replacesDraft` is true when the message is intended to replace the preview. */
  readonly send: (text: string, replacesDraft: boolean) => Promise<SendResult>;
  /** Removes the draft after a replacement message was accepted. Without it the line is sent under the draft. */
  readonly remove?: RemovePreview;
  /** Keeps a checkpoint for delete-only recovery when the replacement was accepted. */
  readonly retainFailedRemoval?: boolean;
  /** The platform already refused an edit of this draft, so none is tried. */
  readonly skipEdit?: boolean;
  /**
   * Uses the failed or cancelled run's reply alone (no kept text, no label), through the same one edit, or a new message
   * and the draft's removal, whether or not the shown text is known (Telegram).
   */
  readonly replace?: boolean;
}): Promise<boolean> {
  const { inbox, item, signal } = options, progress = replyProgressKey(item);
  if (Number(inbox.getCursor(item.channel, progress) ?? 0) > 0) return true; // already told
  const preview = readReplyPreview(inbox, item), shown = options.shown !== undefined && options.shown !== "" ? options.shown : undefined;
  const replace = options.replace === true ? options.fixed : undefined;
  let told = false, replaced = false;
  if (preview !== undefined && (shown !== undefined || replace !== undefined)) {
    const marked = replace ?? markedIncomplete(shown!, options.reason, options.maxLength, true, options.fixed, options.markdown === true);
    if (options.skipEdit !== true) {
      try { told = (await sendWithRetry(() => options.edit(preview, marked), { signal, ...FINAL_RETRY, maxAskedMs: FINAL_EDIT_MAX_WAIT_MS })).success; }
      catch { signal.throwIfAborted(); }
    }
    // A draft that cannot take the line is replaced by one message holding the same text and the line, so the reader keeps what
    // they were reading and sees no gap; the old draft goes right after it.
    if (!told && options.remove !== undefined) {
      try { told = (await sendWithRetry(() => options.send(marked, true), { signal, ...FINAL_RETRY })).success; replaced = told; }
      catch { signal.throwIfAborted(); }
    }
  }
  if (!told) {
    // With `replace` this fallback sends the same complete reply, so it also replaces the draft on success.
    const replaces = replace !== undefined && preview !== undefined && options.remove !== undefined;
    try { told = (await sendWithRetry(() => options.send(incompleteLine(options.reason, preview !== undefined, options.fixed), replaces), { signal, ...FINAL_RETRY })).success; replaced = replaces && told; }
    catch { signal.throwIfAborted(); }
  }
  if (!told) return false;
  if (replaced && preview !== undefined && options.remove !== undefined) {
    if (options.retainFailedRemoval === true) {
      recordOwedPreviewDelete(inbox, item, preview);
      return finishOwedPreviewDelete(options.remove, preview, signal);
    }
    await removePreviewWithRetry(options.remove, preview, signal);
  }
  try { inbox.setCursor(item.channel, progress, "1"); } catch { process.stderr.write("omega serve: channel reply progress not recorded\n"); }
  dropReplyPreview(inbox, item);
  return true;
}

/** The chunks of a final reply. An empty successful reply has none: it is ended by {@link deliverIncomplete} instead. */
export const replyChunks = (reply: string, split: (text: string) => string[]): string[] => reply === "" ? [] : split(reply);
/** What a denied approval is told: the uniform approve/deny wording beside {@link CHANNEL_REJECTED}, which stays exported. */
export const CHANNEL_DENIED = "Denied; the run did not continue.";
