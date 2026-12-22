/**
 * DreamScheduler — cron AND idle-time scheduling for Omega Memory Dreaming,
 * with single-flight execution guard and persisted schedule config.
 */

import { mkdir, open, stat } from "node:fs/promises";
import { writeFileExclusively } from "../memory-file-lock.js";
import path from "node:path";
import { nowIso } from "../internal/id.js";
import type { DreamingEngine } from "./engine.js";
import {
  DEFAULT_DREAM_CRON,
  DEFAULT_DREAM_IDLE_AFTER_MS,
  DEFAULT_DREAM_MAX_COST_USD,
  DEFAULT_DREAM_MAX_TOKENS,
  DreamingError,
  OMEGA_MEMORY_DREAMING_PROTOCOL,
  type DreamCycleOptions,
  type DreamReceipt,
  type DreamScheduleConfig,
  type DreamStatus
} from "./types.js";

// ---------------------------------------------------------------------------
// Zero-dependency deterministic 5-field UTC cron parser & next-run calculator
// ---------------------------------------------------------------------------

const CRON_ALIASES: Readonly<Record<string, string>> = {
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@nightly": "0 3 * * *",
  "@weekly": "0 0 * * 0"
};

interface ParsedCron {
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly daysOfMonth: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly daysOfWeek: ReadonlySet<number>;
}

function parseCronField(field: string, min: number, max: number, fieldName: string): Set<number> {
  const result = new Set<number>();
  const parts = field.split(",");
  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (part.length === 0) {
      throw new DreamingError("DREAM_INVALID_SCHEDULE", `Empty item in cron ${fieldName} field.`);
    }
    const [rangeSpec, stepSpec] = part.split("/");
    if (part.split("/").length > 2) {
      throw new DreamingError("DREAM_INVALID_SCHEDULE", `Invalid cron step syntax in ${fieldName}: "${part}".`);
    }
    const step = stepSpec === undefined ? 1 : Number(stepSpec);
    if (!Number.isInteger(step) || step <= 0) {
      throw new DreamingError("DREAM_INVALID_SCHEDULE", `Invalid cron step in ${fieldName}: "${part}".`);
    }
    let start: number;
    let end: number;
    if (rangeSpec === "*") {
      start = min;
      end = max;
    } else if (rangeSpec!.includes("-")) {
      const bounds = rangeSpec!.split("-");
      if (bounds.length !== 2) {
        throw new DreamingError("DREAM_INVALID_SCHEDULE", `Invalid cron range in ${fieldName}: "${part}".`);
      }
      start = Number(bounds[0]);
      end = Number(bounds[1]);
    } else {
      start = Number(rangeSpec);
      end = stepSpec === undefined ? start : max;
    }
    // Normalize Sunday 7 -> 0 for day-of-week.
    if (fieldName === "day-of-week") {
      if (start === 7) start = 0;
      if (end === 7) end = 0;
    }
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < min || end > max || start > end) {
      throw new DreamingError("DREAM_INVALID_SCHEDULE", `Out-of-range cron value in ${fieldName}: "${part}".`);
    }
    for (let value = start; value <= end; value += step) {
      result.add(value);
    }
  }
  if (result.size === 0) {
    throw new DreamingError("DREAM_INVALID_SCHEDULE", `Cron ${fieldName} field matched no values.`);
  }
  return result;
}

/** Parse and validate a 5-field UTC cron expression (or standard alias). */
export function parseCronExpression(expr: string): ParsedCron {
  const trimmed = expr.trim();
  const normalized = CRON_ALIASES[trimmed.toLowerCase()] ?? trimmed;
  const fields = normalized.split(/\s+/);
  if (fields.length !== 5) {
    throw new DreamingError(
      "DREAM_INVALID_SCHEDULE",
      `Invalid cron expression "${expr}": expected 5 fields (minute hour day-of-month month day-of-week).`
    );
  }
  return {
    minutes: parseCronField(fields[0]!, 0, 59, "minute"),
    hours: parseCronField(fields[1]!, 0, 23, "hour"),
    daysOfMonth: parseCronField(fields[2]!, 1, 31, "day-of-month"),
    months: parseCronField(fields[3]!, 1, 12, "month"),
    daysOfWeek: parseCronField(fields[4]!, 0, 6, "day-of-week")
  };
}

