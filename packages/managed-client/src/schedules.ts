// @omega/managed-client — the SCHEDULED TASKS resource facade (`omega.schedules.*`).
//
// Schedule a recurring agent task ("every Monday, generate a weekly metrics deck"); a daemon-mounted poller
// fires it on cadence by submitting a real workspace run, and each firing is a durable, hash-chained,
// content-addressed receipt linking the deliverable the run produced — a verifiable audit trail of automated
// work. The routes live behind the same Bearer gate as the rest of `/workspace`.
//
// Kept in its OWN file (imported + spread by `client.ts`) so this surface is a purely additive block — never
// a merge-clobber against other lanes editing `client.ts`. DELIBERATELY core-free (fetch-only, structural
// types only): no `@omega/core` type leaks in, so the client half stays browser-safe.

import { createSdkUuid } from "./identifiers.js";
import type {
  OmegaApiPromise,
  OmegaClientRouteSpec,
  OmegaRequestOptions,
  OmegaTransport
} from "./client.js";
import { seg } from "./path-segment.js";

const SCHEDULES_SCHEMA_VERSION = "omega-schedules/v1" as const;
const SCHEDULE_RUN_HISTORY_LIMIT = 200;
const SCHEDULE_HASH_PATTERN = /^sha256-[0-9a-f]{64}$/u;
const SCHEDULE_KINDS = new Set<string>([
  "deck",
  "site",
  "sheet",
  "viz",
  "doc",
  "research",
  "design",
  "video",
  "audio",
  "image",
  "app"
]);
const SCHEDULE_RUN_STATUSES = new Set<string>(["fired", "skipped", "error", "canceled"]);

interface OmegaSchedulesEnvelopeMetadata {
  readonly schemaVersion: typeof SCHEDULES_SCHEMA_VERSION;
  readonly request_id?: string;
}

type OmegaScheduleResponse = OmegaSchedulesEnvelopeMetadata & { readonly schedule: OmegaSchedule };
export type OmegaScheduleCreateResponse = OmegaScheduleResponse & { readonly duplicate: boolean };
type OmegaSchedulesListResponse = OmegaSchedulesEnvelopeMetadata & { readonly schedules: readonly OmegaSchedule[] };
type OmegaScheduleDetailResponse = OmegaSchedulesEnvelopeMetadata & {
  readonly schedule: OmegaSchedule;
  readonly runs: readonly OmegaScheduleRun[];
};
type OmegaScheduleDeleteResponse = OmegaSchedulesEnvelopeMetadata & { readonly deleted: true; readonly id: string };
type OmegaScheduleRunResponse = OmegaSchedulesEnvelopeMetadata & {
  readonly schedule: OmegaSchedule;
  readonly run: OmegaScheduleRun;
  readonly duplicate: boolean;
};

/** The deliverable-kind hint a schedule may carry (steers the fired task to produce that kind). */
export type OmegaScheduleKind = "deck" | "site" | "sheet" | "viz" | "doc" | "research" | "design" | "video" | "audio" | "image" | "app";

/** How often a schedule fires: a fixed interval or a cron expression, optionally in an IANA time zone. */
export type OmegaScheduleCadence =
  | { readonly kind: "interval"; readonly ms: number }
  | { readonly kind: "cron"; readonly expr: string; readonly tz?: string };

/** The terminal disposition of one firing. */
export type OmegaScheduleRunStatus = "fired" | "skipped" | "error" | "canceled";

/** A content-addressed deliverable a fired run produced. */
export interface OmegaScheduleRunDeliverable {
  readonly id: string;
  readonly kind: string;
  readonly title: string;
}

/** The tamper-evident, hash-chained receipt for one firing. */
export interface OmegaScheduleRunReceipt {
  readonly hash: string;
  readonly prevHash?: string;
  readonly seq: number;
  readonly recordedAt: string;
}

/** One durable firing of a schedule. */
export interface OmegaScheduleRun {
  readonly id: string;
  readonly scheduleId: string;
  readonly firedAt: string;
  readonly status: OmegaScheduleRunStatus;
  readonly conversationId?: string;
  readonly taskId?: string;
  readonly note?: string;
  readonly deliverables: readonly OmegaScheduleRunDeliverable[];
  readonly receipt: OmegaScheduleRunReceipt;
}

