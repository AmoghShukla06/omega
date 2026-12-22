/**
 * Org-less records in a `multi-tenant` store (fi-security P2).
 *
 * A record that names no `orgId` (absent, `null`, `""` or not a string) reaches a `multi-tenant` store only through the
 * administrator: a restore of single-org data, or a write on a `"single-org"` handle to the same data. Workspace, agent and
 * session ids are names each organization picks, so two organizations can both have a workspace `support`. Such a record is
 * bound to no organization, so in a `multi-tenant` store a caller that names an `orgId` lists and searches it only when it is
 * a `user` record of that caller's own `ownerId`: an owner's own note follows the authenticated owner, and a workspace,
 * agent or session id alone makes no organization's caller its reader. Get, update and delete already refuse such a
 * caller (`memoryCallerOwnsRecord` in `memory-tenant-gate.ts`). The administrator's `allTenants: true` list, a
 * `"single-org"` store and a record that names an organization are not affected. Assigning the record an `orgId` (a restore
 * whose bundle names it) makes it that organization's.
 *
 * A `multi-tenant` view over a store that is not `multi-tenant` (lead steer) applies it strictly: a single-org
 * store does not record which organization it serves, so no view identity is proven to be that organization, and no record
 * that names no `orgId` and is not `global` reaches the view's caller, its own owner's included.
 *
 * The rule is applied where the store's `tenancy` is known: `memoryCallerList` filters a `multi-tenant` caller's list, and
 * `memoryCallerQuery` marks the copy a `multi-tenant` store searches, so the admission law (`matchesScopedIdentity` in
 * `memory.ts`) applies it to every search that copy reaches. The mark is held here, keyed by the copy's `scopes` array, so a
 * spread copy of the query keeps it, the query's fields are not touched, and nothing outside this module can read or forge it.
 */
import type { MemoryRecord } from "../types.js";
import { ownField } from "../internal/own-fields.js";
import { memoryNamesOrganization } from "./memory-tenant-refusals.js";

/**
 * The marked queries, keyed by the `scopes` array of the copy the gate made: `memoryCallerQuery` copies `scopes` into a new
 * array, a spread copy of the query (`{ ...query, limit }`) shares it, and the query's own fields are not touched, so a marked
 * copy equals its query field for field. `"owner"` keeps the owner exception; `"strict"` has none.
 */
const MARKED_SCOPES = new WeakMap<object, "owner" | "strict">();
function markOf(query: object): "owner" | "strict" | undefined {
  const scopes: unknown = Object.getOwnPropertyDescriptor(query, "scopes")?.value;
  return Array.isArray(scopes) ? MARKED_SCOPES.get(scopes) : undefined;
}

/**
 * Mark `query`, the copy a `multi-tenant` store or view searches, so the admission law applies {@link memoryOrgLessRecordWithheld}.
 * `strict` (a `multi-tenant` view over a store that is not `multi-tenant`, lead steer): no owner exception, so no record that
 * names no `orgId` and is not `global` is admitted. A strict mark is kept when the store marks the copy again.
 */
export function markMultiTenantMemorySearch<Q extends object>(query: Q, strict = false): Q {
  const scopes: unknown = Object.getOwnPropertyDescriptor(query, "scopes")?.value;
  if (Array.isArray(scopes)) MARKED_SCOPES.set(scopes, strict || MARKED_SCOPES.get(scopes) === "strict" ? "strict" : "owner");
  return query;
}

/** Carry the mark of the `scopes` array a query held (`from`) to the copy the gate made of it (`copy`). */
export function inheritMultiTenantMemorySearch(from: unknown, copy: object): void {
  const mark = Array.isArray(from) ? MARKED_SCOPES.get(from) : undefined;
  if (mark !== undefined) markMultiTenantMemorySearch(copy, mark === "strict");
}

/** Whether `query` is (a spread copy of) a query a `multi-tenant` store's or view's gate checked. */
export function isMultiTenantMemorySearch(query: object): boolean {
  return markOf(query) !== undefined;
}

/** Whether `query` carries the strict mark: a `multi-tenant` view over a store that is not `multi-tenant` searched it. */
export function memoryStrictOrgLessSearch(query: object): boolean {
  return markOf(query) === "strict";
}

/**
 * Whether a `multi-tenant` store withholds `record` from a caller naming `callerOrgId` and `callerOwnerId`: the record is not
 * `global`, names no organization, the caller names one, and the record is not a `user` record of the caller's own owner id.
 * A caller naming no organization is refused before the store is read, so it does not reach this check. Pass no
 * `callerOwnerId` to withhold the owner's `user` records too (the strict rule of a `multi-tenant` view over a `single-org` store).
 */
export function memoryOrgLessRecordWithheld(record: MemoryRecord, callerOrgId: unknown, callerOwnerId: unknown): boolean {
  const scope: unknown = ownField(record, "scope");
  if (scope === "global" || memoryNamesOrganization(ownField(record, "orgId")) || !memoryNamesOrganization(callerOrgId)) {
    return false;
  }
  return !(scope === "user" && memoryNamesOrganization(callerOwnerId) && ownField(record, "ownerId") === callerOwnerId);
}
