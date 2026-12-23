import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { execFile as execFileCallback } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";
import { ensurePrivateOmegaDir } from "./config.js";
import path from "node:path";
import type { Message } from "@omega/core";
import { connectHomeDir } from "../connect/store.js";
import type { ChatBackgroundTaskMergeReview } from "./background-merge-review.js";

/**
 * W3-12 — session handoff to the personal service (long-tasks, backend).
 *
 * The transfer unit is a DURABLE HANDOFF RECORD: `/offload` seals the current session into an
 * append-only queue at `<workspace>/.omega/handoff-runs.json`; the schedule daemon (W2-08) drains it
 * with NO terminal attached, turning each pending handoff into a real durable run; the gateway/notify
 * port is the return channel. Remote agents PRODUCE ARTIFACTS, never direct merges — every record
 * carries `artifactOnly: true`, and results come home reviewable through the existing
 * background-merge-review path (`sessionHandoffReturnReview`).
 *
 * Integrity (same threat model as W1-05 approval rules, because the daemon EXECUTES these prompts):
 * each record's immutable spec is HMAC-SHA256 chained from a genesis anchor, keyed by a machine-local
 * 0600 secret at `<omega home>/session-handoff.key` — never inside the workspace, so a queue shipped
 * in a cloned repo can never self-validate. The drain is FAIL-CLOSED: an unverifiable queue is
 * listable but NEVER executed, and is quarantined on the next append. Operational state
 * (status/runId/artifact/timestamps) lives OUTSIDE the hashed payload so a run's progress can be
 * rewritten without breaking tamper-evidence over the request identity.
 */

export const SESSION_HANDOFF_STORE_RELATIVE_PATH = ".omega/handoff-runs.json";
export const SESSION_HANDOFF_PROTOCOL = "omega-session-handoff/v1";
const GENESIS_HASH = "genesis";
const TRANSCRIPT_DIGEST_MAX_CHARS = 2000;
const KEY_HEX_PATTERN = /^[0-9a-f]{64}$/i;

/** Where a handoff runs: the local personal-service daemon, or a hosted runtime (same transfer unit). */
export type SessionHandoffTarget = "daemon" | "hosted";
export type SessionHandoffHostedProvider = "e2b" | "daytona";
/**
 * pending → dispatched (claimed by a drain) → completed | failed. Never re-run once terminal/claimed; a claimed
 * run known not to have started goes back to pending. No new status for that: an older Omega refuses the whole
 * queue when it meets a status it does not know.
 */
export type SessionHandoffStatus = "pending" | "dispatched" | "completed" | "failed";

/** What is known about an attempt to run a handoff. Only `not-started` is ever retried. */
export type SessionHandoffAttemptState = "not-started" | "started" | "unknown";

/** The latest attempt. Each claim replaces it whole, so nothing from an earlier attempt lingers. */
export interface SessionHandoffAttempt {
  readonly count: number;
  readonly state: SessionHandoffAttemptState;
  /** Set when the attempt never started and the handoff went back to `pending`: it waits until this time. */
  readonly retryAt?: string;
  /** Why the attempt that will be retried did not start. */
  readonly detail?: string;
}

/** The return-channel artifact a completed handoff brings home (never a direct merge). */
export interface SessionHandoffArtifactRef {
  readonly runId: string;
  readonly summary?: string;
  /** Workspace-relative path to the patch pulled back from the hosted run. */
  readonly patchPath?: string;
  readonly baseSha?: string;
  readonly headSha?: string;
  readonly changedFiles?: number;
  readonly worktree?: string;
  readonly mergeReceiptId?: string;
  /** Aligns with the background-merge-review contract so the same review UI applies. */
  readonly mergeReceiptStatus?: ChatBackgroundTaskMergeReview["mergeReceiptStatus"];
}

/**
 * The IMMUTABLE, hash-chained request identity — sealed at `/offload` time. `instruction` is the task
 * the remote runs; `artifactOnly` (always true) enforces artifacts-never-merges; `transcriptDigest`
 * is a bounded excerpt for provenance (never the whole transcript).
 */