/**
 * The SERVER-DERIVED workspace authority the daemon captures on a schedule at create time and replays onto
 * every firing (so the fired conversation carries the same workspace stamp an interactive one does). Absent
 * on legacy schedules created before the daemon recorded it. Never caller-supplied; the SDK only ever reads
 * it back.
 */
export interface OmegaScheduleWorkspaceAuthority {
  readonly orgId: string;
  readonly workspaceId: string;
  readonly role: string;
  readonly roleSource: string;
  readonly selection: string;
}

/** A schedule — the standing instruction and its live cadence state. */
export interface OmegaSchedule {
  readonly id: string;
  readonly ownerAccountId: string;
  readonly workspace?: OmegaScheduleWorkspaceAuthority;
  readonly prompt: string;
  readonly title: string;
  readonly kind?: OmegaScheduleKind;
  readonly cadence: OmegaScheduleCadence;
  readonly enabled: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly nextRunAt: string;
  readonly lastRunAt?: string;
  readonly lastRunStatus?: OmegaScheduleRunStatus;
  readonly runCount: number;
}

/** Request body for `omega.schedules.create`. `cadence` accepts a preset/shorthand string or a structured cadence. */
export interface OmegaScheduleCreateRequest {
  readonly prompt: string;
  readonly cadence: OmegaScheduleCadence | string;
  readonly kind?: OmegaScheduleKind;
  readonly title?: string;
  readonly enabled?: boolean;
}

/** Mutable schedule fields (`kind: null` clears the deliverable hint). */
interface OmegaScheduleUpdateFields {
  readonly enabled?: boolean;
  readonly prompt?: string;
  readonly cadence?: OmegaScheduleCadence | string;
  readonly kind?: OmegaScheduleKind | null;
  readonly title?: string;
}

/** Request body for `omega.schedules.update`; the runtime requires at least one field. */
export type OmegaScheduleUpdateRequest = {
  [K in keyof OmegaScheduleUpdateFields]-?: Required<Pick<OmegaScheduleUpdateFields, K>> &
    Partial<Omit<OmegaScheduleUpdateFields, K>>;
}[keyof OmegaScheduleUpdateFields];

/** The route surface for the schedules resource — spread into `OMEGA_CLIENT_SURFACE` by `client.ts`. */
export const SCHEDULES_CLIENT_SURFACE = {
  schedules: {
    create: { method: "POST", path: "/workspace/schedules" },
    list: { method: "GET", path: "/workspace/schedules" },
    get: { method: "GET", path: "/workspace/schedules/:id" },
    update: { method: "PATCH", path: "/workspace/schedules/:id" },
    remove: { method: "DELETE", path: "/workspace/schedules/:id" },
    run: { method: "POST", path: "/workspace/schedules/:id/run" }
  }
} as const satisfies Record<string, Record<string, OmegaClientRouteSpec>>;

/**
 * Scheduled tasks (`/workspace/schedules`) — create/list/inspect/edit/delete recurring agent tasks, and force
 * a firing now. Each schedule fires a real workspace run on cadence; the run history carries a hash-chained
 * receipt and the content-addressed deliverable(s) each firing produced.
 */
export class OmegaSchedulesResource {
  constructor(private readonly t: OmegaTransport) {}

  /** Create a schedule. Exact keyed retries return the original result with `duplicate: true`. */
  create<T = OmegaScheduleCreateResponse>(body: OmegaScheduleCreateRequest, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    const idempotencyKey = scheduleIdempotencyKey(options?.idempotencyKey, "create");
    return this.t.request<T>({
      method: "POST",
      path: "/workspace/schedules",
      body,
      ...overrides(options),
      idempotencyKey,
      validateResponse: validateScheduleCreateResponse
    });
  }

  /** List my schedules. Returns `{ schemaVersion, schedules }`. */
  list<T = OmegaSchedulesListResponse>(options?: OmegaRequestOptions): OmegaApiPromise<T> {
    return this.t.request<T>({
      method: "GET",
      path: "/workspace/schedules",
      ...overrides(options),
      validateResponse: validateSchedulesListResponse
    });
  }