/** Compute the next UTC ISO-8601 instant strictly after `fromIso` matching `expr`. */
export function nextCronRunAt(expr: string, fromIso: string): string {
  const parsed = parseCronExpression(expr);
  const fromMs = Date.parse(fromIso);
  if (Number.isNaN(fromMs)) {
    throw new DreamingError("DREAM_INVALID_SCHEDULE", `Invalid reference timestamp "${fromIso}".`);
  }
  // Start at the next whole minute strictly after fromMs.
  const cursor = new Date(Math.floor(fromMs / 60_000) * 60_000 + 60_000);
  // Bounded search across up to 366 days (527,040 minutes).
  const maxSteps = 366 * 24 * 60;
  for (let i = 0; i < maxSteps; i += 1) {
    const month = cursor.getUTCMonth() + 1;
    if (!parsed.months.has(month)) {
      cursor.setUTCMonth(cursor.getUTCMonth() + 1, 1);
      cursor.setUTCHours(0, 0, 0, 0);
      continue;
    }
    const dom = cursor.getUTCDate();
    const dow = cursor.getUTCDay();
    if (!parsed.daysOfMonth.has(dom) || !parsed.daysOfWeek.has(dow)) {
      cursor.setUTCDate(dom + 1);
      cursor.setUTCHours(0, 0, 0, 0);
      continue;
    }
    const hour = cursor.getUTCHours();
    if (!parsed.hours.has(hour)) {
      cursor.setUTCHours(hour + 1, 0, 0, 0);
      continue;
    }
    const minute = cursor.getUTCMinutes();
    if (parsed.minutes.has(minute)) {
      return cursor.toISOString();
    }
    cursor.setUTCMinutes(minute + 1, 0, 0);
  }
  throw new DreamingError("DREAM_INVALID_SCHEDULE", `Cron expression "${expr}" has no occurrence within 366 days.`);
}

/** Parse a human duration (e.g. "30m", "2h", "45s", "1800000") into milliseconds. */
export function parseDreamDurationMs(raw: string | number): number {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0) {
      throw new DreamingError("DREAM_INVALID_SCHEDULE", "idleAfterMs must be a non-negative finite number.");
    }
    return Math.floor(raw);
  }
  const trimmed = raw.trim().toLowerCase();
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?$/.exec(trimmed);
  if (!match) {
    throw new DreamingError(
      "DREAM_INVALID_SCHEDULE",
      `Invalid duration "${raw}": expected e.g. 30m, 2h, 45s, or milliseconds.`
    );
  }
  const value = Number(match[1]);
  const unit = match[2] ?? "ms";
  const mult =
    unit === "ms" ? 1 : unit === "s" ? 1000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000;
  return Math.floor(value * mult);
}

// ---------------------------------------------------------------------------
// DreamScheduler
// ---------------------------------------------------------------------------

export interface DreamSchedulerOptions {
  readonly engine: DreamingEngine;
  /** Optional path to persist schedule config JSON. */
  readonly configPath?: string;
  /** Initial schedule config (overridden if configPath exists on loadConfig). */
  readonly initialConfig?: Partial<Omit<DreamScheduleConfig, "protocol" | "updatedAt">>;
  /** Poll cadence in ms when `start()` is active. Default: 60_000 (1 minute). */
  readonly pollIntervalMs?: number;
  /** Clock for deterministic testing. */
  readonly now?: () => string;
  /** Optional default run options passed to the engine on scheduled ticks. */
  readonly runOptions?: Omit<DreamCycleOptions, "trigger" | "maxCostUsd" | "maxTokens" | "dryRun" | "now">;
  /** Reload `configPath` from disk before each tick when its mtime changes (default `true`). */
  readonly reloadConfigOnTick?: boolean;
  /** Optional observer invoked when a scheduled/idle dream cycle completes. */
  readonly onDreamCompleted?: (result: { readonly reason: "cron" | "idle"; readonly receipt: DreamReceipt }) => void;
  /** Optional observer invoked when a background polling tick throws. */
  readonly onError?: (error: unknown) => void;
}

export interface DreamSchedulePatch {
  readonly enabled?: boolean;
  readonly cron?: string;
  readonly idleAfterMs?: number;
  readonly maxCostUsd?: number;
  readonly maxTokens?: number;
  readonly dryRun?: boolean;
}