export interface SessionHandoffSpec {
  readonly id: string;
  readonly sessionId: string;
  readonly projectId: string;
  readonly instruction: string;
  readonly target: SessionHandoffTarget;
  readonly artifactOnly: true;
  readonly createdAt: string;
  readonly turns: number;
  readonly transcriptDigest: string;
  /** Repository metadata captured when the handoff is sealed, so a hosted runner never guesses a checkout. */
  readonly repositoryUrl?: string;
  readonly commitSha?: string;
  readonly hostedProvider?: SessionHandoffHostedProvider;
  readonly title?: string;
}

/** A full queue record: the sealed spec + chain links + mutable operational state. */
export interface SessionHandoffRecord extends SessionHandoffSpec {
  readonly prevHash: string;
  readonly hash: string;
  readonly status: SessionHandoffStatus;
  readonly attempt?: SessionHandoffAttempt;
  readonly dispatchedAt?: string;
  readonly settledAt?: string;
  readonly runId?: string;
  readonly artifact?: SessionHandoffArtifactRef;
  readonly detail?: string;
}

/** Mutable state a drain writes back (never touches the hashed spec fields). */
export interface SessionHandoffStatePatch {
  readonly status?: SessionHandoffStatus;
  readonly attempt?: SessionHandoffAttempt;
  readonly dispatchedAt?: string;
  readonly settledAt?: string;
  readonly runId?: string;
  readonly artifact?: SessionHandoffArtifactRef;
  readonly detail?: string;
}

export interface SessionHandoffQuarantine { readonly file: string; readonly at: string; }

export interface SessionHandoffSnapshot {
  readonly records: readonly SessionHandoffRecord[];
  /** True when every record's keyed HMAC links to its predecessor under THIS machine's key. */
  readonly chainOk: boolean;
  readonly quarantined?: readonly SessionHandoffQuarantine[];
}

export interface AppendSessionHandoffInput {
  readonly sessionId: string;
  readonly projectId: string;
  readonly instruction: string;
  readonly target: SessionHandoffTarget;
  readonly turns: number;
  readonly transcriptDigest: string;
  readonly repositoryUrl?: string;
  readonly commitSha?: string;
  readonly hostedProvider?: SessionHandoffHostedProvider;
  readonly title?: string;
}

export interface AppendSessionHandoffResult {
  readonly record: SessionHandoffRecord;
  /** Workspace-relative path a tampered prior store was moved to (never silently discarded). */
  readonly quarantinedTo?: string;
}

/** The durable queue seam `/offload` writes and the daemon drains. */
export interface SessionHandoffStore {
  /** True when writes outlive this process (the file store). Receipts key "(saved)" on this. */
  readonly persistent: boolean;
  load(): SessionHandoffSnapshot;
  append(input: AppendSessionHandoffInput): AppendSessionHandoffResult;
  /** Rewrite ONLY operational state for `id`. Returns false when the id is unknown. */
  patch(id: string, patch: SessionHandoffStatePatch): boolean;
}

export function resolveSessionHandoffStorePath(workspaceRoot: string): string {
  return path.join(workspaceRoot, ".omega", "handoff-runs.json");
}

/**
 * Machine-local HMAC key (0600, under the Omega home — honors `OMEGA_HOME`). Deliberately OUTSIDE
 * the workspace: a cloned repo can ship a handoff queue but never the key that makes one verify.
 */
export function sessionHandoffKeyPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(connectHomeDir(env), "session-handoff.key");
}

function readHandoffKey(env: NodeJS.ProcessEnv): Buffer | undefined {
  let raw: string;
  try {
    raw = readFileSync(sessionHandoffKeyPath(env), "utf8").trim();
  } catch {
    return undefined;
  }
  return regExpTest(KEY_HEX_PATTERN, raw) ? Buffer.from(raw, "hex") : undefined;
}

