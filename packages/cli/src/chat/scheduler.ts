/**
 * Phase V slice 1 — TIME-trigger scheduler core (pure + a deps-injected service).
 *
 * The pure functions (parse / dueTasks / afterFire / nextFireOf) have NO I/O and NO wall-clock — every `now` is
 * injected — so they unit-test deterministically. `SchedulerService` holds the tasks, persists through an injected
 * store, and FIRES due tasks through an injected `run(task)` callback on `tick()`. The live controller wires `run`
 * to the real turn machinery and `tick` to a `setInterval`, so a scheduled prompt becomes a real chat turn.
 *
 * Monitor + event-deferred triggers are deliberately out of slice 1; the trigger union leaves room for them.
 */

import { randomUUID } from "node:crypto";
import { OMEGA_DURABLE_TASK_SCHEDULE_PROTOCOL, omegaDurableTaskScheduleDueState } from "@omega/core";
import { resolveChatHomeShortcut } from "./home-shortcuts.js";
import { detectCorrection } from "./learning-workflow.js";
import { sanitizeExternalTerminalText } from "./terminal-text-sanitizer.js";

/**
 * Return a one-line, terminal-safe refusal for a scheduled slash or shell line, or undefined for prompt text.
 * JSON chat skips a refused command silently because its stream has no notice record.
 */
export function scheduledLineRefusal(prompt: string): string | undefined {
  const line = prompt.trim();
  const kind = line.startsWith("/") ? "slash command" : line.startsWith("!") ? "shell line" : undefined;
  if (kind === undefined) return undefined;
  const command = sanitizeExternalTerminalText(line.split(/\s/u, 1)[0]!);
  return `Scheduled task skipped: a scheduled task runs prompt text only, so its ${kind} (${command}) did not run. Next: edit the task in .omega/scheduled-tasks.json to plain prompt text, or type the command yourself.`;
}

/** A condition a monitor trigger watches. (V.2a file existence · V.2b command success · V.2c URL reachable.) */
export type MonitorCheck =
  | { readonly kind: "file-exists"; readonly path: string }
  | {
    readonly kind: "command";
    readonly command: string;
    /**
     * The factors the operator confirmed when the monitor was created (`schedule-monitor-admission.ts`);
     * `[]` when none were needed. Absent on a monitor created before commands were checked — a tick
     * then stops it rather than run what nobody vetted.
     */
    readonly confirmed?: readonly string[];
  }
  | { readonly kind: "url"; readonly url: string };

/** A monitor evaluation that must END the monitor (the sandbox refused its command), not count as "not met". */
export interface MonitorStop {
  readonly stop: string;
}

export type ScheduleTrigger =
  | { readonly kind: "once"; readonly at: number } // epoch ms
  | { readonly kind: "every"; readonly intervalMs: number; readonly nextAt: number }
  // monitor: fire once when `check` first becomes true (edge: monitoring → fired). Evaluated on each tick.
  | { readonly kind: "monitor"; readonly check: MonitorCheck }
  // event: dormant (status "waiting") until a named event fires. Every task completion auto-emits `task:<id>`,
  // so an event task can chain off another task ("run B after A"). Fires once.
  | { readonly kind: "event"; readonly event: string };

export type ScheduledTaskStatus = "pending" | "recurring" | "monitoring" | "waiting" | "fired" | "cancelled";

/** Whether the task can still fire. */
export function isActiveScheduledTask(task: Pick<ScheduledTask, "status">): boolean {
  return task.status !== "fired" && task.status !== "cancelled";
}

export interface ScheduledWorkflowTarget {
  /** The saved workflow slash command, for example `/nightly`. */
  readonly command: string;
  /** The input passed to the saved workflow when it starts. */
  readonly args: string;
}

