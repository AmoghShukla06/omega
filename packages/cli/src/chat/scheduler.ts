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

/** The durable identity that is allowed to keep a task alive. */
export interface ScheduledTaskOwner {
  readonly kind: "agent" | "workflow";
  readonly id: string;
}

export interface ScheduledTask {
  readonly id: string;
  readonly prompt: string;
  readonly trigger: ScheduleTrigger;
  readonly status: ScheduledTaskStatus;
  readonly createdAt: number;
  /** The agent or workflow that created this task. Absent only on pre-owner tasks. */
  readonly owner?: ScheduledTaskOwner;
  /** Permission posture captured when the task was created. */
  readonly permissionState?: string;
  readonly lastFiredAt?: number;
  readonly fireCount: number;
}

export type ScheduledTaskOwnerDecision = boolean | { readonly allowed: boolean; readonly reason?: string };

/** Compare permission postures by how much autonomy they grant. Unknown postures fail closed. */
export function scheduledPermissionStateAllows(created: string | undefined, current: string): boolean {
  if (created === undefined || created === current) return true;
  const rank: Readonly<Record<string, number>> = { plan: 0, default: 1, "auto-edit": 2, "full-access": 3 };
  const createdRank = rank[created];
  const currentRank = rank[current];
  return createdRank !== undefined && currentRank !== undefined && currentRank >= createdRank;
}

export type ScheduleCommand =
  | { readonly kind: "create"; readonly prompt: string; readonly trigger: ScheduleTrigger }
  | { readonly kind: "list" }
  | { readonly kind: "cancel"; readonly id: string }
  | { readonly kind: "fireEvent"; readonly event: string }
  | { readonly kind: "error"; readonly message: string };

const USAGE =
  "usage: /schedule in <dur> <prompt> | at <iso> <prompt> | every <dur> <prompt> | when-file <path> <prompt> | when <cmd…> then <prompt…> | when-url <url> <prompt> | on-event <name> <prompt> | fire-event <name> | list | cancel <id>   (dur = 30s/5m/2h/1d)";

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
    if (dur === undefined) return { kind: "error", message: `bad duration "${argv[1] ?? ""}". ${USAGE}` };
    const prompt = argv.slice(2).join(" ").trim();
    if (prompt.length === 0) return { kind: "error", message: `a prompt is required. ${USAGE}` };
    const trigger: ScheduleTrigger =
      sub === "in" ? { kind: "once", at: now + dur } : { kind: "every", intervalMs: dur, nextAt: now + dur };
    return { kind: "create", prompt, trigger };
  }
  if (sub === "fire-event" || sub === "fire" || sub === "emit") {
    const event = argv[1]?.trim();
    if (event === undefined || event.length === 0) return { kind: "error", message: `fire-event needs an event name. ${USAGE}` };
    return { kind: "fireEvent", event };
  }
  if (sub === "on-event" || sub === "on" || sub === "when-event") {
    const event = argv[1]?.trim();
    if (event === undefined || event.length === 0) return { kind: "error", message: `on-event needs an event name. ${USAGE}` };
    const prompt = argv.slice(2).join(" ").trim();
    if (prompt.length === 0) return { kind: "error", message: `a prompt is required. ${USAGE}` };
    return { kind: "create", prompt, trigger: { kind: "event", event } };
  }
  if (sub === "when-file" || sub === "whenfile") {
    const filePath = argv[1]?.trim();
    if (filePath === undefined || filePath.length === 0) return { kind: "error", message: `when-file needs a path. ${USAGE}` };
    const prompt = argv.slice(2).join(" ").trim();
    if (prompt.length === 0) return { kind: "error", message: `a prompt is required. ${USAGE}` };
    return { kind: "create", prompt, trigger: { kind: "monitor", check: { kind: "file-exists", path: filePath } } };
  }
  if (sub === "when-url" || sub === "whenurl") {
    const url = argv[1]?.trim();
    if (url === undefined || !/^https?:\/\//i.test(url)) return { kind: "error", message: `when-url needs an http(s) URL. ${USAGE}` };
    const prompt = argv.slice(2).join(" ").trim();
    if (prompt.length === 0) return { kind: "error", message: `a prompt is required. ${USAGE}` };
    return { kind: "create", prompt, trigger: { kind: "monitor", check: { kind: "url", url } } };
  }
  if (sub === "when" || sub === "when-cmd") {
    // `/schedule when <command…> then <prompt…>` — fire the prompt once the command first exits 0.
    const rest = argv.slice(1);
    const thenIdx = rest.findIndex((a) => a.toLowerCase() === "then");
    if (thenIdx === -1) return { kind: "error", message: `when needs "then": /schedule when <command…> then <prompt…>. ${USAGE}` };
    const command = rest.slice(0, thenIdx).join(" ").trim();
    const prompt = rest.slice(thenIdx + 1).join(" ").trim();
    if (command.length === 0) return { kind: "error", message: `a command is required before "then". ${USAGE}` };
    if (prompt.length === 0) return { kind: "error", message: `a prompt is required after "then". ${USAGE}` };
    return { kind: "create", prompt, trigger: { kind: "monitor", check: { kind: "command", command } } };
  }
  if (sub === "at") {
    const whenRaw = argv[1] ?? "";
    const at = Date.parse(whenRaw);
    if (Number.isNaN(at)) return { kind: "error", message: `could not read a time from "${whenRaw}". Use ISO, e.g. 2026-06-26T10:00. ${USAGE}` };
    const prompt = argv.slice(2).join(" ").trim();
    if (prompt.length === 0) return { kind: "error", message: `a prompt is required. ${USAGE}` };
    if (at <= now) return { kind: "error", message: "that time is in the past." };
    return { kind: "create", prompt, trigger: { kind: "once", at } };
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
  if (Math.abs(trigger.nextAt) > 8.64e15 || Math.abs(now) > 8.64e15 || Math.abs(trigger.nextAt - trigger.intervalMs) > 8.64e15) return trigger.nextAt <= now; // beyond Date range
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
    return { ...base, status: "recurring", trigger: { ...task.trigger, nextAt: now + task.trigger.intervalMs } };
  }
  // once + monitor are one-shot → fired (a monitor fires when its condition is first met).
  return { ...base, status: "fired" };
}

