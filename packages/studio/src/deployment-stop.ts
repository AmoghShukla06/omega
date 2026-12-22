import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { JsonObject } from "@omega/core";
import { StudioProtocolError, runControlReasonProblem, runControlRecord, runControlRefusal, studioRunControlActor, type RunControlAction, type RunControlAffected, type RunControlRecord, type WithRunControl } from "@omega/studio-protocol";
import type { StudioReceiptLog } from "./receipts/receipt-log.js";
import { cancelStoppedStudioRuns, closeStudioStopReconciler, type StudioStopCancellations } from "./deployment-stop-effects.js";
import type { DeploymentControl, DeploymentControlMode } from "./store/revision-control.js";
import type { RevisionLedger } from "./store/revision-ledger.js";
import type { RuntimeIdentity } from "./store/revision-ownership.js";

export interface StudioStopInput { readonly by: string; readonly reason?: string; readonly cancelInFlight?: boolean }
export interface StudioStopped { readonly at: string; readonly by: string; readonly reason?: string; readonly cancelInFlight: boolean }
export interface StudioStopState {
  readonly stopped: StudioStopped | null;
  /**
   * The shared row version a bound resume names for its compare-and-set, set by readState (the stop GET) when bound.
   * The stop reported beside it can be this server's stronger local emergency.
   */
  readonly version?: number;
}
/** The deployment.stop receipt of the current stop, persisted until it is written: its reserved id and detail. */
interface StudioPendingStopReceipt { readonly id: string; readonly by: string; readonly detail: JsonObject }
/**
 * A receipt owed outside the current stop: a lifted (or escalated) stop's deployment.stop, or a committed resume's
 * deployment.resume. Saved with its reserved id and written in list order, once each.
 */
interface StudioOwedReceipt extends StudioPendingStopReceipt {
  readonly action: "deployment.stop" | "deployment.resume";
}
/** A resume receipt reserved before the row write at `seen`: owed if that write landed, dropped if it missed. */
interface StudioReservedResume extends StudioOwedReceipt { readonly seen: number; readonly legacy?: true; readonly lifts?: string; readonly liftsInstance?: string }
interface StopIdentity { readonly instance: string; readonly writeId: string }
interface UnrepresentedStop { readonly stopped: StudioStopped; readonly pending: StudioPendingStopReceipt | null; readonly identity?: StopIdentity }
// Older versions could reuse a plain stop's receipt for an unpublished emergency. Its receipt does not prove publication.
const stopWriteId = (identity: StopIdentity | undefined, pending: StudioPendingStopReceipt | null, stopped: StudioStopped | null) =>
  identity?.writeId ?? (stopped?.cancelInFlight === false ? pending?.id : undefined);
interface AdoptedRuntimeRecord {
  readonly file: string;
  readonly snapshot: Record<string, unknown>;
  readonly runtime: RuntimeIdentity;
  readonly unrepresented: UnrepresentedStop | undefined;
}
/** The control high-water saved with the runtime record; the row actor is kept in memory only, for legacy reservations. */
interface ControlHighWater { readonly version: number; readonly mode: DeploymentControlMode; readonly regressedVersion?: number; readonly actor?: string }
const OWED_ACTIONS: ReadonlySet<string> = new Set(["deployment.stop", "deployment.resume"]);
const RUNTIME_FIELDS = ["stopReceipt", "owedReceipts", "resumeReceipt", "adoptedResumes", "ownVersion", "abandonedStopIds", "abandonedStopInstances", "controlHighWater"] as const;
export interface StudioStopCancellation {
  readonly runId: string; readonly receiptId: string; readonly by: string; readonly settled: boolean;
  readonly receipt?: { readonly threadId: string | null; readonly status: string };
}
export const STUDIO_WORK_OPERATIONS: ReadonlySet<string> = new Set([
  "createRun", "createRunBatch", "createThreadRun", "createRunStream", "createThreadRunStream", "sendChatMessage", "editChatMessage", "retryChatReply", "rerunRun", "continueRun", "resumeRun",
  "forkRun", "resolveInterrupt", "resolveInterrupts", "decideApproval", "startExperiment", "updateThreadState", "seedThread", "tryRunCall"
]);
const own = (value: object, key: string): unknown => Object.hasOwn(value, key) ? Reflect.get(value, key) : undefined;
function fields(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new StudioProtocolError("invalid_request", "Invalid deployment stop state");
  return value as Record<string, unknown>;
}
function text(value: unknown, max: number, empty = false): string {
  if (typeof value !== "string" || (!empty && !value.trim()) || value.length > max || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)) {
    throw new StudioProtocolError("invalid_request", "Deployment actor and reason must be bounded printable text");
  }
  return value;
}
function input(value: unknown): Omit<StudioStopped, "at"> {
  const data = fields(value), by = text(own(data, "by"), 205), reason = own(data, "reason"), cancel = own(data, "cancelInFlight");
  if (cancel !== undefined && typeof cancel !== "boolean") throw new StudioProtocolError("invalid_request", "cancelInFlight must be boolean");
  return { by, ...(reason === undefined ? {} : { reason: text(reason, 280, true) }), cancelInFlight: cancel ?? false };
}

function readSnapshot(file: string): Record<string, unknown> | undefined {
  try { return fields(JSON.parse(readFileSync(file, "utf8"))); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}
function writeSnapshot(file: string, value: object): void {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try { writeFileSync(temporary, JSON.stringify(value), { flag: "wx", mode: 0o600 }); renameSync(temporary, file); }
  finally { rmSync(temporary, { force: true }); }
}

function recordFile(file: string, runtime: Pick<RuntimeIdentity, "deploymentId" | "runtimeId">): string {
  const key = createHash("sha256").update(JSON.stringify([runtime.deploymentId, runtime.runtimeId])).digest("hex").slice(0, 32);
  return join(dirname(file), `${basename(file, ".json")}.runtime-${key}.json`);
}
function recordIdentity(saved: Record<string, unknown>, deploymentId: string): RuntimeIdentity {
  const runtimeId = own(saved, "runtimeId"), incarnation = own(saved, "incarnation"), revision = own(saved, "revision");
  if (typeof runtimeId !== "string" || runtimeId.length === 0 || runtimeId.length > 256 || typeof incarnation !== "string" || incarnation.length === 0 || incarnation.length > 256 ||
      typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1) throw new StudioProtocolError("invalid_request", "Invalid deployment stop runtime record");
  return { deploymentId, runtimeId, incarnation, revision };
}
function isIsoTime(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}
function stopUuid(value: unknown): string {
  if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)) {
    throw new StudioProtocolError("invalid_request", "Invalid persisted deployment stop identity");
  }
  return value;
}
function localStop(saved: Record<string, unknown>): { readonly stopped: StudioStopped | null; readonly version?: number; readonly identity?: StopIdentity } {
  const stopped = own(saved, "stopped"), identity = own(saved, "stopIdentity");
  if (stopped === null && identity === undefined) return { stopped: null };
  const data = fields(stopped), at = own(data, "at"), version = own(saved, "version");
  if (!isIsoTime(at) || typeof own(data, "cancelInFlight") !== "boolean" ||
      (version !== undefined && (typeof version !== "number" || !Number.isSafeInteger(version) || version < 0))) {
    throw new StudioProtocolError("invalid_request", "Invalid persisted deployment stop state");
  }
  const snapshot = { stopped: { at, ...input(data) }, ...(version === undefined ? {} : { version }) };
  if (identity === undefined) return snapshot;
  const ids = fields(identity), instance = stopUuid(own(ids, "instance")), writeId = text(own(ids, "writeId"), 242);
  const suffix = `:${instance}`;
  const writeReceiptId = writeId.endsWith(suffix) ? text(writeId.slice(0, -suffix.length), 205) : stopUuid(writeId);
  // Receipt settlement removes the receipt, not the identity used to find the row write.
  const receipt = own(saved, "stopReceipt");
  if (receipt !== undefined && writeReceiptId !== own(fields(receipt), "id")) {
    throw new StudioProtocolError("invalid_request", "Invalid persisted deployment stop state");
  }
  return { ...snapshot, identity: { instance, writeId } };
}
function receiptFields(row: Record<string, unknown>): StudioPendingStopReceipt {
  return { id: text(own(row, "id"), 205), by: text(own(row, "by"), 205), detail: fields(own(row, "detail")) as JsonObject };
}
function reservation(value: unknown): StudioReservedResume {
  const row = fields(value), seen = own(row, "seen"), legacy = own(row, "legacy"), lifts = own(row, "lifts"), liftsInstance = own(row, "liftsInstance");
  if (own(row, "action") !== "deployment.resume" || typeof seen !== "number" || !Number.isSafeInteger(seen) || seen < 0 ||
      (legacy !== undefined && legacy !== true) || (lifts !== undefined && liftsInstance !== undefined)) throw new StudioProtocolError("invalid_request", "Invalid reserved resume receipt");
  return { ...receiptFields(row), action: "deployment.resume", seen, ...(legacy === true ? { legacy } : {}),
    ...(lifts === undefined ? {} : { lifts: text(lifts, 205) }), ...(liftsInstance === undefined ? {} : { liftsInstance: stopUuid(liftsInstance) }) };
}
function parseControlHighWater(value: unknown): ControlHighWater | undefined {
  if (value === undefined) return undefined;
  const row = fields(value), version = own(row, "version"), mode = own(row, "mode"), regressedVersion = own(row, "regressedVersion");
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 0 || (mode !== "running" && mode !== "stopped" && mode !== "emergency") ||
      (regressedVersion !== undefined && (typeof regressedVersion !== "number" || !Number.isSafeInteger(regressedVersion) || regressedVersion < 0 || regressedVersion >= version))) {
    throw new StudioProtocolError("invalid_request", "Invalid persisted deployment control high-water");
  }
  return { version, mode, ...(regressedVersion === undefined ? {} : { regressedVersion }) };
}
function highWaterRecord({ version, mode, regressedVersion }: ControlHighWater): ControlHighWater {
  return { version, mode, ...(regressedVersion === undefined ? {} : { regressedVersion }) };
}
function localReceipts(saved: Record<string, unknown>) {
  const ownVersion = own(saved, "ownVersion"), pending = own(saved, "stopReceipt"), owed = own(saved, "owedReceipts");
  const reserved = own(saved, "resumeReceipt"), adopted = own(saved, "adoptedResumes"), abandoned = own(saved, "abandonedStopIds");
  const abandonedInstances = own(saved, "abandonedStopInstances");
  if (ownVersion !== undefined && (typeof ownVersion !== "number" || !Number.isSafeInteger(ownVersion) || ownVersion < 0)) throw new StudioProtocolError("invalid_request", "Invalid persisted deployment stop state");
  if (pending !== undefined && own(saved, "stopped") === null) throw new StudioProtocolError("invalid_request", "Invalid pending stop receipt");
  if (owed !== undefined && !Array.isArray(owed)) throw new StudioProtocolError("invalid_request", "Invalid owed receipts");
  if (adopted !== undefined && !Array.isArray(adopted)) throw new StudioProtocolError("invalid_request", "Invalid adopted resume receipts");
  if (abandoned !== undefined && !Array.isArray(abandoned)) throw new StudioProtocolError("invalid_request", "Invalid abandoned stop reservations");
  if (abandonedInstances !== undefined && !Array.isArray(abandonedInstances)) throw new StudioProtocolError("invalid_request", "Invalid abandoned stop instances");
  const ids = new Set<string>();
  return { ownVersion, pending: pending === undefined ? null : receiptFields(fields(pending)),
    owed: (owed ?? []).map((value): StudioOwedReceipt => {
      const row = fields(value), receipt = receiptFields(row), action = own(row, "action");
      if (typeof action !== "string" || !OWED_ACTIONS.has(action) || ids.has(receipt.id)) throw new StudioProtocolError("invalid_request", "Invalid owed receipt");
      ids.add(receipt.id);
      return { ...receipt, action: action as StudioOwedReceipt["action"] };
    }), reserved: reserved === undefined ? undefined : reservation(reserved), adopted: (adopted ?? []).map(reservation),
    abandoned: new Set((abandoned ?? []).map(id => text(id, 205))), abandonedInstances: new Set((abandonedInstances ?? []).map(stopUuid)),
    controlHighWater: parseControlHighWater(own(saved, "controlHighWater")) };
}

