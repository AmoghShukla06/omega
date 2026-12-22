import { createHash, randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { openPostgresRevisionLedger, type ElectionRequest, type RevisionLedger, type StudioDevStore, type StudioStoreExclusion } from "@omega/studio";
import { copyRevisionCompensation, type RevisionActivationReceipt, type RevisionCompensationRequest } from "./revision-control.js";

/** Durable restart evidence, independent of the previous boot's lease. Never initializes a store. */
export async function readRevisionAdmissionGeneration(location: string, stamp: { readonly name: string; readonly revision: number }): Promise<number | undefined> {
  const deploymentId = Object.hasOwn(stamp, "name") ? stamp.name : undefined;
  const revision = Object.hasOwn(stamp, "revision") ? stamp.revision : undefined;
  if (typeof deploymentId !== "string" || deploymentId.length === 0 || typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1) {
    throw new Error("Invalid revision admission identity");
  }
  try {
    if (!(await lstat(location)).isFile()) throw new Error("Revision admission requires a file-backed store");
  } catch (error) {
    if (error !== null && typeof error === "object" && Object.hasOwn(error, "code") && (error as { code: unknown }).code === "ENOENT") return undefined;
    throw error;
  }
  const moduleName = "node:sqlite";
  const sqlite = await import(moduleName) as { DatabaseSync: new (location: string, options: { readOnly: boolean }) => Pick<StudioDevStore["sqlite"], "prepare" | "close"> };
  const db = new sqlite.DatabaseSync(location, { readOnly: true });
  try {
    // A cold bootstrap may have no store/schema yet; its existing initializer handles that case.
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'studio_admission'").get() === undefined) return undefined;
    const row = db.prepare("SELECT generation, identity FROM studio_admission WHERE deployment_id = ?").get(deploymentId);
    if (row === undefined) return undefined;
    return admittedGeneration(deploymentId, revision, Object.hasOwn(row, "generation") ? row.generation : undefined, Object.hasOwn(row, "identity") ? row.identity : undefined);
  } finally { db.close(); }
}

/** The generation of the saved admission when it names this deployment and revision; invalid saved evidence throws. */
function admittedGeneration(deploymentId: string, revision: number, generation: unknown, serialized: unknown): number | undefined {
  if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1 || generation >= Number.MAX_SAFE_INTEGER || typeof serialized !== "string") {
    throw new Error("Invalid revision admission");
  }
  let identity: unknown;
  try { identity = JSON.parse(serialized); } catch { throw new Error("Invalid revision admission"); }
  if (identity === null || typeof identity !== "object" || !Object.hasOwn(identity, "deploymentId") || !Object.hasOwn(identity, "revision")) throw new Error("Invalid revision admission");
  const saved = identity as { deploymentId: unknown; revision: unknown };
  return saved.deploymentId === deploymentId && saved.revision === revision ? generation : undefined;
}

/**
 * The same durable restart evidence from a Postgres run store's ledger: nothing is created, so a database that was never opened
 * by a revision (no ledger tables) has no evidence. The URL is used to connect only.
 */
export async function readRevisionAdmissionGenerationFromUrl(url: string, stamp: { readonly name: string; readonly revision: number }): Promise<number | undefined> {
  const deploymentId = Object.hasOwn(stamp, "name") ? stamp.name : undefined;
  const revision = Object.hasOwn(stamp, "revision") ? stamp.revision : undefined;
  if (typeof deploymentId !== "string" || deploymentId.length === 0 || typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1) {
    throw new Error("Invalid revision admission identity");
  }
  const ledger = await openPostgresRevisionLedger(url, { migrate: false, max: 1 });
  try {
    if (!await ledger.initialized()) return undefined;
    const admission = (await ledger.readRevisionEvidence(deploymentId)).admission;
    return admission === null ? undefined : admittedGeneration(deploymentId, revision, admission.generation, admission.owner);
  } finally { await ledger.close(); }
}

const controllers = new WeakSet<object>();
export function preparedRevisionRuntime(value: ReturnType<typeof createRevisionRuntime>) {
  if (!controllers.delete(value)) throw new Error("Invalid or already bound prepared runtime controller");
  return value;
}