  /** Fetch one schedule and its newest-first bounded run history. Returns `{ schemaVersion, schedule, runs }`. */
  get<T = OmegaScheduleDetailResponse>(id: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    const pathId = scheduleId(id);
    return this.t.request<T>({
      method: "GET",
      path: `/workspace/schedules/${seg(pathId)}`,
      ...overrides(options),
      validateResponse: (value) => validateScheduleDetailResponse(value, pathId)
    });
  }

  /** Enable/disable/edit a schedule. Returns `{ schemaVersion, schedule }`. */
  update<T = OmegaScheduleResponse>(id: string, body: OmegaScheduleUpdateRequest, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    const pathId = scheduleId(id);
    return this.t.request<T>({
      method: "PATCH",
      path: `/workspace/schedules/${seg(pathId)}`,
      body,
      ...overrides(options),
      // A cadence edit is time-anchored and has no durable request receipt, so do not replay it automatically.
      maxRetries: 0,
      validateResponse: (value) => validateScheduleResponse(value, pathId)
    });
  }

  /** Delete a schedule. Returns `{ schemaVersion, deleted: true, id }`. */
  remove<T = OmegaScheduleDeleteResponse>(id: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    const pathId = scheduleId(id);
    return this.t.request<T>({
      method: "DELETE",
      path: `/workspace/schedules/${seg(pathId)}`,
      ...overrides(options),
      // Do not turn a lost successful delete response into a later not-found result.
      maxRetries: 0,
      validateResponse: (value) => validateScheduleDeleteResponse(value, pathId)
    });
  }

  /** Force a firing now. Returns `{ schemaVersion, schedule, run, duplicate }`. */
  run<T = OmegaScheduleRunResponse>(id: string, options?: OmegaRequestOptions): OmegaApiPromise<T> {
    const pathId = scheduleId(id);
    const idempotencyKey = scheduleIdempotencyKey(options?.idempotencyKey, "run");
    return this.t.request<T>({
      method: "POST",
      path: `/workspace/schedules/${seg(pathId)}/run`,
      body: { idempotencyKey },
      ...overrides(options),
      idempotencyKey,
      validateResponse: (value) => validateScheduleRunResponse(value, pathId)
    });
  }
}

function scheduleId(value: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError("A schedule id must be a non-empty string.");
  }
  return value;
}

function scheduleIdempotencyKey(value: string | undefined, operation: "create" | "run"): string {
  const key = (value ?? generateScheduleIdempotencyKey()).trim();
  if (key.length === 0 || key.includes("\u0000") || new TextEncoder().encode(key).byteLength > 256) {
    throw new TypeError(`A schedule ${operation} idempotency key must be a non-empty string of at most 256 bytes.`);
  }
  return key;
}

function generateScheduleIdempotencyKey(): string {
  return createSdkUuid();
}

interface ValidatedSchedule {
  readonly id: string;
  readonly runCount: number;
  readonly lastRunAt?: string;
  readonly lastRunStatus?: OmegaScheduleRunStatus;
}

interface ValidatedScheduleRun {
  readonly id: string;
  readonly scheduleId: string;
  readonly firedAt: string;
  readonly status: OmegaScheduleRunStatus;
  readonly hash: string;
  readonly prevHash?: string;
  readonly seq: number;
}

function invalidScheduleResponse(message: string): never {
  throw new Error(message);
}

function scheduleObject(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    invalidScheduleResponse(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function scheduleString(value: unknown, label: string, allowEmpty = false): string {
  if (typeof value !== "string" || (!allowEmpty && value.length === 0)) {
    invalidScheduleResponse(`${label} must be ${allowEmpty ? "a string" : "a non-empty string"}`);
  }
  return value;
}

function scheduleTimestamp(value: unknown, label: string): string {
  const timestamp = scheduleString(value, label);
  if (!Number.isFinite(Date.parse(timestamp))) {
    invalidScheduleResponse(`${label} must be a date-time string`);
  }
  return timestamp;
}

function scheduleInteger(value: unknown, label: string, minimum: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
    invalidScheduleResponse(`${label} must be an integer >= ${minimum}`);
  }
  return value;
}

function assertScheduleKeys(value: Record<string, unknown>, label: string, allowed: readonly string[]): void {
  const allowedKeys = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!allowedKeys.has(key)) {
      invalidScheduleResponse(`${label}.${key} is not part of the schedule contract`);
    }
  }
}

