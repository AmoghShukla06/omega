/**
 * @module harness-os/tenant-lease/manager
 *
 * `createTenantLeaseManager`: one server's view of which tenants it owns. It composes a
 * {@link TenantLeaseStore} and adds the three things a control plane actually needs on top of the
 * raw store verbs:
 *
 *   1. LOCAL TRUTH THAT CANNOT GO STALE SILENTLY. The moment the store reveals that this owner has
 *      been fenced (a renew that no longer matches, or a write the store refuses), the tenant is
 *      dropped from `held()` and {@link TenantLeaseManagerOptions.onFenced} fires. A caller that
 *      keeps a reference to a lease it no longer owns cannot use it: `write` re-checks the store
 *      every time and there is no cached "I am the owner" flag anywhere in this module.
 *   2. A HEARTBEAT that renews every held tenant well inside the TTL, on a timer this module owns
 *      and unrefs (so it never keeps a process alive on its own).
 *   3. AN EXPLICIT SURRENDER PATH (`release` / `releaseAll`) for a graceful shutdown, so a rolling
 *      deploy hands tenants over in milliseconds instead of waiting out every TTL.
 *
 * WHAT THIS MODULE DELIBERATELY DOES NOT DO: decide WHICH tenants to take. Placement is policy and
 * belongs to the caller (the control plane). This is the mechanism only.
 */
import {
  DEFAULT_TENANT_LEASE_RENEW_MS,
  DEFAULT_TENANT_LEASE_TTL_MS,
  TenantLeaseError,
  tenantLeaseDuration,
  tenantLeaseIdentifier,
  type FencedJournalEntry,
  type TenantLeaseRecord,
  type TenantLeaseStore
} from "./types.js";

/** Why a tenant left this owner's hands. */
export type TenantLeaseLossReason = "fenced" | "renew_refused" | "released";

/** A lease this server currently believes it holds. Never trusted without a store round trip. */
export interface HeldTenantLease {
  readonly tenantId: string;
  readonly ownerId: string;
  readonly token: number;
  readonly acquiredAtMs: number;
  readonly expiresAtMs: number;
}

export interface TenantLeaseManagerOptions {
  readonly store: TenantLeaseStore;
  /** Stable identity of THIS server. Two live servers must never share one. */
  readonly ownerId: string;
  /** Lease lifetime. Default {@link DEFAULT_TENANT_LEASE_TTL_MS}. */
  readonly ttlMs?: number;
  /** Renew cadence for the heartbeat. Must be well below `ttlMs`. */
  readonly renewIntervalMs?: number;
  /** Injected clock (epoch ms) so expiry is drivable exactly in tests, never `Date.now()` inline. */
  readonly clock?: () => number;
  /**
   * Called when a tenant leaves this owner's hands. The control plane must act on it: stop
   * scheduling, cancel in-flight work, and drop live registries for that tenant. An error thrown here
   * is ignored, so a faulty listener cannot corrupt lease bookkeeping.
   */
  readonly onFenced?: (tenantId: string, reason: TenantLeaseLossReason) => void;
}

/** One server's owned-tenant set. */
export interface TenantLeaseManager {
  readonly ownerId: string;
  /** Take a tenant. Throws `lease_held` when another live owner has it. */
  acquire(tenantId: string): HeldTenantLease;
  /** Take a tenant, or return `undefined` when another live owner has it. */
  tryAcquire(tenantId: string): HeldTenantLease | undefined;
  /** Extend one tenant. Throws `not_holder` (and drops it locally) when fenced. */
  renew(tenantId: string): HeldTenantLease;
  /** Extend every held tenant. Returns what survived and what was lost. */
  renewAll(): { readonly renewed: readonly string[]; readonly lost: readonly string[] };
  /** Give one tenant up. Idempotent. */
  release(tenantId: string): void;
  /** Give every held tenant up. Call this on graceful shutdown. */
  releaseAll(): void;
  /** Tenants this server believes it owns right now. */
  held(): readonly HeldTenantLease[];
  isHeld(tenantId: string): boolean;
  /**
   * Durably write under this owner's authority. The store refuses the write atomically if this
   * owner has been fenced; the tenant is then dropped locally and `fenced_out` is rethrown.
   */
  write(tenantId: string, payload: unknown): FencedJournalEntry;
  /** Read this tenant's durable journal. Readable whether or not this server owns the tenant. */
  read(tenantId: string, afterSeq?: number): readonly FencedJournalEntry[];
  /** Start the renew timer. Idempotent. */
  startHeartbeat(): void;
  /** Stop the renew timer. Idempotent. */
  stopHeartbeat(): void;
  /** Release every tenant and stop the timer. Does NOT close the shared store. */
  close(): void;
}

