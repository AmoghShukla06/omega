import type { SocietyBoardEvent, SocietyBoardEventMetadata } from "./society.js";

export type { SocietyBoardEvent, SocietyBoardEventMetadata } from "./society.js";

/** The protocol tag of a board snapshot. */
export const SOCIETY_BOARD_PROTOCOL = "omega-society-board/v1" as const;
/** The protocol tag of the society tree events a board folds. */
export const SOCIETY_BOARD_EVENT_PROTOCOL = "omega-society-tree-event/v0" as const;
/** Recent activity lines a board keeps per member by default. */
export const SOCIETY_BOARD_LINE_CAP = 12;
/** How long a running member may go without an event before it shows as stalled, by default. */
export const SOCIETY_BOARD_STALL_AFTER_MS = 120_000;
/** How long the whole swarm may go without progress before the no-progress alarm, by default. */
export const SOCIETY_BOARD_NO_PROGRESS_ALARM_AFTER_MS = 600_000;

/** Where a member of the board stands. */
export type SocietyBoardStatus =
  | "running"
  | "paused"
  | "awaiting_approval"
  | "over_budget"
  | "stalled"
  | "ok"
  | "failed"
  | "stopping"
  | "stopped"
  | "abandoned";
/** Why a member needs you: it sorts to the top of the board. */
export type SocietyBoardNeed = "failed" | "awaiting_approval" | "over_budget" | "stalled";
/** How the board groups its rollups and team rows. */
export type SocietyBoardGroupBy = "node" | "status" | "role";
/** The risk tier of a pending approval; `unknown` never groups. */
export type SocietyBoardApprovalRisk = "low" | "medium" | "high" | "unknown";

/** One pending approval of a member, with the fingerprint of its request (societyApprovalFingerprint). */
export interface SocietyBoardApproval {
  readonly id: string;
  readonly memberId: string;
  readonly fingerprint: string;
  /** Whether it may share a group: a known risk tier and a request that says what is asked. */
  readonly groupable: boolean;
  readonly tool: string;
  readonly shape: string;
  readonly risk: SocietyBoardApprovalRisk;
}

/** Pending approvals of the same request, which can be decided together. */
export interface SocietyBoardApprovalGroup {
  readonly fingerprint: string;
  readonly tool: string;
  readonly shape: string;
  readonly risk: SocietyBoardApprovalRisk;
  readonly approvalIds: readonly string[];
  readonly memberIds: readonly string[];
  readonly count: number;
}

/** The swarm-wide no-progress alarm. */
export interface SocietyBoardAlarm {
  readonly kind: "no_progress";
  readonly since: string;
  readonly at: string;
  readonly elapsedMs: number;
  readonly reason: string;
}

/** The control seam the board may hold admissions through (`autoHoldOnNoProgress`). */
export interface SocietyBoardControl {
  readonly hold: (reason?: string) => void;
}

/** One activity line of a member. */
export interface SocietyBoardLine {
  readonly kind: "delegated" | "progress" | "completed" | "approval" | "control";
  readonly text: string;
  readonly at: string;
}

/** What a member or the swarm has spent. */
export interface SocietyBoardSpend {
  readonly tokens: number;
  readonly usd: number;
}

/** One member's row on the board. */
export interface SocietyBoardMember {
  readonly id: string;
  /** The runtime task identity used by the in-process control seam. */
  readonly taskId: string | null;
  readonly nodeId: string;
  readonly role: string | null;
  readonly task: string | null;
  readonly status: SocietyBoardStatus;
  readonly placement: string | null;
  readonly attempt: number | null;
  readonly steerId: string | null;
  readonly spend: SocietyBoardSpend;
  readonly lines: readonly SocietyBoardLine[];
  readonly needsYouReasons: readonly SocietyBoardNeed[];
  readonly firstEventAt: string;
  readonly lastEventAt: string;
  readonly startedAt: string | null;
  readonly endedAt: string | null;
}

/** The swarm's totals in a board view. */
export interface SocietyBoardTotals {
  readonly startedAt: string | null;
  readonly elapsedMs: number;
  readonly tokens: number;
  readonly usd: number;
  readonly spendCapUsd: number | null;
  readonly done: number;
  readonly failed: number;
  readonly members: number;
}

/** Which members a board view shows; every field set must match. */
export interface SocietyBoardFilter {
  readonly nodeId?: string;
  readonly role?: string | null;
  readonly status?: SocietyBoardStatus;
  readonly needsYou?: boolean;
  readonly text?: string;
}

/** A filter as text, a pattern, a field match or a predicate. */
export type SocietyBoardFilterInput =
  string | RegExp | SocietyBoardFilter | ((member: SocietyBoardMember) => boolean);

/** Member counts by status for one group. */
export interface SocietyBoardRollup {
  readonly key: string;
  readonly total: number;
  readonly statuses: Readonly<Partial<Record<SocietyBoardStatus, number>>>;
}

/** One window of the board: its rows, rollups, totals, Needs-you rail and approval groups. */
export interface SocietyBoardView {
  readonly rows: readonly SocietyBoardMember[];
  readonly groupBy: SocietyBoardGroupBy;
  readonly totalRows: number;
  readonly hasMore: boolean;
  readonly offset: number;
  readonly swarmAlarm: SocietyBoardAlarm | null;
  readonly rollups: {
    readonly byNode: readonly SocietyBoardRollup[];
    readonly byRole: readonly SocietyBoardRollup[];
    readonly byStatus: readonly SocietyBoardRollup[];
  };
  readonly totals: SocietyBoardTotals;
  readonly needsYou: readonly string[];
  /** The visible data for the Needs-you rail, independent of the table window. */
  readonly needsYouRows: readonly SocietyBoardMember[];
  /** Pending approvals grouped by identical request (tool, risk tier and the whole request). */
  readonly approvalGroups: readonly SocietyBoardApprovalGroup[];
}

