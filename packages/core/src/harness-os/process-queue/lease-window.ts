// Lease instants per tenant inside the work queue's fairness window (`fairnessWindowMs`).
//
// Instants are kept sorted, and those at or before `newest - windowMs` are dropped as leases are
// added, so memory and the cost of a count stay bounded by the leases inside one window instead of
// growing with the life of the log. A count at an instant at or after the newest lease is exact; a
// count at an earlier instant (a clock that went backwards) may miss instants already dropped.

/** Per-tenant lease instants within a sliding window. */
export interface TenantLeaseWindow {
  /** Record a lease of `tenant` at `at` (epoch ms). */
  add(tenant: string, at: number): void;
  /** Leases of `tenant` within `(at - windowMs, at]`. */
  count(tenant: string, at: number): number;
  /** How many instants are kept for `tenant`. */
  retained(tenant: string): number;
  /** Remove all retained instants when a checkpoint replaces the log prefix. */
  clear(): void;
}

/** Create a {@link TenantLeaseWindow} for a positive `windowMs`. */
export function createTenantLeaseWindow(windowMs: number): TenantLeaseWindow {
  const byTenant = new Map<string, number[]>();
  return {
    add(tenant, at) {
      let times = byTenant.get(tenant);
      if (times === undefined) {
        times = [];
        byTenant.set(tenant, times);
      }
      const index = upperBound(times, at);
      if (index === times.length) times.push(at);
      else times.splice(index, 0, at);
      const expired = upperBound(times, (times[times.length - 1] as number) - windowMs);
      if (expired > 0) times.splice(0, expired);
    },
    count(tenant, at) {
      const times = byTenant.get(tenant);
      return times === undefined ? 0 : upperBound(times, at) - upperBound(times, at - windowMs);
    },
    retained(tenant) {
      return byTenant.get(tenant)?.length ?? 0;
    },
    clear() {
      byTenant.clear();
    }
  };
}

/** The number of entries of ascending `sorted` that are `<= value`. */
function upperBound(sorted: readonly number[], value: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((sorted[mid] as number) <= value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
