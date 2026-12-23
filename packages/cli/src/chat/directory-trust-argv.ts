/**
 * The directory-trust decision an OPERATOR asserted on the command line.
 *
 * The first-run trust ceremony is a security prompt, and `consent-gesture.ts` deliberately made it
 * unanswerable by anything except a human gesture: letters are the user talking, Enter is refused
 * once the user has typed, and only Esc or a navigation key decides. That is right for a person at a
 * terminal, and it leaves a session that has NO person with no outcome at all — a scripted PTY run, a
 * CI job, or a benchmark harness in a freshly created workspace sits at the overlay until its
 * timeout, having never reached its first turn. "Wait forever" is not a safe default; it is an
 * absent one.
 *
 * `--trust-directory trusted|reduced` is the operator's answer given in advance. It is not a bypass:
 *
 *  - argv comes from the shell that launched Omega. A repository cannot write it, a prompt cannot
 *    write it, and the model cannot write it — which is exactly the boundary the ceremony defends.
 *    (The benchmark harness enforces the same separation on its side: task-owned arguments cannot
 *    carry isolation state.)
 *  - the decision is recorded through the SAME receipted API the overlay uses, into the same
 *    hash-chained per-directory log under the Omega home, signed with the machine-local key. A
 *    cloned repo still cannot pre-approve itself.
 *  - TUI-B08 (X15): it may RE-DECIDE a directory that already has a decision, and then it says so on
 *    stderr with the receipt it wrote (`--trust-directory trusted: recorded for <dir> (it was reduced)
 *    · receipt <seq> at <time> in <store>`). It used to never override, so a directory once answered
 *    `reduced` (the old Esc) dropped its AGENTS.md on every later launch, flag or not, with no line saying so.
 *    Changing a recorded `reduced` to `trusted` needs a person at a terminal (stdin and stdout). Asserting
 *    `trusted` is refused under an Omega tool call (`OMEGA_TOOL_CALL` set) whatever is recorded, since an
 *    undecided directory is reduced too, so a model running `omega chat --trust-directory trusted` from its
 *    shell tool cannot widen the directory it runs in. That stops a model-initiated or accidental change; it
 *    is not a security boundary (code a trusted session runs already has your shell rights). Trusting an
 *    undecided directory needs no terminal: it is how a headless launch trusts one. Recording `reduced` only
 *    takes relaxations away and is not refused.
 *  - an unrecognised value is refused rather than defaulted. Silently reading a typo as `trusted`
 *    would be the one failure mode worth more than the convenience.
 *
 * Passing the value a directory already has changes nothing and writes nothing.
 *
 * F29 — a valid assertion is an ANSWER even when its receipt cannot be saved. It is held in hand for
 * this process (`adoptDirectoryTrustDecision`), so the launch never mounts the ceremony it was just
 * told the answer to, and a `reduced` that failed to save still withholds relaxations. The write
 * failure is reported once; only the NEXT launch, which has nothing on disk, asks again.
 */
import { omegaToolCallContext, processAncestry, type ProcessEntry } from "./tool-call-ancestry.js";
import {
  adoptDirectoryTrustDecision,
  directoryTrustStorePath,
  resolveDirectoryKey,
  resolveDirectoryTrust,
  shouldRunDirectoryTrustCeremony,
  type DirectoryTrustDecision
} from "./directory-trust.js";

/** The operator-facing flag. `--trust-directory <value>` and `--trust-directory=<value>` both parse. */
export const DIRECTORY_TRUST_ARGV_FLAG = "--trust-directory";

/** Session id recorded for a decision that came from argv rather than from the overlay. */
export const DIRECTORY_TRUST_ARGV_SESSION_ID = "argv";

const DECISIONS: readonly DirectoryTrustDecision[] = ["trusted", "reduced"];

export interface DirectoryTrustArgvAssertion {
  /** The decision the operator asserted, when argv carried exactly one valid assertion. */
  readonly decision?: DirectoryTrustDecision;
  /** Why an assertion that was PRESENT could not be used. Never set when the flag is absent. */
  readonly error?: string;
}

function isDecision(value: string): value is DirectoryTrustDecision {
  return (DECISIONS as readonly string[]).includes(value);
}

/**
 * Whether argv asserts `reduced` for this launch. A gate that reads trust before the assertion is recorded (the
 * startup recovery shell) withholds on it as well as on the trust predicate, so an explicit reduced launch is reduced
 * from its first read.
 */
export function argvAssertsReducedTrust(args: readonly string[]): boolean {
  return readDirectoryTrustArgv(args).decision === "reduced";
}

