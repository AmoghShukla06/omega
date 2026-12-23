import path from "node:path";
import { lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import {
  SHELL_EVALUATING_TOOL_NAMES,
  shellCommandWriteTargets,
  shellWriteEffectsAreKnown,
  type ShellWriteTargetOptions
} from "./shell-file-writes.js";
import { planTerminalExecCommand } from "./terminal-exec-command.js";
import type { JsonObject, ToolApprovalDecision, ToolApprovalRequest } from "./types.js";

/**
 * GATE-CT-018 — A DECLINE THE MODEL CANNOT ROUTE AROUND.
 *
 * The operator declined a `file_write` to `hello.txt`. One tool call later the same bytes were on
 * disk, written by `echo "hi" > hello.txt` with no prompt. It happened in three separate gate
 * sessions, twice through a plain redirect and once through five `cat << EOF > modN.ts` heredocs.
 *
 * The gate was not broken; it was answering a narrower question than the operator was asking.
 * "May this file_write run?" is a question about a TOOL CALL. "May this file change?" is a question
 * about a PATH, and it is the one a person means when they press Esc. Nothing carried the answer
 * from one tool to the next, so every tool asked its own question from scratch and the shell's
 * answer was "this is a low-risk command line".
 *
 * This module is that missing memory, and the enforcement built on it:
 *
 *   (a) {@link DeclinedWriteLedger} — the paths this conversation has declined, resolved to absolute
 *       so `hello.txt`, `./hello.txt` and the absolute form are one entry.
 *   (b) {@link withDeclinedWriteEnforcement} — a wrapper around any approval handler that refuses a
 *       SHELL write to a declined path outright, naming the decline, before the inner gate can rate
 *       it; and that records every refused write on the way back out.
 *
 * The wrapper runs the refusal BEFORE the inner handler on purpose: a saved "always" rule or a
 * session-approved prefix must never outrank a decline the operator gave in this turn.
 *
 * ── HOW LONG A DECLINE BINDS: THE REST OF THE TURN, NOT THE REST OF THE CONVERSATION ────────────
 *
 * It used to bind the whole conversation, and the release persona simulation (multi-turn-refine)
 * showed what that costs: the user declined one write of `pal.test.js`, then in a NEW message asked
 * for exactly that file and a run of it — and was refused ("you already declined a write to this path
 * in this conversation"), with the model promising not to "route around that decision", while the
 * decline card itself said "Ask again to bring the prompt back". Worse, the `unknownEffects` rule below
 * refused every `node -e`/`npm test` for the rest of the session once any path had been declined.
 *
 * The threat this module exists for is the MODEL routing around a "no" — the same bytes through
 * another tool one call later. That happens inside the turn the "no" was given in. A new message from
 * the operator is the operator speaking again; it re-opens the question, and the next attempt ASKS
 * (file tools always prompt; a shell write is gated as `writes_workspace_file`). So the host lifts
 * every earlier-turn decline when the operator sends a new message
 * ({@link liftDeclinedWritesForNewUserTurn}); within the turn, the refusal stands exactly as before.
 *
 * How the human changes their mind WITHIN the turn: `file_write`/`edit_file` on a declined path still
 * PROMPTS (that is the operator's own gate) — approving it clears the ledger entry and the shell route
 * re-opens with it. Under a posture where those file edits do NOT prompt (`/mode auto-edit` —
 * {@link DeclinedWriteEnforcementOptions.fileEditsAutoApproved}), there is no prompt to change a mind
 * with, so a file edit to a path declined in this turn is refused like the shell route; otherwise the
 * model could route around a declined shell write with `edit_file` one call later. The loud
 * `/mode full-access` posture short-circuits above this wrapper, as it does every other gate. What the
 * MODEL cannot do is any of that: it cannot re-open a path by switching tools, by rephrasing the
 * command, or by asking again in the same turn.
 *
 * After the operator's next message the path goes back through the ordinary gate — which prompts in
 * the default posture, and follows the operator's chosen posture otherwise (an edit under auto-edit
 * runs unasked, as every edit does there). The model is told exactly that, never "you will be asked".
 */

/** The write decisions this conversation has made, keyed by resolved absolute path. */
export interface DeclinedWriteLedger {
  /** Record that writes to these paths were refused. */
  readonly decline: (paths: readonly string[]) => void;
  /** Record that writes to these paths were allowed — clears any earlier decline. */
  readonly allow: (paths: readonly string[]) => void;
  /** True when this path is currently declined. */
  readonly isDeclined: (path: string) => boolean;
  /** The declined paths, resolved and absolute. */
  readonly declined: () => readonly string[];
}

/**
 * A ledger over a plain string array, so a session can own the STATE (serializable, survives an
 * approval handler being rebuilt mid-conversation on a model switch or provider recovery) while this
 * module owns the BEHAVIOUR.
 */
export function createDeclinedWriteLedger(backing: string[] = [], root = process.cwd()): DeclinedWriteLedger {
  const key = (target: string): string => physicalWritePath(absoluteSpelling(root, target));
  const matches = (declined: string, target: string): boolean => {
    const left = key(declined);
    const right = key(target);
    // A command replacing a directory can also replace any declined descendant.
    if (left === right || left.startsWith(`${right}${path.sep}`)) return true;
    try {
      const a = statSync(left);
      const b = statSync(right);
      return a.dev === b.dev && a.ino === b.ino;
    } catch { return false; }
  };
  return {
    decline: (paths) => {
      for (const target of paths) {
        const resolved = key(target);
        if (!backing.includes(resolved)) {
          backing.push(resolved);
        }
      }
    },
    allow: (paths) => {
      for (const target of paths) {
        const resolved = key(target);
        for (let at = backing.length - 1; at >= 0; at -= 1) {
          if (key(backing[at]!) === resolved) backing.splice(at, 1);
        }
      }
    },
    isDeclined: (target) => backing.some((declined) => matches(declined, target)),
    declined: () => [...backing]
  };
}

/**
 * The operator sent a NEW message: every decline given in an earlier turn is lifted, so the next
 * attempt at those paths goes back through the ordinary gate — which, in the default posture, PROMPTS
 * for a file tool and for a shell line that writes a file — instead of being refused outright. Call it
 * at the start of every turn the operator authored (never for a turn the host started on its own, such
 * as a `/goal` iteration or a scheduled task's prompt). Mutates the session-owned backing array in
 * place, so every handler built over it — including one rebuilt mid-conversation and a background
 * lane's — sees the same state. Returns the paths it lifted (resolved and absolute), for telemetry.
 */
export function liftDeclinedWritesForNewUserTurn(backing: string[]): readonly string[] {
  const lifted = [...backing];
  backing.length = 0;
  return lifted;
}

/** Preserve symlink/.. ordering until the filesystem has resolved it. */
function absoluteSpelling(root: string, target: string): string {
  return path.isAbsolute(target) ? target : `${root}${path.sep}${target}`;
}

/** Resolve existing ancestors and dangling final symlinks as well as files that already exist. */
function physicalWritePath(target: string, depth = 0): string {
  if (depth > 64) throw new Error("Cannot resolve write path: too many symbolic links.");
  // The JS realpath implementation normalizes '..' before resolving links. Native realpath
  // follows the kernel's traversal order, which is the order an actual redirect uses.
  try { return realpathSync.native(target); } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
  }
  try {
    if (lstatSync(target).isSymbolicLink()) {
      return physicalWritePath(absoluteSpelling(path.dirname(target), readlinkSync(target)), depth + 1);
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
  }
  const parent = path.dirname(target);
  if (parent === target) return target;
  return path.resolve(physicalWritePath(parent, depth + 1), path.basename(target));
}

/** Tool names whose approval decides a FILE write, and the argument that names the file. */
const FILE_WRITING_TOOL_PATH_ARGUMENT: Readonly<Record<string, string>> = {
  file_write: "path",
  edit_file: "path",
  file_delete: "path"
};

/**
 * The paths this approval request would write, unresolved. Empty for a request that writes nothing —
 * which is most of them, and the reason this wrapper is nearly free on a normal turn.
 */
export function approvalWriteTargets(request: ToolApprovalRequest): readonly string[] {
  const toolName = String(request.toolName);
  const pathArgument = FILE_WRITING_TOOL_PATH_ARGUMENT[toolName];
  if (pathArgument !== undefined) {
    const value = request.arguments[pathArgument];
    return typeof value === "string" && value.length > 0 ? [value] : [];
  }
  const command = request.arguments["command"];
  if (typeof command !== "string" || command.length === 0) {
    return [];
  }
  const subject = commandWriteSubject(request, command);
  return shellCommandWriteTargets(subject.command, subject.options);
}

/**
 * What a command tool call will actually run, in the shape the write-target readers take. For
 * `terminal_exec` that is the SAME plan the tool executes (F7, terminal-exec-command.ts): a word list
 * becomes its real argv, and a whole shell line is graded as the shell line bash will evaluate — its
 * redirects write — never as one opaque argv entry.
 */
function commandWriteSubject(
  request: ToolApprovalRequest,
  command: string
): { readonly command: string; readonly options: ShellWriteTargetOptions } {
  if (request.toolName !== "terminal_exec") {
    return { command, options: { shellEvaluated: SHELL_EVALUATING_TOOL_NAMES.has(String(request.toolName)) } };
  }
  const rawArgs = request.arguments["args"];
  const args = Array.isArray(rawArgs) ? rawArgs.filter((arg): arg is string => typeof arg === "string") : [];
  const plan = planTerminalExecCommand(command, args);
  if (plan.kind === "shell") {
    return { command: plan.line, options: { shellEvaluated: true } };
  }
  return { command: plan.argv[0] ?? command, options: { shellEvaluated: false, args: plan.argv.slice(1) } };
}

function shellWriteEffectsAreKnownFor(request: ToolApprovalRequest, command: string): boolean {
  const subject = commandWriteSubject(request, command);
  return shellWriteEffectsAreKnown(subject.command, subject.options);
}

/** The working directory a shell-like call named, so its relative targets resolve where they land. */
function requestCwd(request: ToolApprovalRequest): string | undefined {
  const cwd = request.arguments["cwd"];
  return typeof cwd === "string" && cwd.length > 0 ? cwd : undefined;
}

export interface DeclinedWriteEnforcementOptions<TContext> {
  readonly ledger: DeclinedWriteLedger;
  /** The workspace root relative targets resolve against. */
  readonly root: string;
  /**
   * False to pass every request through untouched — the loud `full-access` posture, which is the
   * operator explicitly changing their mind about all of it. Read per request, never cached.
   */
  readonly shouldEnforce?: () => boolean;
  /**
   * True while the posture auto-approves `file_write`/`edit_file` without a prompt (`/mode auto-edit`).
   * Read per request. Then a file edit to a path declined in this turn is refused like the shell route —
   * there is no prompt through which the operator could have changed their mind. `file_delete` is not
   * covered: it always prompts. Omitted ⇒ file tools are assumed to prompt.
   */
  readonly fileEditsAutoApproved?: () => boolean;
  /** Notified when a carried-forward decline refuses a call, for the surface's own telemetry. */
  readonly onRefused?: (event: { readonly toolName: string; readonly paths: readonly string[] }) => void;
  readonly inner: (request: ToolApprovalRequest, context: TContext) => ToolApprovalDecision | Promise<ToolApprovalDecision>;
}

/** The reviewer stamped on a decision this wrapper made on its own. */
export const DECLINED_WRITE_REVIEWER = "declined-write-policy";

/** Marks a decision as a POSTURE refusal (plan mode), which is not a per-path operator decision. */
export function isPostureRefusal(decision: ToolApprovalDecision): boolean {
  const posture = (decision.metadata as JsonObject | undefined)?.["posture"];
  return typeof posture === "string" && posture.length > 0;
}

/**
 * Marks a decision where NOBODY answered — the card was interrupted (the turn was stopped) or the
 * unattended auto-deny timed out (`metadata.declineCause`, set by the chat gate). That is not the
 * operator declining this path, so it is not recorded against the path: the next attempt reaches the
 * ordinary gate again (a file tool prompts; a shell write is gated as `writes_workspace_file`) instead
 * of being refused as "the operator declined a write to …" — the misattribution the honest decline copy
 * exists to remove.
 */
export function isNoAnswerDecline(decision: ToolApprovalDecision): boolean {
  const cause = (decision.metadata as JsonObject | undefined)?.["declineCause"];
  return cause === "timed_out" || cause === "interrupted";
}

/**
 * Wrap an approval handler so a decline is enforced across tools for the rest of the turn it was given
 * in (the host lifts it at the operator's next message — {@link liftDeclinedWritesForNewUserTurn}).
 * Requests that write nothing are handed straight through, so the ordinary turn is untouched.
 */
export function withDeclinedWriteEnforcement<TContext>(
  options: DeclinedWriteEnforcementOptions<TContext>
): (request: ToolApprovalRequest, context: TContext) => Promise<ToolApprovalDecision> {
  const { ledger, root, inner } = options;
  return async (request, context) => {
    if (options.shouldEnforce?.() === false) {
      return await inner(request, context);
    }
    const toolName = String(request.toolName);
    const targets = approvalWriteTargets(request);
    const isFileTool = FILE_WRITING_TOOL_PATH_ARGUMENT[toolName] !== undefined;
    // A file tool whose approval will not PROMPT (an edit under auto-edit) cannot be how the operator
    // changes their mind, so it is held to the carried-forward decline like the shell route.
    const fileToolAsks = isFileTool && !(toolName !== "file_delete" && options.fileEditsAutoApproved?.() === true);
    const isCommandTool = SHELL_EVALUATING_TOOL_NAMES.has(toolName) || toolName === "terminal_exec";
    const declined = ledger.declined();
    const command = request.arguments["command"];
    // Unknown effects are not an empty write set. In particular, prompting for a Python payload
    // would let a fresh command approval silently reverse a path-specific refusal. Only the file
    // tool's explicit approval or full-access may lift that refusal.
    const unknownEffects = isCommandTool && declined.length > 0
      && (typeof command !== "string"
        // Built-in command schemas reject env overrides. Keep the proof closed if a shell alias
        // adds them: PATH, BASH_ENV or loader hooks can change even a familiar command's effects.
        || request.arguments["env"] !== undefined || request.arguments["environment"] !== undefined
        || !shellWriteEffectsAreKnownFor(request, command));
    if (targets.length === 0 && !unknownEffects) {
      return await inner(request, context);
    }
    const base = absoluteSpelling(root, requestCwd(request) ?? ".");
    const resolved = targets.map((target) => absoluteSpelling(base, target));

    // (a) Carried-forward decline. A shell line that would write a path this conversation already
    //     declined is refused HERE, above the inner gate, so no saved rule and no session prefix can
    //     let it through and no prompt invites the operator to answer the same question twice. The
    //     file tools keep prompting: that prompt IS how a person changes their mind — unless the
    //     posture auto-approves them, in which case they are refused here too.
    if (!fileToolAsks) {
      let blocked: readonly string[];
      try {
        blocked = unknownEffects ? declined : resolved.filter((target) => ledger.isDeclined(target));
      } catch {
        // Unreadable or looping aliases cannot establish that a command avoids declined paths.
        blocked = declined;
      }
      if (blocked.length > 0) {
        options.onRefused?.({ toolName, paths: blocked });
        return {
          approved: false,
          reason: unknownEffects ? unprovenEffectsRefusalReason(blocked, root) : declinedWriteRefusalReason(blocked, root),
          reviewerId: DECLINED_WRITE_REVIEWER,
          metadata: { declinedWritePaths: [...blocked] }
        };
      }
    }

    const decision = await inner(request, context);
    // (b) Record the decision against the PATHS, not the tool call. A posture refusal (plan mode) is
    //     a mode, not a judgment about this file, so it is not recorded — leaving plan mode must not
    //     leave a path dead behind it. Neither is a card nobody answered (interrupted, timed out): the
    //     operator did not decline this path, and its own reason already says so.
    if (decision.approved) {
      ledger.allow(resolved);
    } else if (!isPostureRefusal(decision) && !isNoAnswerDecline(decision)) {
      ledger.decline(resolved);
      return { ...decision, reason: declineReasonForModel(decision.reason, resolved, root) };
    }
    return decision;
  };
}

/**
 * The opening words of a CARRIED-FORWARD refusal. Exported so the surfaces can recognise one without
 * a second copy of the sentence: it is deliberately NOT the `Declined: ` a fresh gate decline starts
 * with, because the two need different next steps — a fresh decline can be re-asked, this one is
 * already answered for the rest of the turn.
 */
export const DECLINED_WRITE_REFUSAL_PREFIX = "Declined earlier in this turn:";

/**
 * The next step every decline states, so the model neither routes around the "no" nor tells the
 * operator the path is closed for good: the operator re-opens it by asking again in a new message.
 */
export const DECLINED_WRITE_NEXT_STEP =
  "If the operator asks for it again in a new message, try again then — it goes back through the normal approval gate.";

/** How the refusal of a carried-forward decline reads to the model (and on the tool card). */
export function declinedWriteRefusalReason(paths: readonly string[], root: string): string {
  return [
    `${DECLINED_WRITE_REFUSAL_PREFIX} the operator declined a write to ${describePaths(paths, root)},`,
    "so this call will not write it either. Do not try another way in this turn — no redirect, tee,",
    "cp/mv, sed -i or heredoc reaches a path the operator has closed. Say what you would have written.",
    DECLINED_WRITE_NEXT_STEP
  ].join(" ");
}

/**
 * The refusal of a command whose effects cannot be resolved to paths. The command may write nothing at all
 * (a test run, a script), so the reason leads with what Omega cannot prove and never says it was a write to the
 * declined path: a card shows only the opening of this text.
 */
function unprovenEffectsRefusalReason(paths: readonly string[], root: string): string {
  return [
    `${DECLINED_WRITE_REFUSAL_PREFIX} Omega can't prove this command avoids ${describePaths(paths, root)}, which the operator declined a write to.`,
    "It has effects that cannot be resolved to specific paths, so it is refused for the rest of this turn while a declined path remains.",
    "Use file_write or edit_file for an explicit review, or run it after the operator's next message.",
    DECLINED_WRITE_NEXT_STEP
  ].join(" ");
}

/**
 * The decline as the MODEL reads it. The gate's own reason (why it was declined) is kept and the
 * constraint is added: previously the tool result said only "Edit to hello.txt declined.", which
 * tells a capable agent that this TOOL failed and says nothing at all about the file.
 */
export function declineReasonForModel(reason: string | undefined, paths: readonly string[], root: string): string {
  const head = reason !== undefined && reason.length > 0 ? reason.replace(/\s*$/u, "") : "Declined: the operator did not confirm this action.";
  const prefixed = /^Declined:/u.test(head) ? head : `Declined: ${head}`;
  const withStop = /[.!?]$/u.test(prefixed) ? prefixed : `${prefixed}.`;
  return `${withStop} The write to ${describePaths(paths, root)} did not happen and must not be attempted by any other means in this turn — no shell redirect, tee, cp/mv, sed -i or heredoc. Report what you would have written. ${DECLINED_WRITE_NEXT_STEP}`;
}

function describePaths(paths: readonly string[], root: string): string {
  const shown = paths.map((target) => {
    const relative = path.relative(root, target);
    return relative.length > 0 && !relative.startsWith("..") ? relative : target;
  });
  return shown.length <= 3 ? shown.join(", ") : `${shown.slice(0, 3).join(", ")} and ${shown.length - 3} more`;
}