export interface ScheduledTask {
  readonly id: string;
  readonly prompt: string;
  /** Set when this task starts a validated saved workflow instead of a model prompt. */
  readonly workflow?: ScheduledWorkflowTarget;
  readonly trigger: ScheduleTrigger;
  readonly status: ScheduledTaskStatus;
  readonly createdAt: number;
  readonly lastFiredAt?: number;
  readonly fireCount: number;
  /** The full-screen window that fires it: the one that created it, or the last one that fired it in its place. */
  readonly window?: string;
}

export type ScheduleCommand =
  | { readonly kind: "create"; readonly prompt: string; readonly workflow?: ScheduledWorkflowTarget; readonly trigger: ScheduleTrigger }
  | { readonly kind: "list" }
  | { readonly kind: "cancel"; readonly id: string }
  | { readonly kind: "fireEvent"; readonly event: string }
  | { readonly kind: "error"; readonly message: string };

const USAGE =
  "usage: /schedule in <dur> <prompt|workflow /name [input]> | at <iso> <prompt|workflow /name [input]> | every <dur> <prompt|workflow /name [input]> | when-file <path> <prompt> | when <cmd…> then <prompt> | when-url <url> <prompt> | on-event <name> <prompt> | fire-event <name> | list | cancel <id>   (dur = 30s/5m/2h/1d)";

const SAVED_WORKFLOW_COMMAND = /^\/[a-z][a-z0-9-]{0,47}$/u;

interface SchedulePayload {
  readonly prompt: string;
  readonly workflow?: ScheduledWorkflowTarget;
}

function parseSchedulePayload(argv: readonly string[], requiredMessage: string): SchedulePayload | { readonly error: string } {
  const prompt = argv.join(" ").trim();
  if (prompt.length === 0) return { error: `${requiredMessage} ${USAGE}` };
  const parts = prompt.split(/\s+/u);
  if (parts[0]?.toLowerCase() !== "workflow") return { prompt };
  const command = parts[1];
  if (command === undefined || !SAVED_WORKFLOW_COMMAND.test(command)) {
    return { error: `workflow needs a saved workflow command such as /nightly. ${USAGE}` };
  }
  const args = parts.slice(2).join(" ");
  return { prompt, workflow: { command, args } };
}

/**
 * The slash line a fired scheduled workflow may run, or undefined. The schedule store is a file a
 * repository can ship and is loaded unchecked, so the target is re-checked every time it fires: a
 * saved-workflow command name, single-line text input, and a line that `runsSavedWorkflow` confirms
 * resolves to that saved workflow (never a built-in such as /approve or /permission-profile).
 */
export function scheduledWorkflowLine(
  workflow: unknown,
  runsSavedWorkflow: (line: string, command: string) => boolean
): { readonly line: string; readonly workflow: ScheduledWorkflowTarget } | undefined {
  if (typeof workflow !== "object" || workflow === null) return undefined;
  const command: unknown = (workflow as { readonly command?: unknown }).command;
  const args: unknown = (workflow as { readonly args?: unknown }).args;
  if (typeof command !== "string" || !SAVED_WORKFLOW_COMMAND.test(command)) return undefined;
  if (typeof args !== "string" || /[\r\n\u2028\u2029]/u.test(args)) return undefined;
  const line = args.length > 0 ? `${command} ${args}` : command;
  return runsSavedWorkflow(line, command) ? { line, workflow: { command, args } } : undefined;
}

function createScheduleCommand(trigger: ScheduleTrigger, payload: SchedulePayload | { readonly error: string }): ScheduleCommand {
  return "error" in payload
    ? { kind: "error", message: payload.error }
    : { kind: "create", prompt: payload.prompt, ...(payload.workflow !== undefined ? { workflow: payload.workflow } : {}), trigger };
}

/** The last time (epoch ms) a `Date` can hold; formatting anything later throws. */
const LAST_DATE_MS = 8.64e15;

function isDateMs(value: unknown): value is number {
  return typeof value === "number" && Math.abs(value) <= LAST_DATE_MS;
}

/**
 * Whether an entry read from a stored schedule can be listed and fired. The file is plain JSON that a person, an
 * older release or another tool may have written, and one time that is not a date used to crash the chat that read it.
 */