/**
 * Read the operator's asserted decision out of argv.
 *
 * Returns `{}` when the flag is absent — the ordinary case, which must run the ceremony. Returns
 * `{ error }` when the flag is present but unusable (missing value, unknown value, or two different
 * values); the caller reports it and still runs the ceremony, so a malformed assertion can never be
 * read as consent.
 */
export function readDirectoryTrustArgv(args: readonly string[]): DirectoryTrustArgvAssertion {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = String(args[index]);
    // `--` ends the options: what follows is prompt text, and a prompt is not the operator's answer.
    if (arg === "--") break;
    if (arg === DIRECTORY_TRUST_ARGV_FLAG) {
      const next = args[index + 1];
      if (next === undefined || String(next).startsWith("--")) {
        return { error: `${DIRECTORY_TRUST_ARGV_FLAG} requires a value: ${DECISIONS.join(" or ")}` };
      }
      values.push(String(next));
      index += 1;
    } else if (arg.startsWith(`${DIRECTORY_TRUST_ARGV_FLAG}=`)) {
      values.push(arg.slice(DIRECTORY_TRUST_ARGV_FLAG.length + 1));
    }
  }
  if (values.length === 0) return {};
  const unique = [...new Set(values.map((value) => value.trim().toLowerCase()))];
  if (unique.length > 1) {
    return { error: `${DIRECTORY_TRUST_ARGV_FLAG} was given two different decisions: ${unique.join(", ")}` };
  }
  const value = unique[0]!;
  if (!isDecision(value)) {
    return { error: `${DIRECTORY_TRUST_ARGV_FLAG} must be ${DECISIONS.join(" or ")}, got "${value}"` };
  }
  return { decision: value };
}

export interface ApplyDirectoryTrustArgvInput {
  readonly args: readonly string[];
  readonly workspaceRoot: string;
  readonly env?: NodeJS.ProcessEnv;
  /** The git root at launch, when this directory is inside a repository. */
  readonly gitRoot?: string;
  /**
   * True only when stdin and stdout are both a terminal (the full-screen chat always is). Changing a recorded
   * `reduced` to `trusted` is refused without one. Absent ⇒ false.
   */
  readonly interactive?: boolean;
  /** The processes above this one, parent first (`processAncestry`, the default); a seam for tests. */
  readonly ancestry?: () => readonly ProcessEntry[] | undefined;
}

export interface ApplyDirectoryTrustArgvResult {
  /** The decision written to the trust log by THIS call, when one was written. */
  readonly recorded?: DirectoryTrustDecision;
  /** The decision this process applies although its receipt could not be written (see `error`). */
  readonly decisionInHand?: DirectoryTrustDecision;
  /**
   * A malformed assertion — the ceremony still runs — or, alongside `decisionInHand`, why a valid one
   * could not be saved, or why a re-decision was refused. Report it once; it is not a reason to ask the
   * question again.
   */
  readonly error?: string;
  /** TUI-B08 — this launch CHANGED a recorded decision: the one stderr line naming the receipt it wrote. Or it kept the folder's providers in use after an update. */
  readonly notice?: string;
}

/**
 * The environment marker for a command an Omega tool runs. Honored whenever it is set; the terminal check
 * (`interactive`) is the guard that does not depend on it: Omega's local sandbox runs a tool's command with piped
 * stdio (core `sandbox.ts`), so it has no terminal.
 */
const OMEGA_TOOL_CALL_ENV = "OMEGA_TOOL_CALL";

/**
 * Record an argv-asserted decision: the answer for a directory that has none yet, or (TUI-B08) a
 * re-decision of one already recorded, which comes back with a `notice` naming its receipt.
 *
 * A no-op — reported as such by an empty result — when the flag is absent or the directory already has
 * the asserted decision. A malformed assertion is never a decision: the ceremony runs. Changing `reduced`
 * to `trusted` without a terminal, or under an Omega tool call, is refused with an `error` and changes
 * nothing. A VALID assertion whose write fails is still the operator's answer: it applies to this process
 * (`decisionInHand`) and the failure comes back as `error`, never swallowed.
 */
