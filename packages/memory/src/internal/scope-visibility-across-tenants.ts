import type { MemoryRecord } from "../types.js";
import type { MemoryScopeIdentity } from "../stores/memory.js";

/**
 * (security-0219): the tenant gate's three-argument visibility predicate. Internal: no package entry point exports
 * this module (`src/index.ts`, `./stores` and the other `package.json` exports do not name it), so a caller of the public
 * package reaches only `memoryRecordVisibleToScopeIdentity(record, identity)`, which grants no cross-tenant visibility.
 *
 * fi-security ruling 12-01: "add an internal (not exported from the package entry points) 3-argument variant that
 * keeps administratorAcrossTenants, used by the tenant gate where the flag is needed; the public export takes (record,
 * identity) only".
 *
 * The gates it runs (`matchesScopedIdentity`, `memorySecondaryIdentityMismatch`) are private to `stores/memory.ts`, which
 * installs the predicate once as it loads. This module imports types only, so it is evaluated before either of its
 * importers and the install cannot meet an uninitialized binding, whichever of `stores/memory.ts` and
 * `stores/memory-tenant-gate.ts` a caller loads first.
 */
type AcrossTenantsPredicate = (record: MemoryRecord, identity: MemoryScopeIdentity, administratorAcrossTenants: boolean) => boolean;

let installed: AcrossTenantsPredicate | undefined;

/** Installs the predicate. Called once, by `stores/memory.ts`; a second install throws, so no later caller can swap it. */
export function installMemoryRecordVisibleAcrossTenants(predicate: AcrossTenantsPredicate): void {
  if (installed !== undefined) throw new Error("The tenant gate's visibility predicate is installed once, by stores/memory.ts.");
  installed = predicate;
}

/**
 * Whether `record` is visible to `identity`, by the gates recall applies. `administratorAcrossTenants === true` (the boolean
 * itself; any other value counts as `false`) preserves an absent-org administrator filter and is passed only by the tenant
 * gate after it validates an explicit `allTenants` list or audited delete. Explicit org filters, scope bindings and the
 * secondary identity checks still apply.
 */
export function memoryRecordVisibleToScopeIdentityAcrossTenants(record: MemoryRecord, identity: MemoryScopeIdentity, administratorAcrossTenants: boolean): boolean {
  if (installed === undefined) throw new Error("The tenant gate's visibility predicate is not installed: load stores/memory.ts first.");
  return installed(record, identity, administratorAcrossTenants === true);
}