/**
 * Validate only declared v1 envelopes. The generic `<T>` method escape hatch historically accepts custom,
 * unversioned response projections, so those remain caller-owned instead of being mistaken for v1.
 */
function scheduleEnvelope(
  value: unknown,
  label: string,
  fields: readonly string[]
): Record<string, unknown> | undefined {
  const response = scheduleObject(value, label);
  if (response.schemaVersion === undefined) {
    return undefined;
  }
  if (response.schemaVersion !== SCHEDULES_SCHEMA_VERSION) {
    invalidScheduleResponse(`${label}.schemaVersion is unsupported`);
  }
  assertScheduleKeys(response, label, ["schemaVersion", ...fields, "request_id", "receipt"]);
  if (response.request_id !== undefined) {
    const requestId = scheduleString(response.request_id, `${label}.request_id`);
    if (!/^req_[0-9a-f]{32}$/u.test(requestId)) {
      invalidScheduleResponse(`${label}.request_id is invalid`);
    }
  }
  if (response.receipt !== undefined) {
    validateTransportReceipt(response.receipt, `${label}.receipt`);
  }
  return response;
}

function validateTransportReceipt(value: unknown, label: string): void {
  const receipt = scheduleObject(value, label);
  assertScheduleKeys(receipt, label, ["auditEntryId", "hash", "previousHash", "recordedAt"]);
  scheduleString(receipt.auditEntryId, `${label}.auditEntryId`);
  scheduleTimestamp(receipt.recordedAt, `${label}.recordedAt`);
  if (receipt.hash !== undefined) scheduleString(receipt.hash, `${label}.hash`);
  if (receipt.previousHash !== undefined && receipt.previousHash !== null) {
    scheduleString(receipt.previousHash, `${label}.previousHash`);
  }
}

function validateCadence(value: unknown, label: string): void {
  const cadence = scheduleObject(value, label);
  const kind = scheduleString(cadence.kind, `${label}.kind`);
  if (kind === "interval") {
    assertScheduleKeys(cadence, label, ["kind", "ms"]);
    scheduleInteger(cadence.ms, `${label}.ms`, 1_000);
    return;
  }
  if (kind === "cron") {
    assertScheduleKeys(cadence, label, ["kind", "expr", "tz"]);
    const expression = scheduleString(cadence.expr, `${label}.expr`);
    if (expression.trim().split(/\s+/u).length !== 5) {
      invalidScheduleResponse(`${label}.expr must be a five-field cron expression`);
    }
    if (cadence.tz !== undefined) scheduleString(cadence.tz, `${label}.tz`);
    return;
  }
  invalidScheduleResponse(`${label}.kind is invalid`);
}

/**
 * Validate the daemon's additive workspace authority block. A torn or mistyped authority is REJECTED with
 * the whole schedule record rather than surfaced as a half-stamp, matching the daemon's own store guard
 * (`isStoredScheduleWorkspace`): five exact keys, all non-empty strings.
 */
function validateScheduleWorkspaceAuthority(value: unknown, label: string): void {
  const workspace = scheduleObject(value, label);
  assertScheduleKeys(workspace, label, ["orgId", "workspaceId", "role", "roleSource", "selection"]);
  scheduleString(workspace.orgId, `${label}.orgId`);
  scheduleString(workspace.workspaceId, `${label}.workspaceId`);
  scheduleString(workspace.role, `${label}.role`);
  scheduleString(workspace.roleSource, `${label}.roleSource`);
  scheduleString(workspace.selection, `${label}.selection`);
}