export type DreamTickResult =
  | { readonly triggered: true; readonly reason: "cron" | "idle"; readonly receipt: DreamReceipt }
  | { readonly triggered: false; readonly reason: "disabled" | "not_due" | "locked" };

/**
 * Coordinates scheduled (cron + idle-time) dreaming runs with single-flight protection
 * and persisted schedule config.
 */
export class DreamScheduler {
  readonly engine: DreamingEngine;
  readonly configPath?: string;
  private readonly pollIntervalMs: number;
  private readonly clock: () => string;
  private readonly runOptions?: Omit<DreamCycleOptions, "trigger" | "maxCostUsd" | "maxTokens" | "dryRun" | "now">;
  private readonly reloadConfigOnTick: boolean;
  private readonly onDreamCompleted?: (result: { readonly reason: "cron" | "idle"; readonly receipt: DreamReceipt }) => void;
  private readonly onError?: (error: unknown) => void;

  private config: DreamScheduleConfig;
  private lastActivityMs: number;
  private lastScheduledRunMs: number | undefined;
  private nextCronMs: number | undefined;
  private lastConfigStatKey: string | undefined;
  /** The patch that turned dreaming off here and is not on disk yet. While it is set, a file that still says "on" is not obeyed. */
  private offNotSaved: DreamSchedulePatch | undefined;
  private activeTick: Promise<void> | undefined;
  private inflight: Promise<DreamReceipt> | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(options: DreamSchedulerOptions) {
    this.engine = options.engine;
    const configPath = Object.hasOwn(options, "configPath") ? options.configPath : undefined;
    if (configPath !== undefined) {
      this.configPath = path.resolve(configPath);
    } else if (options.engine.storeFilePath !== undefined) {
      this.configPath = `${options.engine.storeFilePath}.dream-schedule.json`;
    } else if (options.engine.stateDir !== undefined) {
      this.configPath = path.join(options.engine.stateDir, "memory-dream-schedule.json");
    }
    this.pollIntervalMs = (Object.hasOwn(options, "pollIntervalMs") ? options.pollIntervalMs : undefined) ?? 60_000;
    this.clock = (Object.hasOwn(options, "now") ? options.now : undefined) ?? nowIso;
    const runOptions = Object.hasOwn(options, "runOptions") ? options.runOptions : undefined;
    if (runOptions !== undefined) {
      this.runOptions = runOptions;
    }
    this.reloadConfigOnTick = (Object.hasOwn(options, "reloadConfigOnTick") ? options.reloadConfigOnTick : undefined) ?? true;
    const onDreamCompleted = Object.hasOwn(options, "onDreamCompleted") ? options.onDreamCompleted : undefined;
    if (onDreamCompleted !== undefined) this.onDreamCompleted = onDreamCompleted;
    const onError = Object.hasOwn(options, "onError") ? options.onError : undefined;
    if (onError !== undefined) this.onError = onError;

    const initial = options.initialConfig ?? {};
    const cron = initial.cron ?? DEFAULT_DREAM_CRON;
    parseCronExpression(cron);
    const nowStr = this.clock();
    this.lastActivityMs = Date.parse(nowStr);
    this.config = {
      protocol: OMEGA_MEMORY_DREAMING_PROTOCOL,
      enabled: initial.enabled ?? false,
      cron,
      idleAfterMs: initial.idleAfterMs ?? DEFAULT_DREAM_IDLE_AFTER_MS,
      maxCostUsd: initial.maxCostUsd ?? DEFAULT_DREAM_MAX_COST_USD,
      maxTokens: initial.maxTokens ?? DEFAULT_DREAM_MAX_TOKENS,
      ...(initial.dryRun !== undefined ? { dryRun: initial.dryRun } : {}),
      updatedAt: nowStr
    };
    this.recomputeNextCron(nowStr);
  }

  /** Load persisted schedule config from disk if `configPath` exists. */
  async loadConfig(): Promise<DreamScheduleConfig> {
    const file = await this.readConfigFile();
    if (file === undefined) return this.config;
    const parsed = JSON.parse(file.text) as Partial<DreamScheduleConfig>;
    if (parsed.enabled === false) this.config = { ...this.config, enabled: false }; // first: it counts also when the cron below is not valid
    if (typeof parsed.cron === "string") parseCronExpression(parsed.cron);
    this.adopt(this.configFrom(parsed));
    this.recomputeNextCron(this.clock());
    this.lastConfigStatKey = file.statKey;
    return this.config;
  }