function loadOrCreateHandoffKey(env: NodeJS.ProcessEnv): Buffer {
  const existing = readHandoffKey(env);
  if (existing !== undefined) {
    return existing;
  }
  const key = randomBytes(32);
  const file = sessionHandoffKeyPath(env);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileAtomic(file, `${key.toString("hex")}\n`);
  return key;
}

/** HMAC over the sealed spec + prevHash — the mutable state fields are intentionally excluded. */
function handoffHash(key: Buffer, spec: SessionHandoffSpec, prevHash: string): string {
  const legacyFields = [
    SESSION_HANDOFF_PROTOCOL, spec.id, spec.sessionId, spec.projectId, spec.instruction, spec.target,
    String(spec.artifactOnly), spec.createdAt, String(spec.turns), spec.transcriptDigest
  ];
  const sealedFields = spec.repositoryUrl !== undefined || spec.commitSha !== undefined || spec.hostedProvider !== undefined
    ? [spec.repositoryUrl ?? "", spec.commitSha ?? "", spec.hostedProvider ?? ""]
    : [];
  return createHmac("sha256", key)
    .update([...legacyFields, ...sealedFields, spec.title ?? "", prevHash].join("\n"))
    .digest("hex");
}

/** True when `records` form an intact keyed-HMAC chain from genesis under this machine's key. */
export function verifySessionHandoffChain(
  records: readonly SessionHandoffRecord[],
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (records.length === 0) {
    return true;
  }
  const key = readHandoffKey(env);
  if (key === undefined) {
    return false;
  }
  let prev = GENESIS_HASH;
  for (const record of records) {
    if (record.prevHash !== prev || handoffHash(key, record, record.prevHash) !== record.hash) {
      return false;
    }
    prev = record.hash;
  }
  return true;
}

/** Compose a bounded transcript excerpt (tail-biased) for provenance on the sealed record. */
export function buildSessionHandoffTranscriptDigest(
  history: readonly Message[],
  maxChars = TRANSCRIPT_DIGEST_MAX_CHARS
): string {
  const joined = history.map((m) => `${m.role}: ${messageText(m.content)}`).join("\n").trim();
  return joined.length <= maxChars ? joined : `…${joined.slice(joined.length - maxChars)}`;
}

function messageText(content: Message["content"] | undefined): string {
  if (content === undefined) {
    return "";
  }
  return typeof content === "string" ? content : JSON.stringify(content);
}

export interface SessionHandoffRepository {
  readonly repositoryUrl: string;
  readonly commitSha: string;
}

const execFile = promisify(execFileCallback);
const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/i;

/** Capture only public checkout metadata; credentials embedded in a remote URL are never sealed. */
export async function resolveSessionHandoffRepository(workspaceRoot: string): Promise<SessionHandoffRepository | undefined> {
  try {
    const [shaResult, remoteResult] = await Promise.all([
      execFile("git", ["rev-parse", "HEAD"], { cwd: workspaceRoot, maxBuffer: 4096 }),
      execFile("git", ["remote", "get-url", "origin"], { cwd: workspaceRoot, maxBuffer: 4096 })
    ]);
    const commitSha = shaResult.stdout.trim();
    const remote = remoteResult.stdout.trim();
    if (!COMMIT_SHA_PATTERN.test(commitSha)) return undefined;
    const url = new URL(remote);
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
    url.username = "";
    url.password = "";
    // A token can also sit in the query (`?private_token=...`) or the fragment; a clone needs neither.
    url.search = "";
    url.hash = "";
    return { repositoryUrl: url.toString(), commitSha };
  } catch {
    // A non-git workspace can still use the local daemon target; hosted execution fails closed later.
    return undefined;
  }
}