function validateSchedule(value: unknown, label: string, expectedId?: string): ValidatedSchedule {
  const schedule = scheduleObject(value, label);
  assertScheduleKeys(schedule, label, [
    "id",
    "ownerAccountId",
    "workspace",
    "prompt",
    "title",
    "kind",
    "cadence",
    "enabled",
    "createdAt",
    "updatedAt",
    "nextRunAt",
    "lastRunAt",
    "lastRunStatus",
    "runCount"
  ]);
  const id = scheduleString(schedule.id, `${label}.id`);
  if (expectedId !== undefined && id !== expectedId) {
    invalidScheduleResponse(`${label}.id must match the request path`);
  }
  scheduleString(schedule.ownerAccountId, `${label}.ownerAccountId`);
  if (schedule.workspace !== undefined) {
    validateScheduleWorkspaceAuthority(schedule.workspace, `${label}.workspace`);
  }
  const prompt = scheduleString(schedule.prompt, `${label}.prompt`);
  if (prompt.trim().length === 0 || prompt.length > 8_000) {
    invalidScheduleResponse(`${label}.prompt must contain 1 to 8000 characters`);
  }
  const title = scheduleString(schedule.title, `${label}.title`);
  if (title.length > 120) invalidScheduleResponse(`${label}.title must contain at most 120 characters`);
  if (schedule.kind !== undefined) {
    const kind = scheduleString(schedule.kind, `${label}.kind`);
    if (!SCHEDULE_KINDS.has(kind)) invalidScheduleResponse(`${label}.kind is invalid`);
  }
  validateCadence(schedule.cadence, `${label}.cadence`);
  if (typeof schedule.enabled !== "boolean") invalidScheduleResponse(`${label}.enabled must be a boolean`);
  const createdAt = scheduleTimestamp(schedule.createdAt, `${label}.createdAt`);
  const updatedAt = scheduleTimestamp(schedule.updatedAt, `${label}.updatedAt`);
  scheduleTimestamp(schedule.nextRunAt, `${label}.nextRunAt`);
  if (Date.parse(updatedAt) < Date.parse(createdAt)) {
    invalidScheduleResponse(`${label}.updatedAt must not precede createdAt`);
  }
  const runCount = scheduleInteger(schedule.runCount, `${label}.runCount`, 0);
  let lastRunAt: string | undefined;
  let lastRunStatus: OmegaScheduleRunStatus | undefined;
  if (schedule.lastRunAt !== undefined) {
    lastRunAt = scheduleTimestamp(schedule.lastRunAt, `${label}.lastRunAt`);
  }
  if (schedule.lastRunStatus !== undefined) {
    const status = scheduleString(schedule.lastRunStatus, `${label}.lastRunStatus`);
    if (!SCHEDULE_RUN_STATUSES.has(status)) invalidScheduleResponse(`${label}.lastRunStatus is invalid`);
    lastRunStatus = status as OmegaScheduleRunStatus;
  }
  if (runCount === 0 && (lastRunAt !== undefined || lastRunStatus !== undefined)) {
    invalidScheduleResponse(`${label} must not expose last-run fields when runCount is zero`);
  }
  if (runCount > 0 && (lastRunAt === undefined || lastRunStatus === undefined)) {
    invalidScheduleResponse(`${label} must expose both last-run fields when runCount is positive`);
  }
  return {
    id,
    runCount,
    ...(lastRunAt !== undefined ? { lastRunAt } : {}),
    ...(lastRunStatus !== undefined ? { lastRunStatus } : {})
  };
}

function validateScheduleReceipt(
  value: unknown,
  label: string,
  firedAt: string
): { readonly hash: string; readonly prevHash?: string; readonly seq: number } {
  const receipt = scheduleObject(value, label);
  assertScheduleKeys(receipt, label, ["hash", "prevHash", "seq", "recordedAt"]);
  const hash = scheduleString(receipt.hash, `${label}.hash`);
  if (!SCHEDULE_HASH_PATTERN.test(hash)) invalidScheduleResponse(`${label}.hash must be a SHA-256 content address`);
  const seq = scheduleInteger(receipt.seq, `${label}.seq`, 1);
  const recordedAt = scheduleTimestamp(receipt.recordedAt, `${label}.recordedAt`);
  if (recordedAt !== firedAt) invalidScheduleResponse(`${label}.recordedAt must match the run firedAt`);
  let prevHash: string | undefined;
  if (receipt.prevHash !== undefined) {
    prevHash = scheduleString(receipt.prevHash, `${label}.prevHash`);
    if (!SCHEDULE_HASH_PATTERN.test(prevHash)) {
      invalidScheduleResponse(`${label}.prevHash must be a SHA-256 content address`);
    }
  }
  if (seq === 1 && prevHash !== undefined) invalidScheduleResponse(`${label}.prevHash must be absent for sequence 1`);
  if (seq > 1 && prevHash === undefined) invalidScheduleResponse(`${label}.prevHash is required after sequence 1`);
  return { hash, seq, ...(prevHash !== undefined ? { prevHash } : {}) };
}

