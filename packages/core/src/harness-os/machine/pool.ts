/**
 * @module harness-os/machine/pool
 *
 * WARM POOLS of per-customer machines. Cold-provisioning a machine costs seconds; a pre-warmed one
 * costs a claim. The pool keeps `minWarm` BLANK machines ready per (template, region) and hands one
 * over on demand.
 *
 * ## The invariant this module exists to enforce
 *
 * > A warm machine is TENANT-BLANK. Once bound it is dedicated for life and destroyed on release.
 * > It never returns to the shared warm set.
 *
 * Daytona's pool may return a sandbox to the pool; we refuse. The saving is one container start. The
 * cost is making cross-tenant reuse of a machine that has executed tenant code REPRESENTABLE, which
 * is the precise failure the per-customer-machine premise exists to prevent. So there is no code
 * path in this file that clears `tenantId` or moves a bound machine back into the blank set, and
 * {@link bindMachineToTenant} refuses a rebind at the type layer rather than trusting callers.
 *
 * ## Durability
 *
 * Every state change is written through an injected {@link MachineRecordStore} BEFORE the effect
 * happens where that ordering matters, so a crash cannot leave a running machine that nothing
 * remembers. `requested` is recorded before the driver is called: if the process dies mid-provision,
 * {@link WarmMachinePool.reap} finds the orphan and terminates it instead of paying for it forever.
 */
import { randomBytes } from "node:crypto";

import {
  MachineError,
  OMEGA_MACHINE_PROTOCOL,
  bindMachineToTenant,
  isClaimableBlank,
  machineIdentifier,
  supportsMachineEnumeration,
  validateMachineSpec,
  warmPoolKey,
  type MachineDriver,
  type MachineHandle,
  type MachineRecord,
  type MachineSpec,
  type WarmPoolPolicy
} from "./types.js";

/** Durable machine records. Implementations: `./jsonl-store.js`. */
export interface MachineRecordStore {
  upsert(record: MachineRecord): void;
  get(machineId: string): MachineRecord | undefined;
  list(filter?: MachineRecordFilter): readonly MachineRecord[];
  close?(): void;
}

export interface MachineRecordFilter {
  readonly templateId?: string;
  readonly region?: string;
  readonly tenantId?: string;
  readonly state?: MachineRecord["state"];
}

export interface WarmMachinePoolOptions {
  readonly driver: MachineDriver;
  readonly store: MachineRecordStore;
  /** One policy per (template, region) this pool keeps warm. */
  readonly policies: readonly WarmPoolPolicy[];
  /**
   * Stable per-deployment nonce stamped on every machine, so a restart can prove which backend
   * machines are ours before terminating anything.
   */
  readonly ownershipNonce: string;
  readonly clock?: () => number;
  readonly idFactory?: () => string;
  /** Hard ceiling for one driver provision call. */
  readonly provisionTimeoutMs?: number;
}

/** What a claim actually did - the honest answer, used by the caller's metrics and by the tests. */
export interface MachineClaim {
  readonly record: MachineRecord;
  /** True when a pre-warmed blank was handed over; false when this claim paid for a cold provision. */
  readonly warmHit: boolean;
  /** Wall time the claim took. */
  readonly elapsedMs: number;
}

export interface WarmPoolStats {
  readonly key: string;
  readonly templateId: string;
  readonly region: string;
  readonly warm: number;
  readonly bound: number;
  readonly minWarm: number;
  readonly maxWarm: number;
}

export interface WarmMachinePool {
  /** Top every policy up to `minWarm`. Safe to call on a timer and after a restart. */
  ensureWarm(): Promise<{ readonly created: readonly string[]; readonly failed: readonly string[] }>;
  /** Hand a machine to a tenant: a warm blank when one exists, otherwise a cold provision. */
  claim(tenantId: string, spec: MachineSpec): Promise<MachineClaim>;
  /** Destroy a tenant's machine. It NEVER returns to the warm set. Idempotent. */
  release(machineId: string): Promise<void>;
  /**
   * Terminate machines that should not exist: crash orphans (`requested`/`provisioning` from a dead
   * process), blanks past `maxIdleMs`, and - when the driver can enumerate - backend machines
   * carrying our nonce that no record claims.
   *
   * `orphanedAfterMs` gates the orphan branch by record age: only `requested`/`provisioning`
   * records untouched for LONGER than it are treated as orphans. Omitted, EVERY such record is an
   * orphan - correct right after a restart (nothing can be in flight), wrong on a timer, where a
   * concurrent claim's freshly-written record is a live provision. The reconciler
   * (`./reconciler.js`) always passes it for exactly that reason.
   */
  reap(options?: {
    readonly olderThanMs?: number;
    readonly orphanedAfterMs?: number;
  }): Promise<{ readonly terminated: readonly string[] }>;
  stats(): readonly WarmPoolStats[];
}