function sealHandoffRecord(input: AppendSessionHandoffInput, prevHash: string, key: Buffer, at: Date): SessionHandoffRecord {
  const spec: SessionHandoffSpec = {
    id: randomUUID(),
    sessionId: input.sessionId,
    projectId: input.projectId,
    instruction: input.instruction,
    target: input.target,
    artifactOnly: true,
    createdAt: at.toISOString(),
    turns: input.turns,
    transcriptDigest: input.transcriptDigest,
    ...(input.repositoryUrl !== undefined ? { repositoryUrl: input.repositoryUrl } : {}),
    ...(input.commitSha !== undefined ? { commitSha: input.commitSha } : {}),
    ...(input.hostedProvider !== undefined ? { hostedProvider: input.hostedProvider } : {}),
    ...(input.title !== undefined ? { title: input.title } : {})
  };
  return { ...spec, prevHash, hash: handoffHash(key, spec, prevHash), status: "pending" };
}

function applyStatePatch(record: SessionHandoffRecord, patch: SessionHandoffStatePatch): SessionHandoffRecord {
  return {
    ...record,
    ...(patch.status !== undefined ? { status: patch.status } : {}),
    ...(patch.attempt !== undefined ? { attempt: patch.attempt } : {}),
    ...(patch.dispatchedAt !== undefined ? { dispatchedAt: patch.dispatchedAt } : {}),
    ...(patch.settledAt !== undefined ? { settledAt: patch.settledAt } : {}),
    ...(patch.runId !== undefined ? { runId: patch.runId } : {}),
    ...(patch.artifact !== undefined ? { artifact: patch.artifact } : {}),
    ...(patch.detail !== undefined ? { detail: patch.detail } : {})
  };
}

function isAttemptState(value: unknown): value is SessionHandoffAttemptState {
  return value === "not-started" || value === "started" || value === "unknown";
}

/** Absent on records from before attempts were counted. The count bounds the retries, so it must be a real count. */
function isAttemptShape(value: unknown): boolean {
  if (value === undefined) {
    return true;
  }
  if (value === null || typeof value !== "object") {
    return false;
  }
  const count = ownField(value, "count");
  const retryAt = ownField(value, "retryAt");
  const detail = ownField(value, "detail");
  return (
    Number.isSafeInteger(count) && (count as number) >= 1 && isAttemptState(ownField(value, "state")) &&
    (retryAt === undefined || (typeof retryAt === "string" && Number.isFinite(Date.parse(retryAt)))) &&
    (detail === undefined || typeof detail === "string")
  );
}

function isRecordShape(value: unknown): value is SessionHandoffRecord {
  const r = value as Partial<SessionHandoffRecord> | null;
  return (
    r !== null && typeof r === "object" &&
    typeof r.id === "string" && typeof r.sessionId === "string" && typeof r.projectId === "string" &&
    typeof r.instruction === "string" && (r.target === "daemon" || r.target === "hosted") && r.artifactOnly === true &&
    typeof r.createdAt === "string" && typeof r.turns === "number" && typeof r.transcriptDigest === "string" &&
    typeof r.prevHash === "string" && typeof r.hash === "string" &&
    (r.status === "pending" || r.status === "dispatched" || r.status === "completed" || r.status === "failed") &&
    isAttemptShape(ownField(r, "attempt"))
  );
}

function readQuarantineNotices(value: unknown, workspaceRoot: string): SessionHandoffQuarantine[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .filter((entry): entry is SessionHandoffQuarantine => {
      const n = entry as Partial<SessionHandoffQuarantine> | null;
      return n !== null && typeof n === "object" && typeof n.file === "string" && typeof n.at === "string";
    })
    .filter((notice) => existsSync(path.join(workspaceRoot, notice.file)));
}

function writeStore(file: string, records: readonly SessionHandoffRecord[], quarantined: readonly SessionHandoffQuarantine[]): void {
  // Records are built with conditional spreads (no undefined-valued keys), so JSON.stringify already
  // omits absent optional fields — no hand-written serializer needed.
  ensurePrivateOmegaDir(path.dirname(file));
  writeFileAtomic(file, `${JSON.stringify({
    protocol: SESSION_HANDOFF_PROTOCOL,
    ...(quarantined.length > 0 ? { quarantined } : {}),
    records
  }, null, 2)}\n`);
}