export function isUsableScheduledTask(value: unknown): value is ScheduledTask {
  if (typeof value !== "object" || value === null) return false;
  const task = value as { readonly id?: unknown; readonly prompt?: unknown; readonly trigger?: unknown; readonly workflow?: unknown };
  if (typeof task.id !== "string" || typeof task.prompt !== "string") return false;
  if (task.workflow !== undefined) {
    if (typeof task.workflow !== "object" || task.workflow === null) return false;
    const workflow = task.workflow as { readonly command?: unknown; readonly args?: unknown };
    if (typeof workflow.command !== "string" || typeof workflow.args !== "string") return false;
  }
  if (typeof task.trigger !== "object" || task.trigger === null) return false;
  const trigger = task.trigger as Readonly<Record<string, unknown>>;
  switch (trigger.kind) {
    case "once": return isDateMs(trigger.at);
    case "every": return isDateMs(trigger.nextAt) && isDateMs(trigger.intervalMs) && trigger.intervalMs > 0;
    case "event": return typeof trigger.event === "string";
    case "monitor": return typeof trigger.check === "object" && trigger.check !== null;
    default: return false;
  }
}

/** Parse a duration like `30s` `5m` `2h` `1d` → milliseconds, or undefined if malformed. */
export function parseDurationMs(text: string): number | undefined {
  const m = /^(\d+)(s|m|h|d)$/.exec(text.trim());
  if (m === null) return undefined;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  const unit = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "s" | "m" | "h" | "d"];
  return n * unit;
}

