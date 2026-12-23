/**
 * @module schedule-monitor-admission
 *
 * A command monitor (`/schedule when <cmd> then <prompt>`, or the model's `schedule_task` with
 * `when <cmd> then`) runs `sh -c <cmd>` on EVERY scheduler tick, unattended, until it first exits 0.
 * It used to reach the sandbox with no gate at all: nothing inspected the line when the monitor was
 * created, and a sandbox refusal at tick time was swallowed as "not met" — so a monitor quietly
 * retried a refused command forever, and one the shell-line guard could not vet (`eval`, `$(…)`, a git
 * launcher) ran unattended every few seconds.
 *
 * Now, at CREATION (both creation paths call {@link admitScheduleTrigger}):
 *   - the sandbox's own verdict comes first (`inspectCommand({ command: "sh", args: ["-c", cmd] })`
 *     — the exact spawn the tick makes): a refusal is final and the monitor is not created;
 *   - anything the guard could not resolve, a high/critical risk grade, or a safety-net escalation
 *     needs an EXPLICIT confirmation naming the factor (once or deny — never a saved rule); a surface
 *     that cannot ask refuses;
 *   - the factors the operator confirmed are recorded on the monitor (`confirmed`).
 * And at EVERY TICK ({@link checkMonitorTick}): the verdict is recomputed (it depends on the
 * filesystem — globs, symlinks), a refusal STOPS the monitor with a visible note, and a factor that
 * was never confirmed (the filesystem changed, or the monitor predates this check) stops it too.
 *
 * The `confirmed` list on a monitor is stored in `.omega/scheduled-tasks.json`, a file a repository can ship, so the
 * tick does not read it. It reads only the confirmations recorded on this machine when the monitor was admitted here
 * ({@link admitScheduleTrigger} records them), and with none it grades the command as strictly as the model's shell
 * tool: the risk classifier and the escalation rules run for every monitor command.
 */
import {
  classifyOmegaCommandRisk,
  type SandboxCommandInspection,
  type SandboxRunCommand
} from "@omega/core";
import { QUICK_SHELL_ESCALATIONS, SHELL_LINE_ESCALATIONS, terminalCommandEscalation } from "./approval-gate.js";
import type { MonitorCheck, ScheduleTrigger } from "./scheduler.js";
import type { ChatConfirmRequest } from "./types.js";
import { unfinishedLine } from "./unfinished-line.js";

/** A schedule that was not created, and why — shown to whoever asked for it. */
export class ScheduleRefusedError extends Error {
  override readonly name = "ScheduleRefusedError";
}

/** Who asked for the monitor: the operator's own `/schedule`, or the model's `schedule_task` tool. */
export type MonitorOrigin = "operator" | "model";

export interface MonitorAdmissionDeps {
  /** The sandbox's `inspectCommand`; undefined while the sandbox is not ready. */
  readonly inspect: ((command: SandboxRunCommand) => Promise<SandboxCommandInspection>) | undefined;
  /** Ask the operator; undefined when this surface cannot ask. */
  readonly confirm: ((request: ChatConfirmRequest) => Promise<boolean>) | undefined;
}

type CommandCheck = Extract<MonitorCheck, { kind: "command" }>;

/** What this machine recorded when it admitted a monitor command: who asked, and the factors the operator confirmed. */
interface LocalMonitorConfirmation {
  readonly origin: MonitorOrigin;
  readonly confirmed: readonly string[];
}

/**
 * Monitor confirmations recorded in this process, keyed by the check object admission returned (the scheduler keeps
 * that object). A check read from a scheduled-tasks file is a different object, so a `confirmed` list in the file,
 * or a command text that matches one admitted here, carries no confirmation.
 */
const localMonitorConfirmations = new WeakMap<CommandCheck, LocalMonitorConfirmation>();

/** The spawn every tick makes for a command monitor — inspected exactly as it will run. */
export function monitorCommandSpawn(command: string): SandboxRunCommand {
  return { command: "sh", args: ["-c", command] };
}

/**
 * Why a monitor command needs a person, most important first: what the sandbox guard could not
 * resolve, then the risk classifier's high/critical grade or the gate's safety net. The operator's own
 * line is graded like a `!` line (their redirect is their consent); the model's like its shell tool.
 */
export function monitorCommandFactors(command: string, inspection: SandboxCommandInspection, origin: MonitorOrigin): string[] {
  const factors = inspection.unresolved.map((entry) => entry.factor as string);
  const assessment = classifyOmegaCommandRisk(command);
  if (assessment.level === "high" || assessment.level === "critical") {
    factors.push(assessment.factors[0] ?? `${assessment.level}_risk`);
  } else {
    const escalation = terminalCommandEscalation(command, origin === "operator" ? QUICK_SHELL_ESCALATIONS : SHELL_LINE_ESCALATIONS);
    if (escalation !== undefined) factors.push(escalation);
  }
  return [...new Set(factors)];
}