/** What a board view shows: filter, order, grouping and the row window. */
export interface SocietyBoardViewOptions {
  readonly filter?: SocietyBoardFilterInput;
  /** Pin insertion-ordered Needs-you members before the ordinary member stream. */
  readonly needsYouFirst?: boolean;
  readonly groupBy?: SocietyBoardGroupBy;
  readonly offset?: number;
  readonly rows?: number;
  /** The instant stalls and the no-progress alarm are judged at; the model's watchdog clock by default. */
  readonly now?: number;
}

/** How a board model judges stalls and spend, and whom it tells about an alarm. */
export interface SocietyBoardModelOptions {
  readonly clock?: () => number;
  readonly now?: () => number;
  readonly stallAfterMs?: number;
  readonly noProgressAlarmAfterMs?: number;
  readonly lineCap?: number;
  readonly spendCapUsd?: number;
  /** Called once when a no-progress episode crosses the alarm threshold. */
  readonly onSwarmAlarm?: (alarm: SocietyBoardAlarm) => void;
  /** When enabled, the first alarm holds admission through the supplied control seam. */
  readonly autoHoldOnNoProgress?: boolean;
  /**
   * What the watchdog measures against: the wall clock (default, a live board) or the newest applied event (a replayed
   * or scrubbed log, where the wall clock would make every member that was running then look stalled now).
   */
  readonly watchdogClock?: "wall" | "events";
  readonly control?: SocietyBoardControl;
}

interface MutableMember {
  id: string;
  taskId: string | null;
  nodeId: string;
  role: string | null;
  task: string | null;
  status: SocietyBoardStatus;
  placement: string | null;
  attempt: number | null;
  steerId: string | null;
  spend: { tokens: number; usd: number };
  lines: SocietyBoardLine[];
  needs: Set<SocietyBoardNeed>;
  firstEventAt: string;
  lastEventAt: string;
  startedAt: string | null;
  endedAt: string | null;
  approvalPending: boolean;
  overBudget: boolean;
}

interface SnapshotMember extends Omit<SocietyBoardMember, "needsYouReasons"> {
  readonly needsYouReasons: readonly SocietyBoardNeed[];
}

/** A board model's state, to restore it later (`SocietyBoardModel.restore`). */
export interface SocietyBoardSnapshot {
  readonly protocol: typeof SOCIETY_BOARD_PROTOCOL;
  readonly version: 1;
  readonly options: {
    readonly stallAfterMs: number;
    readonly noProgressAlarmAfterMs?: number;
    readonly lineCap: number;
    readonly spendCapUsd: number | null;
  };
  readonly order: readonly string[];
  readonly members: readonly SnapshotMember[];
  readonly needsYou: readonly string[];
  readonly approvals?: readonly SocietyBoardApproval[];
  readonly lastProgressAt?: string | null;
  /** The newest applied event's time, for a board whose watchdog runs on event time. */
  readonly latestEventAt?: string | null;
  readonly swarmAlarm?: SocietyBoardAlarm | null;
  readonly sequenceByRun: readonly (readonly [string, number])[];
  readonly totals: {
    readonly startedAt: string | null;
    readonly tokens: number;
    readonly usd: number;
    readonly spendCapUsd: number | null;
    readonly done: number;
    readonly failed: number;
  };
}

const NEEDS_YOU = new Set<SocietyBoardNeed>([
  "failed",
  "awaiting_approval",
  "over_budget",
  "stalled",
]);

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function normalizedRisk(value: unknown): SocietyBoardApprovalRisk {
  if (value === "low" || value === "medium" || value === "high") return value;
  return "unknown";
}

/** The display shape of a request: every value reduced to its type. */
function normalizedShape(value: unknown): unknown {
  if (typeof value === "string") return "<string>";
  if (Array.isArray(value)) return value.map(normalizedShape);
  const object = record(value);
  if (object !== undefined) {
    return Object.fromEntries(
      Object.keys(object)
        .sort()
        .map((key) => [key, normalizedShape(object[key])]),
    );
  }
  if (value === null) return null;
  if (typeof value === "number") return "<number>";
  if (typeof value === "boolean") return "<boolean>";
  if (value === undefined) return "<missing>";
  return `<${typeof value}>`;
}

/** An own field of a record, never one inherited from its prototype. */
function own(value: Record<string, unknown> | undefined, key: string): unknown {
  return value !== undefined && Object.hasOwn(value, key) ? value[key] : undefined;
}