/** 0600 tmp-file + rename so a crash mid-write can never leave a truncated queue/key behind. */
function writeFileAtomic(file: string, content: string): void {
  const tmp = `${file}.tmp-${process.pid.toString(36)}`;
  writeFileSync(tmp, content, { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // best-effort: the write itself succeeded
  }
  renameSync(tmp, file);
}

function quarantineStore(file: string, workspaceRoot: string, at: Date): string {
  const stamp = at.toISOString().replace(/[:.]/g, "-");
  let target = `${file}.corrupt-${stamp}`;
  let attempt = 1;
  while (existsSync(target)) {
    target = `${file}.corrupt-${stamp}-${attempt}`;
    attempt += 1;
  }
  renameSync(file, target);
  return path.relative(workspaceRoot, target);
}

export interface SessionHandoffStoreOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => Date;
}

/** Persistence seam both store twins share: read the snapshot, write records, move a corrupt file aside. */
interface HandoffStoreIo {
  readonly persistent: boolean;
  readonly env: NodeJS.ProcessEnv;
  readonly now: () => Date;
  read(): SessionHandoffSnapshot;
  write(records: readonly SessionHandoffRecord[], quarantined: readonly SessionHandoffQuarantine[]): void;
  /** Move an unverifiable store aside (file store only); undefined ⇒ nothing to quarantine. */
  quarantine(): string | undefined;
}

/** append/patch are identical across twins; only the io differs (disk vs. in-memory array). */
function createHandoffStore(io: HandoffStoreIo): SessionHandoffStore {
  return {
    persistent: io.persistent,
    load: io.read,
    append: (input) => {
      const snapshot = io.read();
      const base = snapshot.chainOk ? [...snapshot.records] : [];
      const notices = [...(snapshot.quarantined ?? [])];
      let quarantinedTo: string | undefined;
      if (!snapshot.chainOk) {
        quarantinedTo = io.quarantine();
        if (quarantinedTo !== undefined) {
          notices.push({ file: quarantinedTo, at: io.now().toISOString() });
        }
      }
      const record = sealHandoffRecord(input, base.at(-1)?.hash ?? GENESIS_HASH, loadOrCreateHandoffKey(io.env), io.now());
      io.write([...base, record], notices);
      return { record, ...(quarantinedTo !== undefined ? { quarantinedTo } : {}) };
    },
    patch: (id, patch) => {
      const snapshot = io.read();
      if (!snapshot.records.some((record) => record.id === id)) {
        return false;
      }
      io.write(snapshot.records.map((record) => (record.id === id ? applyStatePatch(record, patch) : record)), snapshot.quarantined ?? []);
      return true;
    }
  };
}

/** The real durable queue: an owner-only JSON file with atomic writes + a keyed chain. */
export function fileSessionHandoffStore(workspaceRoot: string, options: SessionHandoffStoreOptions = {}): SessionHandoffStore {
  const env = options.env ?? process.env;
  const now = options.now ?? (() => new Date());
  const file = resolveSessionHandoffStorePath(workspaceRoot);
  return createHandoffStore({
    persistent: true,
    env,
    now,
    read: () => readHandoffFile(file, workspaceRoot, env),
    write: (records, quarantined) => writeStore(file, records, quarantined),
    quarantine: () => (existsSync(file) ? quarantineStore(file, workspaceRoot, now()) : undefined)
  });
}

function readHandoffFile(file: string, workspaceRoot: string, env: NodeJS.ProcessEnv): SessionHandoffSnapshot {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return { records: [], chainOk: true };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { records: [], chainOk: false };
  }
  const container = parsed as { readonly records?: unknown; readonly quarantined?: unknown };
  const quarantined = readQuarantineNotices(container?.quarantined, workspaceRoot);
  const list = Array.isArray(container?.records) ? container.records : undefined;
  if (list === undefined) {
    return { records: [], chainOk: false, ...(quarantined.length > 0 ? { quarantined } : {}) };
  }
  const records = list.filter(isRecordShape);
  return {
    records,
    chainOk: records.length === list.length && verifySessionHandoffChain(records, env),
    ...(quarantined.length > 0 ? { quarantined } : {})
  };
}