/** Parse the tokens after `/schedule`. `now` is injected so `in <dur>` is deterministic. */
export function parseScheduleCommand(argv: readonly string[], now: number): ScheduleCommand {
  const sub = argv[0]?.toLowerCase();
  if (sub === undefined) return { kind: "error", message: USAGE };
  if (sub === "list" || sub === "ls") return { kind: "list" };
  if (sub === "cancel" || sub === "rm" || sub === "delete") {
    const id = argv[1]?.trim();
    if (id === undefined || id.length === 0) return { kind: "error", message: "cancel needs a task id. /schedule list to see ids." };
    return { kind: "cancel", id };
  }
  if (sub === "in" || sub === "every") {
    const dur = parseDurationMs(argv[1] ?? "");
    if (dur === undefined || !isDateMs(now + dur)) return { kind: "error", message: `bad duration "${argv[1] ?? ""}". ${USAGE}` };
    const payload = parseSchedulePayload(argv.slice(2), "a prompt is required.");
    const trigger: ScheduleTrigger =
      sub === "in" ? { kind: "once", at: now + dur } : { kind: "every", intervalMs: dur, nextAt: now + dur };
    return createScheduleCommand(trigger, payload);
  }
  if (sub === "fire-event" || sub === "fire" || sub === "emit") {
    const event = argv[1]?.trim();
    if (event === undefined || event.length === 0) return { kind: "error", message: `fire-event needs an event name. ${USAGE}` };
    return { kind: "fireEvent", event };
  }
  if (sub === "on-event" || sub === "on" || sub === "when-event") {
    const event = argv[1]?.trim();
    if (event === undefined || event.length === 0) return { kind: "error", message: `on-event needs an event name. ${USAGE}` };
    const payload = parseSchedulePayload(argv.slice(2), "a prompt is required.");
    return createScheduleCommand({ kind: "event", event }, payload);
  }
  if (sub === "when-file" || sub === "whenfile") {
    const filePath = argv[1]?.trim();
    if (filePath === undefined || filePath.length === 0) return { kind: "error", message: `when-file needs a path. ${USAGE}` };
    const payload = parseSchedulePayload(argv.slice(2), "a prompt is required.");
    return createScheduleCommand({ kind: "monitor", check: { kind: "file-exists", path: filePath } }, payload);
  }
  if (sub === "when-url" || sub === "whenurl") {
    const url = argv[1]?.trim();
    if (url === undefined || !/^https?:\/\//i.test(url)) return { kind: "error", message: `when-url needs an http(s) URL. ${USAGE}` };
    const payload = parseSchedulePayload(argv.slice(2), "a prompt is required.");
    return createScheduleCommand({ kind: "monitor", check: { kind: "url", url } }, payload);
  }
  if (sub === "when" || sub === "when-cmd") {
    // `/schedule when <command…> then <prompt…>` — fire the prompt once the command first exits 0.
    const rest = argv.slice(1);
    const thenIdx = rest.findIndex((a) => a.toLowerCase() === "then");
    if (thenIdx === -1) return { kind: "error", message: `when needs "then": /schedule when <command…> then <prompt…>. ${USAGE}` };
    const command = rest.slice(0, thenIdx).join(" ").trim();
    const payload = parseSchedulePayload(rest.slice(thenIdx + 1), "a prompt is required after \"then\".");
    if (command.length === 0) return { kind: "error", message: `a command is required before "then". ${USAGE}` };
    return createScheduleCommand({ kind: "monitor", check: { kind: "command", command } }, payload);
  }
  if (sub === "at") {
    const whenRaw = argv[1] ?? "";
    const at = Date.parse(whenRaw);
    if (Number.isNaN(at)) return { kind: "error", message: `could not read a time from "${whenRaw}". Use ISO, e.g. 2026-06-26T10:00. ${USAGE}` };
    const payload = parseSchedulePayload(argv.slice(2), "a prompt is required.");
    if (at <= now) return { kind: "error", message: "that time is in the past." };
    return createScheduleCommand({ kind: "once", at }, payload);
  }
  return { kind: "error", message: `unknown /schedule subcommand "${sub}". ${USAGE}` };
}

/** When the task next fires (epoch ms), or undefined if it has no scheduled time (monitor/fired/cancelled). */
export function nextFireOf(task: ScheduledTask): number | undefined {
  if (task.status === "fired" || task.status === "cancelled") return undefined;
  if (task.trigger.kind === "once") return task.trigger.at;
  if (task.trigger.kind === "every") return task.trigger.nextAt;
  return undefined; // monitor — fires on a condition, not a clock
}

/**
 * A recurring task's due-ness, decided by the ONE repo-wide cadence engine (the durable-task one): an `every`
 * task is an interval schedule whose last run is `nextAt - intervalMs`. A differential test pins it to the
 * plain `nextAt <= now` rule over 1,000 random cadences.
 */
function everyTaskDue(trigger: { readonly intervalMs: number; readonly nextAt: number }, now: number): boolean {
  if (!Number.isFinite(trigger.nextAt) || !Number.isFinite(now) || !(trigger.intervalMs > 0)) return false;
  if (!isDateMs(trigger.nextAt) || !isDateMs(now) || !isDateMs(trigger.nextAt - trigger.intervalMs)) return trigger.nextAt <= now; // beyond Date range
  return omegaDurableTaskScheduleDueState(
    {
      protocol: OMEGA_DURABLE_TASK_SCHEDULE_PROTOCOL,
      scheduleId: "chat",
      taskId: "chat",
      cadence: "interval",
      intervalMs: trigger.intervalMs,
      lastRunAt: new Date(trigger.nextAt - trigger.intervalMs).toISOString(),
      expectedStepIds: []
    },
    new Date(now).toISOString()
  ).due;
}

/** Tasks due to fire at or before `now` (active triggers only). */
export function dueTasks(tasks: readonly ScheduledTask[], now: number): readonly ScheduledTask[] {
  return tasks.filter((task) => {
    const next = nextFireOf(task);
    if (next === undefined) return false;
    return task.trigger.kind === "every" ? everyTaskDue(task.trigger, now) : next <= now;
  });
}

/** The task state AFTER it fires at `now`: a `once` task becomes `fired`; an `every` task re-arms. */
export function afterFire(task: ScheduledTask, now: number): ScheduledTask {
  const base = { ...task, lastFiredAt: now, fireCount: task.fireCount + 1 };
  if (task.trigger.kind === "every") {
    return { ...base, status: "recurring", trigger: { ...task.trigger, nextAt: Math.min(now + task.trigger.intervalMs, LAST_DATE_MS) } };
  }
  // once + monitor are one-shot → fired (a monitor fires when its condition is first met).
  return { ...base, status: "fired" };
}

/** A persistence port — an in-memory impl for tests, a file-backed impl in the live controller. */
export interface ScheduledTaskStore {
  load(): readonly ScheduledTask[];
  save(tasks: readonly ScheduledTask[]): void;
  /**
   * Replaces the stored list with `change(stored list)`, with no other process writing in between: several chats and
   * the schedule daemon share one store, so nobody may write back a list it read earlier. `change` returns its
   * argument to write nothing. Returns the stored list, or undefined when it could not be written.
   */
  update(change: (tasks: readonly ScheduledTask[]) => readonly ScheduledTask[]): readonly ScheduledTask[] | undefined;
}

export class InMemoryScheduledTaskStore implements ScheduledTaskStore {
  private tasks: readonly ScheduledTask[];
  constructor(initial: readonly ScheduledTask[] = []) {
    this.tasks = initial;
  }
  load(): readonly ScheduledTask[] {
    return this.tasks;
  }
  save(tasks: readonly ScheduledTask[]): void {
    this.tasks = tasks;
  }
  update(change: (tasks: readonly ScheduledTask[]) => readonly ScheduledTask[]): readonly ScheduledTask[] {
    this.tasks = change(this.tasks);
    return this.tasks;
  }
}

/**
 * W2-08 seam — one shot of the drain cycle, straight against a store (no long-lived service).
 * Used by the schedule daemon (`omega personal`) and by line-mode chat's per-input tick, so a
 * schedule created in any surface fires in whichever process looks at the store next.
 *
 * Semantics: fresh-load the store, fire every clock-due task (once/every) through `fire`, advance
 * each handled task (`afterFire`), then fire event-chained tasks (`task:<id>`) transitively, and
 * persist ONLY if something advanced. An admission refusal advances the schedule without running
 * the task or firing its completion event. A thrown `fire` leaves its task due for retry and does
 * not block other due tasks. Monitor tasks are deliberately
 * out of scope here (they need an evaluator; the live TUI's SchedulerService owns them).
 */
/**
 * The chat command's quit words (`CHAT_COMMAND_QUIT_COMMANDS` in chat-command/commands.ts), held here so this module,
 * which the schedule daemon puts on the `omega --help` path, imports nothing from the chat command
 * (scheduler-import-graph.test.ts checks both).
 */
const SCHEDULED_QUIT_WORDS: ReadonlySet<string> = new Set(["/exit", "/quit", ":q", "exit", "quit"]);

/** Answers a card or confirm reads (approve, deny, once, session, always), refused as a scheduled prompt in any case. */
const SCHEDULED_CONFIRM_TOKENS: ReadonlySet<string> = new Set(["y", "yes", "n", "no", "o", "once", "always", "a", "s", "d", "deny", "session"]);

/**
 * Why a fired scheduled prompt is not delivered, or undefined when it may run as a turn. A scheduled prompt is plain
 * prompt text in every trust state: a line a chat surface would read as anything else is not run, and the caller
 * says so. That covers a slash command (an approval, a decision, a setting), a `!` shell line, a quit word, a home
 * shortcut key, a correction lead-in that would be saved as a convention, a confirm answer, an empty line, and text
 * that spans or continues lines or opens a fence (``` or ~~~).
 */
export function scheduledPromptRefusal(prompt: string): string | undefined {
  const line = prompt.trim();
  if (line.length === 0) return "it is empty, and an empty line steps a running wizard";
  if (/[\r\n]/u.test(prompt) || line.endsWith("\\") || line.includes("```") || line.includes("~~~")) return "a scheduled prompt is one line of plain text";
  if (SCHEDULED_CONFIRM_TOKENS.has(line.toLowerCase())) return "it is a confirm answer, and a scheduled prompt answers no card or confirm";
  if (line.startsWith("/")) return "it starts with /, and a scheduled prompt does not run slash commands";
  if (line.startsWith("!")) return "it starts with !, and a scheduled prompt does not run shell lines";
  if (SCHEDULED_QUIT_WORDS.has(line.toLowerCase())) return "it is a quit command";
  if (resolveChatHomeShortcut(line) !== undefined) return "it is a home shortcut key";
  if (detectCorrection(line) !== undefined) return "it reads as a correction to save, and a scheduled prompt does not save one";
  return undefined;
}

export async function drainDueScheduledTaskStore(options: {
  readonly store: ScheduledTaskStore;
  readonly now: number;
  /** Allow a due task to run. A refusal advances its schedule but does not emit a completion event. */
  readonly admit?: (task: ScheduledTask) => boolean;
  readonly fire: (task: ScheduledTask) => void | Promise<void>;
}): Promise<readonly ScheduledTask[]> {
  const tasks = [...options.store.load()];
  const byId = new Map(tasks.map((task) => [task.id, task] as const));
  const handledIds = new Set<string>();
  const fired: ScheduledTask[] = [];
  const queue = dueTasks(tasks, options.now).map((task) => task.id);
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (handledIds.has(id)) continue;
    const task = byId.get(id);
    if (task === undefined) continue;
    let admitted: boolean;
    try {
      admitted = options.admit?.(task) !== false;
      if (admitted) await options.fire(task);
    } catch {
      continue; // failed fire: stays due, retried on the next drain; never blocks siblings
    }
    handledIds.add(id);
    byId.set(id, afterFire(task, options.now));
    if (!admitted) continue;
    fired.push(task);
    // Completion event `task:<id>` — event-deferred tasks chain off it (same rule as SchedulerService).
    for (const candidate of byId.values()) {
      if (
        candidate.trigger.kind === "event" &&
        candidate.status === "waiting" &&
        candidate.trigger.event === `task:${id}` &&
        !handledIds.has(candidate.id)
      ) {
        queue.push(candidate.id);
      }
    }
  }
  if (handledIds.size > 0) {
    // A fire can take minutes: advance the tasks as they are stored now, so what was added or cancelled meanwhile stays.
    options.store.update((stored) => stored.map((task) => handledIds.has(task.id) && task.status !== "cancelled" ? afterFire(task, options.now) : task));
  }
  return fired;
}

