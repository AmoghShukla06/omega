/**
 * `/schedule` outside the interactive terminal.
 *
 * With a workspace root (line-mode chat always passes one) `/schedule in|at|every|on-event ... | list | cancel <id>`
 * really writes `.omega/scheduled-tasks.json` in a trusted folder, the store the line-mode tick and the schedule daemon
 * drain, so a task created here fires as a real turn. In a folder that is not trusted it schedules for this session
 * only, and the file is neither read nor written. Monitor triggers (when-file / when / when-url) need the interactive
 * evaluator and are refused honestly. A bare `/schedule` still answers where the full scheduler lives.
 */

import { randomBytes } from "node:crypto";
import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import { parseScheduleCommand, type ScheduledTask } from "./scheduler.js";
import { resolveSavedWorkflowTarget } from "./saved-workflows.js";
import { FileScheduledTaskStore, workspaceScheduledTaskStore } from "./scheduler-store.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";

const SCHEDULE_PROTOCOL = "omega-chat-schedule-availability/v0";
const LINE_MODE_SCHEDULE_SCOPE = "monitor triggers (when-file / when / when-url) need the interactive terminal; line mode supports in / at / every / on-event.";

const NOT_SAVED = ".omega/scheduled-tasks.json could not be written.";

/** What `/schedule` accepts in the interactive terminal — quoted, not re-implemented. */
const SCHEDULE_USAGE = "/schedule in 5m <prompt> · every 1h <prompt> · at <iso> <prompt> · workflow /name [input] · list · cancel <id>";

/** Local commands that already exist in line mode and do the nearest thing. */
const LOCAL_ALTERNATIVES = ["/tasks --json", "/background researcher <task>", "/goal <condition>"];

export interface ScheduleSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  /**
   * When set, line mode really schedules: tasks are written to `<workspaceRoot>/.omega/scheduled-tasks.json`, the
   * store the line-mode tick (and the schedule daemon) drains. Without it the command only reports availability.
   */
  readonly workspaceRoot?: string;
  /** The slash registry's live reservation check, so a workflow can never target a built-in command. */
  readonly isReservedWorkflowCommand?: (command: string) => boolean;
  readonly now?: () => number;
}

/** Triggers the line-mode drain can fire: clock tasks and event chains. Monitors need the interactive evaluator. */
function lineModeSupports(task: ScheduledTask): boolean {
  return task.trigger.kind === "once" || task.trigger.kind === "every" || task.trigger.kind === "event";
}

function describeTask(task: ScheduledTask): string {
  const t = task.trigger;
  const when = t.kind === "once" ? `once at ${new Date(t.at).toISOString()}` : t.kind === "every" ? `every ${t.intervalMs / 1000}s, next ${new Date(t.nextAt).toISOString()}` : t.kind === "event" ? `on event ${t.event}` : t.kind;
  const target = task.workflow === undefined ? task.prompt : `workflow ${task.workflow.command}${task.workflow.args.length > 0 ? ` ${task.workflow.args}` : ""}`;
  return `${task.id}  [${task.status}]  ${when}  ${target}`;
}

/**
 * `/schedule <args>` against the workspace's store (the on-disk file in a trusted folder; this session's own
 * schedules in any other folder, see `workspaceScheduledTaskStore`). Returns the text to print.
 */
