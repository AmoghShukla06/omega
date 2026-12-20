/**
 * The strict verify gate on a headless `omega chat "<prompt>"` run.
 *
 * A one-shot run (a prompt given as an argument) passes core's strict verify gate (`OmegaRuntimeRunOptions.verifyGate`)
 * built on the chat workspace root by the harness's `createVerifyGate`, with a budget of
 * {@link CHAT_HEADLESS_VERIFY_GATE_MAX_NUDGES} reminders. The gate arms only after a call core counts as a workspace change
 * (a file write, edit, delete or move, or a shell, terminal or Python session command), so a turn that only reads or answers
 * gets no reminder. After a change, a successful run of one of the workdir's own test entry points clears it; with no entry
 * point in the workdir, any successful command does. The gate runs no command itself: it only sends the model back with
 * core `VERIFY_GATE_NUDGE_TEXT`. After the last reminder, core allows the answer through and counts an override; the
 * headless chat surface reports that answer as not verified and exits non-zero.
 *
 * `--verify-gate on|off`, else the chat config's `"verifyGate": "on" | "off"`, else on. An interactive session (TUI or
 * line mode) passes no gate whatever the setting.
 */
import { createVerifyGate } from "@omega/agent-harness/agent";
import type { VerifyGatePolicy, VerifyGateReport } from "@omega/core";

/** The launch flag that turns the headless gate on or off. */
export const CHAT_VERIFY_GATE_FLAG = "--verify-gate";

/** Reminders the headless gate sends before it allows an unverified finish (core `VerifyGatePolicy.maxNudges`). */
export const CHAT_HEADLESS_VERIFY_GATE_MAX_NUDGES = 1;

/** The human-readable state when the runtime had to let an unverified one-shot answer through. */
export const CHAT_HEADLESS_VERIFY_GATE_NOT_VERIFIED =
  "Not verified: the completion check did not pass before the verification budget ran out.";

export function formatChatHeadlessVerifyGateStatus(report: VerifyGateReport | undefined): string | undefined {
  return report?.overridden === 1 ? CHAT_HEADLESS_VERIFY_GATE_NOT_VERIFIED : undefined;
}

export type ChatVerifyGateSetting = "on" | "off";

type FlagValue = { readonly given: false } | { readonly given: true; readonly value: string | undefined };

/** The last `--verify-gate <value>` or `--verify-gate=<value>` in `args`; a following flag or the end is no value. */
function flagValue(args: readonly string[]): FlagValue {
  let found: FlagValue = { given: false };
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (token === CHAT_VERIFY_GATE_FLAG) {
      const next = args[index + 1];
      found = { given: true, value: next !== undefined && !next.startsWith("--") ? next : undefined };
    } else if (token.startsWith(`${CHAT_VERIFY_GATE_FLAG}=`)) {
      found = { given: true, value: token.slice(CHAT_VERIFY_GATE_FLAG.length + 1) };
    }
  }
  return found;
}

/** The usage error for a `--verify-gate` value other than `on` or `off`, or `undefined` when the flag is absent or valid. */
export function chatVerifyGateLaunchError(args: readonly string[]): string | undefined {
  const flag = flagValue(args);
  if (!flag.given || flag.value === "on" || flag.value === "off") return undefined;
  const got = flag.value === undefined ? "no value" : JSON.stringify(flag.value);
  return `omega chat: ${CHAT_VERIFY_GATE_FLAG} takes on or off; got ${got}.\n`;
}

/** The flag's value when given, else the chat config's `verifyGate`, else `"on"`. */
export function chatVerifyGateSetting(args: readonly string[], config: { readonly verifyGate?: ChatVerifyGateSetting }): ChatVerifyGateSetting {
  const flag = flagValue(args);
  if (flag.given && (flag.value === "on" || flag.value === "off")) return flag.value;
  return config.verifyGate ?? "on";
}

/**
 * The run option for one chat turn: a fresh gate on `workspaceRoot` for a one-shot run with the setting on, else nothing,
 * so an interactive turn and a run with the gate off pass the same options as before the gate existed.
 */
export function chatHeadlessVerifyGateOption(input: {
  readonly oneShot: boolean;
  readonly setting: ChatVerifyGateSetting;
  readonly workspaceRoot: string;
}): { readonly verifyGate?: VerifyGatePolicy } {
  if (!input.oneShot || input.setting === "off") return {};
  return {
    verifyGate: Object.assign(
      createVerifyGate(input.workspaceRoot, {
        strictFallbackCommands: true,
        extendedTestRunners: true,
        allowCompoundVerification: true
      }),
      { maxNudges: CHAT_HEADLESS_VERIFY_GATE_MAX_NUDGES }
    )
  };
}