/** Explicit writable bootstrap; absence leaves ordinary serving unchanged. */
export interface ManagedRuntimeOptions {
  readonly expectedAdmissionGeneration: number;
  /** Renewal runs every third of this lifetime; defaults to 30 seconds. */
  readonly leaseMs?: number;
  /** The host's launch/container binding for this boot, recorded on every ledger edge it writes (activation, restart,
   * compensation), so a host can fold restart edges of one launch. Omitted: edges carry no binding. */
  readonly binding?: string;
  /** Versioned readiness: non-electing exact-store preparation instead of the legacy live-WAL-only candidate open. */
  readonly preparation?: { readonly mode: "live" | "closed"; readonly exclusion?: StudioStoreExclusion };
}

/** One boot's authority. No revision-only lookup can supply this identity. */
export function createRevisionRuntime(
  stamp: { readonly name: string; readonly revision: number } | null,
  options: ManagedRuntimeOptions
) {
  if (stamp === null || !Object.hasOwn(stamp, "name") || !Object.hasOwn(stamp, "revision") ||
      options === null || typeof options !== "object") throw new Error("Invalid managed runtime configuration");
  const generation = Object.hasOwn(options, "expectedAdmissionGeneration") ? options.expectedAdmissionGeneration : -1;
  const leaseMs = Object.hasOwn(options, "leaseMs") ? options.leaseMs ?? 30_000 : 30_000;
  const launchBinding = Object.hasOwn(options, "binding") ? options.binding : undefined;
  if (!Number.isSafeInteger(generation) || generation < 0 || generation >= Number.MAX_SAFE_INTEGER ||
      (launchBinding !== undefined && (typeof launchBinding !== "string" || launchBinding.length === 0 || launchBinding.length > 256)) ||
      !Number.isSafeInteger(leaseMs) || leaseMs < 1_000 || leaseMs > 300_000) throw new Error("Invalid managed runtime configuration");
  const identity = Object.freeze({
    deploymentId: stamp.name, revision: stamp.revision, runtimeId: randomUUID(), incarnation: randomUUID()
  });
  let authority: StudioDevStore["revisionOwnership"] | undefined;
  let sqlite: StudioDevStore["sqlite"] | undefined;
  // A store whose ledger is not a SQLite file's (a run store URL): its gates are asynchronous, so the boot runs the *Async methods below.
  let ledger: RevisionLedger | undefined;
  let compensation: string | undefined;
  let sequence = 0;
  let committedGeneration = 0;
  let lost = (): void => {};
  let started = false;
  let bound = false;
  let failed = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  const stop = (): void => {
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
  };
  const check = (): number => {
    if (authority === undefined || failed) throw new Error("Revision ownership lost");
    return authority.withAdmission(identity, committedGeneration, () => committedGeneration);
  };
  // Postgres: renewals, activation and revocation of one boot never overlap, so each uses the latest lease sequence.
  let tail: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
    const run = tail.then(work, work);
    tail = run.catch(() => undefined);
    return run;
  };
  const durable = (): RevisionLedger => {
    if (ledger === undefined || failed) throw new Error("Revision ownership lost");
    return ledger;
  };
  const verify = async (): Promise<number> => {
    if (authority !== undefined) return check();
    await durable().ownership.assertAdmission(identity, committedGeneration);
    return committedGeneration;
  };
  const observeNow = async () => {
    if (timer === undefined) throw new Error("Revision ownership lost");
    const seen = await durable().ownership.observe(identity, sequence);
    return { runtime: identity, leaseSequence: sequence, committedAdmissionGeneration: committedGeneration,
      currentIdentity: seen.currentIdentity, currentAdmissionGeneration: seen.currentAdmissionGeneration };
  };
  const controller = {
    identity, check,
    observe() {
      if (authority === undefined || failed || timer === undefined) throw new Error("Revision ownership lost");
      if (!sqlite!.prepare(`SELECT 1 FROM studio_runtime_leases WHERE identity = ? AND sequence = ?
        AND phase IN ('active', 'draining') AND expires_at > CAST(unixepoch('subsec') * 1000 AS INTEGER)`)
        .get(JSON.stringify(identity), sequence)) throw new Error("Revision ownership lost");
      const row = sqlite!.prepare("SELECT generation, identity FROM studio_admission WHERE deployment_id = ?").get(identity.deploymentId);
      return { runtime: identity, leaseSequence: sequence, committedAdmissionGeneration: committedGeneration,
        currentIdentity: row?.identity, currentAdmissionGeneration: row?.generation };
    },
    /** `carriedStop`: this boot serves stopped, so a stopped deployment's stop does not refuse its re-election. */
    compensate(given: RevisionCompensationRequest, carriedStop = false): RevisionActivationReceipt {
      const request = copyRevisionCompensation(given), key = JSON.stringify(request);
      if (JSON.stringify(request.runtime) !== JSON.stringify(identity)) throw new Error("Revision ownership lost");
      const observed = controller.observe();
      if (compensation !== key) {
        if (request.candidate.deploymentId !== identity.deploymentId || request.candidate.revision === identity.revision ||
            request.expectedAdmissionGeneration !== committedGeneration + 1 ||
            observed.currentAdmissionGeneration !== request.expectedAdmissionGeneration ||
            observed.currentIdentity !== JSON.stringify(request.candidate)) throw new Error("Revision ownership lost");
        // The monotonic CAS fences a competing writer between observation and election; use our latest lease.
        // Its own ledger operation, derived from the request (the activation already holds request.operationId).
        const operationId = `compensate:${createHash("sha256").update(JSON.stringify([request.operationId, request.expectedAdmissionGeneration])).digest("hex")}`;
        committedGeneration = authority!.activate(identity, request.expectedAdmissionGeneration, sequence, undefined,
          { expectedOwner: request.candidate, operationId, ...(launchBinding === undefined ? {} : { binding: launchBinding }), ...(carriedStop ? { carriedStop: true as const } : {}) });
        compensation = key;
      }
      check(); // A lost response may retry, but a superseded receipt cannot restore authority again.
      return { protocol: 1, phase: "active", runtime: identity, operationId: request.operationId, committedAdmissionGeneration: committedGeneration };
    },
    /** {@link check} for any store: the same gate, asynchronous. */
    verify,
    /** {@link bind} for any store. */
    async bindAsync(onLost: () => void): Promise<void> {
      if (authority !== undefined) { controller.bind(onLost); return; }
      if (bound) throw new Error("Prepared runtime already bound");
      await verify();
      bound = true;
      lost = onLost;
    },
    /** {@link standing} for any store. */
    async standingAsync(): Promise<"current" | "superseded"> {
      if (authority !== undefined) return controller.standing();
      if (failed) return "superseded";
      if (ledger === undefined) throw new Error("Revision standing unknown");
      return ledger.ownership.standing(identity, committedGeneration);
    },
    /** {@link compensate} for any store. */
    async compensateAsync(given: RevisionCompensationRequest, carriedStop = false): Promise<RevisionActivationReceipt> {
      if (authority !== undefined) return controller.compensate(given, carriedStop);
      const request = copyRevisionCompensation(given), key = JSON.stringify(request);
      if (JSON.stringify(request.runtime) !== JSON.stringify(identity)) throw new Error("Revision ownership lost");
      // One turn of the boot's queue: no renewal moves the lease sequence between the observation and the election, and a retry of
      // the same request waits for the first to finish, then finds it done.
      return exclusive(async () => {
        const observed = await observeNow();
        if (compensation !== key) {
          if (request.candidate.deploymentId !== identity.deploymentId || request.candidate.revision === identity.revision ||
              request.expectedAdmissionGeneration !== committedGeneration + 1 ||
              observed.currentAdmissionGeneration !== request.expectedAdmissionGeneration ||
              observed.currentIdentity !== JSON.stringify(request.candidate)) throw new Error("Revision ownership lost");
          const operationId = `compensate:${createHash("sha256").update(JSON.stringify([request.operationId, request.expectedAdmissionGeneration])).digest("hex")}`;
          committedGeneration = await durable().ownership.activate(identity, request.expectedAdmissionGeneration, sequence, undefined,
            { expectedOwner: request.candidate, operationId, ...(launchBinding === undefined ? {} : { binding: launchBinding }), ...(carriedStop ? { carriedStop: true as const } : {}) });
          compensation = key;
        }
        await durable().ownership.assertAdmission(identity, committedGeneration); // A lost response may retry, but a superseded receipt cannot restore authority again.
        return { protocol: 1, phase: "active", runtime: identity, operationId: request.operationId, committedAdmissionGeneration: committedGeneration } as const;
      });
    },
    /** {@link start} for any store: a store whose ledger is not a SQLite file's elects and renews through its ledger. */
    async startAsync(store: Pick<StudioDevStore, "revisionLedger"> & Partial<Pick<StudioDevStore, "revisionOwnership" | "sqlite">>, onLost: () => void, expectedGeneration = generation,
      operationId?: string, binding = launchBinding, election: Pick<ElectionRequest, "expectedOwner" | "ticket" | "anchor" | "carriedStop"> = {}): Promise<void> {
      if (store.revisionLedger.kind === "sqlite") { controller.start(store as StudioDevStore, onLost, expectedGeneration, operationId, binding, election); return; }
      if (started) throw new Error("Managed runtime already started");
      if (launchBinding !== undefined && binding !== launchBinding) throw new Error("Activation binding differs from this boot's launch binding");
      started = true;
      const target = store.revisionLedger;
      try {
        committedGeneration = await exclusive(() => target.ownership.activate(identity, expectedGeneration, 1, leaseMs,
          { ...election, ...(operationId === undefined ? {} : { operationId }), ...(binding === undefined ? {} : { binding }) }));
      } catch (error) {
        started = false;
        throw error;
      }
      sequence = 1;
      ledger = target;
      lost = onLost;
      // A renewal that fails for a reason of the connection (not a refusal of the lease) is tried again at the next tick, until the lease
      // itself would have expired unrenewed; a refusal ends this boot at once, as on SQLite.
      let renewedAt = Date.now();
      timer = setInterval(() => {
        void exclusive(async () => { sequence = await target.ownership.renew(identity, sequence, leaseMs); renewedAt = Date.now(); }).catch((error: unknown) => {
          const refused = error instanceof Error && error.message === "Revision ownership lost";
          if (!refused && Date.now() - renewedAt < leaseMs && !failed) return;
          failed = true;
          stop();
          lost();
        });
      }, Math.floor(leaseMs / 3));
      timer.unref();
    },
    /** {@link revoke} for any store. */
    async revokeAsync(): Promise<void> {
      if (ledger === undefined) { controller.revoke(); return; }
      stop();
      const target = ledger;
      ledger = undefined;
      sequence = await exclusive(() => target.ownership.revoke(identity, sequence));
    },
    /** Attach the acknowledged controller without registering or electing another boot. */
    bind(onLost: () => void): void {
      if (bound) throw new Error("Prepared runtime already bound");
      check();
      bound = true;
      lost = onLost;
    },
    /** Read-only standing for state reads: never activates or registers. A read failure throws (unknown), leaving callers' receipts intact. */
    standing(): "current" | "superseded" {
      if (authority === undefined || sqlite === undefined) throw new Error("Revision standing unknown");
      if (failed) return "superseded";
      sqlite.exec("BEGIN;");
      try {
        const lease = sqlite.prepare(`SELECT 1 FROM studio_runtime_leases WHERE identity = ? AND phase = 'active'
          AND expires_at > CAST(unixepoch('subsec') * 1000 AS INTEGER)`).get(JSON.stringify(identity));
        const row = sqlite.prepare("SELECT generation, identity FROM studio_admission WHERE deployment_id = ?").get(identity.deploymentId);
        return lease !== undefined && row?.identity === JSON.stringify(identity) && row.generation === committedGeneration ? "current" : "superseded";
      } finally { sqlite.exec("COMMIT;"); }
    },
    /** `election` carries an activation request's expectedOwner/ticket/anchor (and a boot-stopped candidate's carriedStop) into the admission CAS (absent: the legacy CAS). */
    start(store: StudioDevStore, onLost: () => void, expectedGeneration = generation, operationId?: string, binding = launchBinding,
      election: Pick<ElectionRequest, "expectedOwner" | "ticket" | "anchor" | "carriedStop"> = {}): void {
      if (started) throw new Error("Managed runtime already started");
      // The host's binding is recorded, never substituted: one that differs from this boot's configured binding is refused.
      if (launchBinding !== undefined && binding !== launchBinding) throw new Error("Activation binding differs from this boot's launch binding");
      started = true;
      const ownership = store.revisionOwnership;
      try {
        committedGeneration = ownership.activate(identity, expectedGeneration, 1, leaseMs,
          { ...election, ...(operationId === undefined ? {} : { operationId }), ...(binding === undefined ? {} : { binding }) });
      } catch (error) {
        started = false;
        throw error;
      }
      sequence = 1;
      authority = ownership;
      sqlite = store.sqlite;
      lost = onLost;
      timer = setInterval(() => {
        try {
          // Synchronous authority operations share this event loop and always use its latest sequence.
          sequence = ownership.renew(identity, sequence, leaseMs);
        } catch {
          failed = true;
          stop();
          lost();
        }
      }, Math.floor(leaseMs / 3));
      timer.unref();
    },
    // An unsuccessful close cannot certify persistence: stop renewal and let the lease expire, not revoke early.
    stop,
    revoke(): void {
      stop();
      const ownership = authority;
      authority = undefined;
      if (ownership !== undefined) sequence = ownership.revoke(identity, sequence);
    }
  };
  controllers.add(controller);
  return Object.freeze(controller);
}