  /**
   * Persist the current schedule config to `configPath`, under the file's lock. A schedule that is off on disk stays off:
   * only {@link configure} with `enabled: true` turns it on, so saving an older copy cannot start dreaming, which costs money.
   */
  async saveConfig(): Promise<void> {
    await this.publishConfig((onDisk) => (onDisk?.enabled === false ? { ...this.config, enabled: false } : this.config));
  }

  /**
   * Update schedule fields, validate cron & caps, and persist atomically. The patch is applied to the config on disk, under
   * the file's lock, so what another process changed since this scheduler last read it (such as turning dreaming off) is kept.
   * `enabled: false` stops this scheduler at once, and it stays off here also when the file cannot be written and this throws.
   */
  async configure(patch: DreamSchedulePatch): Promise<DreamScheduleConfig> {
    if (patch.cron !== undefined) parseCronExpression(patch.cron);
    for (const field of ["idleAfterMs", "maxCostUsd", "maxTokens"] as const) {
      const value = patch[field];
      if (value != null && (!Number.isFinite(value) || value < 0)) {
        throw new DreamingError("DREAM_INVALID_SCHEDULE", `${field} must be a non-negative finite number.`);
      }
    }

    const updatedAt = this.clock();
    const unsaved = this.offNotSaved;
    if (patch.enabled === false) {
      this.offNotSaved = patch;
      this.config = { ...this.config, enabled: false };
    }
    await this.publishConfig((onDisk) => {
      const base = onDisk ?? this.config;
      const dryRun = ownDryRun(patch) ?? ownDryRun(base);
      return {
        protocol: OMEGA_MEMORY_DREAMING_PROTOCOL,
        enabled: patch.enabled ?? (this.offNotSaved === undefined && base.enabled),
        cron: patch.cron ?? base.cron,
        idleAfterMs: patch.idleAfterMs ?? base.idleAfterMs,
        maxCostUsd: patch.maxCostUsd ?? base.maxCostUsd,
        maxTokens: patch.maxTokens ?? base.maxTokens,
        ...(dryRun !== undefined ? { dryRun } : {}),
        updatedAt
      };
    }, () => {
      if (patch.enabled === true && this.offNotSaved === unsaved) this.offNotSaved = undefined; // no "off" came after this "on"
    });
    this.recomputeNextCron(updatedAt);
    return this.config;
  }

  /** Takes `config` over, but stays off while an "off" given here is not on disk yet. */
  private adopt(config: DreamScheduleConfig): void {
    if (!config.enabled) this.offNotSaved = undefined;
    this.config = this.offNotSaved === undefined ? config : { ...config, enabled: false };
  }

  /** The config file's text with the stat key of that same file, or undefined when there is none. */
  private async readConfigFile(): Promise<{ readonly text: string; readonly statKey: string } | undefined> {
    if (this.configPath === undefined) return undefined;
    let file: Awaited<ReturnType<typeof open>>;
    try {
      file = await open(this.configPath, "r");
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return undefined;
      throw error;
    }
    try {
      // The key is taken first and from the open file. A change made after this has another key, so the next tick reads it.
      const statKey = statKeyOf(await file.stat());
      return { text: (await file.readFile()).toString("utf8"), statKey };
    } finally {
      await file.close();
    }
  }

  /** `parsed` where it holds a usable value, else the current config. */
  private configFrom(parsed: Partial<DreamScheduleConfig>): DreamScheduleConfig {
    const amount = (value: unknown, current: number): number =>
      typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : current;
    const dryRun = ownDryRun(parsed);
    return {
      protocol: OMEGA_MEMORY_DREAMING_PROTOCOL,
      enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : this.config.enabled,
      cron: typeof parsed.cron === "string" ? parsed.cron : this.config.cron,
      idleAfterMs: amount(parsed.idleAfterMs, this.config.idleAfterMs),
      maxCostUsd: amount(parsed.maxCostUsd, this.config.maxCostUsd),
      maxTokens: amount(parsed.maxTokens, this.config.maxTokens),
      ...(dryRun !== undefined ? { dryRun } : {}),
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : this.clock()
    };
  }