/** Session-only store (tests / bare contexts). `persistent: false` keeps receipts honest. */
export function memorySessionHandoffStore(options: SessionHandoffStoreOptions = {}): SessionHandoffStore {
  const env = options.env ?? process.env;
  let records: readonly SessionHandoffRecord[] = [];
  return createHandoffStore({
    persistent: false,
    env,
    now: options.now ?? (() => new Date()),
    read: () => ({ records: [...records], chainOk: verifySessionHandoffChain(records, env) }),
    write: (next) => { records = next; },
    quarantine: () => undefined
  });
}

/** The terminal outcome the daemon's runtime reports for one handoff. */
export interface SessionHandoffFireOutcome {
  readonly status: "completed" | "failed";
  /** On a failure: `not-started` ONLY when the runner knows nothing ran — the handoff is then fired again. */
  readonly attemptState?: SessionHandoffAttemptState;
  readonly runId?: string;
  readonly artifact?: SessionHandoffArtifactRef;
  readonly detail?: string;
}

/** The wait before each retry of an attempt that never started; when the list runs out the handoff fails. */
export const SESSION_HANDOFF_RETRY_DELAYS_MS: readonly number[] = [1_000, 5_000];

export interface DrainSessionHandoffsOptions {
  readonly store: SessionHandoffStore;
  /** Injected wall clock (epoch ms) — no `Date.now()` in the drain path. */
  readonly now: number;
  readonly fire: (record: SessionHandoffRecord) => Promise<SessionHandoffFireOutcome>;
  readonly limit?: number;
  /** Claim only records for this target; the others stay pending for a runner that executes them. */
  readonly target?: SessionHandoffTarget;
}

export interface SessionHandoffDrainRecord {
  readonly id: string;
  readonly sessionId: string;
  readonly status: SessionHandoffStatus;
  readonly runId?: string;
  readonly artifactRunId?: string;
  readonly detail?: string;
}

export interface SessionHandoffDrainSummary {
  /** False → the queue failed verification and NOTHING was executed (fail-closed). */
  readonly chainOk: boolean;
  readonly pending: number;
  readonly drained: number;
  readonly completed: number;
  readonly failed: number;
  /** Attempts that never started and went back to `pending` for a later drain. */
  readonly retrying: number;
  readonly records: readonly SessionHandoffDrainRecord[];
}

function isDue(record: SessionHandoffRecord, now: number): boolean {
  const retryAt = ownField(record, "attempt")?.retryAt;
  return retryAt === undefined || Date.parse(retryAt) <= now;
}

/** A run that left a run id or an artifact did start, whatever else it reports; a throw says nothing, so it is unknown. */
function attemptStateOf(outcome: SessionHandoffFireOutcome): SessionHandoffAttemptState {
  if (outcome.status === "completed" || outcome.runId !== undefined || outcome.artifact !== undefined) {
    return "started";
  }
  const state = ownField(outcome, "attemptState");
  return isAttemptState(state) ? state : "unknown";
}

/**
 * Drain pending handoffs into durable runs. FAIL-CLOSED: a queue whose chain does not verify runs
 * nothing. Each pending record is CLAIMED (`dispatched`) before firing so a re-entrant drain never
 * double-executes it, then settled to `completed`/`failed`. A `fire` THROW settles the record
 * `failed` (never silently retried) — a side-effecting run must not be blindly re-executed. Only a
 * failure the runner reports as `not-started` goes back to `pending`, for a bounded number of retries.
 */