export interface SchedulerServiceDeps {
  /** Wall-clock injection (epoch ms). */
  readonly now: () => number;
  /** Allow a due task to run. A refusal advances its schedule but does not emit a completion event. */
  readonly admit?: (task: ScheduledTask) => boolean;
  /** Fire a due task — wired to the real turn machinery in the live controller. */
  readonly run: (task: ScheduledTask) => void;
  /**
   * Evaluate a monitor condition (e.g. file existence). Omit to disable monitor triggers. `{ stop }`
   * ends the monitor (cancelled) and is reported through `onMonitorStopped`; a throw is "not met".
   */
  readonly evaluateMonitor?: (check: MonitorCheck) => Promise<boolean | MonitorStop>;
  /** A monitor was stopped by its evaluator (e.g. the sandbox refused its command) — say so visibly. */
  readonly onMonitorStopped?: (task: ScheduledTask, reason: string) => void;
  /** Persistence (defaults to in-memory). */
  readonly store?: ScheduledTaskStore;
  /** Id generator (defaults to `sch_` plus a UUID, so two sessions scheduling in one millisecond never share an id). */
  readonly idGen?: () => string;
}

/** How long a task that is ready to fire is left to its own window before another window fires it. */
const OTHER_WINDOW_GRACE_MS = 5_000;