  /** The config on disk; undefined when there is none, or when it is not one (saving then replaces it, as it always did). */
  private async configOnDisk(): Promise<DreamScheduleConfig | undefined> {
    const file = await this.readConfigFile();
    if (file === undefined) return undefined;
    let parsed: Partial<DreamScheduleConfig>;
    try {
      parsed = JSON.parse(file.text) as Partial<DreamScheduleConfig>;
    } catch {
      return undefined;
    }
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const { cron, ...rest } = parsed;
    try {
      if (typeof cron === "string") parseCronExpression(cron);
      return this.configFrom(parsed);
    } catch {
      return this.configFrom(rest);
    }
  }

  /**
   * Reads the config on disk, applies `change` and publishes the result as one step: the file's lock is held throughout.
   * `published` runs once that is done, before this scheduler takes the result over.
   */
  private async publishConfig(
    change: (onDisk: DreamScheduleConfig | undefined) => DreamScheduleConfig, published: () => void = () => {}
  ): Promise<void> {
    if (this.configPath === undefined) {
      const next = change(undefined);
      published();
      this.adopt(next);
      return;
    }
    let next = this.config;
    let text = "";
    await mkdir(path.dirname(this.configPath), { recursive: true });
    await writeFileExclusively(this.configPath, async () => {
      next = change(await this.configOnDisk());
      text = JSON.stringify(next, null, 2);
      return text;
    });
    published();
    this.adopt(next);
    // Remember the file only when it still holds what was written here; otherwise the next tick reads what replaced it.
    const written = await this.readConfigFile().catch(() => undefined);
    this.lastConfigStatKey = written?.text === text ? written.statKey : undefined;
  }

  /** Return the current schedule config. */
  getConfig(): DreamScheduleConfig {
    return this.config;
  }

  /** Record memory/agent activity to reset the idle-time trigger window. */
  recordActivity(atIso?: string): void {
    const ms = Date.parse(atIso ?? this.clock());
    if (Number.isFinite(ms)) {
      this.lastActivityMs = ms;
    }
  }

  /** Whether the idle-time trigger is currently satisfied at `nowIsoValue`. */
  isIdleDue(nowIsoValue?: string): boolean {
    if (!this.config.enabled || this.config.idleAfterMs <= 0) return false;
    const nowMs = Date.parse(nowIsoValue ?? this.clock());
    if (!Number.isFinite(nowMs)) return false;
    const idleFor = nowMs - this.lastActivityMs;
    if (idleFor < this.config.idleAfterMs) return false;
    // Prevent re-firing continuously while still idle: wait until new activity or another full idleAfterMs cooldown.
    if (this.lastScheduledRunMs !== undefined && this.lastScheduledRunMs >= this.lastActivityMs) {
      return nowMs - this.lastScheduledRunMs >= this.config.idleAfterMs;
    }
    return true;
  }

  /** Evaluate cron & idle triggers at `nowIsoValue` and run a single-flight dream cycle if due. */
  async checkAndRun(nowIsoValue?: string): Promise<DreamTickResult> {
    if (this.activeTick !== undefined || this.inflight !== undefined || this.engine.activeDreamId() !== undefined) {
      return { triggered: false, reason: "locked" };
    }
    let finishTick!: () => void;
    const tick = new Promise<void>((resolve) => {
      finishTick = resolve;
    });
    this.activeTick = tick;
    try {
      if (this.reloadConfigOnTick && this.configPath !== undefined) {
        await this.reloadConfigIfChanged();
      }
      if (!this.config.enabled) {
        return { triggered: false, reason: "disabled" };
      }
      if (this.inflight !== undefined || this.engine.activeDreamId() !== undefined) {
        return { triggered: false, reason: "locked" };
      }

      const currentIso = nowIsoValue ?? this.clock();
      const nowMs = Date.parse(currentIso);
      if (!Number.isFinite(nowMs)) {
        return { triggered: false, reason: "not_due" };
      }

      let triggerReason: "cron" | "idle" | undefined;
      if (this.nextCronMs !== undefined && nowMs >= this.nextCronMs) {
        triggerReason = "cron";
      } else if (this.isIdleDue(currentIso)) {
        triggerReason = "idle";
      }
      if (triggerReason === undefined) {
        return { triggered: false, reason: "not_due" };
      }

      const promise = this.engine.runDreamCycle({
        ...this.runOptions,
        trigger: triggerReason,
        maxCostUsd: this.config.maxCostUsd,
        maxTokens: this.config.maxTokens,
        ...(this.config.dryRun !== undefined ? { dryRun: this.config.dryRun } : {}),
        now: () => currentIso
      });
      this.inflight = promise;
      try {
        const receipt = await promise;
        this.lastScheduledRunMs = nowMs;
        if (triggerReason === "cron") {
          this.recomputeNextCron(currentIso);
        }
        try {
          this.onDreamCompleted?.({ reason: triggerReason, receipt });
        } catch {
          // Observer callbacks never disrupt scheduled execution.
        }
        return { triggered: true, reason: triggerReason, receipt };
      } finally {
        this.inflight = undefined;
      }
    } finally {
      if (this.activeTick === tick) {
        this.activeTick = undefined;
      }
      finishTick();
    }
  }

