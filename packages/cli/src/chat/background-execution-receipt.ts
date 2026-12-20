import type { ToolResult } from "@omega/core";
import { ownCopy } from "../own-fields.js";
import { CHAT_LANE_WITHHELD_TOOL_NAMES } from "./tool-surface.js";
import type { TurnToolCallBudgetSnapshot } from "./turn-tool-call-budget.js";

export const BACKGROUND_EXECUTION_RECEIPT_PROTOCOL = "omega-chat-background-execution/v1";
const MAX_RESULTS = 128;
const MAX_TOOL_NAMES = 256;
const REASONS = [
  "shared-budget", "run-budget", "allowlist", "inside_background_lane", "approval", "finalization", "provider-declined", "output-limit-stop", "tool-error"
] as const;
type FailureReason = typeof REASONS[number];

export interface BackgroundExecutionToolResult {
  readonly name: string;
  readonly ok: boolean;
  readonly reason?: FailureReason;
  /** This is the shared outer ledger at observation time, not a lane-local allowance. */
  readonly sharedBudget?: TurnToolCallBudgetSnapshot;
}

/** Diagnostic metadata only: never includes tool arguments, outputs or free-form error text. */
export interface BackgroundExecutionReceipt {
  readonly protocol: typeof BACKGROUND_EXECUTION_RECEIPT_PROTOCOL;
  /** Scoped agent inventory at launch; individual runtime admission can still deny a call. */
  readonly availableTools: readonly string[];
  readonly tools: readonly BackgroundExecutionToolResult[];
  readonly observedResults: number;
  readonly truncatedResults: number;
  readonly settled: boolean;
  /** Whether the adversarial completion-claim verifier was enabled for this lane run. */
  readonly verified: boolean;
  readonly launchBudget?: TurnToolCallBudgetSnapshot;
  readonly settledBudget?: TurnToolCallBudgetSnapshot;
  /** One row per run folded into this lane (start, resume, continue). Present only on continued lanes; max 32. */
  readonly attempts?: readonly BackgroundExecutionAttempt[];
}

export interface BackgroundExecutionAttempt {
  readonly ordinal: number;
  readonly kind: "start" | "resume" | "continue";
  readonly startedAt?: string;
  readonly settled: boolean;
  readonly tools: readonly BackgroundExecutionToolResult[];
  readonly observedResults: number;
  readonly truncatedResults: number;
  readonly steersDelivered?: number;
}

const MAX_ATTEMPTS = 32;
const ATTEMPT_KINDS = ["start", "resume", "continue"] as const;

/** The prior receipt's attempt rows; a receipt from before attempts existed becomes attempt 1 ("start"). */
export function backgroundExecutionAttempts(prior: BackgroundExecutionReceipt): BackgroundExecutionAttempt[] {
  if (prior.attempts !== undefined && prior.attempts.length > 0) return [...prior.attempts];
  return [{
    ordinal: 1, kind: "start", settled: prior.settled, tools: [...prior.tools],
    observedResults: prior.observedResults, truncatedResults: prior.truncatedResults
  }];
}

export function backgroundToolDenialLabel(tool: BackgroundExecutionToolResult): string | undefined {
  return tool.reason !== undefined && tool.reason !== "tool-error" ? `${tool.name} (${tool.reason})` : undefined;
}

function failureReason(result: ToolResult): FailureReason | undefined {
  if (result.ok) return undefined;
  const metadata = Object.hasOwn(result, "metadata") ? object(result.metadata) : undefined;
  if (metadata?.runtimeSharedToolCallBudgetDenied === true) return "shared-budget";
  if (metadata?.runtimeToolCallBudgetDenied === true) return "run-budget";
  if (metadata?.runtimeToolDenied === true) {
    return CHAT_LANE_WITHHELD_TOOL_NAMES.includes(result.name) ? "inside_background_lane" : "allowlist";
  }
  if (metadata?.runtimeFinalizationToolCallDenied === true) return "finalization";
  // A call of a turn the provider declined or cut at its output limit: recorded, never run.
  if (metadata?.runtimeNotRun === "provider_declined") return "provider-declined";
  if (metadata?.runtimeNotRun === "output_limit_stop") return "output-limit-stop";
  if (object(metadata?.approval)?.approved === false) return "approval";
  return "tool-error";
}