/**
 * Fires the due tasks of a store on tick(), and persists every mutation. The store is shared with the project's other
 * windows: the list is read again before each use, and a task fires here only after this window advanced it.
 */
export class SchedulerService {
  private readonly store: ScheduledTaskStore;
  private readonly idGen: () => string;
  /** The stored list as last read, or this window's own list while the store cannot be written. */
  private tasks: readonly ScheduledTask[];
  private unsaved = false;
  /** The monitors and events this window handles: those created here or already stored at start. */
  private readonly own: Set<string>;
  private readonly window = randomUUID();
  /** Since when this window has seen another window's task ready to fire. */
  private readonly readySince = new Map<string, { readonly fireCount: number; readonly at: number }>();
  private monitorTickInFlight = false;

  constructor(private readonly deps: SchedulerServiceDeps) {
    this.store = deps.store ?? new InMemoryScheduledTaskStore();
    this.idGen = deps.idGen ?? (() => `sch_${randomUUID()}`);
    this.tasks = this.store.load();
    this.own = new Set(this.tasks.map((task) => task.id));
  }

  list(): readonly ScheduledTask[] {
    return [...this.current()];
  }

  add(spec: { readonly prompt: string; readonly workflow?: ScheduledWorkflowTarget; readonly trigger: ScheduleTrigger }): ScheduledTask {
    const status: ScheduledTaskStatus =
      spec.trigger.kind === "every" ? "recurring"
        : spec.trigger.kind === "monitor" ? "monitoring"
        : spec.trigger.kind === "event" ? "waiting"
        : "pending";
    const task: ScheduledTask = {
      id: this.idGen(),
      prompt: spec.prompt,
      ...(spec.workflow !== undefined ? { workflow: spec.workflow } : {}),
      trigger: spec.trigger,
      status,
      createdAt: this.deps.now(),
      fireCount: 0,
      window: this.window
    };
    this.own.add(task.id);
    this.change((tasks) => [...tasks, task]);
    return task;
  }

