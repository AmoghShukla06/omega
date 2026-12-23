import { decorateTurnError, isAuthError, isNetworkError } from "../auth-error-hint.js";
import {
  localizedCommandErrorHeading,
  localizedSlashRecovery,
  type SlashFailureRecovery,
} from "../locale.js";
import { safeTuiDetailText, safeTuiErrorDetail } from "./error-safety.js";
import { isSandboxError, isUnknownModelError } from "./turn-error-copy.js";

/**
 * Copy for a slash command that threw. The command token and recovery action stay, and the
 * redacted cause is kept so an unknown model / bad arg is not a silent "hit an error".
 * Credentials and local paths still cannot reach the terminal.
 *
 * Classified failures reuse the same next-step verbs as a failed turn (401 → /login, unknown
 * model → /model, sandbox → /sandbox, network → check the connection) so the operator is not
 * sent to `/help` for a problem `/help` cannot fix.
 */
export function formatSlashCommandFailure(line: string, err: unknown, locale?: string): string {
  const token = line.trim().split(/\s+/)[0] ?? "";
  const labelled = typeof err === "string" ? safeTuiDetailText(err) : safeTuiErrorDetail(err);
  const cause = labelled.replace(/^(?:Error|UnknownError):\s*/u, "");
  const heading = `${localizedCommandErrorHeading(token, locale)} [TUI-COMMAND-001]`;
  // A model call's error can carry the provider's whole response. A failed turn withholds that text, so a command does too.
  if (/^(?:[A-Za-z_$][\w$]*: )?Model provider .+? failed:/su.test(cause)) {
    return `${heading}\n${decorateTurnError(cause)}`;
  }
  const next = recoveryForSlashCause(cause, token, locale);
  return cause.length > 0 && cause !== "no message" && cause !== "no cause reported"
    ? `${heading}\n${cause}\n${next}`
    : `${heading}\n${next}`;
}

/**
 * X-6 (a) — NO COMMAND MAY LOOK LIVE AND DO NOTHING.
 *
 * D12 closed the case where an UNREGISTERED command fell through to a bare "(no output)" — that path
 * now renders the unknown-command card. The residual case is the opposite one: a command that IS
 * registered, ran, and wrote nothing. The screen showed the same three words, so a real (if quiet)
 * result and a dropped command were indistinguishable — exactly the "palette lies" class.
 *
 * This receipt separates them: it names the command, states that it was found and executed, and
 * points at the one place that says what it should print. It never claims an effect.
 */
export function formatSlashCommandSilentReceipt(line: string): string {
  const token = line.trim().split(/\s+/)[0] ?? "";
  return [
    `${token} ran and produced no output. [TUI-COMMAND-002]`,
    "The command was found and executed — this is its own result, not a dropped command.",
    `Try /help ${token} for what it does and what it prints.`
  ].join("\n");
}

/**
 * X-6 (a), bridge half. `dispatchBackendSlashCommand` runs the command in a fresh command-only
 * session and can only see its captured stdout, so — unlike the live controller — it genuinely
 * cannot tell "registered but quiet" from "not a command". It must therefore say BOTH, instead of
 * printing three words that imply the first.
 */
export function formatBackendSlashSilentReceipt(command: string): string {
  const token = command.trim().split(/\s+/)[0] ?? "";
  return [
    `${token} produced no output. [TUI-BRIDGE-003]`,
    "Either the command printed nothing, or it isn't a command this build knows.",
    `Try /help ${token} — the palette lists what exists.`
  ].join("\n");
}

/**
 * X-6 (a), quick-shell half: `!cmd` that exits without writing to stdout/stderr. "(no output)" read
 * as "omega swallowed it"; this says the command ran and printed nothing, which is what happened.
 */
export function formatQuickShellSilentReceipt(command: string): string {
  const head = command.trim().split(/\s+/)[0] ?? "the command";
  return `${head} finished and printed nothing.`;
}

function recoveryForSlashCause(cause: string, token: string, locale?: string): string {
  let recovery: SlashFailureRecovery = "usage";
  if (isUnknownModelError(cause)) {
    recovery = "model";
  } else if (isSandboxError(cause)) {
    recovery = "sandbox";
  } else if (isAuthError(cause)) {
    recovery = "auth";
  } else if (isNetworkError(cause)) {
    recovery = "network";
  }
  return localizedSlashRecovery(recovery, token, locale);
}