/** A persistence port — an in-memory impl for tests, a file-backed impl in the live controller. */
export interface ScheduledTaskStore {
  load(): readonly ScheduledTask[];
  save(tasks: readonly ScheduledTask[]): void;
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

function ownerDecision(task: ScheduledTask, check: (task: ScheduledTask) => ScheduledTaskOwnerDecision): { readonly allowed: boolean; readonly reason?: string } {
  try {
    const result = check(task);
    return typeof result === "boolean" ? { allowed: result } : result;
  } catch {
    return { allowed: false, reason: "its owner could not be verified" };
  }
}

export async function drainDueScheduledTaskStore(options: {
  readonly store: ScheduledTaskStore;
  readonly now: number;
  /** Check that a task's owner still exists and retains enough permission to run it. */
  readonly ownerAllowed?: (task: ScheduledTask) => ScheduledTaskOwnerDecision;
  /** A task whose owner disappeared or lost permission is cancelled and reported here. */
  readonly onOwnerRevoked?: (task: ScheduledTask, reason: string) => void;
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
    const owner = task.owner === undefined || options.ownerAllowed === undefined
      ? { allowed: true as const }
      : ownerDecision(task, options.ownerAllowed);
    if (!owner.allowed) {
      handledIds.add(id);
      byId.set(id, { ...task, status: "cancelled" as const });
      try { options.onOwnerRevoked?.(task, owner.reason ?? "its owner no longer exists or is not allowed"); } catch { /* reporting must not break the drain */ }
      continue;
    }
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
    options.store.save(tasks.map((task) => byId.get(task.id) ?? task));
  }
  return fired;
}

export interface SchedulerServiceDeps {
  /** Wall-clock injection (epoch ms). */
  readonly now: () => number;
  /** Check that a task's owner still exists and retains enough permission to run it. */
  readonly ownerAllowed?: (task: ScheduledTask) => ScheduledTaskOwnerDecision;
  /** A task whose owner disappeared or lost permission is cancelled and reported here. */
  readonly onOwnerRevoked?: (task: ScheduledTask, reason: string) => void;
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

/** Holds scheduled tasks, fires the due ones on tick(), persists every mutation. */
export class SchedulerService {
  private readonly store: ScheduledTaskStore;
  private readonly idGen: () => string;
  private tasks: ScheduledTask[];
  private monitorTickInFlight = false;

  constructor(private readonly deps: SchedulerServiceDeps) {
    this.store = deps.store ?? new InMemoryScheduledTaskStore();
    this.idGen = deps.idGen ?? (() => `sch_${randomUUID()}`);
    this.tasks = [...this.store.load()];
  }

  list(): readonly ScheduledTask[] {
    return [...this.tasks];
  }

  add(spec: {
    readonly prompt: string;
    readonly trigger: ScheduleTrigger;
    readonly owner?: ScheduledTaskOwner;
    readonly permissionState?: string;
  }): ScheduledTask {
    const status: ScheduledTaskStatus =
      spec.trigger.kind === "every" ? "recurring"
        : spec.trigger.kind === "monitor" ? "monitoring"
        : spec.trigger.kind === "event" ? "waiting"
        : "pending";
    const task: ScheduledTask = {
      id: this.idGen(),
      prompt: spec.prompt,
      trigger: spec.trigger,
      status,
      createdAt: this.deps.now(),
      ...(spec.owner !== undefined ? { owner: spec.owner } : {}),
      ...(spec.permissionState !== undefined ? { permissionState: spec.permissionState } : {}),
      fireCount: 0
    };
    this.tasks = [...this.tasks, task];
    this.persist();
    return task;
  }