  cancel(id: string): boolean {
    return this.cancelWhere((task) => task.id === id && task.status !== "cancelled").length > 0;
  }

  /** Fire every task due at `now` (+ any downstream event-chained tasks), advance/expire, persist. */
  tick(): readonly ScheduledTask[] {
    const now = this.deps.now();
    const isDue = (task: ScheduledTask): boolean => dueTasks([task], now).length > 0 && this.firesHere(task, now);
    return this.fireWithChaining(this.current().filter(isDue), isDue);
  }

  /** Whether this window fires `task`, which is ready: at once when it is its own, else once its window had its time. */
  private firesHere(task: ScheduledTask, now: number): boolean {
    if (task.window === this.window) return true;
    const seen = this.readySince.get(task.id);
    if (seen?.fireCount === task.fireCount) return now - seen.at >= OTHER_WINDOW_GRACE_MS;
    this.readySince.set(task.id, { fireCount: task.fireCount, at: now });
    return false;
  }

  /**
   * Fire all tasks WAITING on event `name` (+ downstream chains), advance/expire, persist. Returns every task
   * fired (transitively). Idempotent w.r.t. already-fired tasks (they don't re-fire).
   */
  fireEvent(name: string): readonly ScheduledTask[] {
    const isWaiting = (t: ScheduledTask): boolean =>
      this.own.has(t.id) && t.trigger.kind === "event" && t.status === "waiting" && t.trigger.event === name;
    return this.fireWithChaining(this.current().filter(isWaiting), isWaiting);
  }