function validateScheduleRun(value: unknown, label: string, expectedScheduleId: string): ValidatedScheduleRun {
  const run = scheduleObject(value, label);
  assertScheduleKeys(run, label, [
    "id",
    "scheduleId",
    "firedAt",
    "status",
    "conversationId",
    "taskId",
    "note",
    "deliverables",
    "receipt"
  ]);
  const id = scheduleString(run.id, `${label}.id`);
  const scheduleIdValue = scheduleString(run.scheduleId, `${label}.scheduleId`);
  if (scheduleIdValue !== expectedScheduleId) {
    invalidScheduleResponse(`${label}.scheduleId must match the requested schedule`);
  }
  const firedAt = scheduleTimestamp(run.firedAt, `${label}.firedAt`);
  const statusValue = scheduleString(run.status, `${label}.status`);
  if (!SCHEDULE_RUN_STATUSES.has(statusValue)) invalidScheduleResponse(`${label}.status is invalid`);
  const status = statusValue as OmegaScheduleRunStatus;
  if (run.conversationId !== undefined) scheduleString(run.conversationId, `${label}.conversationId`);
  if (status === "fired" && run.conversationId === undefined) {
    invalidScheduleResponse(`${label}.conversationId is required for a fired run`);
  }
  if (run.taskId !== undefined) scheduleString(run.taskId, `${label}.taskId`);
  if (run.note !== undefined) scheduleString(run.note, `${label}.note`, true);
  if (!Array.isArray(run.deliverables)) invalidScheduleResponse(`${label}.deliverables must be an array`);
  const deliverableIds = new Set<string>();
  for (const [index, item] of run.deliverables.entries()) {
    const deliverableLabel = `${label}.deliverables[${index}]`;
    const deliverable = scheduleObject(item, deliverableLabel);
    assertScheduleKeys(deliverable, deliverableLabel, ["id", "kind", "title"]);
    const deliverableId = scheduleString(deliverable.id, `${deliverableLabel}.id`);
    if (!SCHEDULE_HASH_PATTERN.test(deliverableId)) {
      invalidScheduleResponse(`${deliverableLabel}.id must be a SHA-256 content address`);
    }
    if (deliverableIds.has(deliverableId)) invalidScheduleResponse(`${label}.deliverables must not contain duplicate ids`);
    deliverableIds.add(deliverableId);
    scheduleString(deliverable.kind, `${deliverableLabel}.kind`);
    scheduleString(deliverable.title, `${deliverableLabel}.title`, true);
  }
  const receipt = validateScheduleReceipt(run.receipt, `${label}.receipt`, firedAt);
  return {
    id,
    scheduleId: scheduleIdValue,
    firedAt,
    status,
    hash: receipt.hash,
    seq: receipt.seq,
    ...(receipt.prevHash !== undefined ? { prevHash: receipt.prevHash } : {})
  };
}

function validateScheduleResponse(value: unknown, expectedId?: string): void {
  const response = scheduleEnvelope(value, "schedule response", ["schedule"]);
  if (response === undefined) return;
  validateSchedule(response.schedule, "schedule response.schedule", expectedId);
}

function validateScheduleCreateResponse(value: unknown): void {
  const response = scheduleEnvelope(value, "schedule create response", ["schedule", "duplicate"]);
  if (response === undefined) return;
  validateSchedule(response.schedule, "schedule create response.schedule");
  if (typeof response.duplicate !== "boolean") {
    invalidScheduleResponse("schedule create response.duplicate must be a boolean");
  }
}

function validateSchedulesListResponse(value: unknown): void {
  const response = scheduleEnvelope(value, "schedules response", ["schedules"]);
  if (response === undefined) return;
  if (!Array.isArray(response.schedules)) invalidScheduleResponse("schedules response.schedules must be an array");
  const ids = new Set<string>();
  for (const [index, item] of response.schedules.entries()) {
    const schedule = validateSchedule(item, `schedules response.schedules[${index}]`);
    if (ids.has(schedule.id)) invalidScheduleResponse("schedules response.schedules must not contain duplicate ids");
    ids.add(schedule.id);
  }
}