  cancel(id: string): boolean {
    const target = this.tasks.find((t) => t.id === id && t.status !== "cancelled");
    if (target === undefined) return false;
    this.tasks = this.tasks.map((t) => (t.id === id ? { ...t, status: "cancelled" as const } : t));
    this.persist();
    return true;
  }

  /** Fire every task due at `now` (+ any downstream event-chained tasks), advance/expire, persist. */
  tick(): readonly ScheduledTask[] {
    this.cancelRevokedOwners();
    const due = dueTasks(this.tasks, this.deps.now());
    return this.fireWithChaining(due);
  }

  /**
   * Fire all tasks WAITING on event `name` (+ downstream chains), advance/expire, persist. Returns every task
   * fired (transitively). Idempotent w.r.t. already-fired tasks (they don't re-fire).
   */
  fireEvent(name: string): readonly ScheduledTask[] {
    this.cancelRevokedOwners();
    const waiting = this.tasks.filter(
      (t) => t.trigger.kind === "event" && t.status === "waiting" && t.trigger.event === name
    );
    return this.fireWithChaining(waiting);
  }

  /**
   * Run admitted tasks, advance all due schedules, then emit completion events `task:<id>` only for
   * tasks that ran. Recurses through the chain; terminates because each event task fires once.
   */
  private fireWithChaining(toFire: readonly ScheduledTask[]): readonly ScheduledTask[] {
    if (toFire.length === 0) return [];
    const admitted = toFire.filter((task) => this.deps.admit?.(task) !== false);
    const ids = new Set(toFire.map((t) => t.id));
    const now = this.deps.now();
    // Fire first, then commit the post-fire state (a throwing runner can't silently lose the advance).
    for (const task of admitted) this.deps.run(task);
    this.tasks = this.tasks.map((t) => (ids.has(t.id) ? afterFire(t, now) : t));
    this.persist();
    const downstream: ScheduledTask[] = [];
    for (const task of admitted) downstream.push(...this.fireEvent(`task:${task.id}`));
    return [...admitted, ...downstream];
  }

  /**
   * Evaluate every active monitor task; fire (once) the ones whose condition is now met, mark them fired, persist.
   * Async + separate from the sync time-trigger `tick()` so monitor I/O never blocks/changes the clock path.
   */
  async tickMonitors(): Promise<readonly ScheduledTask[]> {
    this.cancelRevokedOwners();
    const evaluate = this.deps.evaluateMonitor;
    if (evaluate === undefined) return [];
    // Re-entrancy guard: a slow probe (e.g. a command monitor running a build) must not pile up across ticks.
    if (this.monitorTickInFlight) return [];
    const monitors = this.tasks.filter((t) => t.trigger.kind === "monitor" && t.status === "monitoring");
    if (monitors.length === 0) return [];
    this.monitorTickInFlight = true;
    try {
      const met: ScheduledTask[] = [];
      const stopped: Array<readonly [ScheduledTask, string]> = [];
      for (const task of monitors) {
        try {
          const verdict = await evaluate((task.trigger as Extract<ScheduleTrigger, { kind: "monitor" }>).check);
          if (typeof verdict === "object") stopped.push([task, verdict.stop]);
          else if (verdict) met.push(task);
        } catch {
          // a failing probe is "not met", not a crash
        }
      }
      if (stopped.length > 0) {
        // A refused monitor is over: cancel it (persisted) and say why, instead of retrying it forever.
        const ids = new Set(stopped.map(([task]) => task.id));
        this.tasks = this.tasks.map((t) => (ids.has(t.id) ? { ...t, status: "cancelled" as const } : t));
        this.persist();
        for (const [task, reason] of stopped) {
          try { this.deps.onMonitorStopped?.(task, reason); } catch { /* a reporting failure must not break the tick */ }
        }
      }
      return this.fireWithChaining(met);
    } finally {
      this.monitorTickInFlight = false;
    }
  }

  /** Cancel owner-bound tasks before any clock, event, or monitor work can run them. */
  private cancelRevokedOwners(): void {
    if (this.deps.ownerAllowed === undefined) return;
    const revoked: Array<readonly [ScheduledTask, string]> = [];
    const next = this.tasks.map((task) => {
      if (task.owner === undefined || task.status === "fired" || task.status === "cancelled") return task;
      const decision = ownerDecision(task, this.deps.ownerAllowed!);
      if (decision.allowed) return task;
      revoked.push([task, decision.reason ?? "its owner no longer exists or is not allowed"]);
      return { ...task, status: "cancelled" as const };
    });
    if (revoked.length === 0) return;
    this.tasks = next;
    this.persist();
    for (const [task, reason] of revoked) {
      try { this.deps.onOwnerRevoked?.(task, reason); } catch { /* reporting must not break scheduling */ }
    }
  }

  private persist(): void {
    this.store.save(this.tasks);
  }
}