export async function drainPendingSessionHandoffs(options: DrainSessionHandoffsOptions): Promise<SessionHandoffDrainSummary> {
  const snapshot = options.store.load();
  const at = new Date(options.now).toISOString();
  const pendingRecords = snapshot.records.filter(
    (record) => record.status === "pending" && (options.target === undefined || record.target === options.target)
  );
  if (!snapshot.chainOk) {
    return { chainOk: false, pending: pendingRecords.length, drained: 0, completed: 0, failed: 0, retrying: 0, records: [] };
  }
  const dueRecords = pendingRecords.filter((record) => isDue(record, options.now));
  const batch = options.limit !== undefined ? dueRecords.slice(0, Math.max(0, options.limit)) : dueRecords;
  const results: SessionHandoffDrainRecord[] = [];
  let completed = 0;
  let failed = 0;
  let retrying = 0;
  for (const record of batch) {
    const count = (ownField(record, "attempt")?.count ?? 0) + 1;
    // Claimed as `unknown`: if this process dies mid-run, nobody can say whether the run started.
    options.store.patch(record.id, { status: "dispatched", dispatchedAt: at, attempt: { count, state: "unknown" } });
    let outcome: SessionHandoffFireOutcome;
    try {
      outcome = await options.fire(record);
    } catch (err) {
      outcome = { status: "failed", detail: err instanceof Error ? err.message : String(err) };
    }
    const state = attemptStateOf(outcome);
    // Runners are plugged in, so check: a saved attempt whose detail is not a string makes the whole queue refuse to load.
    const detail = typeof outcome.detail === "string" ? { detail: outcome.detail } : {};
    const retryDelay = state === "not-started" ? SESSION_HANDOFF_RETRY_DELAYS_MS[count - 1] : undefined;
    if (retryDelay !== undefined) {
      const retryAt = new Date(options.now + retryDelay).toISOString();
      options.store.patch(record.id, { status: "pending", attempt: { count, state, retryAt, ...detail } });
      retrying += 1;
      results.push({ id: record.id, sessionId: record.sessionId, status: "pending", ...detail });
      continue;
    }
    options.store.patch(record.id, {
      status: outcome.status,
      settledAt: at,
      attempt: { count, state },
      ...(outcome.runId !== undefined ? { runId: outcome.runId } : {}),
      ...(outcome.artifact !== undefined ? { artifact: outcome.artifact } : {}),
      ...detail
    });
    if (outcome.status === "completed") {
      completed += 1;
    } else {
      failed += 1;
    }
    results.push({
      id: record.id,
      sessionId: record.sessionId,
      status: outcome.status,
      ...(outcome.runId !== undefined ? { runId: outcome.runId } : {}),
      ...(outcome.artifact?.runId !== undefined ? { artifactRunId: outcome.artifact.runId } : {}),
      ...detail
    });
  }
  return { chainOk: true, pending: pendingRecords.length, drained: batch.length, completed, failed, retrying, records: results };
}

/**
 * The return channel: a completed handoff's artifact is reviewed through the SAME merge-review path
 * as a background lane. Review is ALWAYS required (`mergeRequired: true`) — a remote agent's output
 * is never auto-merged. `undefined` until a run has settled with an artifact.
 */
export function sessionHandoffReturnReview(record: SessionHandoffRecord): ChatBackgroundTaskMergeReview | undefined {
  if (record.status !== "completed" || record.artifact === undefined) {
    return undefined;
  }
  return {
    mergeRequired: true,
    mergeReviewed: record.artifact.mergeReceiptId !== undefined,
    ...(record.artifact.mergeReceiptId !== undefined ? { mergeReceiptId: record.artifact.mergeReceiptId } : {}),
    ...(record.artifact.mergeReceiptStatus !== undefined ? { mergeReceiptStatus: record.artifact.mergeReceiptStatus } : {})
  };
}
// P-POLL B2 close-out (R57-1): the key check above calls the RegExp method own-fields.ts captured at load.
import { ownField, regExpTest } from "../own-fields.js";