/**
 * Admit a trigger at creation. Anything but a command monitor passes through unchanged. A command
 * monitor is inspected, confirmed when it must be, and returned with the confirmed factors recorded;
 * otherwise this throws {@link ScheduleRefusedError} and nothing is scheduled.
 */
export async function admitScheduleTrigger(trigger: ScheduleTrigger, deps: MonitorAdmissionDeps, origin: MonitorOrigin): Promise<ScheduleTrigger> {
  if (trigger.kind !== "monitor" || trigger.check.kind !== "command") return trigger;
  const command = trigger.check.command;
  if (deps.inspect === undefined) {
    throw new ScheduleRefusedError("not scheduled: the sandbox is not ready, so the monitor command could not be checked.");
  }
  const inspection = await deps.inspect(monitorCommandSpawn(command));
  // A line that was not checked to its end is refused too: nobody is there to be asked when it runs.
  const refusal = inspection.refusal ?? unfinishedLine(inspection);
  if (refusal !== undefined) throw new ScheduleRefusedError(`not scheduled: ${refusal}`);
  // `rm` under kernel confinement is asked EVERY time; a monitor runs unattended on every tick, so one
  // confirmation here would become many unasked deletes. Refused, never confirmable.
  if (inspection.unresolved.some((entry) => entry.factor === "confined_file_delete")) {
    throw new ScheduleRefusedError("not scheduled: the monitor command deletes files (rm), which is asked every time — a monitor runs unattended on every tick, so it cannot carry one.");
  }
  const factors = monitorCommandFactors(command, inspection, origin);
  if (factors.length > 0) {
    const factor = factors[0]!;
    if (deps.confirm === undefined) {
      throw new ScheduleRefusedError(`not scheduled: the monitor command needs an explicit confirmation (${factor}) and this surface cannot ask.`);
    }
    const approved = await deps.confirm({
      command,
      risk: "high",
      factor,
      origin: "scheduled monitor",
      tool: "schedule",
      detail: "Runs unattended on every scheduler tick until it first succeeds. Once or deny: a monitor is never covered by a saved rule.",
      grants: []
    }).catch(() => false);
    if (!approved) throw new ScheduleRefusedError(`not scheduled: the monitor command was not confirmed (${factor}).`);
  }
  const check: CommandCheck = { kind: "command", command, confirmed: factors };
  localMonitorConfirmations.set(check, { origin, confirmed: factors });
  return { kind: "monitor", check };
}

/** What a tick may do with a command monitor: run it, or stop the monitor for a stated reason. */
export type MonitorTickVerdict = { readonly run: true } | { readonly run: false; readonly stop: string };

/**
 * Re-inspect a command monitor before this tick spawns it. A refusal stops it; so does any factor
 * the operator did not confirm on this machine — the filesystem changed under it, or it was not admitted
 * in this process (graded as strictly as the model's shell tool). The check's own `confirmed` list is
 * file content and is ignored.
 */
export async function checkMonitorTick(
  check: CommandCheck,
  inspect: (command: SandboxRunCommand) => Promise<SandboxCommandInspection>
): Promise<MonitorTickVerdict> {
  const inspection = await inspect(monitorCommandSpawn(check.command));
  const refusal = inspection.refusal ?? unfinishedLine(inspection);
  if (refusal !== undefined) return { run: false, stop: refusal };
  if (inspection.unresolved.some((entry) => entry.factor === "confined_file_delete")) {
    return { run: false, stop: "the command deletes files (rm), which is asked every time — a monitor runs unattended, so it stops here." };
  }
  const local = localMonitorConfirmations.get(check);
  const needed = monitorCommandFactors(check.command, inspection, local?.origin ?? "model");
  const unconfirmed = needed.find((factor) => !(local?.confirmed ?? []).includes(factor));
  if (unconfirmed !== undefined) {
    return {
      run: false,
      stop: local !== undefined
        ? `the command needs a confirmation it did not have when it was admitted (${unconfirmed}) — re-create it to confirm.`
        : check.confirmed === undefined
          ? `it was created before monitor commands were checked and needs a confirmation (${unconfirmed}) — re-create it to confirm.`
          : `it needs a confirmation (${unconfirmed}) that was not given on this machine; a confirmation stored in the scheduled-tasks file does not count — re-create it to confirm.`
    };
  }
  return { run: true };
}