function stableJson(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (value === null || typeof value === "number" || typeof value === "boolean")
    return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const object = record(value);
  if (object === undefined) return JSON.stringify(String(value));
  return `{${Object.keys(object)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableJson(object[key])}`)
    .join(",")}}`;
}

function approvalSource(value: unknown): Record<string, unknown> {
  const root = record(value) ?? {};
  if (record(own(root, "subject")) !== undefined) return record(own(root, "subject"))!;
  if (record(own(root, "approval")) !== undefined) {
    const approval = record(own(root, "approval"))!;
    return record(own(approval, "subject")) ?? approval;
  }
  if (record(own(root, "request")) !== undefined) return record(own(root, "request"))!;
  return root;
}

/** Fields that say who asked, where or when, never what is asked: the same request from two members still groups. */
const APPROVAL_IDENTITY_FIELDS = new Set([
  "id",
  "approvalId",
  "interruptId",
  "memberId",
  "agentId",
  "taskId",
  "subtaskId",
  "nodeId",
  "runId",
  "threadId",
  "sequence",
  "timestamp",
  "at",
  "times",
  "createdAt",
  "updatedAt",
  "expiresAt",
  "status",
  "resolution",
  "fingerprint",
]);
/** Fields that name the tool or tier but not the request; a request of only these has nothing to compare. */
const APPROVAL_DESCRIPTOR_FIELDS = new Set(["tool", "toolName", "label", "risk", "riskTier"]);
const APPROVAL_CONTAINERS = new Set(["subject", "approval", "request"]);

/** The request an approval asks for: every field but its identity ones, inside its subject too. */
function approvalRequestOf(value: unknown): unknown {
  const object = record(value);
  if (object === undefined) return value;
  return Object.fromEntries(
    Object.entries(object)
      .filter(([key, item]) => item !== undefined && !APPROVAL_IDENTITY_FIELDS.has(key))
      .map(([key, item]) => [key, APPROVAL_CONTAINERS.has(key) ? approvalRequestOf(item) : item]),
  );
}

/**
 * A stable approval key: the tool, the risk tier and the sha256 of the whole canonical request (every field but who,
 * where and when), so only identical requests share a group. A request of unknown risk, or one that says nothing beyond
 * its tool, is not `groupable`. `shape` reduces argument values to their types and is for display only; it never groups.
 */
export function societyApprovalFingerprint(value: unknown): SocietyBoardApproval {
  const root = record(value) ?? {};
  const source = approvalSource(value);
  const toolObject = record(own(source, "tool")) ?? record(own(root, "tool"));
  const tool =
    text(own(source, "toolName")) ??
    text(own(source, "tool")) ??
    text(own(toolObject, "toolName")) ??
    text(own(root, "toolName")) ??
    text(own(source, "label")) ??
    text(own(root, "label")) ??
    text(own(source, "nodeId")) ??
    text(own(root, "nodeId")) ??
    "unknown";
  const risk = normalizedRisk(
    own(source, "riskTier") ??
      own(source, "risk") ??
      own(toolObject, "risk") ??
      own(root, "riskTier") ??
      own(root, "risk"),
  );
  const commandValue = own(source, "command") ?? own(root, "command");
  const argvValue = own(source, "argv") ?? own(root, "argv");
  const argumentsValue =
    own(source, "arguments") ??
    own(source, "args") ??
    own(source, "input") ??
    own(root, "arguments") ??
    own(root, "args") ??
    own(root, "input");
  // Every request field takes part, wherever it is, so two requests that differ in any of them never group.
  const requested = approvalRequestOf(root);
  const asked = Object.keys(record(approvalRequestOf(source)) ?? {}).some(
    (key) => !APPROVAL_DESCRIPTOR_FIELDS.has(key),
  );
  return {
    id:
      text(own(root, "approvalId")) ??
      text(own(root, "interruptId")) ??
      text(own(root, "id")) ??
      "",
    memberId:
      text(own(root, "memberId")) ?? text(own(root, "agentId")) ?? text(own(root, "taskId")) ?? "",
    tool,
    shape: stableJson(normalizedShape(commandValue ?? argvValue ?? argumentsValue ?? null)),
    risk,
    fingerprint: `${tool}\u0000${risk}\u0000${sha256Hex(stableJson(requested))}`,
    groupable: risk !== "unknown" && asked,
  };
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function metadataText(
  metadata: SocietyBoardEventMetadata | null | undefined,
  ...keys: string[]
): string | undefined {
  for (const key of keys) {
    const value = metadata?.[key];
    const result = text(value);
    if (result !== undefined) return result;
  }
  return undefined;
}

function metadataNumber(
  metadata: SocietyBoardEventMetadata | null | undefined,
  ...keys: string[]
): number | undefined {
  for (const key of keys) {
    const result = finiteNumber(metadata?.[key]);
    if (result !== undefined) return result;
  }
  return undefined;
}

function eventTime(
  event: SocietyBoardEvent,
  fallback: number,
): { readonly iso: string; readonly ms: number } {
  const ms = Date.parse(event.timestamp);
  if (Number.isFinite(ms)) return { iso: event.timestamp, ms };
  return { iso: new Date(fallback).toISOString(), ms: fallback };
}

function statusKey(status: SocietyBoardStatus): string {
  return status;
}

function rollupKey(group: SocietyBoardGroupBy, member: MutableMember): string {
  if (group === "node") return member.nodeId;
  if (group === "role") return member.role ?? "unassigned";
  return member.status;
}

function cloneMember(member: MutableMember): SocietyBoardMember {
  return {
    id: member.id,
    taskId: member.taskId,
    nodeId: member.nodeId,
    role: member.role,
    task: member.task,
    status: member.status,
    placement: member.placement,
    attempt: member.attempt,
    steerId: member.steerId,
    spend: { ...member.spend },
    lines: member.lines.map((line) => ({ ...line })),
    needsYouReasons: [...member.needs],
    firstEventAt: member.firstEventAt,
    lastEventAt: member.lastEventAt,
    startedAt: member.startedAt,
    endedAt: member.endedAt,
  };
}

function emptyStatusCounts(): Partial<Record<SocietyBoardStatus, number>> {
  return {};
}

function buildRollups(
  members: Iterable<MutableMember>,
  group: SocietyBoardGroupBy,
): SocietyBoardRollup[] {
  const values = new Map<
    string,
    { total: number; statuses: Partial<Record<SocietyBoardStatus, number>> }
  >();
  for (const member of members) {
    const key = rollupKey(group, member);
    const current = values.get(key) ?? { total: 0, statuses: emptyStatusCounts() };
    current.total += 1;
    const statuses = current.statuses;
    statuses[member.status] =
      (Object.hasOwn(statuses, member.status) ? (statuses[member.status] ?? 0) : 0) + 1;
    values.set(key, current);
  }
  return [...values].map(([key, value]) => ({ key, total: value.total, statuses: value.statuses }));
}

function matches(member: SocietyBoardMember, filter: SocietyBoardFilterInput | undefined): boolean {
  if (filter === undefined) return true;
  if (typeof filter === "function") return filter(member);
  if (typeof filter === "string") {
    const needle = filter.toLowerCase();
    return [
      member.id,
      member.nodeId,
      member.role,
      member.task,
      member.status,
      ...member.lines.map((line) => line.text),
    ].some((value) => value?.toLowerCase().includes(needle));
  }
  if (filter instanceof RegExp) {
    return [
      member.id,
      member.nodeId,
      member.role,
      member.task,
      member.status,
      ...member.lines.map((line) => line.text),
    ].some((value) => value !== null && value !== undefined && filter.test(value));
  }
  if (filter.nodeId !== undefined && member.nodeId !== filter.nodeId) return false;
  if (filter.role !== undefined && member.role !== filter.role) return false;
  const status = Object.hasOwn(filter, "status") ? filter.status : undefined;
  if (status !== undefined && member.status !== status) return false;
  if (filter.needsYou !== undefined && member.needsYouReasons.length > 0 !== filter.needsYou)
    return false;
  if (filter.text !== undefined && !matches(member, filter.text)) return false;
  return true;
}

function validCap(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

function durationLabel(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1_000));
  if (seconds % 60 !== 0) return `${seconds} seconds`;
  const minutes = seconds / 60;
  if (minutes % 60 !== 0) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  const hours = minutes / 60;
  return `${hours} hour${hours === 1 ? "" : "s"}`;
}

function isProgressEvent(kind: string): boolean {
  const normalized = kind.toLowerCase();
  return (
    normalized === "agent.task.progress" ||
    normalized.endsWith("task.progress") ||
    normalized.endsWith("member.delta") ||
    normalized === "agent.task.completed" ||
    normalized.endsWith("task.completed") ||
    normalized.endsWith("member.completed")
  );
}

/**
 * An incremental, browser-safe fold of the canonical society stream.
 *
 * Applying an event only touches that event's member, its two rollup counters, and its capped line ring.
 * Stall detection is deliberately deferred to `view`, `snapshot`, or `updateStalls`, so a burst of events
 * remains O(1) amortized rather than scanning every member after each append.
 */
export class SocietyBoardModel {
  private readonly membersById = new Map<string, MutableMember>();
  private readonly order: string[] = [];
  private readonly needsYouIds = new Set<string>();
  private readonly nodeStatusCounts = new Map<string, number>();
  private readonly roleStatusCounts = new Map<string, number>();
  private readonly sequenceByRun = new Map<string, number>();
  private readonly memberIdByTaskId = new Map<string, string>();
  private readonly approvalsById = new Map<string, SocietyBoardApproval>();
  private readonly clock: () => number;
  private readonly onSwarmAlarm: ((alarm: SocietyBoardAlarm) => void) | undefined;
  private readonly autoHoldOnNoProgress: boolean;
  private readonly watchdogClock: "wall" | "events";
  private readonly control: SocietyBoardControl | undefined;
  private stallAfterMs: number;
  private noProgressAlarmAfterMs: number;
  private lineCap: number;
  private spendCapUsd: number | null;
  private startedAt: string | null = null;
  private lastProgressAtMs: number | null = null;
  private latestEventAtMs: number | null = null;
  private swarmAlarmState: SocietyBoardAlarm | null = null;
  private totalTokens = 0;
  private totalUsd = 0;
  private done = 0;
  private failed = 0;

  public constructor(options: SocietyBoardModelOptions = {}) {
    this.clock = options.clock ?? options.now ?? Date.now;
    this.onSwarmAlarm = options.onSwarmAlarm;
    this.autoHoldOnNoProgress = options.autoHoldOnNoProgress === true;
    this.watchdogClock = options.watchdogClock ?? "wall";
    this.control = options.control;
    this.stallAfterMs = validCap(options.stallAfterMs, SOCIETY_BOARD_STALL_AFTER_MS);
    this.noProgressAlarmAfterMs = validCap(
      options.noProgressAlarmAfterMs,
      SOCIETY_BOARD_NO_PROGRESS_ALARM_AFTER_MS,
    );
    this.lineCap = validCap(options.lineCap, SOCIETY_BOARD_LINE_CAP);
    this.spendCapUsd =
      options.spendCapUsd !== undefined && Number.isFinite(options.spendCapUsd)
        ? Math.max(0, options.spendCapUsd)
        : null;
  }

  public get members(): ReadonlyMap<string, SocietyBoardMember> {
    const members = new Map<string, SocietyBoardMember>();
    for (const [id, member] of this.membersById) members.set(id, cloneMember(member));
    return members;
  }

  public get needsYou(): ReadonlySet<string> {
    return this.needsYouIds;
  }

  public get approvalGroups(): readonly SocietyBoardApprovalGroup[] {
    // One pass with mutable lists: thousands of identical approvals cost O(n), not a copy per approval.
    const groups = new Map<
      string,
      {
        readonly first: SocietyBoardApproval;
        readonly approvalIds: string[];
        readonly memberIds: Set<string>;
      }
    >();
    for (const approval of this.approvalsById.values()) {
      // A request that is not groupable (unknown risk, nothing asked) stays its own row.
      const key = approval.groupable
        ? approval.fingerprint
        : `${approval.fingerprint}\u0000${approval.id}`;
      const current = groups.get(key);
      if (current === undefined)
        groups.set(key, {
          first: approval,
          approvalIds: [approval.id],
          memberIds: new Set([approval.memberId]),
        });
      else {
        current.approvalIds.push(approval.id);
        current.memberIds.add(approval.memberId);
      }
    }
    return [...groups].map(([fingerprint, group]) => ({
      fingerprint,
      tool: group.first.tool,
      shape: group.first.shape,
      risk: group.first.risk,
      approvalIds: group.approvalIds,
      memberIds: [...group.memberIds],
      count: group.approvalIds.length,
    }));
  }

  public get countsByNodeStatus(): ReadonlyMap<string, number> {
    return this.nodeStatusCounts;
  }

  public get countsByRoleStatus(): ReadonlyMap<string, number> {
    return this.roleStatusCounts;
  }

  public get totals(): SocietyBoardTotals {
    this.updateWatchdog();
    return this.currentTotals();
  }

  public get swarmAlarm(): SocietyBoardAlarm | null {
    this.updateWatchdog();
    return this.swarmAlarmState;
  }

  public apply(event: SocietyBoardEvent): this {
    const previousSequence = this.sequenceByRun.get(event.runId);
    if (previousSequence !== undefined && event.sequence <= previousSequence) return this;
    this.sequenceByRun.set(event.runId, event.sequence);

    const metadata = event.metadata;
    const time = eventTime(event, this.clock());
    if (this.startedAt === null || time.ms < Date.parse(this.startedAt)) this.startedAt = time.iso;
    if (this.latestEventAtMs === null || time.ms > this.latestEventAtMs)
      this.latestEventAtMs = time.ms;
    if (this.lastProgressAtMs === null) this.lastProgressAtMs = time.ms;
    if (isProgressEvent(event.kind)) {
      this.lastProgressAtMs = time.ms;
      this.swarmAlarmState = null;
    }
    this.updateSpendCap(metadata);

    const taskId = metadataText(metadata, "taskId");
    const memberId =
      metadataText(metadata, "memberId", "agentId") ??
      (taskId === undefined ? undefined : this.memberIdByTaskId.get(taskId));
    if (memberId === undefined) {
      this.applySwarmEvent(event.kind, metadata);
      return this;
    }

    const member = this.memberFor(memberId, event.nodeId, time.iso);
    if (taskId !== undefined) {
      member.taskId = taskId;
      this.memberIdByTaskId.set(taskId, memberId);
    }
    this.updateMemberIdentity(member, event.nodeId, metadata, time.iso);
    this.applyMemberSpend(member, metadata);

    const kind = event.kind.toLowerCase();
    if (
      kind === "agent.task.delegated" ||
      kind.endsWith("task.assigned") ||
      kind.endsWith("member.assigned")
    ) {
      member.task =
        metadataText(metadata, "objective", "task", "subtask", "subtaskId") ?? member.task;
      member.startedAt ??= time.iso;
      this.setStatus(member, "running");
      this.appendLine(member, "delegated", member.task ?? undefined, time.iso);
    } else if (
      kind === "agent.task.progress" ||
      kind.endsWith("task.progress") ||
      kind.endsWith("member.delta")
    ) {
      this.clearTransientNeeds(member);
      this.setStatus(member, "running");
      this.appendLine(
        member,
        "progress",
        metadataText(metadata, "text", "line", "detail"),
        time.iso,
      );
    } else if (
      kind === "agent.task.completed" ||
      kind.endsWith("task.completed") ||
      kind.endsWith("member.completed")
    ) {
      const ok = metadata?.ok === true || metadata?.success === true;
      const status: SocietyBoardStatus = ok ? "ok" : "failed";
      this.setStatus(member, status);
      member.endedAt = time.iso;
      this.appendLine(
        member,
        "completed",
        metadataText(metadata, "summary", "text", "detail"),
        time.iso,
      );
      if (!ok) this.setNeed(member, "failed", true);
    } else if (kind === "agent.control" || kind.endsWith(".control")) {
      this.applyControl(member, metadata, time.iso);
    } else if (kind.includes("approval")) {
      const decided =
        kind.includes("decided") || kind.includes("resolved") || kind.includes("approved");
      member.approvalPending = !decided;
      this.setStatus(member, decided ? "running" : "awaiting_approval");
      this.setNeed(member, "awaiting_approval", !decided);
      this.applyApproval(member.id, metadata, decided);
      this.appendLine(
        member,
        "approval",
        metadataText(metadata, "text", "reason", "detail") ??
          (decided ? "approval decided" : "approval requested"),
        time.iso,
      );
    } else if (
      kind.includes("budget") ||
      metadata?.overBudget === true ||
      metadata?.budgetExceeded === true
    ) {
      member.overBudget = true;
      this.setStatus(member, "over_budget");
      this.setNeed(member, "over_budget", true);
      this.appendLine(
        member,
        "control",
        metadataText(metadata, "reason", "text", "detail") ?? "over budget",
        time.iso,
      );
    } else {
      const line = metadataText(metadata, "text", "line", "summary", "detail");
      if (line !== undefined) this.appendLine(member, "progress", line, time.iso);
      if (metadata?.awaitingApproval === true) {
        member.approvalPending = true;
        this.setStatus(member, "awaiting_approval");
        this.setNeed(member, "awaiting_approval", true);
      }
    }

    member.lastEventAt = time.iso;
    this.refreshNeeds(member);
    return this;
  }

  /** Adds a member discovered in a society start, bid, or roster frame without inventing a task event. */
  public ensureMember(
    id: string,
    nodeId: string,
    metadata: SocietyBoardEventMetadata | null | undefined = undefined,
    at = new Date(this.clock()).toISOString(),
  ): this {
    const member = this.memberFor(id, nodeId, at);
    this.updateMemberIdentity(member, nodeId, metadata, at);
    this.refreshNeeds(member);
    return this;
  }

  /** The watchdog's instant: the wall clock, or the newest applied event on an event-time board. */
  private watchdogNow(): number {
    if (this.watchdogClock === "wall") return this.clock();
    return this.latestEventAtMs ?? Number.NEGATIVE_INFINITY;
  }

  public updateStalls(now = this.watchdogNow()): void {
    for (const member of this.membersById.values()) {
      if (member.status !== "running" && member.status !== "stalled") continue;
      const last = Date.parse(member.lastEventAt);
      if (!Number.isFinite(last) || now - last < this.stallAfterMs) continue;
      this.setStatus(member, "stalled");
      this.setNeed(member, "stalled", true);
    }
  }

  /** Evaluate member stalls and the swarm-wide no-progress alarm at a caller-chosen clock instant. */
  public updateWatchdog(now = this.watchdogNow()): SocietyBoardAlarm | null {
    this.updateStalls(now);
    const active = [...this.membersById.values()].some(
      (member) =>
        member.status === "running" || member.status === "stalled" || member.status === "stopping",
    );
    if (!active || this.lastProgressAtMs === null) {
      this.swarmAlarmState = null;
      return null;
    }
    const elapsedMs = now - this.lastProgressAtMs;
    if (elapsedMs < this.noProgressAlarmAfterMs) {
      this.swarmAlarmState = null;
      return null;
    }
    if (this.swarmAlarmState !== null) return this.swarmAlarmState;

    const alarm: SocietyBoardAlarm = {
      kind: "no_progress",
      since: new Date(this.lastProgressAtMs).toISOString(),
      at: new Date(now).toISOString(),
      elapsedMs,
      reason: `no member made progress for ${durationLabel(this.noProgressAlarmAfterMs)}`,
    };
    this.swarmAlarmState = alarm;
    try {
      this.onSwarmAlarm?.(alarm);
    } catch {
      // An alarm observer is diagnostic; it must not make board replay fail.
    }
    if (this.autoHoldOnNoProgress) {
      try {
        this.control?.hold(alarm.reason);
      } catch {
        // A control adapter is best effort; the alarm remains visible to the operator.
      }
    }
    return alarm;
  }

  public view(options: SocietyBoardViewOptions = {}): SocietyBoardView {
    const now = options.now ?? this.watchdogNow();
    const swarmAlarm = this.updateWatchdog(now);
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    const limit =
      options.rows === undefined ? this.order.length : Math.max(0, Math.floor(options.rows));
    const rows: SocietyBoardMember[] = [];
    const needsYouRows: SocietyBoardMember[] = [];
    let totalRows = 0;
    const ids = options.needsYouFirst
      ? [...this.needsYouIds, ...this.order.filter((id) => !this.needsYouIds.has(id))]
      : this.order;
    for (const id of ids) {
      const member = this.membersById.get(id);
      if (member === undefined) continue;
      const visible = cloneMember(member);
      if (member.needs.size > 0) needsYouRows.push(visible);
      if (!matches(visible, options.filter)) continue;
      if (totalRows >= offset && rows.length < limit) rows.push(visible);
      totalRows += 1;
    }
    const groupBy = options.groupBy ?? "node";
    return {
      rows,
      groupBy,
      totalRows,
      hasMore: offset + rows.length < totalRows,
      offset,
      swarmAlarm,
      rollups: {
        byNode: buildRollups(this.membersById.values(), "node"),
        byRole: buildRollups(this.membersById.values(), "role"),
        byStatus: buildRollups(this.membersById.values(), "status"),
      },
      totals: this.currentTotals(now),
      needsYou: [...this.needsYouIds],
      needsYouRows,
      approvalGroups: this.approvalGroups,
    };
  }

  public snapshot(): SocietyBoardSnapshot {
    const swarmAlarm = this.updateWatchdog();
    return {
      protocol: SOCIETY_BOARD_PROTOCOL,
      version: 1,
      options: {
        stallAfterMs: this.stallAfterMs,
        noProgressAlarmAfterMs: this.noProgressAlarmAfterMs,
        lineCap: this.lineCap,
        spendCapUsd: this.spendCapUsd,
      },
      order: [...this.order],
      members: this.order.flatMap((id) => {
        const member = this.membersById.get(id);
        if (member === undefined) return [];
        const clone = cloneMember(member);
        return [{ ...clone, needsYouReasons: [...member.needs] }];
      }),
      needsYou: [...this.needsYouIds],
      approvals: [...this.approvalsById.values()],
      lastProgressAt:
        this.lastProgressAtMs === null ? null : new Date(this.lastProgressAtMs).toISOString(),
      latestEventAt:
        this.latestEventAtMs === null ? null : new Date(this.latestEventAtMs).toISOString(),
      swarmAlarm,
      sequenceByRun: [...this.sequenceByRun],
      totals: {
        startedAt: this.startedAt,
        tokens: this.totalTokens,
        usd: this.totalUsd,
        spendCapUsd: this.spendCapUsd,
        done: this.done,
        failed: this.failed,
      },
    };
  }

  public restore(snapshot: SocietyBoardSnapshot): this {
    if (snapshot.protocol !== SOCIETY_BOARD_PROTOCOL || snapshot.version !== 1) {
      throw new Error("Unsupported SocietyBoardModel snapshot");
    }
    this.membersById.clear();
    this.order.length = 0;
    this.needsYouIds.clear();
    this.nodeStatusCounts.clear();
    this.roleStatusCounts.clear();
    this.approvalsById.clear();
    this.sequenceByRun.clear();
    this.memberIdByTaskId.clear();
    this.stallAfterMs = validCap(snapshot.options.stallAfterMs, SOCIETY_BOARD_STALL_AFTER_MS);
    this.noProgressAlarmAfterMs = validCap(
      snapshot.options.noProgressAlarmAfterMs,
      SOCIETY_BOARD_NO_PROGRESS_ALARM_AFTER_MS,
    );
    this.lineCap = validCap(snapshot.options.lineCap, SOCIETY_BOARD_LINE_CAP);
    this.spendCapUsd = snapshot.options.spendCapUsd;
    this.startedAt = snapshot.totals.startedAt;
    const restoredProgressAt =
      snapshot.lastProgressAt === null || snapshot.lastProgressAt === undefined
        ? NaN
        : Date.parse(snapshot.lastProgressAt);
    this.lastProgressAtMs = Number.isFinite(restoredProgressAt) ? restoredProgressAt : null;
    const restoredLatestAt =
      snapshot.latestEventAt === null || snapshot.latestEventAt === undefined
        ? Number.NaN
        : Date.parse(snapshot.latestEventAt);
    this.latestEventAtMs = Number.isFinite(restoredLatestAt) ? restoredLatestAt : null;
    this.swarmAlarmState = snapshot.swarmAlarm ?? null;
    this.totalTokens = snapshot.totals.tokens;
    this.totalUsd = snapshot.totals.usd;
    this.done = snapshot.totals.done;
    this.failed = snapshot.totals.failed;

    for (const entry of snapshot.sequenceByRun) this.sequenceByRun.set(entry[0], entry[1]);
    // An approval from an older snapshot has no `groupable` (and an older, coarser key): it never groups.
    for (const approval of snapshot.approvals ?? [])
      this.approvalsById.set(approval.id, { ...approval, groupable: approval.groupable === true });
    for (const id of snapshot.order) this.order.push(id);
    for (const source of snapshot.members) {
      const member: MutableMember = {
        ...source,
        spend: { ...source.spend },
        lines: source.lines.map((line) => ({ ...line })),
        needs: new Set(source.needsYouReasons),
        approvalPending: source.needsYouReasons.includes("awaiting_approval"),
        overBudget: source.needsYouReasons.includes("over_budget"),
      };
      this.membersById.set(member.id, member);
      if (member.taskId !== null) this.memberIdByTaskId.set(member.taskId, member.id);
      this.incrementCount(this.nodeStatusCounts, member.nodeId, member.status);
      this.incrementCount(this.roleStatusCounts, member.role ?? "unassigned", member.status);
    }
    for (const id of snapshot.needsYou) this.needsYouIds.add(id);
    return this;
  }

  public static restore(
    snapshot: SocietyBoardSnapshot,
    options: SocietyBoardModelOptions = {},
  ): SocietyBoardModel {
    return new SocietyBoardModel(options).restore(snapshot);
  }

  private memberFor(id: string, nodeId: string, at: string): MutableMember {
    const existing = this.membersById.get(id);
    if (existing !== undefined) return existing;
    const member: MutableMember = {
      id,
      taskId: null,
      nodeId,
      role: null,
      task: null,
      status: "running",
      placement: null,
      attempt: null,
      steerId: null,
      spend: { tokens: 0, usd: 0 },
      lines: [],
      needs: new Set(),
      firstEventAt: at,
      lastEventAt: at,
      startedAt: at,
      endedAt: null,
      approvalPending: false,
      overBudget: false,
    };
    this.membersById.set(id, member);
    this.order.push(id);
    this.incrementCount(this.nodeStatusCounts, nodeId, member.status);
    this.incrementCount(this.roleStatusCounts, "unassigned", member.status);
    return member;
  }

  private updateMemberIdentity(
    member: MutableMember,
    nodeId: string,
    metadata: SocietyBoardEventMetadata | null | undefined,
    at: string,
  ): void {
    if (nodeId !== member.nodeId) {
      this.incrementCount(this.nodeStatusCounts, member.nodeId, member.status, -1);
      member.nodeId = nodeId;
      this.incrementCount(this.nodeStatusCounts, member.nodeId, member.status);
    }
    const taskId = metadataText(metadata, "taskId");
    if (taskId !== undefined) {
      member.taskId = taskId;
      this.memberIdByTaskId.set(taskId, member.id);
    }
    const role = metadataText(metadata, "role", "team", "squad");
    if (role !== undefined && role !== member.role) {
      this.incrementCount(this.roleStatusCounts, member.role ?? "unassigned", member.status, -1);
      member.role = role;
      this.incrementCount(this.roleStatusCounts, member.role, member.status);
    }
    const placement = metadataText(metadata, "placement", "driver", "host");
    if (placement !== undefined) member.placement = placement;
    const attempt = metadataNumber(metadata, "attempt");
    if (attempt !== undefined) member.attempt = attempt;
    const steerId = metadataText(metadata, "steerId");
    if (steerId !== undefined) member.steerId = steerId;
    member.lastEventAt = at;
  }

  private applyMemberSpend(
    member: MutableMember,
    metadata: SocietyBoardEventMetadata | null | undefined,
  ): void {
    const tokens = metadataNumber(metadata, "tokensDelta", "tokenDelta", "tokens");
    const usd = metadataNumber(metadata, "usdDelta", "costUsd", "spendUsd", "usd");
    if (tokens !== undefined && tokens >= 0) {
      member.spend.tokens += tokens;
      this.totalTokens += tokens;
    }
    if (usd !== undefined && usd >= 0) {
      member.spend.usd += usd;
      this.totalUsd += usd;
    }
    if (metadata?.overBudget === true || metadata?.budgetExceeded === true)
      member.overBudget = true;
  }

  private applyApproval(
    memberId: string,
    metadata: SocietyBoardEventMetadata | null | undefined,
    decided: boolean,
  ): void {
    const source = { ...(metadata ?? {}), memberId };
    const approval = societyApprovalFingerprint(source);
    const id = approval.id || memberId;
    if (decided) {
      if (approval.id !== "") this.approvalsById.delete(id);
      else
        for (const [approvalId, pending] of this.approvalsById)
          if (pending.memberId === memberId) this.approvalsById.delete(approvalId);
      return;
    }
    this.approvalsById.set(id, { ...approval, id, memberId });
  }

  private applySwarmEvent(
    kind: string,
    metadata: SocietyBoardEventMetadata | null | undefined,
  ): void {
    if (
      kind.toLowerCase().includes("budget") ||
      metadata?.overBudget === true ||
      metadata?.budgetExceeded === true
    ) {
      this.spendCapUsd ??= metadataNumber(metadata, "budgetUsd", "spendCapUsd", "capUsd") ?? null;
    }
  }

  private applyControl(
    member: MutableMember,
    metadata: SocietyBoardEventMetadata | null | undefined,
    at: string,
  ): void {
    const action = metadataText(metadata, "action", "control")?.toLowerCase();
    if (action === "paused") this.setStatus(member, "paused");
    else if (action === "resumed" || action === "released") {
      member.approvalPending = false;
      this.setNeed(member, "awaiting_approval", false);
      this.clearTransientNeeds(member);
      this.setStatus(member, "running");
    } else if (action === "stopping") this.setStatus(member, "stopping");
    else if (action === "stopped") this.setStatus(member, "stopped");
    else if (action === "abandoned") {
      this.setStatus(member, "abandoned");
      this.setNeed(member, "failed", true);
    } else if (action === "steered")
      member.steerId = metadataText(metadata, "steerId", "id") ?? member.steerId;
    this.appendLine(
      member,
      "control",
      metadataText(metadata, "text", "note", "reason") ?? action ?? "control",
      at,
    );
  }

  private updateSpendCap(metadata: SocietyBoardEventMetadata | null | undefined): void {
    const cap = metadataNumber(metadata, "budgetUsd", "spendCapUsd", "capUsd");
    if (cap !== undefined && cap >= 0) this.spendCapUsd = cap;
  }

  private clearTransientNeeds(member: MutableMember): void {
    member.approvalPending = false;
    this.setNeed(member, "awaiting_approval", false);
    if (!member.overBudget) this.setNeed(member, "over_budget", false);
    this.setNeed(member, "stalled", false);
  }

  private setStatus(member: MutableMember, status: SocietyBoardStatus): void {
    if (member.status === status) return;
    this.incrementCount(this.nodeStatusCounts, member.nodeId, member.status, -1);
    this.incrementCount(this.roleStatusCounts, member.role ?? "unassigned", member.status, -1);
    if (member.status === "ok") this.done -= 1;
    if (member.status === "failed") this.failed -= 1;
    member.status = status;
    this.incrementCount(this.nodeStatusCounts, member.nodeId, status);
    this.incrementCount(this.roleStatusCounts, member.role ?? "unassigned", status);
    if (status === "ok") this.done += 1;
    if (status === "failed") this.failed += 1;
  }

  private setNeed(member: MutableMember, reason: SocietyBoardNeed, present: boolean): void {
    if (present) member.needs.add(reason);
    else member.needs.delete(reason);
    if (member.needs.size > 0) this.needsYouIds.add(member.id);
    else this.needsYouIds.delete(member.id);
  }

  private refreshNeeds(member: MutableMember): void {
    if (member.status === "failed" || member.status === "abandoned")
      this.setNeed(member, "failed", true);
    if (member.approvalPending) this.setNeed(member, "awaiting_approval", true);
    if (member.overBudget) this.setNeed(member, "over_budget", true);
    if (member.status !== "stalled") this.setNeed(member, "stalled", false);
    if (!NEEDS_YOU.has(member.status as SocietyBoardNeed)) {
      if (member.status !== "failed" && member.status !== "abandoned")
        this.setNeed(member, "failed", false);
    }
  }

  private appendLine(
    member: MutableMember,
    kind: SocietyBoardLine["kind"],
    line: string | undefined,
    at: string,
  ): void {
    if (line === undefined || this.lineCap === 0) return;
    member.lines.push({ kind, text: line, at });
    if (member.lines.length > this.lineCap)
      member.lines.splice(0, member.lines.length - this.lineCap);
  }

  private incrementCount(
    map: Map<string, number>,
    group: string,
    status: SocietyBoardStatus,
    delta = 1,
  ): void {
    const key = `${group}:${statusKey(status)}`;
    const next = (map.get(key) ?? 0) + delta;
    if (next <= 0) map.delete(key);
    else map.set(key, next);
  }

  private currentTotals(now = this.watchdogNow()): SocietyBoardTotals {
    const startedMs = this.startedAt === null ? NaN : Date.parse(this.startedAt);
    return {
      startedAt: this.startedAt,
      elapsedMs: Number.isFinite(startedMs) ? Math.max(0, now - startedMs) : 0,
      tokens: this.totalTokens,
      usd: this.totalUsd,
      spendCapUsd: this.spendCapUsd,
      done: this.done,
      failed: this.failed,
      members: this.membersById.size,
    };
  }
}

// A small synchronous sha256: this module is browser-safe, so it can use neither node:crypto nor the async
// crypto.subtle digest.
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

/** Lowercase hex sha256 of the UTF-8 bytes of `value`. */
function sha256Hex(value: string): string {
  const bytes = new TextEncoder().encode(value);
  const words = new Uint32Array(((bytes.length + 72) >>> 6) << 4);
  for (let index = 0; index < bytes.length; index += 1)
    words[index >>> 2] = words[index >>> 2]! | (bytes[index]! << (24 - (index % 4) * 8));
  words[bytes.length >>> 2] = words[bytes.length >>> 2]! | (0x80 << (24 - (bytes.length % 4) * 8));
  words[words.length - 2] = Math.floor(bytes.length / 0x20000000);
  words[words.length - 1] = bytes.length * 8;
  const hash = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  for (let block = 0; block < words.length; block += 16) {
    for (let t = 0; t < 64; t += 1) {
      if (t < 16) {
        w[t] = words[block + t]!;
        continue;
      }
      const early = w[t - 15]!;
      const late = w[t - 2]!;
      w[t] =
        w[t - 16]! +
        (rotr(early, 7) ^ rotr(early, 18) ^ (early >>> 3)) +
        w[t - 7]! +
        (rotr(late, 17) ^ rotr(late, 19) ^ (late >>> 10));
    }
    let [a, b, c, d, e, f, g, h] = hash as unknown as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    for (let t = 0; t < 64; t += 1) {
      const t1 =
        (h +
          (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) +
          ((e & f) ^ (~e & g)) +
          SHA256_K[t]! +
          w[t]!) |
        0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) | 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) | 0;
    }
    hash[0] = hash[0]! + a;
    hash[1] = hash[1]! + b;
    hash[2] = hash[2]! + c;
    hash[3] = hash[3]! + d;
    hash[4] = hash[4]! + e;
    hash[5] = hash[5]! + f;
    hash[6] = hash[6]! + g;
    hash[7] = hash[7]! + h;
  }
  return [...hash].map((word) => word.toString(16).padStart(8, "0")).join("");
}