export function createWarmMachinePool(options: WarmMachinePoolOptions): WarmMachinePool {
  const driver = options.driver;
  const store = options.store;
  if (driver === null || typeof driver !== "object") {
    throw new MachineError("invalid_options", "createWarmMachinePool requires a driver.");
  }
  if (store === null || typeof store !== "object") {
    throw new MachineError("invalid_options", "createWarmMachinePool requires a store.");
  }
  const ownershipNonce = machineIdentifier(options.ownershipNonce, "ownershipNonce");
  const clock = options.clock ?? (() => Date.now());
  const idFactory = options.idFactory ?? (() => `m-${randomBytes(8).toString("hex")}`);
  const provisionTimeoutMs = options.provisionTimeoutMs;
  const policies = new Map<string, WarmPoolPolicy>();
  for (const policy of options.policies) {
    const key = warmPoolKey(policy.templateId, policy.region);
    if (!Number.isInteger(policy.minWarm) || policy.minWarm < 0) {
      throw new MachineError("invalid_options", `policy ${key}: minWarm must be a non-negative integer.`);
    }
    if (!Number.isInteger(policy.maxWarm) || policy.maxWarm < policy.minWarm) {
      throw new MachineError("invalid_options", `policy ${key}: maxWarm must be an integer >= minWarm.`);
    }
    policies.set(key, policy);
  }

  function blanks(templateId: string, region: string): readonly MachineRecord[] {
    return store
      .list({ templateId, region, state: "ready" })
      .filter((record) => isClaimableBlank(record))
      .sort((left, right) => left.createdAtMs - right.createdAtMs);
  }

  /** Record `requested` FIRST, then call the driver: a crash mid-provision leaves a reapable orphan. */
  async function provision(spec: MachineSpec): Promise<MachineRecord> {
    const machineId = machineIdentifier(idFactory(), "machineId");
    // A machine id the store already holds is another machine's key: reusing it would overwrite that record and let one release end the other.
    if (store.get(machineId) !== undefined) {
      throw new MachineError("invalid_id", `Machine id ${machineId} is already held by this pool; it is not provisioned twice.`, { machineId });
    }
    const now = clock();
    const requested: MachineRecord = {
      protocol: OMEGA_MACHINE_PROTOCOL,
      machineId,
      driverKind: driver.kind,
      isolationClass: driver.isolationClass,
      templateId: spec.templateId,
      region: spec.region,
      state: "requested",
      desiredState: "ready",
      createdAtMs: now,
      updatedAtMs: now,
      ownershipNonce
    };
    store.upsert(requested);
    store.upsert({ ...requested, state: "provisioning", updatedAtMs: clock() });

    let handle: MachineHandle;
    try {
      handle = await driver.provision({
        machineId,
        spec,
        ownershipNonce,
        ...(provisionTimeoutMs !== undefined ? { timeoutMs: provisionTimeoutMs } : {})
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      store.upsert({
        ...requested,
        state: "failed",
        desiredState: "terminated",
        failure: detail,
        updatedAtMs: clock()
      });
      throw error instanceof MachineError
        ? error
        : new MachineError("provision_failed", `Provisioning ${machineId} failed: ${detail}`, { machineId });
    }

    const ready: MachineRecord = {
      ...requested,
      state: "ready",
      providerRef: handle.providerRef,
      ...(handle.endpoint !== undefined ? { endpoint: handle.endpoint } : {}),
      updatedAtMs: clock()
    };
    store.upsert(ready);
    return ready;
  }

  function handleOf(record: MachineRecord): MachineHandle {
    if (record.providerRef === undefined) {
      throw new MachineError(
        "corrupt_state",
        `Machine ${record.machineId} has no providerRef; it cannot be addressed on the backend.`,
        { machineId: record.machineId }
      );
    }
    return {
      machineId: record.machineId,
      providerRef: record.providerRef,
      running: record.state === "ready" || record.state === "bound",
      ...(record.endpoint !== undefined ? { endpoint: record.endpoint } : {})
    };
  }

  async function terminate(record: MachineRecord, reason: string): Promise<void> {
    store.upsert({ ...record, desiredState: "terminated", state: "terminating", updatedAtMs: clock() });
    if (record.providerRef !== undefined) {
      try {
        await driver.terminate(handleOf(record));
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        // Record the failure and keep the desired state: the reaper must try again rather than
        // forget a machine that is still running and still costing money.
        store.upsert({
          ...record,
          desiredState: "terminated",
          state: "failed",
          failure: `${reason}: terminate failed: ${detail}`,
          updatedAtMs: clock()
        });
        throw new MachineError("terminate_failed", `Terminating ${record.machineId} failed: ${detail}`, {
          machineId: record.machineId
        });
      }
    }
    store.upsert({ ...record, desiredState: "terminated", state: "terminated", updatedAtMs: clock() });
  }

  return {
    async ensureWarm(): Promise<{ readonly created: readonly string[]; readonly failed: readonly string[] }> {
      const created: string[] = [];
      const failed: string[] = [];
      for (const policy of policies.values()) {
        const have = blanks(policy.templateId, policy.region).length;
        const want = Math.min(policy.minWarm, policy.maxWarm);
        for (let index = have; index < want; index += 1) {
          try {
            const record = await provision({ templateId: policy.templateId, region: policy.region });
            created.push(record.machineId);
          } catch {
            // One template's backend being down must not stop the others from warming.
            failed.push(warmPoolKey(policy.templateId, policy.region));
            break;
          }
        }
      }
      return { created, failed };
    },

    async claim(tenantId: string, spec: MachineSpec): Promise<MachineClaim> {
      const tenant = machineIdentifier(tenantId, "tenantId");
      const validated = validateMachineSpec(spec);
      const startedAt = clock();

      const available = blanks(validated.templateId, validated.region);
      const candidate = available[0];
      if (candidate !== undefined) {
        // A blank exists: bind it. bindMachineToTenant refuses anything already bound, so a race
        // that hands the same blank to two claims cannot silently produce a shared machine.
        const bound = bindMachineToTenant(candidate, tenant, clock());
        store.upsert(bound);
        return { record: bound, warmHit: true, elapsedMs: clock() - startedAt };
      }

      const policy = policies.get(warmPoolKey(validated.templateId, validated.region));
      if (policy !== undefined) {
        const boundCount = store
          .list({ templateId: validated.templateId, region: validated.region, state: "bound" })
          .length;
        if (policy.maxWarm > 0 && boundCount >= policy.maxWarm) {
          throw new MachineError(
            "pool_exhausted",
            `Pool ${warmPoolKey(validated.templateId, validated.region)} is at its ceiling ` +
              `(${boundCount}/${policy.maxWarm} bound); refusing to provision beyond the configured budget.`
          );
        }
      }

      const fresh = await provision(validated);
      const bound = bindMachineToTenant(fresh, tenant, clock());
      store.upsert(bound);
      return { record: bound, warmHit: false, elapsedMs: clock() - startedAt };
    },

    async release(machineId: string): Promise<void> {
      const id = machineIdentifier(machineId, "machineId");
      const record = store.get(id);
      if (record === undefined) {
        throw new MachineError("unknown_machine", `No machine ${id}.`, { machineId: id });
      }
      if (record.state === "terminated") {
        return;
      }
      // DESTROY, never recycle. There is deliberately no branch here that returns a used machine to
      // the blank set - see the module header.
      await terminate(record, "released");
    },

    async reap(reapOptions?: {
      readonly olderThanMs?: number;
      readonly orphanedAfterMs?: number;
    }): Promise<{ readonly terminated: readonly string[] }> {
      const now = clock();
      const terminated: string[] = [];
      const orphanedAfterMs = reapOptions?.orphanedAfterMs;
      for (const record of store.list()) {
        if (record.state === "terminated") {
          continue;
        }
        const orphaned =
          (record.state === "requested" || record.state === "provisioning") &&
          (orphanedAfterMs === undefined || now - record.updatedAtMs > orphanedAfterMs);
        const failedAndUnwanted = record.state === "failed" && record.desiredState === "terminated";
        const policy = policies.get(warmPoolKey(record.templateId, record.region));
        const maxIdleMs = reapOptions?.olderThanMs ?? policy?.maxIdleMs;
        const staleBlank =
          isClaimableBlank(record) && maxIdleMs !== undefined && now - record.createdAtMs > maxIdleMs;
        if (!orphaned && !failedAndUnwanted && !staleBlank) {
          continue;
        }
        try {
          await terminate(record, orphaned ? "crash-orphan" : staleBlank ? "stale-blank" : "failed");
          terminated.push(record.machineId);
        } catch {
          // Leave it marked for termination; the next reap retries rather than forgetting it.
        }
      }

      // Backend leaks: machines carrying OUR nonce that no record claims. Only for drivers that can
      // honestly enumerate - one that cannot says so by omitting `listOwned` rather than guessing.
      if (supportsMachineEnumeration(driver)) {
        const known = new Set(store.list().map((record) => record.machineId));
        let owned: readonly MachineHandle[] = [];
        try {
          owned = await driver.listOwned(ownershipNonce);
        } catch {
          owned = [];
        }
        for (const handle of owned) {
          if (known.has(handle.machineId)) {
            continue;
          }
          try {
            await driver.terminate(handle);
            terminated.push(handle.machineId);
          } catch {
            // Best effort; the next reap sees it again.
          }
        }
      }
      return { terminated };
    },

    stats(): readonly WarmPoolStats[] {
      return [...policies.values()].map((policy) => ({
        key: warmPoolKey(policy.templateId, policy.region),
        templateId: policy.templateId,
        region: policy.region,
        warm: blanks(policy.templateId, policy.region).length,
        bound: store.list({ templateId: policy.templateId, region: policy.region, state: "bound" }).length,
        minWarm: policy.minWarm,
        maxWarm: policy.maxWarm
      }));
    }
  };
}

export * from "./swarm-pool.js";