/** One server-owned writer. Invalid durable state refuses startup; memory stores are process-local. */
export class StudioDeploymentStop {
  private stopped: StudioStopped | null = null;
  private stopIdentity: StopIdentity | undefined;
  private ledger = new Map<string, StudioStopCancellation>();
  private pendingStopReceipt: StudioPendingStopReceipt | null = null;
  /** Receipts owed outside the current stop; cleared one by one, each only after its append succeeds and the file is saved. */
  private owedReceipts: readonly StudioOwedReceipt[] = [];
  /** One settle at a time, to keep the owed list in order. */
  private settling: Promise<void> | undefined;
  /** The current stop's append and acknowledgement save; the owed loop waits if the receipt moved there during the append. */
  private stopReceiptWrite: Promise<void> | undefined;
  /** A bound resume's receipt, reserved and saved before its compare-and-set; settled (owed or dropped) by its outcome. */
  private reservedResume: StudioReservedResume | undefined;
  /** Copied reservations are checked independently of this process's lift and cannot be used for a new CAS. */
  private adoptedResumes: readonly StudioReservedResume[] = [];
  /** Replaced or lifted unpublished stops are recorded so a later adopter skips stale copies. */
  private abandonedStopInstances = new Set<string>();
  /** Older snapshots used a receipt id for the same purpose. */
  private abandonedStopIds = new Set<string>();
  /** The serial lift owns its reservation through the CAS and the first outcome check. */
  private lifting = false;
  /** Coalesces checks of the same reservation at the same row version; a newer sample can check again. */
  private readonly checkingResume = new Map<StudioReservedResume, { readonly version: number; readonly done: Promise<void> }>();
  /** Backwards row versions (a restored database) already logged: each is logged once and refused. */
  private readonly backwards = new Set<number>();
  private stopping = false;
  private readonly leases = new Map<() => void, { readonly pending: Promise<void>; revoked: boolean }>();
  private readonly admission = new AsyncLocalStorage<() => void>();
  private writing: Promise<unknown> = Promise.resolve();
  private acceptingWrites = true;
  private readonly observationWork = new Set<Promise<void>>();
  private closed = false;
  /** With overlap on, the stop is also the deployment's shared control row. */
  private shared: { readonly ledger: RevisionLedger; readonly runtime: RuntimeIdentity } | undefined;
  /** The bound runtime's stop context and receipts, independent of the shared stop snapshot and boot incarnation. */
  private runtimeFile: string | undefined;
  /** Distinct stop snapshots we could not adopt while the local slot was occupied. Their source files stay on disk. */
  private deferredStops: readonly AdoptedRuntimeRecord[] = [];
  private checkingAdoptedStops: Promise<void> | undefined;
  /**
   * The row version this process last wrote itself with the mode it asked for (a stop that kept a stronger peer's mode, or a
   * replay the row already held, does not count). A resume that names no version lifts only a stop row at this version; no
   * read moves it (a GET is deployment:read, so a reader cannot arm a resume). Saved with the runtime that wrote it.
   */
  private ownVersion: number | undefined;
  /** The high-water version and mode, with the rejected version latched pending a read at the high-water or above. */
  private observed: ControlHighWater | undefined;
  private persistedObservation: ControlHighWater | undefined;
  private get regressedVersion(): number | undefined { return this.observed?.regressedVersion; }
  /** The row version at which this process's local stop was published or seen; a running row past it is a peer's resume. */
  private localVersion = 0;
  /**
   * The row version the local stop was published at, saved in the stop file beside it: a restart that finds the row running
   * past it knows a peer lifted that stop while this process was down. Undefined until published (or in an older file).
   */
  private publishedVersion: number | undefined;
  private checkingStopPublication: { readonly writeId: string; readonly version: number; readonly done: Promise<void> } | undefined;
  private stopsInProgress = 0;
  /** Without overlap: the control version, raised by every applied stop, emergency stop and resume (process-local). */
  private controlVersion = 0;
  private last: RunControlRecord | undefined;
  private readonly listeners = new Set<(record: RunControlRecord) => void>();
  /** Who is stopping or stopped the deployment, as the 503 names them: the receipt actor and the caller's display name. */
  private stopper: { readonly by: string; readonly name?: string } | undefined;
  /** The deployment id a control record names when no shared binding gives one (the route's serve identity). */
  private target: string | undefined;
  private constructor(private readonly file: string | undefined, private readonly receipts: StudioReceiptLog, private readonly clock: () => Date) {}
  static open(location: string, receipts: StudioReceiptLog, clock: () => Date = () => new Date()): StudioDeploymentStop {
    const controller = new StudioDeploymentStop(location === ":memory:" ? undefined : `${location}.deployment-stop.json`, receipts, clock);
    if (controller.file === undefined) return controller;
    const saved = readSnapshot(controller.file);
    if (saved === undefined) return controller;
    controller.loadStop(saved);
    if (own(saved, "runtimeReceipts") !== true) controller.loadReceipts(saved);
    const cancellations = own(saved, "cancellations");
    if (cancellations !== undefined) {
      if (!Array.isArray(cancellations)) throw new StudioProtocolError("invalid_request", "Invalid cancellation ledger");
      for (const value of cancellations) {
        const row = fields(value), runId = text(own(row, "runId"), 205), settled = own(row, "settled"), payload = own(row, "receipt");
        if (typeof settled !== "boolean" || controller.ledger.has(runId)) throw new StudioProtocolError("invalid_request", "Invalid cancellation ledger row");
        const receipt = payload === undefined ? undefined : fields(payload), threadId = receipt === undefined ? null : own(receipt, "threadId");
        controller.ledger.set(runId, { runId, receiptId: text(own(row, "receiptId"), 205), by: text(own(row, "by"), 205), settled,
          ...(receipt === undefined ? {} : { receipt: { threadId: threadId === null ? null : text(threadId, 205), status: text(own(receipt, "status"), 40) } }) });
      }
    }
    return controller;
  }
  private loadStop(saved: Record<string, unknown>): void {
    const { stopped, version, identity } = localStop(saved);
    this.stopped = stopped;
    this.stopIdentity = identity;
    this.publishedVersion = version;
  }
  private loadReceipts(saved: Record<string, unknown>): void {
    const loaded = localReceipts(saved);
    this.ownVersion = loaded.ownVersion;
    this.observed = loaded.controlHighWater;
    this.pendingStopReceipt = loaded.pending;
    this.owedReceipts = loaded.owed;
    this.reservedResume = loaded.reserved;
    this.adoptedResumes = loaded.adopted;
    this.abandonedStopIds = loaded.abandoned;
    this.abandonedStopInstances = loaded.abandonedInstances;
  }
  /** The audit writer lock also serializes sidecar discovery, migration and bound state changes. */
  private withSnapshotWriter<T>(write: () => T): T {
    return this.receipts.durable ? this.receipts.withAuditWriter(write) : write();
  }
  private bindRuntimeRecord(file: string, runtime: RuntimeIdentity): readonly AdoptedRuntimeRecord[] {
    const runtimeFile = recordFile(file, runtime);
    return this.withSnapshotWriter(() => {
      const shared = readSnapshot(file), saved = readSnapshot(runtimeFile);
      const legacy = shared !== undefined && own(shared, "runtimeReceipts") !== true ? shared : undefined;
      this.loadStop(saved ?? legacy ?? { stopped: null });
      this.loadReceipts(saved ?? {});
      if (legacy !== undefined) {
        if (saved === undefined) this.pendingStopReceipt = localReceipts(legacy).pending;
        this.adoptReceipts(legacy, true, saved === undefined);
      }

      const prefix = `${basename(file, ".json")}.runtime-`, dir = dirname(file), adopted: AdoptedRuntimeRecord[] = [];
      for (const name of readdirSync(dir).sort()) {
        if (!name.startsWith(prefix) || !/^[0-9a-f]{32}\.json$/.test(name.slice(prefix.length))) continue;
        const otherFile = join(dir, name);
        if (otherFile === runtimeFile) continue;
        const snapshot = readSnapshot(otherFile);
        if (snapshot === undefined || own(snapshot, "deploymentId") !== runtime.deploymentId) continue;
        const other = recordIdentity(snapshot, runtime.deploymentId);
        if (recordFile(file, other) !== otherFile) throw new StudioProtocolError("invalid_request", "Invalid deployment stop runtime record");
        adopted.push({ file: otherFile, snapshot, runtime: other, unrepresented: this.adoptReceipts(snapshot) });
      }
      // Write the adopter first. If the marker rename fails, a later bind can safely adopt the same receipt ids.
      this.writeRuntimeRecord(runtimeFile, runtime, this.stopped, this.pendingStopReceipt, this.owedReceipts, this.reservedResume);
      if (legacy !== undefined) {
        for (const field of [...RUNTIME_FIELDS, "receiptRuntime"]) delete legacy[field];
        writeSnapshot(file, { ...legacy, runtimeReceipts: true });
      }
      this.runtimeFile = runtimeFile;
      return adopted;
    });
  }
  /** Copies audit obligations without granting resume authority. A distinct unpublished stop needs separate recovery. */
  private adoptReceipts(snapshot: Record<string, unknown>, legacy = false, loadedLegacy = false): UnrepresentedStop | undefined {
    const { stopped, version, identity } = localStop(snapshot), { pending, owed, reserved, adopted, abandoned, abandonedInstances, controlHighWater } = localReceipts(snapshot);
    if (controlHighWater !== undefined && (this.observed === undefined || controlHighWater.version > this.observed.version ||
        (controlHighWater.version === this.observed.version && this.regressedVersion === undefined && controlHighWater.regressedVersion !== undefined))) {
      this.observed = controlHighWater;
    }
    for (const id of abandoned) this.abandonedStopIds.add(id);
    for (const instance of abandonedInstances) this.abandonedStopInstances.add(instance);
    const takeLegacyStop = legacy && (this.stopped === null || loadedLegacy) && stopped !== null && version === undefined;
    if (takeLegacyStop) {
      this.stopped = stopped;
      this.stopIdentity = identity;
      this.publishedVersion = undefined;
      this.ownVersion = undefined;
      this.pendingStopReceipt = pending;
    }
    const localPending = pending !== null && pending.id === this.pendingStopReceipt?.id;
    const creditPending = pending !== null && (version !== undefined || legacy) && !(legacy && localPending);
    const items = creditPending ? [...owed, { ...pending, action: "deployment.stop" as const }] : owed;
    const owedById = new Map(this.owedReceipts.map(item => [item.id, item]));
    for (const item of items) if (!owedById.has(item.id)) owedById.set(item.id, item);
    this.owedReceipts = [...owedById.values()];
    const reservedById = new Map(this.adoptedResumes.map(item => [item.id, item]));
    for (const item of reserved === undefined ? adopted : [...adopted, reserved]) {
      if (item.id !== this.reservedResume?.id && !owedById.has(item.id) && !reservedById.has(item.id)) {
        reservedById.set(item.id, legacy ? { ...item, legacy: true } : item);
      }
    }
    this.adoptedResumes = [...reservedById.values()];
    return !legacy && stopped !== null && version === undefined ? { stopped, pending, ...(identity === undefined ? {} : { identity }) } : undefined;
  }
  /** A running row past a stop's publication covers that stop, but does not cover a distinct unpublished reservation. */
  private wasLifted(control: ControlHighWater | undefined, published: number | undefined): boolean {
    return published !== undefined && control?.mode === "running" && control.version > published;
  }
  /** Copy stops one at a time. A distinct stop neither copied nor covered keeps its source and holds admission. */
  private async recoverAdoptedStops(records: readonly AdoptedRuntimeRecord[], control?: DeploymentControl, passive = false) {
    const copied: AdoptedRuntimeRecord[] = [], deferred: AdoptedRuntimeRecord[] = [];
    for (const record of records) {
      if (record.unrepresented !== undefined) {
        const { stopped, pending, identity } = record.unrepresented;
        const writeId = stopWriteId(identity, pending, stopped);
        const published = writeId === undefined ? undefined : await this.readStopPublication(writeId).catch(() => undefined);
        if (passive && (!this.acceptingWrites || this.regressedVersion !== undefined || this.stopsInProgress > 0)) {
          deferred.push(record);
          continue;
        }
        const represented = identity !== undefined ? identity.instance === this.stopIdentity?.instance
          : this.stopIdentity === undefined && pending !== null && pending.id === this.pendingStopReceipt?.id;
        if (!represented) {
          const current = passive ? this.observed : control;
          const unresolved = !this.wasAbandoned(identity, pending) && !this.wasLifted(current, published);
          if (unresolved && this.stopped === null) {
            this.installAdoptedStop(record.unrepresented, published, current?.version ?? 0);
          } else if (pending !== null && published !== undefined) {
            const owed = this.withOwed(pending, "deployment.stop");
            if (!this.persistReceiptState(this.pendingStopReceipt, owed)) continue;
            this.owedReceipts = owed;
          } else {
            if (unresolved) deferred.push(record);
            // Without publication evidence, even an abandoned source could still owe an audit receipt.
            continue;
          }
        }
      }
      copied.push(record);
    }
    return { copied, deferred };
  }
  private installAdoptedStop({ stopped, pending, identity }: UnrepresentedStop, published: number | undefined, version: number): void {
    const previousOwnVersion = this.ownVersion;
    this.stopIdentity = identity;
    this.publishedVersion = published;
    this.ownVersion = undefined;
    try {
      const file = this.runtimeFile!;
      if (!this.withSnapshotWriter(() => this.saveRuntimeRecord(file, stopped, pending, this.owedReceipts, this.reservedResume))) {
        throw new StudioProtocolError("invalid_request", "The Studio runtime was replaced during stop recovery", 409);
      }
    } catch (error) {
      this.stopIdentity = undefined;
      this.publishedVersion = undefined;
      this.ownVersion = previousOwnVersion;
      throw error;
    }
    this.stopped = stopped;
    this.pendingStopReceipt = pending;
    this.localVersion = Math.max(version, published ?? 0);
  }
  private checkAdoptedStops(): Promise<void> | undefined {
    if (this.checkingAdoptedStops !== undefined) return this.checkingAdoptedStops;
    if (this.stopped !== null || this.deferredStops.length === 0 || !this.acceptingWrites || this.regressedVersion !== undefined || this.stopsInProgress > 0) return;
    const done = this.recoverAdoptedStops(this.deferredStops, undefined, true).then(async ({ copied, deferred }) => {
      this.deferredStops = deferred;
      this.retryOwed();
      await this.pruneRuntimeRecords(this.shared!.ledger, copied);
    }).finally(() => { this.checkingAdoptedStops = undefined; });
    return this.checkingAdoptedStops = this.trackObservation(done);
  }
  /** Reclaim a retired source only after copying it and checking that its snapshot did not change during the lease read. */
  private async pruneRuntimeRecords(ledger: RevisionLedger, adopted: readonly AdoptedRuntimeRecord[]): Promise<void> {
    for (const record of adopted) {
      if (!await ledger.ownership?.hasRetiredLease?.(record.runtime).catch(() => false)) continue;
      this.withSnapshotWriter(() => {
        if (JSON.stringify(readSnapshot(record.file)) === JSON.stringify(record.snapshot)) rmSync(record.file, { force: true });
      });
    }
  }
  /**
   * Publishes this process's stops to, and reads peers' stops from, the shared control row. At bind, a peer lift clears
   * the covered local stop before a distinct unpublished reservation can be adopted. Called only with overlap on and a runtime.
   */
  async bindShared(ledger: RevisionLedger, runtime: RuntimeIdentity): Promise<void> {
    const control = await ledger.readDeploymentControl(runtime.deploymentId), version = control?.version ?? 0;
    const adopted = this.file === undefined ? [] : this.bindRuntimeRecord(this.file, runtime);
    this.shared = { ledger, runtime };
    const trustedControl = version < (this.observed?.version ?? 0) ? undefined : control;
    const abandoned = this.publishedVersion === undefined && this.wasAbandoned(this.stopIdentity, this.pendingStopReceipt);
    if (!abandoned) await this.recoverStopPublication().catch(() => undefined);
    if (this.stopped !== null && (abandoned || this.wasLifted(trustedControl, this.publishedVersion))) {
      // The peer's lift supplies its own audit; this runtime only owes its earlier stop receipt.
      const owedReceipts = this.withOwed(this.pendingStopReceipt, "deployment.stop");
      if (!this.persist(null, this.ledger, null, owedReceipts)) throw new StudioProtocolError("invalid_request", "The Studio runtime was replaced during stop recovery", 409);
      this.clearLocalStop(); this.owedReceipts = owedReceipts;
    }
    const { copied, deferred } = await this.recoverAdoptedStops(adopted, trustedControl);
    this.deferredStops = deferred;
    this.localVersion = Math.max(trustedControl?.version ?? 0, this.publishedVersion ?? 0);
    if (this.observe(control)) {
      await this.checkResumeReservation(version);
      await this.checkAdoptedStops();
    }
    this.retryOwed();
    await this.pruneRuntimeRecords(ledger, copied);
  }
  private wasAbandoned(identity: StopIdentity | undefined, pending: StudioPendingStopReceipt | null): boolean {
    return identity !== undefined ? this.abandonedStopInstances.has(identity.instance) : pending !== null && this.abandonedStopIds.has(pending.id);
  }
  private clearLocalStop(): void {
    this.stopped = null; this.stopIdentity = undefined; this.pendingStopReceipt = null; this.publishedVersion = undefined; this.stopping = false;
  }
  /** The owed list with `receipt` (if any) appended, as `action`. */
  private withOwed(receipt: StudioPendingStopReceipt | null, action: StudioOwedReceipt["action"]): readonly StudioOwedReceipt[] {
    return receipt === null || this.owedReceipts.some((row) => row.id === receipt.id) ? this.owedReceipts : [...this.owedReceipts, { ...receipt, action }];
  }
  /**
   * Writes every owed receipt, in order, each once under its reserved id (a landed append whose acknowledgement was lost is
   * recognized from the durable trail). An entry leaves the list only after its append succeeds and the list without it is saved; a failure
   * rejects and leaves it (and those after it) owed for the next settle. Single flight per process. After a close only a
   * `force` settle (the resume a close waits for) writes; it saves nothing, so a reopened controller's state is not overwritten.
   */
  private async settleOwed(force = false): Promise<void> {
    const version = this.observed?.version;
    if (version !== undefined && this.regressedVersion === undefined && (this.reservedResume !== undefined || this.adoptedResumes.length > 0)) await this.checkResumeReservation(version, true);
    // A settle under way may have passed its last entry, or stopped at a close: settle again while any receipt is owed.
    while (this.owedReceipts.length > 0 && (force || !this.closed)) {
      await (this.settling ??= this.settleLoop(force).finally(() => { this.settling = undefined; }));
    }
  }
  private async settleLoop(force: boolean): Promise<void> {
    for (let next = this.owedReceipts[0]; next !== undefined && (force || !this.closed); next = this.owedReceipts[0]) {
      const head = next;
      // The current stop's receipt may be mid-append after moving here on a peer's lift.
      if (this.stopReceiptWrite !== undefined) await this.stopReceiptWrite.catch(() => undefined);
      await this.writeReceipt(head);
      const rest = this.owedReceipts.filter((row) => row.id !== head.id);
      if (!this.closed) this.persistReceiptState(this.pendingStopReceipt, rest); // Late effects must not overwrite a reopened controller's state.
      this.owedReceipts = rest;
    }
  }
  /** Retries owed receipts and the current published stop's receipt without blocking a state read. */
  private retryOwed(): void {
    if (!this.acceptingWrites) return;
    if (this.canRetryStopReceipt() && this.stopReceiptWrite === undefined) this.trackObservation(this.settleStopReceipt(true));
    else if (this.owedReceipts.length > 0 && this.settling === undefined) this.trackObservation(this.settleOwed());
  }
  private trackObservation(work: Promise<void>): Promise<void> {
    this.observationWork.add(work);
    const settled = () => { this.observationWork.delete(work); };
    void work.then(settled, settled);
    return work;
  }
  private canRetryStopReceipt(): boolean {
    return !this.closed && this.stopsInProgress === 0 && this.pendingStopReceipt !== null && (this.shared === undefined || this.publishedVersion !== undefined);
  }
  /** The shared binding (overlap on, a runtime), for the cross-process cancellation ledger; undefined otherwise. */
  sharedBinding(): { readonly ledger: RevisionLedger; readonly runtime: RuntimeIdentity } | undefined { return this.shared; }
  /**
   * Writes mode to the shared row. With `expected` it is one compare-and-set at that version (a resume of what was seen);
   * otherwise a version miss retries with a fresh read, up to five attempts. A new stop writes a new version so a resume
   * naming the older row misses. A plain stop preserves a peer's emergency mode and actor so its cancellations can finish.
   */
  private async publish(mode: DeploymentControlMode, by: string, reason: string | undefined, expected: number | undefined, operationId: string): Promise<{ readonly written: boolean }> {
    const shared = this.shared;
    if (shared === undefined) return { written: true };
    for (let attempt = 1; ; attempt++) {
      const current = expected === undefined ? await this.read() : undefined;
      this.assertControlTrusted();
      // A newer observation can arrive while the read is handed back to this caller. Retry that stop read; an explicit version misses.
      if ((expected ?? current?.version ?? 0) < (this.observed?.version ?? 0)) {
        if (expected !== undefined || attempt >= 5) return { written: false };
        continue;
      }
      const held = current !== undefined && mode !== "running" && (current.mode === mode || current.mode === "emergency");
      const kept = held && current.mode !== mode, write = kept ? { mode: current.mode, actor: current.actor, reason: current.reason ?? undefined } : { mode, actor: by, reason };
      const result = await shared.ledger.writeDeploymentControl({ deploymentId: shared.runtime.deploymentId, runtime: shared.runtime, expectedVersion: expected ?? current?.version ?? 0,
        mode: write.mode, actor: write.actor, ...(write.reason === undefined ? {} : { reason: write.reason }), operationId });
      if (result.written) {
        if (!kept) this.ownVersion = result.version; // A kept row is the peer's stronger stop: a resume must name its version.
        if (mode !== "running") this.publishedVersion = this.localVersion = result.version;
        const regressedVersion = this.regressedVersion;
        if (result.version >= (this.observed?.version ?? 0)) this.setObservation({ version: result.version, mode: write.mode, actor: write.actor,
          ...(regressedVersion === undefined ? {} : { regressedVersion }) }, false);
        return { written: true };
      }
      if (expected !== undefined || attempt >= 5) return { written: false };
    }
  }
  /** Reads and observes the shared row; a regression rejects the read rather than returning that row to the caller. */
  private async read(refreshing = false): Promise<DeploymentControl | undefined> {
    if (this.shared === undefined) return undefined;
    const control = await this.shared.ledger.readDeploymentControl(this.shared.runtime.deploymentId);
    if (this.observe(control, refreshing) && !refreshing) {
      const checking = this.checkObservedStop();
      if (checking !== undefined) await checking;
    }
    this.assertControlTrusted();
    return control;
  }
  /** The rejected shared row version and the process's high-water, or undefined if the last observation is trusted. */
  controlRegression(): { readonly version: number; readonly highWater: number } | undefined {
    if (this.regressedVersion !== undefined) return { version: this.regressedVersion, highWater: this.observed?.version ?? 0 };
    return undefined;
  }
  private assertControlTrusted(): void {
    const regression = this.controlRegression();
    if (regression !== undefined) {
      throw new StudioProtocolError("deployment_stopped", `Deployment control row version regressed to ${regression.version} (highest observed version ${regression.highWater}); work is refused pending a current read`, 503);
    }
  }
  /**
   * Records a read of the shared row. A running row newer than the local stop's version is a peer's resume: the local stop
   * clears in memory and on disk, and its pending receipt moves to the owed list in that same write. A queued stop defers
   * this clear except on the initial refresh inside a serialized stop or resume; the queue itself still blocks admission.
   * A reservation without publication evidence stays in force. A backwards version latches admission closed without applying
   * that row or changing the high-water; a read at the high-water or above clears the regression.
   */
  private observe(control: DeploymentControl | undefined, refreshing = false): boolean {
    if (this.shared === undefined) return false;
    const version = control?.version ?? 0, mode = control?.mode ?? "running", previous = this.observed;
    if (version < (previous?.version ?? 0)) {
      this.setObservation({ ...(previous ?? { version: 0, mode: "running" }), regressedVersion: version });
      if (!this.backwards.has(version)) {
        this.backwards.add(version);
        console.warn("studio_deployment_stop_backwards_version", { deploymentId: this.shared.runtime.deploymentId, version, observed: previous?.version ?? 0 });
      }
      return false;
    }
    this.setObservation({ version, mode, ...(control === undefined ? {} : { actor: control.actor }) });
    if (this.reservedResume !== undefined || this.adoptedResumes.length > 0) void this.checkResumeReservation(version)?.catch(() => undefined);
    this.retryOwed();
    this.clearLiftedStop(refreshing);
    void this.checkAdoptedStops()?.catch(() => undefined);
    return true;
  }
  private setObservation(next: ControlHighWater, save = true): void {
    const saved = this.persistedObservation;
    this.observed = next;
    if (!save || !this.acceptingWrites || this.runtimeFile === undefined || (saved?.version === next.version && saved.regressedVersion === next.regressedVersion)) return;
    try { this.persistReceiptState(); } catch { /* A later sample retries the save. */ }
  }
  private clearLiftedStop(refreshing = false): void {
    const observed = this.observed;
    if (this.closed || this.regressedVersion !== undefined || observed?.mode !== "running" || observed.version <= this.localVersion ||
        (this.stopsInProgress > 0 && !refreshing) || (this.stopped === null ? !this.stopping : this.publishedVersion === undefined)) return;
    const owedReceipts = this.withOwed(this.pendingStopReceipt, "deployment.stop");
    try { if (!this.persist(null, this.ledger, null, owedReceipts)) return; } catch { return; } // An unpersisted clear is retried.
    this.clearLocalStop(); this.localVersion = observed.version;
    this.owedReceipts = owedReceipts;
    this.retryOwed();
  }
  /** Observes a sweep sample and starts a publication check for a reserved stop; true only if the sample was accepted. */
  observeShared(control: DeploymentControl | undefined): boolean {
    if (!this.observe(control)) return false;
    void this.checkObservedStop();
    return true;
  }
  /** Checks a previously accepted sample against the high-water without applying it again. */
  isCurrentSharedObservation(control: DeploymentControl | undefined): boolean {
    return this.regressedVersion === undefined && this.observed?.version === (control?.version ?? 0) && this.observed.mode === (control?.mode ?? "running");
  }
  /** Reads shared control for asynchronous ledgers or a local reservation whose publication needs confirmation. */
  async refresh(): Promise<void> {
    if (this.shared !== undefined && (this.shared.ledger.sync === undefined || this.needsPublicationEvidence) &&
        this.observe(await this.shared.ledger.readDeploymentControl(this.shared.runtime.deploymentId))) {
      await this.checkObservedStop();
      await this.checkAdoptedStops()?.catch(() => undefined);
    }
  }
  state(): StudioStopState { return { stopped: this.stopped === null ? null : { ...this.stopped } }; }
  /**
   * The stop GET reports the shared row's version when bound. If the row reads running, it reports the local stop, if any.
   * A local stop also takes precedence if this process wrote the current stop version, or if the local stop is an
   * emergency and the row holds a plain stop. Otherwise the GET reports the row's stop. The read grants no
   * resume authority: a resume carries the row version from this reply. Exact publication evidence lets a newer peer lift
   * clear a reserved local stop. On regression only a local stop can be reported, without a shared version; without a
   * local stop the request is refused.
   */
  async readState(): Promise<StudioStopState> {
    if (this.shared === undefined) { this.retryOwed(); return this.state(); }
    const control = await this.shared.ledger.readDeploymentControl(this.shared.runtime.deploymentId), version = control?.version ?? 0;
    if (this.observe(control)) {
      const checking = this.checkObservedStop();
      if (checking !== undefined) await checking;
      await this.checkAdoptedStops()?.catch(() => undefined);
    }
    if (this.regressedVersion !== undefined) {
      if (this.stopped !== null) return this.state();
      this.assertControlTrusted();
    }
    if (control === undefined || control.mode === "running" || (this.stopped !== null && (control.version === this.ownVersion ||
        (control.mode === "stopped" && this.stopped.cancelInFlight)))) return { ...this.state(), version };
    return { stopped: this.rowStop(control), version };
  }
  private rowStop(control: DeploymentControl): StudioStopped {
    return { at: new Date(control.changedAt).toISOString(), by: control.actor, ...(control.reason === null ? {} : { reason: control.reason }), cancelInFlight: control.mode === "emergency" };
  }
  pendingCancellations(): readonly StudioStopCancellation[] { return [...this.ledger.values()].filter((row) => !row.settled); }
  enrollCancellation(runId: string, by: string, fresh = false): StudioStopCancellation {
    const previous = this.ledger.get(runId);
    if (previous !== undefined && !fresh) return previous;
    const row = { runId, receiptId: previous?.receiptId ?? randomUUID(), by: previous?.by ?? by, settled: false };
    this.saveLedger(new Map(this.ledger).set(runId, row)); return row;
  }
  recordCancellation(row: StudioStopCancellation, receipt = row.receipt, settled = false): StudioStopCancellation {
    if (this.ledger.get(row.runId) !== row) return row; // An older attempt cannot settle a newer enrollment.
    const next = { ...row, ...(receipt === undefined ? {} : { receipt }), settled };
    this.saveLedger(new Map(this.ledger).set(row.runId, next)); return next;
  }
  private saveLedger(ledger: Map<string, StudioStopCancellation>): void {
    if (this.closed) return; // Late effects must not overwrite a reopened controller's state.
    const file = this.file, runtimeFile = this.runtimeFile;
    if (file !== undefined && runtimeFile !== undefined) {
      if (!this.withSnapshotWriter(() => {
        if (!this.ownsRuntimeRecord(runtimeFile)) return false;
        const shared = readSnapshot(file) ?? { stopped: null, runtimeReceipts: true };
        writeSnapshot(file, { ...shared, cancellations: this.mergeCancellations(shared, ledger) });
        return true;
      })) return;
    } else this.persist(this.stopped, ledger);
    this.ledger = ledger;
  }
  /** Projects local changes onto the locked shared ledger, preserving peers' rows and pruning only locally removed settlements. */
  private mergeCancellations(shared: Record<string, unknown>, ledger: Map<string, StudioStopCancellation>): readonly object[] {
    const saved = own(shared, "cancellations");
    if (saved !== undefined && !Array.isArray(saved)) throw new StudioProtocolError("invalid_request", "Invalid cancellation ledger");
    const merged = new Map<string, object>();
    for (const value of saved ?? []) {
      const row = fields(value), runId = text(own(row, "runId"), 205), previous = this.ledger.get(runId);
      if (previous?.settled && !ledger.has(runId) && own(row, "settled") === true && own(row, "receiptId") === previous.receiptId) continue;
      merged.set(runId, row);
    }
    for (const [runId, row] of ledger) merged.set(runId, row);
    return [...merged.values()];
  }
  /**
   * Writes the current stop's receipt after earlier obligations. Stop calls and read retries share one flight for the append
   * and its acknowledgement save. A retry that loses eligibility while waiting leaves the receipt for a later attempt.
   */
  private async settleStopReceipt(retrying = false): Promise<void> {
    for (;;) {
      await this.settleOwed();
      if (retrying && !this.canRetryStopReceipt()) return;
      const pending = this.pendingStopReceipt;
      if (pending === null) return;
      if (this.stopReceiptWrite !== undefined) { await this.stopReceiptWrite; continue; }
      const write = this.writeReceipt({ ...pending, action: "deployment.stop" }).then(() => {
        if (this.pendingStopReceipt?.id !== pending.id || (retrying && this.closed)) return;
        if (this.persistReceiptState(null)) this.pendingStopReceipt = null;
      }).finally(() => { this.stopReceiptWrite = undefined; });
      this.stopReceiptWrite = write;
      await write;
      // A peer lift may have moved the stop receipt to the owed list. Resume credit deferred during the stop can follow it.
      await this.settleOwed();
      return;
    }
  }
  private async writeReceipt(pending: StudioOwedReceipt): Promise<void> {
    const stop = pending.action === "deployment.stop";
    await this.receipts.append({ id: pending.id, action: pending.action, actor: pending.by, operationId: stop ? "stopDeployment" : "resumeDeployment",
      summary: stop ? "Stopped deployment" : "Resumed deployment", detail: pending.detail }, "id", stop ? "evolving-stop" : undefined);
  }
  /** Replays outstanding cancellations and retries unbound audit obligations without failing recovery on an audit outage. */
  recover(): Promise<StudioStopState> {
    return this.serially(async () => {
      const pending = this.pendingCancellations(), stopped = this.stopped;
      if (stopped?.cancelInFlight || pending.length > 0) await cancelStoppedStudioRuns(this, stopped?.by ?? pending[0]!.by, true);
      if (this.shared === undefined) await this.settleOwed().catch(() => undefined);
      return this.state();
    });
  }
  assertRunning(admitted = true): void {
    const lease = this.admission.getStore(), leased = admitted && lease !== undefined && this.leases.get(lease)?.revoked === false;
    // A peer's stop, read on every check. A ledger without a synchronous read (Postgres) refuses on the mode last observed:
    // read in withAdmission before the lease is taken, at bind, on each sweep tick, by the stop GET and by refresh.
    if (this.shared !== undefined) {
      if (this.shared.ledger.sync !== undefined) this.observe(this.shared.ledger.sync.readDeploymentControl(this.shared.runtime.deploymentId));
      this.assertControlTrusted();
      const mode = this.observed?.mode ?? "running";
      // A shared stop holds new starts in either mode, even if the request or queued run has a live lease.
      const observedActor = this.observed !== undefined && Object.hasOwn(this.observed, "actor") ? this.observed.actor : undefined;
      if (mode !== "running") throw this.stoppedError(observedActor ?? this.stopped?.by ?? this.stopper?.by ?? "local");
    }
    // A local stop still drains its own leases and revokes any outstanding ones before publishing.
    const deferred = this.stopped === null && this.deferredStops.length > 0;
    if (leased && !deferred) return;
    if (this.stopsInProgress > 0 || this.stopping || this.stopped !== null || deferred) {
      throw this.stoppedError(this.stopped?.by ?? this.stopper?.by ?? "local");
    }
  }
  private stoppedError(by: string): StudioProtocolError {
    const display = studioRunControlActor(by, this.stopper?.by === by ? this.stopper.name : undefined).display;
    return new StudioProtocolError("deployment_stopped", "This deployment is stopped; new work is refused until it is resumed", 503, {
      refusal: runControlRefusal("DEPLOY_STOPPED",
        `This deployment is stopped by ${display}; it answers again after a resume (omega deploy start, or POST /studio/v1/deployment/resume).`)
    });
  }
  admit(): () => void {
    this.assertRunning(false);
    let done!: () => void;
    const pending = new Promise<void>((resolve) => { done = resolve; });
    const release = () => { this.leases.delete(release); done(); };
    this.leases.set(release, { pending, revoked: false });
    return release;
  }
  /** Refreshes asynchronous control or pending stop evidence before taking an admission lease. */
  async withAdmission<T>(handler: () => T | Promise<T>): Promise<T> {
    if (this.shared !== undefined && (this.shared.ledger.sync === undefined || this.needsPublicationEvidence)) await this.read();
    const release = this.admit();
    try { return await this.admission.run(release, handler); } finally { release(); }
  }
  /** Creation is durable; observation of its stream must not hold the creation lease. */
  releaseAdmission(): void { this.admission.getStore()?.(); }
  private readonly noAdmission = () => {};
  /** @internal Mask the caller's lease so a nested start cannot restore it to the pump. */
  outsideAdmission<T>(fn: () => T): T { return this.admission.run(this.noAdmission, fn); }
  /** @internal Bind a deferred start to its own request's lease, subject to release or revocation. */
  captureAdmission(): (<T>(fn: () => T) => T) | undefined {
    const lease = this.admission.getStore();
    if (lease === undefined || this.leases.get(lease)?.revoked !== false) return;
    return (fn) => this.leases.get(lease)?.revoked === false ? this.admission.run(lease, fn) : this.outsideAdmission(fn);
  }
  private async drain(): Promise<number> {
    if (this.leases.size === 0) return 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([Promise.all([...this.leases.values()].map((lease) => lease.pending)), new Promise<void>((resolve) => { timer = setTimeout(resolve, 10_000); })]);
      for (const lease of this.leases.values()) lease.revoked = true;
      return this.leases.size;
    } finally { if (timer !== undefined) clearTimeout(timer); }
  }
  private async readStopPublication(id: string): Promise<number | undefined> {
    const shared = this.shared;
    return shared?.ledger.readDeploymentControlWrite?.(shared.runtime.deploymentId, id);
  }
  private get needsPublicationEvidence(): boolean {
    return !this.closed && this.stopsInProgress === 0 && this.publishedVersion === undefined && stopWriteId(this.stopIdentity, this.pendingStopReceipt, this.stopped) !== undefined;
  }
  /** A newer sample can check again if the earlier evidence query preceded the stop write. */
  private checkObservedStop(): Promise<void> | undefined {
    const writeId = stopWriteId(this.stopIdentity, this.pendingStopReceipt, this.stopped), version = this.observed?.version ?? 0;
    if (writeId === undefined || version === 0 || !this.needsPublicationEvidence || !this.acceptingWrites) return;
    const checking = this.checkingStopPublication;
    if (checking?.writeId === writeId && checking.version >= version) return checking.done;
    const done = this.recoverStopPublication(true).then(() => {
      this.clearLiftedStop();
      void this.checkAdoptedStops()?.catch(() => undefined);
      this.retryOwed();
    }, () => undefined).finally(() => {
      if (this.checkingStopPublication?.done === done) this.checkingStopPublication = undefined;
    });
    this.checkingStopPublication = { writeId, version, done };
    // Shutdown joins the evidence read with the other observation work.
    return this.trackObservation(done);
  }
  /** Recovers publication from the reservation's exact write without granting resume authority. */
  private async recoverStopPublication(passive = false): Promise<void> {
    const writeId = stopWriteId(this.stopIdentity, this.pendingStopReceipt, this.stopped);
    if (writeId === undefined || this.publishedVersion !== undefined) return;
    const version = await this.readStopPublication(writeId);
    if (version === undefined || stopWriteId(this.stopIdentity, this.pendingStopReceipt, this.stopped) !== writeId || this.publishedVersion !== undefined ||
        (passive && !this.needsPublicationEvidence)) return;
    this.publishedVersion = version;
    try {
      if (!this.persistReceiptState()) { this.publishedVersion = undefined; return; }
    } catch (error) { this.publishedVersion = undefined; throw error; }
    this.localVersion = version;
  }
  async stop(options: StudioStopInput, call: StudioControlCall = {}): Promise<StudioStopState> {
    return withoutControl(await this.stopWithControl(options, call));
  }
  /**
   * The stop, answered with its run-control record: applied (with the runs an emergency stop cancelled), or a noop when
   * the deployment is stopped already in that mode. An emergency stop on an admission stop escalates it.
   */
  async stopWithControl(options: StudioStopInput, call: StudioControlCall = {}): Promise<WithRunControl<StudioStopState>> {
    const requested = input(options);
    this.stopsInProgress++;
    this.remember(call);
    if (this.stopped === null) this.stopper = { by: requested.by, ...(call.name === undefined ? {} : { name: call.name }) };
    const action: RunControlAction = requested.cancelInFlight ? "emergency_stop" : "stop";
    return this.serially(async () => {
      // A local stop a peer has lifted is cleared first, so this stop is published again. A failed read leaves it to publish.
      if (this.shared !== undefined) {
        await this.recoverStopPublication();
        try { this.observe(await this.shared.ledger.readDeploymentControl(this.shared.runtime.deploymentId), true); } catch { /* publish reports it */ }
        this.assertControlTrusted();
      }
      this.stopping = true;
      // A cancelInFlight stop escalates a plain stop or a local emergency the row does not hold. A published stop keeps
      // its receipt; an unpublished stop carries its reservation forward with the escalation's actor and detail.
      const rowEmergency = this.shared === undefined || this.observed?.mode === "emergency";
      const escalating = this.stopped !== null && requested.cancelInFlight && (!this.stopped.cancelInFlight || !rowEmergency);
      if (this.stopped !== null && !escalating) {
        // A local stop whose publication failed (or that a running row does not hold) is published again.
        if (this.shared !== undefined && (this.publishedVersion === undefined || (this.observed?.mode ?? "running") === "running")) {
          const operationId = this.installStop(this.stopped, this.ledger, this.pendingStopReceipt, this.owedReceipts);
          try { if ((await this.publish(this.stopped.cancelInFlight ? "emergency" : "stopped", this.stopped.by, this.stopped.reason, undefined, operationId)).written) this.persist(this.stopped); }
          catch (error) {
            if (error instanceof StudioProtocolError && error.code === "deployment_stopped") throw error;
            // The local stop holds; a later stop retries (an unpublished one is answered 409 below).
          }
          this.assertControlTrusted();
        }
        if (this.stopped.cancelInFlight || this.pendingCancellations().length > 0) await cancelStoppedStudioRuns(this, this.stopped.by, true);
        // An unpublished stop keeps its reservation for a retry instead of writing a receipt for this attempt.
        if (this.shared !== undefined && this.stopped !== null && this.publishedVersion === undefined) {
          throw new StudioProtocolError("invalid_request", "Other runtimes kept writing the deployment stop row; stop again", 409);
        }
        await this.settleStopReceipt();
        return this.answer(action, requested, call, this.stopped.at, { status: "noop" }, false);
      }
      this.stopper = { by: requested.by, ...(call.name === undefined ? {} : { name: call.name }) };
      const leasesOutstanding = requested.cancelInFlight && this.leases.size === 0 ? 0 : await this.drain();
      const reason = requested.reason ?? (escalating ? this.stopped?.reason : undefined);
      const stopped: StudioStopped = { at: this.clock().toISOString(), by: requested.by, ...(reason === undefined ? {} : { reason }), cancelInFlight: requested.cancelInFlight };
      const ledger = new Map([...this.ledger].filter(([, row]) => !row.settled));
      // The stop takes effect first; its receipt is owed (under a reserved id) until it is written.
      const reuse = escalating && this.shared !== undefined && this.publishedVersion === undefined;
      const owedReceipts = reuse ? this.owedReceipts : this.withOwed(this.pendingStopReceipt, "deployment.stop");
      const owed = { id: (reuse ? this.pendingStopReceipt?.id : undefined) ?? randomUUID(), by: stopped.by, detail: this.detail("stop", stopped, leasesOutstanding || undefined) };
      const operationId = this.installStop(stopped, ledger, owed, owedReceipts, reuse ? undefined : owed.id);
      // A row write that keeps missing its compare-and-set (peers writing) is not reported done: the local stop holds unpublished,
      // its receipt owed, and a retry publishes it (and escalates a cancelInFlight stop).
      if (!(await this.publish(stopped.cancelInFlight ? "emergency" : "stopped", stopped.by, stopped.reason, undefined, operationId)).written) {
        throw new StudioProtocolError("invalid_request", "Other runtimes kept writing the deployment stop row; stop again", 409);
      }
      if (this.publishedVersion !== undefined) this.persist(stopped, this.ledger, owed); // Saved before the cancellations, which can take seconds.
      const counts = stopped.cancelInFlight ? await cancelStoppedStudioRuns(this, stopped.by) : { cancelled: 0, incomplete: 0 };
      const detail = this.detail("stop", stopped, leasesOutstanding || undefined, counts);
      this.persist(stopped, this.ledger, { ...owed, detail }); this.pendingStopReceipt = { ...owed, detail };
      await this.settleStopReceipt();
      return this.answer(action, { ...requested, ...(reason === undefined ? {} : { reason }) }, call, stopped.at, applied(counts.affected), true);
    }).finally(() => { this.stopsInProgress--; });
  }
  /** Saves the stop before publication. Reusing an audit receipt does not reuse the earlier row write. */
  private installStop(stopped: StudioStopped, ledger: Map<string, StudioStopCancellation>, pending: StudioPendingStopReceipt | null,
    owed: readonly StudioOwedReceipt[], firstWriteId?: string): string {
    const instance = randomUUID(), previous = this.stopIdentity, published = this.publishedVersion;
    const undoAbandonment = this.recordAbandonment();
    // Retain the receipt link in the operation ledger without letting an earlier write prove this instance.
    const identity = { instance, writeId: firstWriteId ?? (pending === null ? instance : `${pending.id}:${instance}`) };
    this.stopIdentity = identity;
    this.publishedVersion = undefined;
    let saved = false;
    try {
      if (!this.persist(stopped, ledger, pending, owed, this.reservedResume, this.adoptedResumes, () => {
        saved = true;
        this.ledger = ledger; this.pendingStopReceipt = pending; this.owedReceipts = owed;
        this.stopped = stopped; this.localVersion = this.observed?.version ?? this.localVersion;
      })) {
        throw new StudioProtocolError("invalid_request", "The Studio runtime was replaced; retry the stop on its successor", 409);
      }
    } catch (error) {
      if (!saved) {
        undoAbandonment();
        this.stopIdentity = previous; this.publishedVersion = published;
      }
      throw error;
    }
    return identity.writeId;
  }
  /**
   * Lifts the stop. A bound resume that supplies `version` (from the stop GET) must match the shared row version if the
   * row or this process holds a stop. Without `version`, lifting a stopped row requires a version this process wrote for
   * the same actor. A mismatch returns 409 without a lift or its audit receipt. `current` (the host's control path only,
   * operator credential; the public route does not pass it) selects the version it reads.
   * Bound, the resume receipt is reserved before the compare-and-set, written after a confirmed commit, and dropped on a
   * confirmed miss. It records the stop the row held (the local stop when the row reads running). A lift covers the local
   * stop if the row reads running, this process wrote the named version, or the local stop is no stronger than the row's
   * stop (emergency is stronger than plain). Otherwise the lift changes only the row: a newer running row reconciles a
   * published local stop, and the response reports an unpublished local emergency. Lifting an unpublished stop records
   * its instance so later boots skip stale copies.
   * Unbound, clearing the stop and making its resume receipt owed share one snapshot rename. An audit failure after the
   * lift does not block admission: the receipt stays owed under the saved id, after any earlier receipts.
   */
  async resume(options: StudioResumeInput, call: StudioControlCall = {}): Promise<StudioStopState> {
    return withoutControl(await this.resumeWithControl(options, call));
  }
  /**
   * The resume, answered with its run-control record (a noop while running). A `version` other than the current control
   * version (the shared row's with overlap on, else this process's) is refused with 409 and RUNCTL_VERSION_STALE.
   */
  async resumeWithControl(options: StudioResumeInput, call: StudioControlCall = {}): Promise<WithRunControl<StudioStopState>> {
    const data = fields(options), by = text(own(data, "by"), 205), version = own(data, "version"), current = own(data, "current") === true;
    const reason = own(data, "reason"), problem = runControlReasonProblem(reason);
    if (version !== undefined && (typeof version !== "number" || !Number.isSafeInteger(version) || version < 0)) {
      throw new StudioProtocolError("invalid_request", "A resume version must be a non-negative integer", 400, { field: "version" });
    }
    if (problem !== undefined) throw new StudioProtocolError("invalid_request", problem, 400, { field: "reason" });
    const requested = { by, ...(typeof reason === "string" ? { reason } : {}) };
    this.remember(call);
    return this.serially(async () => {
      if (this.shared === undefined) {
        if (version !== undefined && version !== this.controlVersion) {
          throw new StudioProtocolError("invalid_request", `The deployment control is at version ${this.controlVersion}, not ${version}; read the deployment state and resume again`, 409,
            { refusal: runControlRefusal("RUNCTL_VERSION_STALE", `The deployment control changed (version ${this.controlVersion}); read GET /studio/v1/deployment/stop and resume again.`), version: this.controlVersion });
        }
        if (this.stopped === null) {
          await this.settleOwed();
          this.stopping = false;
          return this.answer("resume", requested, call, this.clock().toISOString(), { status: "noop" }, false);
        }
        await this.resumeUnbound(by);
        if (this.stopsInProgress === 0) this.stopper = undefined;
        return this.answer("resume", requested, call, this.clock().toISOString(), { status: "applied" }, true);
      }
      const selected = this.stopped;
      await this.recoverStopPublication();
      // Clear a peer-lifted local stop before acting, even if a later stop call is queued.
      const control = await this.read(true), seen = control?.version ?? 0;
      await this.checkAdoptedStops();
      this.assertControlTrusted();
      if (version !== undefined && seen !== version) {
        throw new StudioProtocolError("invalid_request", `The deployment control is at version ${seen}, not ${version}; read the deployment state and resume again`, 409,
          { refusal: runControlRefusal("RUNCTL_VERSION_STALE", `The deployment control changed (version ${seen}); read GET /studio/v1/deployment/stop and resume again.`), version: seen });
      }
      const expected = current ? seen : version ?? (control?.actor === by ? this.ownVersion : undefined);
      if (seen !== expected && ((control !== undefined && control.mode !== "running") || (this.stopped !== null && version !== undefined))) {
        throw staleResume(seen);
      }
      if (this.stopped !== null && this.stopped !== selected) {
        return this.answer("resume", requested, call, this.clock().toISOString(), { status: "noop" }, false);
      }
      if (this.stopped === null) {
        // No local stop: a peer's stop on the shared row, seen at this version, is lifted from here.
        if (control !== undefined && control.mode !== "running") {
          await this.lift(by, this.rowStop(control), seen);
          await this.settleOwed(true).catch(() => undefined); // A failed append stays owed; every later read retries it.
          this.stopping = false;
          if (this.stopsInProgress === 0) this.stopper = undefined;
          return this.answer("resume", requested, call, this.clock().toISOString(), { status: "applied" }, true);
        }
        this.stopping = false;
        return this.answer("resume", requested, call, this.clock().toISOString(), { status: "noop" }, false);
      }
      // Earlier receipts precede this resume, including any published stop's receipt.
      if (this.publishedVersion !== undefined) await this.settleStopReceipt();
      else await this.settleOwed();
      // Receipt settlement can clear this stop and expose a distinct one; this resume does not name that stop.
      if (this.stopped !== selected) {
        this.stopping = false;
        await this.checkAdoptedStops()?.catch(() => undefined);
        return this.answer("resume", requested, call, this.clock().toISOString(), { status: "noop" }, false);
      }
      const localOnly = control === undefined || control.mode === "running";
      const coversLocal = localOnly || seen === this.ownVersion || !this.stopped.cancelInFlight || control.mode === "emergency";
      await this.lift(by, localOnly ? this.stopped : this.rowStop(control), seen, coversLocal ? this.stopped : null, localOnly);
      if (!coversLocal) this.clearLiftedStop(true);
      this.stopping = false;
      if (this.stopsInProgress === 0) this.stopper = undefined;
      await this.settleOwed(true).catch(() => undefined); // A failed append stays owed; every later read retries it.
      await this.checkAdoptedStops()?.catch(() => undefined);
      return this.answer("resume", requested, call, this.clock().toISOString(), { status: "applied" }, true);
    });
  }
  /** Calls `listener` once after every applied stop, emergency stop and resume (not on a noop); returns its removal. */
  onControl(listener: (record: RunControlRecord) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  /** The last applied control record of this process, if any. */
  lastControl(): RunControlRecord | undefined { return this.last; }
  private remember(call: StudioControlCall): void {
    if (call.target !== undefined && call.target !== "") this.target = call.target;
  }
  private answer(action: RunControlAction, requested: { readonly by: string; readonly reason?: string }, call: StudioControlCall, at: string,
    result: RunControlRecord["result"], changed: boolean): WithRunControl<StudioStopState> {
    if (changed && this.shared === undefined) this.controlVersion++;
    const control = runControlRecord({
      scope: "deployment", target: this.shared?.runtime.deploymentId ?? this.target ?? "local", action,
      actor: studioRunControlActor(requested.by, call.name), ...(requested.reason === undefined ? {} : { reason: requested.reason }), at, result,
      version: this.shared === undefined ? this.controlVersion : (this.observed?.version ?? 0)
    });
    if (changed) {
      this.last = control;
      for (const listener of [...this.listeners]) {
        try { listener(control); } catch { /* A listener's failure is its own; the action has been applied. */ }
      }
    }
    return { ...this.state(), control };
  }
  private recordAbandonment(): () => void {
    const instance = this.stopIdentity?.instance, id = instance ?? this.pendingStopReceipt?.id;
    const abandoned = instance === undefined ? this.abandonedStopIds : this.abandonedStopInstances;
    if (this.publishedVersion !== undefined || id === undefined || abandoned.has(id)) return () => {};
    abandoned.add(id);
    return () => { abandoned.delete(id); };
  }
  /** Saves the local stop clear with its receipts owed (the stop's before the resume's) and the updated reservations. */
  private clearResumedStop(owed: readonly StudioOwedReceipt[], pending: StudioReservedResume | null | undefined, adopted: readonly StudioReservedResume[]): void {
    const undoAbandonment = this.recordAbandonment();
    try {
      if (!this.persist(null, this.ledger, null, owed, pending, adopted)) throw new StudioProtocolError("invalid_request", "The Studio runtime was replaced; retry the resume on its successor", 409);
    } catch (error) {
      undoAbandonment();
      throw error;
    }
    this.clearLocalStop();
  }
  /** Commits the local lift and both audit obligations together, then settles them in order by id. */
  private async resumeUnbound(by: string): Promise<StudioStopState> {
    if (this.stopped !== null) {
      const receipt: StudioOwedReceipt = { id: randomUUID(), action: "deployment.resume", by, detail: this.detail("resume", this.stopped) };
      const owedReceipts = [...this.withOwed(this.pendingStopReceipt, "deployment.stop"), receipt];
      this.persist(null, this.ledger, null, owedReceipts);
      this.clearLocalStop(); this.owedReceipts = owedReceipts;
    }
    this.stopping = false;
    await this.settleOwed(true).catch(() => undefined);
    return this.state();
  }
  /** Reserves a receipt before the CAS. A retry at the same version uses the saved operation id; its CAS names the retrying actor. */
  private async lift(by: string, state: StudioStopped, seen: number, target: StudioStopped | null = null, localOnly = false): Promise<void> {
    const instance = target === null ? undefined : this.stopIdentity?.instance;
    if (this.reservedResume !== undefined) await this.checkResumeReservation(seen, true);
    if (localOnly && (target === null || this.stopped !== target)) return;
    const retry = this.reservedResume;
    if (retry !== undefined && retry.seen !== seen) {
      throw new StudioProtocolError("invalid_request", "A prior resume could not be confirmed; read the deployment state and resume again", 409);
    }
    this.assertControlTrusted();
    // Keep the saved target on retry: evidence for the earlier attempt proves only that attempt's lift.
    const reserved: StudioReservedResume = retry !== undefined ? this.retryAttempt(retry, by, state, target) : { id: randomUUID(), action: "deployment.resume", by, seen,
      detail: { ...this.detail("resume", state), ...(target === null ? { rowOnlyLift: true } : {}) },
      ...(instance === undefined ? {} : { liftsInstance: instance }) };
    if (!this.persistReceiptState(this.pendingStopReceipt, this.owedReceipts, reserved)) {
      throw new StudioProtocolError("invalid_request", "The Studio runtime was replaced; retry the resume on its successor", 409);
    }
    this.reservedResume = reserved;
    this.lifting = true;
    let written: boolean;
    try {
      written = (await this.publish("running", reserved.by, undefined, seen, reserved.id)).written;
      // A retry can miss because the first CAS with this id succeeded. Settle from exact evidence instead of dropping it.
      if (!written && retry !== undefined) await this.checkLiftAfterWrite(this.restoreRetry(retry, reserved));
    } catch (error) {
      await this.checkLiftAfterWrite(reserved);
      throw error;
    } finally { this.lifting = false; }
    // An acknowledged CAS can lift a stop without an instance, but cannot retarget a saved instance.
    if (written || retry === undefined) {
      const explicitStop = reserved.liftsInstance === undefined || reserved.liftsInstance === instance ? target : null;
      this.settleReservation(reserved, written, true, explicitStop);
    }
    if (!written) {
      const latest = (await this.shared!.ledger.readDeploymentControl(this.shared!.runtime.deploymentId).catch(() => undefined))?.version ?? this.observed?.version ?? seen;
      throw staleResume(latest);
    }
  }
  /** This retry's attempt: the saved id, version and lift target, with `by` as its actor. A saved lift without an instance that clears `target` describes it. */
  private retryAttempt(retry: StudioReservedResume, by: string, state: StudioStopped, target: StudioStopped | null): StudioReservedResume {
    const describe = target !== null && retry.liftsInstance === undefined && retry.detail.rowOnlyLift !== true && retry.legacy !== true;
    if (retry.by === by && !describe) return retry;
    return { ...retry, by, ...(describe ? { detail: this.detail("resume", state) } : {}) };
  }
  /** A retry whose own CAS wrote nothing: any write with this id is the earlier attempt's, so its saved reservation is restored. */
  private restoreRetry(retry: StudioReservedResume, attempt: StudioReservedResume): StudioReservedResume {
    if (attempt === retry) return retry;
    try {
      if (this.persistReceiptState(this.pendingStopReceipt, this.owedReceipts, retry)) { this.reservedResume = retry; return retry; }
    } catch { /* The attempt stays saved; a later read or bind settles it. */ }
    return attempt;
  }
  /** After an ambiguous result, absence of evidence rules out the write only if the expected version has passed. */
  private async checkLiftAfterWrite(reserved: StudioReservedResume): Promise<void> {
    try {
      const shared = this.shared!, row = await shared.ledger.readDeploymentControl(shared.runtime.deploymentId);
      const outcome = await this.resumeOutcome(reserved, row?.version ?? 0);
      if (outcome !== undefined) this.settleReservation(reserved, outcome, true);
    } catch { /* Leave the reservation for a later read or bind. */ }
  }
  /**
   * Exact CAS evidence decides modern reservations. A legacy reservation left no evidence: a later running row written by its
   * own actor credits its receipt only. A stop at the next version rules it out; another running actor leaves it reserved.
   */
  private async resumeOutcome(reserved: StudioReservedResume, version: number): Promise<boolean | undefined> {
    const shared = this.shared;
    if (reserved.legacy) {
      const observed = this.observed;
      if (observed?.version !== version || this.regressedVersion !== undefined || version <= reserved.seen) return undefined;
      if (observed.mode === "running") return own(observed, "actor") === reserved.by ? true : undefined;
      // Only the next version can rule out a legacy lift if the row holds a stop.
      return version === reserved.seen + 1 ? false : undefined;
    }
    if (shared?.ledger.readDeploymentControlWrite === undefined) return undefined;
    const written = await shared.ledger.readDeploymentControlWrite(shared.runtime.deploymentId, reserved.id).catch(() => null);
    if (written === reserved.seen + 1) {
      // The settle that follows saves this version as the high-water.
      if (written > (this.observed?.version ?? 0) && this.regressedVersion === undefined) this.setObservation({ version: written, mode: "running", actor: reserved.by }, false);
      return true;
    }
    if (written === undefined && version > reserved.seen && version >= (this.observed?.version ?? 0) && this.regressedVersion === undefined) return false;
    return undefined;
  }
  /** Retries reservations on accepted reads, independently of the lift's in-flight CAS. */
  private checkResumeReservation(version: number, issued = false): Promise<void> | undefined {
    if (this.closed || (!this.acceptingWrites && !issued)) return;
    const checks = this.adoptedResumes.map(reserved => this.checkReservation(reserved, version));
    if (!this.lifting && this.reservedResume !== undefined) checks.push(this.checkReservation(this.reservedResume, version));
    return checks.length === 0 ? undefined : Promise.all(checks).then(() => undefined);
  }
  private checkReservation(reserved: StudioReservedResume, version: number): Promise<void> {
    const checking = this.checkingResume.get(reserved);
    if (checking !== undefined && checking.version >= version) return checking.done;
    const done = this.resumeOutcome(reserved, version).then(outcome => {
      if (this.closed || outcome === undefined || (this.reservedResume === reserved && this.lifting)) return;
      this.settleReservation(reserved, outcome);
      this.retryOwed();
    }).finally(() => { if (this.checkingResume.get(reserved)?.done === done) this.checkingResume.delete(reserved); });
    this.checkingResume.set(reserved, { version, done });
    return this.trackObservation(done);
  }
  /**
   * Atomically removes the reservation and adds the matching receipt to the owed list on a commit. A credited lift of the
   * local stop it names also clears that stop. Detached credit waits for an active stop call to handle its own receipt.
   */
  private settleReservation(reserved: StudioReservedResume, landed: boolean, lifting = false,
    explicitStop?: StudioStopped | null): void {
    const active = this.reservedResume === reserved;
    if (!active && !this.adoptedResumes.includes(reserved)) return;
    const adopted = active ? this.adoptedResumes : this.adoptedResumes.filter(item => item !== reserved);
    const pending = active ? null : this.reservedResume;
    // The row-only flag survives save/reload in the reservation detail but is not part of the audit receipt.
    const { rowOnlyLift, ...detail } = reserved.detail;
    // An explicit target has passed coverage at the pre-CAS version. Evidence alone must also check strength,
    // since older reservations could name a local emergency while lifting a peer's plain stop.
    const clearStop = landed && !reserved.legacy && rowOnlyLift !== true && (explicitStop !== undefined
      ? explicitStop !== null && explicitStop === this.stopped
      : reserved.liftsInstance !== undefined && reserved.liftsInstance === this.stopIdentity?.instance &&
        (!this.stopped?.cancelInFlight || detail.cancelInFlight === true || reserved.seen === this.ownVersion));
    if (landed && !lifting && this.stopsInProgress > 0 && (clearStop || this.pendingStopReceipt !== null)) return;
    const stopOwed = clearStop ? this.withOwed(this.pendingStopReceipt, "deployment.stop") : this.owedReceipts;
    const receipt: StudioOwedReceipt = { id: reserved.id, by: reserved.by, action: reserved.action, detail };
    const owed = landed && !stopOwed.some(item => item.id === receipt.id) ? [...stopOwed, receipt] : stopOwed;
    const file = this.runtimeFile;
    if (clearStop) this.clearResumedStop(owed, pending, adopted);
    else if (file !== undefined && !this.withSnapshotWriter(() => this.saveRuntimeRecord(file, this.stopped, this.pendingStopReceipt, owed, pending, adopted))) return;
    this.owedReceipts = owed;
    this.reservedResume = pending ?? undefined;
    this.adoptedResumes = adopted;
    if (clearStop) void this.checkAdoptedStops()?.catch(() => undefined);
  }
  /** Refuses new mutations and detached retries; joins admitted writes and receipt work issued by observations. */
  fenceWrites(): Promise<void> {
    this.acceptingWrites = false;
    return Promise.allSettled([this.writing, ...this.observationWork]).then(() => undefined);
  }
  /** Fences mutations and disables late snapshot effects, then joins issued writes and observation work. */
  close(): Promise<unknown> { this.closed = true; closeStudioStopReconciler(this); return this.fenceWrites(); }
  private detail(action: "stop" | "resume", state: StudioStopped, leasesOutstanding?: number, counts?: StudioStopCancellations): JsonObject {
    return { reason: state.reason ?? null, cancelInFlight: state.cancelInFlight,
      ...(counts === undefined ? {} : { cancelled: counts.cancelled, incomplete: counts.incomplete }), ...(action === "stop" ? { leasesRevoked: leasesOutstanding ?? 0 } : {}), ...(leasesOutstanding === undefined ? {} : { leasesOutstanding }) };
  }
  private stopSnapshot(stopped: StudioStopped | null) {
    return { stopped, ...(stopped === null || this.publishedVersion === undefined ? {} : { version: this.publishedVersion }),
      ...(stopped === null || this.stopIdentity === undefined ? {} : { stopIdentity: this.stopIdentity }) };
  }
  private receiptSnapshot(stopped: StudioStopped | null, stopReceipt: StudioPendingStopReceipt | null,
    owedReceipts: readonly StudioOwedReceipt[], reservedResume: StudioReservedResume | null | undefined, adopted = this.adoptedResumes): object {
    return { ...(stopped === null || this.ownVersion === undefined ? {} : { ownVersion: this.ownVersion }),
      ...(stopReceipt === null ? {} : { stopReceipt }), ...(owedReceipts.length === 0 ? {} : { owedReceipts }),
      ...(reservedResume == null ? {} : { resumeReceipt: reservedResume }), ...(adopted.length === 0 ? {} : { adoptedResumes: adopted }),
      ...(this.abandonedStopIds.size === 0 ? {} : { abandonedStopIds: [...this.abandonedStopIds] }),
      ...(this.abandonedStopInstances.size === 0 ? {} : { abandonedStopInstances: [...this.abandonedStopInstances] }) };
  }
  /** Checks the durable fence under the audit writer lock. A pruned sidecar cannot be recreated by a late effect. */
  private ownsRuntimeRecord(file: string): boolean {
    const saved = readSnapshot(file), runtime = this.shared?.runtime;
    return saved !== undefined && runtime !== undefined && own(saved, "incarnation") === runtime.incarnation &&
      own(saved, "runtimeId") === runtime.runtimeId && own(saved, "deploymentId") === runtime.deploymentId && own(saved, "revision") === runtime.revision;
  }
  private writeRuntimeRecord(file: string, runtime: RuntimeIdentity, stopped: StudioStopped | null, stopReceipt: StudioPendingStopReceipt | null,
    owedReceipts: readonly StudioOwedReceipt[], reservedResume: StudioReservedResume | null | undefined, adopted = this.adoptedResumes): void {
    const { deploymentId, runtimeId, incarnation, revision } = runtime;
    writeSnapshot(file, { deploymentId, runtimeId, incarnation, revision, ...this.stopSnapshot(stopped),
      ...this.receiptSnapshot(stopped, stopReceipt, owedReceipts, reservedResume, adopted),
      ...(this.observed === undefined ? {} : { controlHighWater: highWaterRecord(this.observed) }) });
    this.persistedObservation = this.observed;
  }
  /** Only a bind takes over a record; subsequent writes recheck the incarnation under the same writer lock. */
  private saveRuntimeRecord(file: string, stopped: StudioStopped | null, stopReceipt: StudioPendingStopReceipt | null,
    owedReceipts: readonly StudioOwedReceipt[], reservedResume: StudioReservedResume | null | undefined, adopted = this.adoptedResumes): boolean {
    if (!this.ownsRuntimeRecord(file)) return false;
    this.writeRuntimeRecord(file, this.shared!.runtime, stopped, stopReceipt, owedReceipts, reservedResume, adopted);
    return true;
  }
  /** Receipt-only progress does not rewrite another runtime's shared stop or cancellation snapshot. */
  private persistReceiptState(stopReceipt = this.pendingStopReceipt, owedReceipts = this.owedReceipts,
    reservedResume = this.reservedResume): boolean {
    const file = this.runtimeFile;
    if (file !== undefined) return this.withSnapshotWriter(() => this.saveRuntimeRecord(file, this.stopped, stopReceipt, owedReceipts, reservedResume));
    return this.persist(this.stopped, this.ledger, stopReceipt, owedReceipts, reservedResume);
  }
  private persist(stopped: StudioStopped | null, ledger = this.ledger, stopReceipt = this.pendingStopReceipt, owedReceipts = this.owedReceipts,
    reservedResume: StudioReservedResume | null | undefined = this.reservedResume, adopted = this.adoptedResumes, afterSave?: () => void): boolean {
    const file = this.file, runtimeFile = this.runtimeFile;
    if (file === undefined) { afterSave?.(); return true; }
    const snapshot = this.stopSnapshot(stopped);
    if (runtimeFile === undefined) {
      writeSnapshot(file, { ...snapshot, ...(ledger.size === 0 ? {} : { cancellations: [...ledger.values()] }),
        ...this.receiptSnapshot(stopped, stopped === null ? null : stopReceipt, owedReceipts, reservedResume, adopted) });
      afterSave?.();
      return true;
    }
    return this.withSnapshotWriter(() => {
      const shared = readSnapshot(file) ?? {};
      const cancellations = ledger === this.ledger ? own(shared, "cancellations") : this.mergeCancellations(shared, ledger);
      if (!this.saveRuntimeRecord(runtimeFile, stopped, stopped === null ? null : stopReceipt, owedReceipts, reservedResume, adopted)) return false;
      // The runtime record is authoritative even if writing the shared projection fails.
      afterSave?.();
      writeSnapshot(file, { ...snapshot, cancellations, runtimeReceipts: true });
      return true;
    });
  }
  private serially<T>(body: () => Promise<T>): Promise<T> {
    if (!this.acceptingWrites) return Promise.reject(new StudioProtocolError("server_closing", "Studio is closing", 503));
    const work = this.writing.then(body);
    this.writing = work.catch(() => undefined);
    return work;
  }
}

/** Who asked for a control action, beyond the receipt actor: the caller's display name, and the deployment the route serves. */
export interface StudioControlCall { readonly name?: string; readonly target?: string }
/** A resume: the receipt actor, and optionally the control version the caller read, a reason, or host-only `current`. */
export interface StudioResumeInput { readonly by: string; readonly version?: number; readonly reason?: string; readonly current?: true }
function withoutControl(answer: WithRunControl<StudioStopState>): StudioStopState { return { stopped: answer.stopped }; }
function applied(affected: readonly RunControlAffected[] | undefined): RunControlRecord["result"] {
  return { status: "applied", ...(affected === undefined || affected.length === 0 ? {} : { affected }) };
}
function staleResume(current: number): StudioProtocolError {
  return new StudioProtocolError("invalid_request", "A newer stop was written by another runtime; read the deployment state and resume again", 409,
    { refusal: runControlRefusal("RUNCTL_VERSION_STALE", `Another runtime wrote a newer stop (version ${current}); read GET /studio/v1/deployment/stop and resume again.`), version: current });
}