export function createBackgroundExecutionRecorder(input: {
  readonly availableTools: readonly string[];
  readonly knownTools: readonly string[];
  readonly budgetSnapshot?: () => TurnToolCallBudgetSnapshot | undefined;
  /** A continued lane's previous receipt: its attempts are kept and this run is appended as the next one. */
  readonly prior?: BackgroundExecutionReceipt;
  readonly attemptKind?: BackgroundExecutionAttempt["kind"];
  readonly now?: () => string;
  readonly verified?: boolean;
}) {
  const availableTools = [...new Set(input.availableTools)].slice(0, MAX_TOOL_NAMES);
  const knownTools = new Set(input.knownTools);
  const tools: BackgroundExecutionToolResult[] = [];
  let observedResults = 0;
  let settled = false;
  let settledBudget: TurnToolCallBudgetSnapshot | undefined;
  const budget = (): TurnToolCallBudgetSnapshot | undefined => {
    try { return parseBudget(input.budgetSnapshot?.()); } catch { return undefined; }
  };
  const launchBudget = budget();
  const previous = input.prior === undefined ? undefined : backgroundExecutionAttempts(input.prior);
  const startedAt = input.prior === undefined ? undefined : (input.now ?? (() => new Date().toISOString()))();
  let steersDelivered = 0;
  const attempts = (): BackgroundExecutionAttempt[] | undefined => {
    if (previous === undefined) return undefined;
    const current: BackgroundExecutionAttempt = {
      ordinal: (previous.at(-1)?.ordinal ?? 0) + 1,
      kind: input.attemptKind ?? "continue",
      ...(startedAt !== undefined ? { startedAt } : {}),
      settled, tools: [...tools], observedResults,
      truncatedResults: Math.max(0, observedResults - tools.length),
      ...(steersDelivered > 0 ? { steersDelivered } : {})
    };
    return [...previous, current].slice(-MAX_ATTEMPTS);
  };
  return {
    noteSteerDelivered(count: number): void {
      if (Number.isSafeInteger(count) && count > 0) steersDelivered += count;
    },
    observe(result: ToolResult): BackgroundExecutionToolResult {
      observedResults += 1;
      const reason = failureReason(result);
      const observed: BackgroundExecutionToolResult = {
        // An invented tool name can itself contain arbitrary model output. Persist only names
        // from the assembled registry; a guessed/unregistered name gets a fixed label.
        name: reason === "inside_background_lane" || knownTools.has(result.name) ? result.name : "(unregistered)",
        ok: result.ok,
        ...(reason !== undefined ? { reason } : {})
      };
      if (tools.length < MAX_RESULTS) {
        const sharedBudget = budget();
        tools.push(sharedBudget !== undefined ? { ...observed, sharedBudget } : observed);
      }
      return observed;
    },
    settle(): void { settled = true; settledBudget = budget(); },
    snapshot(): BackgroundExecutionReceipt {
      return {
        protocol: BACKGROUND_EXECUTION_RECEIPT_PROTOCOL,
        availableTools: [...availableTools], tools: [...tools], observedResults,
        truncatedResults: Math.max(0, observedResults - tools.length), settled,
        verified: input.verified === true,
        ...(launchBudget !== undefined ? { launchBudget } : {}),
        ...(settledBudget !== undefined ? { settledBudget } : {}),
        ...((): { attempts?: BackgroundExecutionAttempt[] } => {
          const rows = attempts();
          return rows === undefined ? {} : { attempts: rows };
        })()
      };
    }
  };
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? ownCopy(value as Record<string, unknown>) : undefined;
}

function nonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseBudget(value: unknown): TurnToolCallBudgetSnapshot | undefined {
  const row = object(value);
  if (row === undefined || !nonNegativeInteger(row.limit) || !nonNegativeInteger(row.admitted)
    || !nonNegativeInteger(row.remaining) || !nonNegativeInteger(row.deniedResultCount)) return undefined;
  return { limit: row.limit, admitted: row.admitted, remaining: row.remaining, deniedResultCount: row.deniedResultCount };
}

/** Whitelist fields on both persistence and restore so diagnostics cannot retain arbitrary payloads. */
export function parseBackgroundExecutionReceipt(value: unknown): BackgroundExecutionReceipt | undefined {
  const row = object(value);
  if (row?.protocol !== BACKGROUND_EXECUTION_RECEIPT_PROTOCOL || !Array.isArray(row.availableTools)
    || !Array.isArray(row.tools) || !nonNegativeInteger(row.observedResults) || typeof row.settled !== "boolean") return undefined;
  const availableTools = row.availableTools.filter((name): name is string => typeof name === "string").slice(0, MAX_TOOL_NAMES);
  const tools = parseTools(row.tools);
  const launchBudget = parseBudget(row.launchBudget);
  const settledBudget = parseBudget(row.settledBudget);
  const attempts = Array.isArray(row.attempts) ? parseAttempts(row.attempts) : undefined;
  return {
    protocol: BACKGROUND_EXECUTION_RECEIPT_PROTOCOL, availableTools, tools,
    observedResults: row.observedResults,
    truncatedResults: Math.max(0, row.observedResults - tools.length), settled: row.settled,
    verified: row.verified === true,
    ...(launchBudget !== undefined ? { launchBudget } : {}),
    ...(settledBudget !== undefined ? { settledBudget } : {}),
    ...(attempts !== undefined ? { attempts } : {})
  };
}

function parseTools(values: readonly unknown[]): BackgroundExecutionToolResult[] {
  const tools: BackgroundExecutionToolResult[] = [];
  for (const value of values.slice(0, MAX_RESULTS)) {
    const tool = object(value);
    if (tool === undefined || typeof tool.name !== "string" || typeof tool.ok !== "boolean") continue;
    const { name, ok } = tool;
    const reason = REASONS.find((reason) => reason === tool.reason && (
      reason !== "inside_background_lane" || (!ok && CHAT_LANE_WITHHELD_TOOL_NAMES.includes(name))
    ));
    const sharedBudget = parseBudget(tool.sharedBudget);
    tools.push({ name, ok, ...(reason !== undefined ? { reason } : {}), ...(sharedBudget !== undefined ? { sharedBudget } : {}) });
  }
  return tools;
}

function parseAttempts(values: readonly unknown[]): BackgroundExecutionAttempt[] {
  const attempts: BackgroundExecutionAttempt[] = [];
  for (const value of values) {
    const row = object(value);
    const kind = ATTEMPT_KINDS.find((kind) => kind === row?.kind);
    if (row === undefined || kind === undefined || !nonNegativeInteger(row.ordinal) || typeof row.settled !== "boolean"
      || !Array.isArray(row.tools) || !nonNegativeInteger(row.observedResults)) continue;
    const tools = parseTools(row.tools);
    attempts.push({
      ordinal: row.ordinal, kind,
      ...(typeof row.startedAt === "string" ? { startedAt: row.startedAt.slice(0, 64) } : {}),
      settled: row.settled, tools, observedResults: row.observedResults,
      truncatedResults: Math.max(0, row.observedResults - tools.length),
      ...(nonNegativeInteger(row.steersDelivered) && row.steersDelivered > 0 ? { steersDelivered: row.steersDelivered } : {})
    });
  }
  return attempts.slice(-MAX_ATTEMPTS);
}