export function createTenantLeaseManager(options: TenantLeaseManagerOptions): TenantLeaseManager {
  const store = options.store;
  if (store === null || typeof store !== "object") {
    throw new TenantLeaseError("invalid_options", "createTenantLeaseManager requires a store.");
  }
  const ownerId = tenantLeaseIdentifier(options.ownerId, "ownerId");
  const ttlMs = tenantLeaseDuration(options.ttlMs ?? DEFAULT_TENANT_LEASE_TTL_MS, "ttlMs");
  const renewIntervalMs = tenantLeaseDuration(
    options.renewIntervalMs ?? Math.min(DEFAULT_TENANT_LEASE_RENEW_MS, Math.max(1, Math.floor(ttlMs / 3))),
    "renewIntervalMs"
  );
  if (renewIntervalMs >= ttlMs) {
    throw new TenantLeaseError(
      "invalid_options",
      `renewIntervalMs (${renewIntervalMs}) must be below ttlMs (${ttlMs}); a cadence at or above the TTL ` +
        "guarantees the owner fences itself on any scheduling jitter."
    );
  }
  const clock = options.clock ?? (() => Date.now());
  const onFenced = options.onFenced;
  const heldByTenant = new Map<string, HeldTenantLease>();
  let timer: ReturnType<typeof setInterval> | undefined;
  /** True while a heartbeat's async renewals are still out; the next tick is skipped, never stacked. */
  let heartbeatInFlight = false;

  function now(): number {
    const value = clock();
    if (!Number.isInteger(value) || value < 0) {
      throw new TenantLeaseError("invalid_options", "clock() must return a non-negative integer of milliseconds.");
    }
    return value;
  }

  function toHeld(record: TenantLeaseRecord): HeldTenantLease {
    return {
      tenantId: record.tenantId,
      ownerId: record.ownerId,
      token: record.token,
      acquiredAtMs: record.acquiredAtMs,
      expiresAtMs: record.expiresAtMs
    };
  }

  /**
   * The heartbeat on a store with `renewAsync`: the process keeps running while the store answers. Each
   * answer is applied only if the tenant is still held under the token that was renewed; a tenant
   * released or re-acquired meanwhile is left as the newer call set it.
   */
  async function renewHeldAsync(renewAsync: NonNullable<TenantLeaseStore["renewAsync"]>): Promise<void> {
    for (const [tenantId, held] of [...heldByTenant]) {
      // Checked again before each send: a tenant released (or re-acquired) while an earlier renewal was
      // out must not be renewed with its old token, which would hold the released lease for another TTL.
      if (heldByTenant.get(tenantId)?.token !== held.token) {
        continue;
      }
      let record: TenantLeaseRecord | undefined;
      try {
        record = await renewAsync.call(store, { tenantId, ownerId, token: held.token, nowMs: now(), ttlMs });
      } catch {
        // A transient store failure keeps the tenant; the next tick retries (same rule as renewAll).
        continue;
      }
      if (heldByTenant.get(tenantId)?.token !== held.token) {
        continue;
      }
      if (record === undefined) {
        drop(tenantId, "renew_refused");
        continue;
      }
      heldByTenant.set(tenantId, toHeld(record));
    }
  }

  function drop(tenantId: string, reason: TenantLeaseLossReason): void {
    if (!heldByTenant.delete(tenantId)) {
      return;
    }
    if (onFenced === undefined) {
      return;
    }
    try {
      onFenced(tenantId, reason);
    } catch {
      // A listener that throws must not corrupt this manager's bookkeeping.
    }
  }

  function tryAcquire(tenantId: string): HeldTenantLease | undefined {
    const id = tenantLeaseIdentifier(tenantId, "tenantId");
    const record = store.acquire({ tenantId: id, ownerId, nowMs: now(), ttlMs });
    if (record === undefined) {
      // Someone else holds it. If we thought we held it, we were wrong - and now we know.
      drop(id, "fenced");
      return undefined;
    }
    const held = toHeld(record);
    heldByTenant.set(id, held);
    return held;
  }

  return {
    ownerId,

    tryAcquire,

    acquire(tenantId: string): HeldTenantLease {
      const id = tenantLeaseIdentifier(tenantId, "tenantId");
      const held = tryAcquire(id);
      if (held !== undefined) {
        return held;
      }
      const current = store.read(id);
      throw new TenantLeaseError(
        "lease_held",
        `Tenant ${id} is held by ${current?.ownerId ?? "another owner"} until ${current?.expiresAtMs ?? "?"}.`,
        {
          ...(current !== undefined ? { currentOwnerId: current.ownerId, currentToken: current.token } : {})
        }
      );
    },

    renew(tenantId: string): HeldTenantLease {
      const id = tenantLeaseIdentifier(tenantId, "tenantId");
      const held = heldByTenant.get(id);
      if (held === undefined) {
        throw new TenantLeaseError("not_holder", `This owner (${ownerId}) does not hold tenant ${id}.`);
      }
      const record = store.renew({ tenantId: id, ownerId, token: held.token, nowMs: now(), ttlMs });
      if (record === undefined) {
        drop(id, "renew_refused");
        const current = store.read(id);
        throw new TenantLeaseError(
          "not_holder",
          `Tenant ${id}: renew refused. Token ${held.token} is no longer current; authority is now ` +
            `${current === undefined ? "none" : `${current.ownerId}/${current.token}`}.`,
          {
            ...(current !== undefined ? { currentOwnerId: current.ownerId, currentToken: current.token } : {})
          }
        );
      }
      const next = toHeld(record);
      heldByTenant.set(id, next);
      return next;
    },

    renewAll(): { readonly renewed: readonly string[]; readonly lost: readonly string[] } {
      const renewed: string[] = [];
      const lost: string[] = [];
      for (const [tenantId, held] of [...heldByTenant]) {
        const record = store.renew({ tenantId, ownerId, token: held.token, nowMs: now(), ttlMs });
        if (record === undefined) {
          drop(tenantId, "renew_refused");
          lost.push(tenantId);
          continue;
        }
        heldByTenant.set(tenantId, toHeld(record));
        renewed.push(tenantId);
      }
      return { renewed, lost };
    },

    release(tenantId: string): void {
      const id = tenantLeaseIdentifier(tenantId, "tenantId");
      const held = heldByTenant.get(id);
      if (held === undefined) {
        return;
      }
      store.release({ tenantId: id, ownerId, token: held.token });
      drop(id, "released");
    },

    releaseAll(): void {
      for (const [tenantId, held] of [...heldByTenant]) {
        store.release({ tenantId, ownerId, token: held.token });
        drop(tenantId, "released");
      }
    },

    held(): readonly HeldTenantLease[] {
      return [...heldByTenant.values()];
    },

    isHeld(tenantId: string): boolean {
      return heldByTenant.has(tenantLeaseIdentifier(tenantId, "tenantId"));
    },

    write(tenantId: string, payload: unknown): FencedJournalEntry {
      const id = tenantLeaseIdentifier(tenantId, "tenantId");
      const held = heldByTenant.get(id);
      if (held === undefined) {
        throw new TenantLeaseError("not_holder", `This owner (${ownerId}) does not hold tenant ${id}; refusing write.`);
      }
      try {
        return store.appendFenced({ tenantId: id, ownerId, token: held.token, nowMs: now(), payload });
      } catch (error) {
        if (error instanceof TenantLeaseError && error.code === "fenced_out") {
          drop(id, "fenced");
        }
        throw error;
      }
    },

    read(tenantId: string, afterSeq?: number): readonly FencedJournalEntry[] {
      return store.readFenced(tenantLeaseIdentifier(tenantId, "tenantId"), afterSeq);
    },

    startHeartbeat(): void {
      if (timer !== undefined) {
        return;
      }
      timer = setInterval(() => {
        const renewAsync = store.renewAsync;
        if (renewAsync !== undefined) {
          if (heartbeatInFlight) return;
          heartbeatInFlight = true;
          void renewHeldAsync(renewAsync).finally(() => {
            heartbeatInFlight = false;
          });
          return;
        }
        try {
          this.renewAll();
        } catch {
          // A transient store failure must not kill the timer; the next tick retries, and a real
          // loss of authority still surfaces through `onFenced` on a tick that does reach the store.
        }
      }, renewIntervalMs);
      timer.unref?.();
    },

    stopHeartbeat(): void {
      if (timer === undefined) {
        return;
      }
      clearInterval(timer);
      timer = undefined;
    },

    close(): void {
      this.stopHeartbeat();
      this.releaseAll();
    }
  };
}