  /** Whether the background polling loop is currently active. */
  isRunning(): boolean {
    return this.timer !== undefined;
  }

  /** Wait for any currently in-flight scheduled tick or dream cycle to settle (never throws). */
  async waitForInflight(): Promise<void> {
    const tick = this.activeTick;
    if (tick !== undefined) {
      try {
        await tick;
      } catch {
        // In-flight failures are already surfaced to the tick caller/observer.
      }
    }
    const active = this.inflight;
    if (active !== undefined) {
      try {
        await active;
      } catch {
        // Ignore.
      }
    }
  }

  /** Start background polling timer (unref'd so CLI/process exits cleanly). */
  start(): void {
    if (this.timer !== undefined) return;
    this.timer = setInterval(() => {
      void this.checkAndRun().catch((error: unknown) => {
        // Scheduled ticks never crash the host process.
        try {
          this.onError?.(error);
        } catch {
          // Ignore observer errors.
        }
      });
    }, this.pollIntervalMs);
    if (typeof this.timer.unref === "function") {
      this.timer.unref();
    }
  }

  /** Stop background polling timer. */
  stop(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private async reloadConfigIfChanged(): Promise<void> {
    if (this.configPath === undefined) return;
    try {
      const statKey = statKeyOf(await stat(this.configPath));
      if (this.lastConfigStatKey === undefined || statKey !== this.lastConfigStatKey) {
        await this.loadConfig();
      }
    } catch {
      // Missing or temporarily unreadable schedule file leaves in-memory config intact.
    }
  }

  /** Return full schedule & last-dream status snapshot. */
  async status(nowIsoValue?: string): Promise<DreamStatus> {
    const currentIso = nowIsoValue ?? this.clock();
    const nowMs = Date.parse(currentIso);
    const activeDreamId = this.engine.activeDreamId();
    const history = await this.engine.history({ limit: 50, includeUndo: false });
    // SC-006 — only real executed dream cycles count toward `totalDreams` (never dry-run previews).
    const executedHistory = history.filter((item) => !item.dryRun && item.status !== "dry_run");
    const latest = executedHistory[0];
    const idleForMs = Number.isFinite(nowMs) ? Math.max(0, nowMs - this.lastActivityMs) : undefined;

    return {
      protocol: OMEGA_MEMORY_DREAMING_PROTOCOL,
      running: this.inflight !== undefined || activeDreamId !== undefined,
      ...(activeDreamId !== undefined ? { activeDreamId } : {}),
      schedule: this.config,
      ...(this.config.enabled && this.nextCronMs !== undefined
        ? { nextCronRunAt: new Date(this.nextCronMs).toISOString() }
        : {}),
      lastActivityAt: new Date(this.lastActivityMs).toISOString(),
      ...(idleForMs !== undefined ? { idleForMs } : {}),
      idleDue: this.isIdleDue(currentIso),
      totalDreams: executedHistory.length,
      ...(latest !== undefined ? { lastReceipt: latest } : {})
    };
  }

  private recomputeNextCron(fromIso: string): void {
    try {
      const next = nextCronRunAt(this.config.cron, fromIso);
      this.nextCronMs = Date.parse(next);
    } catch {
      this.nextCronMs = undefined;
    }
  }
}

function statKeyOf(info: { readonly mtimeMs: number; readonly size: number; readonly ino: number }): string {
  return `${info.mtimeMs}:${info.size}:${info.ino}`;
}

/** The dry-run switch when `config` itself holds a usable one; an inherited one does not count. */
function ownDryRun(config: { readonly dryRun?: boolean }): boolean | undefined {
  const value: unknown = Object.hasOwn(config, "dryRun") ? config.dryRun : undefined;
  return typeof value === "boolean" ? value : undefined;
}