export function runLineModeSchedule(
  workspaceRoot: string,
  line: string,
  json: boolean,
  now: number,
  env?: NodeJS.ProcessEnv,
  isReservedWorkflowCommand: (command: string) => boolean = () => false
): string {
  const store = workspaceScheduledTaskStore(workspaceRoot, env);
  const argv = line.trim().split(/\s+/).slice(1).filter((a) => a !== "--json");
  const reply = (payload: Record<string, unknown>, text: string): string => (json ? `${JSON.stringify({ schedule: payload })}\n` : `${text}\n`);
  const cmd = parseScheduleCommand(argv, now);
  if (cmd.kind === "error") return reply({ error: cmd.message }, cmd.message);
  if (cmd.kind === "list") {
    const tasks = store.load();
    const skipped = store instanceof FileScheduledTaskStore ? store.skipped : 0;
    const note = skipped === 0 ? [] : [`${skipped} stored task${skipped === 1 ? " was" : "s were"} skipped: no usable time, trigger or workflow. Fix or remove ${skipped === 1 ? "it" : "them"} in .omega/scheduled-tasks.json.`];
    return reply({ tasks, ...(skipped > 0 ? { skipped } : {}) }, [...(tasks.length === 0 ? ["no scheduled tasks"] : tasks.map(describeTask)), ...note].join("\n"));
  }
  if (cmd.kind === "cancel") {
    if (!store.load().some((t) => t.id === cmd.id)) return reply({ error: `no task ${cmd.id}` }, `no task ${cmd.id}. /schedule list shows ids.`);
    const saved = store.update((tasks) => tasks.map((t) => (t.id === cmd.id ? { ...t, status: "cancelled" as const } : t)));
    if (saved === undefined) return reply({ error: NOT_SAVED }, `not cancelled: ${NOT_SAVED}`);
    return reply({ cancelled: cmd.id }, `cancelled ${cmd.id}`);
  }
  if (cmd.kind === "fireEvent") {
    return reply({ error: "fire-event is interactive-only" }, "fire-event works in the interactive terminal; in line mode chain tasks with `on-event task:<id> <prompt>`.");
  }
  if (cmd.workflow !== undefined && resolveSavedWorkflowTarget(workspaceRoot, cmd.workflow.command, env, isReservedWorkflowCommand) === undefined) {
    return reply({ error: `saved workflow ${cmd.workflow.command} was not found or is invalid` }, `saved workflow ${cmd.workflow.command} was not found or is invalid. Edit it, validate it, then schedule again.`);
  }
  const status = cmd.trigger.kind === "every" ? "recurring" : cmd.trigger.kind === "event" ? "waiting" : "pending";
  const task: ScheduledTask = {
    id: `sch_${now.toString(36)}_${randomBytes(3).toString("hex")}`,
    prompt: cmd.prompt,
    ...(cmd.workflow !== undefined ? { workflow: cmd.workflow } : {}),
    trigger: cmd.trigger,
    status,
    createdAt: now,
    fireCount: 0
  };
  if (!lineModeSupports(task)) {
    return reply({ error: "monitor triggers need the interactive terminal" }, LINE_MODE_SCHEDULE_SCOPE);
  }
  if (store.update((tasks) => [...tasks, task]) === undefined) return reply({ error: NOT_SAVED }, `not scheduled: ${NOT_SAVED}`);
  return reply({ scheduled: task }, `scheduled ${describeTask(task)}`);
}

export function createScheduleSlashCommand<Ctx>(
  input: ScheduleSlashCommandInput
): ChatSlashCommand<Ctx> {
  return {
    name: "/schedule",
    aliases: ["/schedules"],
    summary: "run a prompt later, on a repeat, or as a reminder — interactive terminal",
    acceptsArgs: true,
    source: "builtin",
    match: (line) => ["/schedule", "/schedules"].includes(slashToken(line)),
    run: async (line) => {
      const json = input.json || /(^|\s)--json(\s|$)/u.test(line);
      const args = line.trim().split(/\s+/).filter((a) => a !== "--json");
      if (input.workspaceRoot !== undefined && args.length > 1) {
        writeOut(input.io, runLineModeSchedule(input.workspaceRoot, line, json, (input.now ?? Date.now)(), input.io.env ?? process.env, input.isReservedWorkflowCommand ?? (() => false)));
        return;
      }
      writeOut(input.io, formatScheduleAvailabilityReceipt(json, input.workspaceRoot !== undefined));
    }
  };
}

export function formatScheduleAvailabilityReceipt(json: boolean, lineModeAvailable = false): string {
  if (json) {
    return `${JSON.stringify({
      schedule: {
        protocol: SCHEDULE_PROTOCOL,
        available: lineModeAvailable,
        surface: lineModeAvailable ? "line-mode" : "interactive-terminal",
        reason: lineModeAvailable ? LINE_MODE_SCHEDULE_SCOPE : "The scheduler runs in the interactive chat terminal; this session is line mode.",
        usage: SCHEDULE_USAGE,
        openInteractive: "omega chat",
        fleetScheduleCommand: "omega fleet schedule create --mode studio",
        localAlternatives: LOCAL_ALTERNATIVES,
        scheduled: false,
        modelTurn: false
      }
    })}\n`;
  }
  if (lineModeAvailable) {
    return [
      "",
      `  ${SCHEDULE_USAGE}`,
      `    ${LINE_MODE_SCHEDULE_SCOPE}`,
      "    Open it: run `omega chat` (no arguments) and type /schedule there.",
      `    ${LOCAL_ALTERNATIVES.join("  ·  ")}`,
      "    Server-side schedules: omega fleet schedule create --mode studio (against omega serve)",
      "    Nothing was scheduled by this command.",
      "    Details: /schedule --json",
      ""
    ].join("\n");
  }
  return [
    "",
    "  /schedule — available in the interactive terminal",
    `    There it runs a prompt later: ${SCHEDULE_USAGE}`,
    "    Open it: run `omega chat` (no arguments) and type /schedule there.",
    `    Here instead: ${LOCAL_ALTERNATIVES.join("  ·  ")}`,
    "    Server-side schedules: omega fleet schedule create --mode studio (against omega serve)",
    "    Nothing was scheduled by this command.",
    "    Details: /schedule --json",
    ""
  ].join("\n");
}