  /**
   * Advance the tasks that are still `ready` in the store, run the admitted ones, then emit completion events
   * `task:<id>` only for tasks that ran. Recurses through the chain; terminates because each event task fires once.
   */
  private fireWithChaining(toFire: readonly ScheduledTask[], ready: (task: ScheduledTask) => boolean): readonly ScheduledTask[] {
    if (toFire.length === 0) return [];
    const ids = new Set(toFire.map((t) => t.id));
    const now = this.deps.now();
    // Advance first: a task another window advanced meanwhile is no longer ready, so it fires in one window only.
    let claimed: readonly ScheduledTask[] = [];
    this.change((tasks) => {
      claimed = tasks.filter((t) => ids.has(t.id) && ready(t));
      const advanced = new Map(claimed.map((t) => [t.id, { ...afterFire(t, now), window: this.window }] as const));
      return claimed.length === 0 ? tasks : tasks.map((t) => advanced.get(t.id) ?? t);
    });
    const ran: ScheduledTask[] = [];
    const failures: unknown[] = [];
    for (const task of claimed) {
      if (this.deps.admit?.(task) === false) continue;
      try {
        this.deps.run(task);
        ran.push(task);
      } catch (error) {
        failures.push(error);
        // It did not run: put it back, so the next tick tries again.
        this.change((tasks) => tasks.map((t) => (t.id === task.id && t.status !== "cancelled" ? task : t)));
      }
    }
    const downstream: ScheduledTask[] = [];
    for (const task of ran) downstream.push(...this.fireEvent(`task:${task.id}`));
    if (failures.length > 0) throw failures[0];
    return [...ran, ...downstream];
  }

  /**
   * Evaluate every active monitor task; fire (once) the ones whose condition is now met, mark them fired, persist.
   * Async + separate from the sync time-trigger `tick()` so monitor I/O never blocks/changes the clock path.
   */
  async tickMonitors(): Promise<readonly ScheduledTask[]> {
    const evaluate = this.deps.evaluateMonitor;
    if (evaluate === undefined) return [];
    // Re-entrancy guard: a slow probe (e.g. a command monitor running a build) must not pile up across ticks.
    if (this.monitorTickInFlight) return [];
    const isMonitoring = (t: ScheduledTask): boolean => this.own.has(t.id) && t.trigger.kind === "monitor" && t.status === "monitoring";
    const monitors = this.current().filter(isMonitoring);
    if (monitors.length === 0) return [];
    this.monitorTickInFlight = true;
    try {
      const met: ScheduledTask[] = [];
      const stopped: Array<readonly [ScheduledTask, string]> = [];
      for (const task of monitors) {
        try {
          const verdict = await evaluate((task.trigger as Extract<ScheduleTrigger, { kind: "monitor" }>).check);
          if (typeof verdict === "object") stopped.push([task, verdict.stop]);
          else if (!verdict) this.readySince.delete(task.id);
          else if (this.firesHere(task, this.deps.now())) met.push(task);
        } catch {
          // a failing probe is "not met", not a crash
        }
      }
      if (stopped.length > 0) {
        // A refused monitor is over: cancel it (persisted) and say why, instead of retrying it forever.
        const ids = new Set(stopped.map(([task]) => task.id));
        const cancelled = new Set(this.cancelWhere((t) => ids.has(t.id) && isMonitoring(t)));
        for (const [task, reason] of stopped) {
          if (!cancelled.has(task.id)) continue; // cancelled or fired elsewhere meanwhile
          try { this.deps.onMonitorStopped?.(task, reason); } catch { /* a reporting failure must not break the tick */ }
        }
      }
      return this.fireWithChaining(met, isMonitoring);
    } finally {
      this.monitorTickInFlight = false;
    }
  }

  private cancelWhere(matches: (task: ScheduledTask) => boolean): readonly string[] {
    let ids: readonly string[] = [];
    this.change((tasks) => {
      ids = tasks.filter(matches).map((task) => task.id);
      return ids.length === 0 ? tasks : tasks.map((task) => (matches(task) ? { ...task, status: "cancelled" as const } : task));
    });
    return ids;
  }

  private current(): readonly ScheduledTask[] {
    if (!this.unsaved) this.tasks = this.store.load();
    return this.tasks;
  }

  /** Apply `next` to the stored list; while the store cannot be written, to this window's copy, stored with the next change. */
  private change(next: (tasks: readonly ScheduledTask[]) => readonly ScheduledTask[]): void {
    const known = new Set(this.tasks.map((task) => task.id));
    const stored = this.store.update((tasks) => next(this.unsaved ? [...this.tasks, ...tasks.filter((task) => !known.has(task.id))] : tasks));
    this.tasks = stored ?? next(this.tasks);
    this.unsaved = stored === undefined;
  }
}