function validateScheduleDetailResponse(value: unknown, expectedId: string): void {
  const response = scheduleEnvelope(value, "schedule detail response", ["schedule", "runs"]);
  if (response === undefined) return;
  const schedule = validateSchedule(response.schedule, "schedule detail response.schedule", expectedId);
  if (!Array.isArray(response.runs)) invalidScheduleResponse("schedule detail response.runs must be an array");
  if (response.runs.length > SCHEDULE_RUN_HISTORY_LIMIT) {
    invalidScheduleResponse(`schedule detail response.runs must contain at most ${SCHEDULE_RUN_HISTORY_LIMIT} items`);
  }
  if (schedule.runCount > 0 && response.runs.length === 0) {
    invalidScheduleResponse("schedule detail response.runs must include the latest recorded run");
  }
  const runs = response.runs.map((run, index) =>
    validateScheduleRun(run, `schedule detail response.runs[${index}]`, expectedId)
  );
  const runIds = new Set<string>();
  const hashes = new Set<string>();
  for (const [index, run] of runs.entries()) {
    if (runIds.has(run.id)) invalidScheduleResponse("schedule detail response.runs must not contain duplicate ids");
    if (hashes.has(run.hash)) invalidScheduleResponse("schedule detail response.runs must not contain duplicate receipt hashes");
    runIds.add(run.id);
    hashes.add(run.hash);
    if (index === 0 && run.seq !== schedule.runCount) {
      invalidScheduleResponse("schedule detail response latest receipt sequence must match schedule.runCount");
    }
    if (index === 0 && (run.firedAt !== schedule.lastRunAt || run.status !== schedule.lastRunStatus)) {
      invalidScheduleResponse("schedule detail response latest run must match the schedule last-run fields");
    }
    const older = runs[index + 1];
    if (older !== undefined) {
      if (run.seq !== older.seq + 1) invalidScheduleResponse("schedule detail response receipt sequences must be gap-free");
      if (run.prevHash !== older.hash) invalidScheduleResponse("schedule detail response receipt hash chain is broken");
      if (Date.parse(run.firedAt) < Date.parse(older.firedAt)) {
        invalidScheduleResponse("schedule detail response.runs must be newest first");
      }
    }
  }
}

function validateScheduleDeleteResponse(value: unknown, expectedId: string): void {
  const response = scheduleEnvelope(value, "schedule delete response", ["deleted", "id"]);
  if (response === undefined) return;
  if (response.deleted !== true) invalidScheduleResponse("schedule delete response.deleted must be true");
  if (scheduleString(response.id, "schedule delete response.id") !== expectedId) {
    invalidScheduleResponse("schedule delete response.id must match the request path");
  }
}

function validateScheduleRunResponse(value: unknown, expectedId: string): void {
  const response = scheduleEnvelope(value, "schedule run response", ["schedule", "run", "duplicate"]);
  if (response === undefined) return;
  const schedule = validateSchedule(response.schedule, "schedule run response.schedule", expectedId);
  const run = validateScheduleRun(response.run, "schedule run response.run", expectedId);
  if (typeof response.duplicate !== "boolean") {
    invalidScheduleResponse("schedule run response.duplicate must be a boolean");
  }
  if (run.seq > schedule.runCount) {
    invalidScheduleResponse("schedule run response receipt sequence must not exceed schedule.runCount");
  }
  if (!response.duplicate && run.seq !== schedule.runCount) {
    invalidScheduleResponse("fresh schedule run response receipt sequence must match schedule.runCount");
  }
  if (
    run.seq === schedule.runCount &&
    (run.firedAt !== schedule.lastRunAt || run.status !== schedule.lastRunStatus)
  ) {
    invalidScheduleResponse("schedule run response.run must match the schedule last-run fields");
  }
}

/** Fold `OmegaRequestOptions` into the per-request overrides an `OmegaRequestInit` accepts. */
function overrides(options?: OmegaRequestOptions): Record<string, unknown> {
  if (options === undefined) {
    return {};
  }
  return {
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.idempotencyKey !== undefined ? { idempotencyKey: options.idempotencyKey } : {}),
    ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
    ...(options.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}),
    ...(options.headers !== undefined ? { headers: options.headers } : {})
  };
}