export function applyDirectoryTrustArgv(input: ApplyDirectoryTrustArgvInput): ApplyDirectoryTrustArgvResult {
  const assertion = readDirectoryTrustArgv(input.args);
  if (assertion.error !== undefined) return { error: assertion.error };
  const env = input.env ?? process.env; const kept = () => { const notice = keepProvidersOfEarlierRelease(input.workspaceRoot, env); return notice !== undefined ? { notice: printableText(notice) } : {}; };
  if (assertion.decision === undefined) return kept();
  const previous = shouldRunDirectoryTrustCeremony({ workspaceRoot: input.workspaceRoot, env })
    ? undefined
    : resolveDirectoryTrust({ workspaceRoot: input.workspaceRoot, env }).decision;
  if (previous === assertion.decision) return kept();
  if (assertion.decision === "trusted") {
    const directory = resolveDirectoryKey(input.workspaceRoot);
    const marker = env[OMEGA_TOOL_CALL_ENV];
    const was = previous === undefined ? "has no trust decision (it runs reduced)" : `is recorded ${previous}`;
    // An undecided directory is reduced, so trusting one widens it too: refused under a tool call either way.
    if (marker !== undefined && marker.length > 0) {
      return { error: `${DIRECTORY_TRUST_ARGV_FLAG} trusted: not recorded. ${directory} ${was}, and this launch runs under an Omega tool call (${OMEGA_TOOL_CALL_ENV} is set); a directory's trust is for you to change, not a model` };
    }
    // The marker is an environment variable a tool's command can unset, so the processes above this one are checked
    // too, as `omega permissions trust-directory` checks them (tool-call-ancestry.ts).
    const context = omegaToolCallContext(env, (input.ancestry ?? processAncestry)());
    if (context !== undefined) {
      return { error: `${DIRECTORY_TRUST_ARGV_FLAG} trusted: not recorded. ${directory} ${was}, and this launch may run under an Omega tool call (${context}); a directory's trust is for you to change, not a model` };
    }
  }
  if (previous !== undefined && assertion.decision === "trusted") {
    const directory = resolveDirectoryKey(input.workspaceRoot);
    if (input.interactive !== true) {
      return { error: `${DIRECTORY_TRUST_ARGV_FLAG} trusted: not recorded. ${directory} is recorded ${previous}, and changing that to trusted needs you at a terminal (stdin and stdout); run omega chat there and type /trust` };
    }
  }
  // The flag asks nothing, so it covers the providers that trusting the folder covers, and any other waits for a question
  // that names it. The notice says where each connects, what it sends and which ones wait.
  const providers = assertion.decision === "trusted" ? projectProviderEntries(input.workspaceRoot, env) : [];
  const adopted = adoptDirectoryTrustDecision({
    workspaceRoot: input.workspaceRoot,
    decision: assertion.decision,
    sessionId: DIRECTORY_TRUST_ARGV_SESSION_ID,
    ...(input.gitRoot !== undefined ? { gitRoot: input.gitRoot } : {}),
    env
  });
  const waiting = providers.length > 0 ? unconfirmedProjectProviders(input.workspaceRoot, env) : [];
  const connects = providers.length > 0 ? `this folder's .omega/models.json: ${providers.map((entry) => printableText(projectProviderLine(entry))).join("; ")}`
    + (waiting.length > 0 ? `. Not in use yet: ${waiting.map((entry) => entry.id).join(", ")}; this flag does not approve sending a variable. Confirm at a terminal with omega permissions trust-directory trusted, or in a script with ${waiting.map(confirmProviderCommand).join("; ")}` : "") : undefined;
  if (adopted.recorded) {
    if (previous === undefined) return { recorded: adopted.decision, ...(connects !== undefined ? { notice: `${DIRECTORY_TRUST_ARGV_FLAG} trusted: ${connects}` } : {}) };
    const { entry } = adopted.receipt;
    return {
      recorded: adopted.decision,
      notice: `${DIRECTORY_TRUST_ARGV_FLAG} ${adopted.decision}: recorded for ${entry.dir} (it was ${previous}) · receipt ${entry.seq} at ${entry.at} in ${directoryTrustStorePath(env)}${connects !== undefined ? ` · ${connects}` : ""}`
    };
  }
  return {
    decisionInHand: adopted.decision,
    error: `${DIRECTORY_TRUST_ARGV_FLAG} ${adopted.decision} applies to this session, but it could not be saved `
      + `(${adopted.error}); the next launch here will ask again${connects !== undefined ? ` · ${connects}` : ""}`
  };
}

/**
 * Whether the launch must mount the ceremony after `applyDirectoryTrustArgv` ran. Never when argv
 * already answered — saved or not — so a session is not asked a question it was launched with the
 * answer to; otherwise whatever the store (and any decision in hand) says.
 */
export function trustCeremonyNeededAfterArgv(
  result: ApplyDirectoryTrustArgvResult,
  input: { readonly workspaceRoot: string; readonly env?: NodeJS.ProcessEnv }
): boolean {
  if ((result.recorded ?? result.decisionInHand) !== undefined) return false;
  return shouldRunDirectoryTrustCeremony({ workspaceRoot: input.workspaceRoot, env: input.env ?? process.env });
}

// Imported last (imports are hoisted) so the line numbers above, which the docs cite, keep their place.
import { confirmProviderCommand, keepProvidersOfEarlierRelease, projectProviderEntries, projectProviderLine, unconfirmedProjectProviders } from "../connect/project-provider-boundary.js";
import { printableText } from "./directory-trust-inventory.js";
