import { AsyncLocalStorage } from "node:async_hooks";
/**
 * The tenant gate on a store's `list()` and `delete(id)`.
 *
 * `search()` admits a record only for a query that bears the matching tenant ids. `list()` and `delete(id)`
 * took no identity, so a caller acting for one tenant read every tenant's records and deleted any record
 * whose id it held. Both now take the caller's identity (`{ identity }`). `list` returns what search admits
 * for the same ids (`memoryRecordVisibleToScopeIdentity`, the admission law's identity gates and no other);
 * `delete` removes only the caller's own records, so seeing a record does not let it delete it.
 *
 * In a `single-org` store (the default) a call without an `identity` key is the administrator's, as before: export, purge,
 * consolidation and erasure read and delete across tenants on purpose, and a default that silently returned fewer records would
 * break them without an error; an empty identity sees only shared records and owns none. A `multi-tenant` store refuses, before
 * it reads, a `list`, `search` or `delete` that names no tenant or one without its organization, and a `put` of a `global` record
 * or one naming no `orgId` (`memory-tenant-refusals.ts`; `allTenants: true` is the administrator's). Its `tenancy` is read once.
 */
import { assertMemoryQuery, memoryRecordVisibleToScopeIdentity, type MemoryOperationActor, type MemoryScopeIdentity, type MemoryStoreMutationOptions } from "./memory.js";
import { MEMORY_IDENTITY_FIELDS as IDENTITY_FIELDS, MemoryIdentityRequiredError, MemoryScopeError, memoryNamesOrganization, memoryTenantFilter, memoryTenantFilterIds, memoryTenantPrimitive, requireMemoryRecordOrganization, requireMemoryTenant } from "./memory-tenant-refusals.js";
import type { JsonObject, MemoryQuery, MemoryRecord, MemoryScope } from "../types.js";

/** The caller a store's `list` or `delete` acts for. */
export interface MemoryIdentityOptions {
  /**
   * Act for this caller: `list` returns only the records it may see, by the tenant rule `search()` applies to the same ids,
   * and `delete` removes only the caller's own records, those bound to its tenant; the store's `tenancy` says how the `orgId`
   * counts. Any other record, a `global` one it may see included, is kept and the answer is `false`, as for an unknown id. Ids
   * are compared exactly: no case folding, trimming or Unicode normalization. Leave the key out for an administrator's call,
   * which spans every tenant and alone deletes shared records. An identity whose ids are all absent, `null` or `""` (a key
   * present but `undefined` or `null` included) sees `global` records only, except that a `multi-tenant` store, unless the call
   * passes `allTenants: true`, throws before it reads for a call naming no tenant (no key or no id: `MemoryIdentityRequiredError`) or an id below the org but no `orgId` (`MemoryScopeError`).
   */
  readonly identity?: MemoryScopeIdentity | undefined;
}

/** Options for one `delete`: the shared mutation options, the caller it acts for, and the administrator's `allTenants`. */
export interface MemoryDeleteOptions extends MemoryStoreMutationOptions, MemoryIdentityOptions, MemoryAllTenantsOption {}

/**
 * The identity a `list` or `delete` call acts for: `undefined` for the administrator's call (no `identity`
 * key, or no options object), an empty identity for a key that is present but holds no object, otherwise
 * the identity as given. An `identity` key counts when the options or their own class or base object hold it; one only
 * `Object.prototype` holds is absent (it names no tenant).
 */
export function memoryCallerIdentity(options: MemoryIdentityOptions | undefined): MemoryScopeIdentity | undefined {
  if (options === null || typeof options !== "object" || !holdsField(options, "identity")) {
    return undefined;
  }
  const identity = ownField(options, "identity");
  return identity !== null && typeof identity === "object" ? identity : {};
}

/**
 * The records the caller may see. The administrator's call gets `records` itself, unchanged; a caller's call (its ids through the one boundary first, a `TypeError` for one that is not a primitive)
 * gets a new array holding only the records its identity may see. It does not refuse: a store calls {@link memoryCallerList}.
 */
export function memoryRecordsVisibleToCaller<T extends MemoryRecord>(records: T[], options: MemoryIdentityOptions | undefined): T[] {
  const identity = frozenIdentity(memoryCallerIdentity(options)); if (identity !== undefined) memoryTenantFilterIds(identity, "list", false); // its own five ids, in a copy with no prototype; S4c round 2: through the one boundary
  return identity === undefined ? records : records.filter((record) => memoryRecordVisibleToScopeIdentity(record, identity));
}

/**
 * Whether the caller may delete `record` (`undefined` when the store holds no such id) from a store of `tenancy`: for a caller, only its
 * own; with no identity, always in a `single-org` store (the administrator's call). Reads `options` once. Throws `MemoryScopeError` for `allTenants`;
 * in a `multi-tenant` store, `MemoryIdentityRequiredError` for no identity or one naming no id, `MemoryScopeError` for an id below the org but no `orgId`.
 */
export function memoryCallerMayDelete(record: MemoryRecord | undefined, options: MemoryDeleteOptions | undefined, tenancy?: MemoryTenancy): boolean {
  return memoryDeleteCallMayDelete(readMemoryDeleteCall(options, tenancy, false), record);
}

/**
 * {@link memoryCallerMayDelete} for a store that has to load its records to find `id`. Call it before the delete touches
 * anything, with the store's `tenancy`. It reads `options` once, before loading. The administrator's call (no identity, in
 * a `single-org` store) loads nothing and resolves `true`; a refusal loads nothing. An `id` that is not a primitive is refused too (S4c round 2), before loading: `MemoryScopeError` in `multi-tenant`, the boundary's `TypeError` in `single-org`.
 */
export async function memoryCallerMayDeleteId(
  id: string,
  options: MemoryDeleteOptions | undefined,
  load: () => Promise<readonly MemoryRecord[]>,
  tenancy?: MemoryTenancy
): Promise<boolean> {
  const call = readMemoryDeleteCall(options, tenancy, false); memoryTenantFilter(id, "the delete's id", "delete", call.tenancy === "multi-tenant"); // S4c round 2: the id, before load
  return call.identity === undefined || memoryDeleteCallMayDelete(call, (await load()).find((record) => record.id === id));
}

/**
 * How a store decides whose records a `list` or `delete` may reach: its `tenancy` option ({@link MemoryTenancyOptions}),
 * read once when the store is created.
 */
export type MemoryTenancy = "single-org" | "multi-tenant";

/** The `tenancy` option. Every store's options take it (`MemoryStoreEmbeddingOptions` extends this), and so does the tenant view. */
export interface MemoryTenancyOptions {
  /**
   * How `put`, `list`, `search` and `delete` treat organizations, read once when the store is created. `"single-org"` (the
   * default) is for a store that serves one organization, as an open-source install does: a call without an `identity` is the
   * administrator's and reaches every record; a record that names no `orgId` belongs to its owner, and an identity that names no
   * `orgId` is accepted and owns only records that name none; a record that names an `orgId` is the identity's own only when the
   * identity names that same `orgId`. `"multi-tenant"` is for a store that several organizations share: unless it passes
   * `allTenants: true`, a call that names no tenant (no `identity`, or one whose ids, or a query's, are all absent, `null` or `""`)
   * throws `MemoryIdentityRequiredError`, and one naming an owner, workspace, agent or session but no `orgId` throws
   * `MemoryScopeError`, both before the store is read; a `put` whose record is `global` or names no `orgId` throws `MemoryScopeError` before it
   * writes, and such a record, restored or written single-org, is no identity's own: only the administrator deletes it, and an identity naming an `orgId` lists and searches one that names no `orgId` and is not `global` only when it is a `user` record of the identity's `ownerId`. In both
   * modes one organization's identity does not delete another's. Another value throws a `TypeError`; reopening changes no record.
   *
   * @default "single-org"
   */
  readonly tenancy?: MemoryTenancy;
}

/**
 * A store's `tenancy` option as the store keeps it, checked once when the store is created: `undefined` is
 * `"single-org"`, and any value but `"single-org"` or `"multi-tenant"` throws a `TypeError`.
 */
export function resolveMemoryTenancy(tenancy: unknown): MemoryTenancy {
  const rule = 'A memory store\'s tenancy is "single-org" or "multi-tenant"';
  const value = memoryTenantPrimitive(tenancy, rule); // the one boundary: an object, a boxed String included, is a TypeError
  if (value === undefined) return "single-org";
  if (value === "single-org" || value === "multi-tenant") {
    return value;
  }
  throw new TypeError(`${rule}; it was given ${describeGiven(value)}.`);
}

/** A value an option was given, for an error message: a string quoted, `null`, else its type with its article ("an object"). */
function describeGiven(value: unknown): string {
  const type = typeof value;
  return type === "string" ? JSON.stringify(value) : value === null ? "null" : `${type === "object" || type === "undefined" ? "an" : "a"} ${type}`;
}

/**
 * The ids that bind a record in `scope` to its tenant, the ones `search()` requires the query to match: one per
 * tenant-bound scope, and for `session` the owner as well, because the session id alone is not a tenant boundary
 * (whoever names a session sees its owner-less records). A `global` record, and one whose scope is not a
 * `MemoryScope`, is bound to no tenant: the list is empty.
 */
function memoryScopeTenantFields(scope: MemoryScope): readonly (keyof MemoryScopeIdentity)[] {
  switch (scope) {
    case "user":
      return ["ownerId"];
    case "org":
      return ["orgId"];
    case "workspace":
      return ["workspaceId"];
    case "agent":
      return ["agentId"];
    case "session":
      // An owner-less session record is shared by whoever names the session, so it is no caller's own. Return
      // ["sessionId"] here instead to let the session id alone make it the caller's.
      return ["sessionId", "ownerId"];
    default:
      return [];
  }
}

/**
 * Whether `record` is the caller's own, so a `delete` acting for the caller may remove it: the caller may see it, its scope binds it to
 * the caller's tenant, every binding id present on both sides and equal (`null` is absent: reads take a `null` session owner for none),
 * and the organization agrees by `tenancy` (S4b). Organizations reuse the other ids, so in a `multi-tenant` store a record of any scope,
 * `org` included, must name an organization, the caller's `orgId`: one whose `orgId` is absent, `null`, `""` or not a string is no
 * caller's own. In a `single-org` store a record that names an `orgId` must name the caller's, and one that names none is its owner's.
 * A `global` record has no tenant, and an owner-less `session` record (owner absent or `null`) is shared, so neither is any caller's own:
 * only the administrator's call deletes them. `acrossTenants` (`allTenants: true`) allows an absent filter org: binding ids and view (including any explicit org filter) decide. A record that holds a scope or tenant id that is not a primitive (S4c round 2) is no caller's own, in either tenancy.
 */
function memoryCallerOwnsRecord(record: MemoryRecord, identity: MemoryScopeIdentity, acrossTenants: boolean, tenancy: MemoryTenancy): boolean {
  const fields = memoryScopeTenantFields(record.scope), orgId = ownField(record, "orgId"); // own ids; `identity` is the gate's frozen copy
  const orgBound = !acrossTenants && !fields.includes("orgId") && (tenancy === "multi-tenant" || memoryNamesOrganization(orgId));
  const bound: readonly (keyof MemoryScopeIdentity)[] = orgBound ? [...fields, "orgId"] : fields;
  return (
    fields.length > 0 && !memoryRecordHoldsNonPrimitiveTenantId(record) && // S4c round 2: a held scope or tenant id that is not a primitive owns nothing
    (acrossTenants || tenancy === "single-org" || memoryNamesOrganization(orgId)) &&
    bound.every((field) => ownField(identity, field) != null && ownField(record, field) != null && ownField(record, field) === ownField(identity, field)) &&
    memoryRecordVisibleToScopeIdentityAcrossTenants(record, identity, acrossTenants) // the internal variant; the public export takes no flag
  );
}

/** The platform administrator's call across organizations: the `allTenants` field of {@link MemoryDeleteOptions} and {@link MemoryListOptions}. */
export interface MemoryAllTenantsOption {
  /**
   * Act across organizations, as the platform administrator, in either `tenancy`. On `list`, every tenant's records, as a
   * call without an `identity` gets in a `single-org` store; with an `identity`, a filter, as without `allTenants`, that need
   * name no tenant (its ids must be primitives). No store records a read, so `list` needs no `actor`; every store takes it there. On `delete`, with an
   * `identity`, the identity is a filter, not the caller: the record goes when its scope's binding ids are present on both
   * sides and equal and the identity may see it, in any organization or none, so `{ ownerId: "ada" }` reaches ada's records
   * in every organization; a shared record (`global`, owner-less `session`) is still kept. Without an `identity`, any
   * record. A delete needs an `actor` with an agent or user id. The store's operation log records the actor on the delete's
   * `record.delete` entry, with `metadata` `{ allTenants: true, deletedCount: 1, identity }` (the filter). Only a store that
   * keeps an operation log takes it on `delete`, on the store itself: a tenant view, and a store with no operation log (the
   * backend drivers), throw `MemoryScopeError`, as does any value but `true` or `false` (on `list`, a `TypeError`).
   *
   * @default false
   */
  readonly allTenants?: boolean;
}

/** Options for one `list`: the caller it acts for, and the platform administrator's `allTenants`. */
export interface MemoryListOptions extends MemoryIdentityOptions, MemoryAllTenantsOption {}

// Its refusals, defined beside the multi-tenant identity check that throws them (`memory-tenant-refusals.ts`).
export { MemoryDeleteScopeError, MemoryIdentityRequiredError, MemoryScopeError } from "./memory-tenant-refusals.js";

/**
 * The records one `list` call returns, from a store of `tenancy`. It reads `options` once (`allTenants`, then the identity's
 * five ids, copied), and only then calls `load`: in a `multi-tenant` store, unless `allTenants: true`, a call that names no
 * tenant (no `identity`, or every id absent, `null` or `""`) throws {@link MemoryIdentityRequiredError} and one naming an id
 * below the org but no `orgId` throws {@link MemoryScopeError}, without loading. The administrator's call (no identity, in a
 * `single-org` store or with `allTenants: true`) gets every loaded record; a caller's, those its identity may see. An
 * `allTenants` other than `true` or `false` throws a `TypeError`; so, in `single-org`, does a `scope` or id that is not a primitive (S4c; `multi-tenant`: `MemoryScopeError`). A custom store's `list` calls this, with its `tenancy` and `scope`.
 */
export async function memoryCallerList<T extends MemoryRecord>(options: MemoryListOptions | undefined, load: () => T[] | Promise<T[]>, tenancy?: MemoryTenancy, scope?: MemoryScope): Promise<T[]> {
  const mode = resolveMemoryTenancy(tenancy), multiTenant = mode === "multi-tenant";
  const given = options !== null && typeof options === "object";
  const allTenants: unknown = given ? ownField(options, "allTenants") : undefined; // never an inherited administrator's flag
  if (allTenants !== undefined && typeof allTenants !== "boolean") {
    throw new TypeError(`A list's allTenants is true or false; it was given ${describeGiven(allTenants)}.`);
  }
  const identity = frozenIdentity(memoryCallerIdentity(options)); memoryTenantFilter(scope, "the list's scope", "list", multiTenant); // S4c: the one boundary
  if (allTenants !== true && multiTenant) {
    if (identity === undefined) throw new MemoryIdentityRequiredError("list");
    requireMemoryTenant(identity, "list");
  } else if (identity !== undefined) memoryTenantFilterIds(identity, "list", multiTenant); // S4c: a filter's ids, or a single-org caller's
  const records = reportMemoryHeldTenantIds(await load()) as T[]; // S4c round 2: held records reported
  // Pass only the validated administrator option, never a field from the identity or a search query.
  return identity === undefined ? records : records.filter((record) => memoryRecordVisibleToScopeIdentityAcrossTenants(record, identity, allTenants === true) && !(multiTenant && allTenants !== true && memoryOrgLessRecordWithheld(record, ownField(identity, "orgId"), ownField(identity, "ownerId")))); // an org-less record is no organization's
}

/**
 * The query one `search` runs, from a store of `tenancy`: a copy, each field read once, its `scopes` copied, each scope and id
 * through the one boundary (S4c): one that is not a primitive throws, `MemoryScopeError` in `multi-tenant`, a `TypeError` in
 * `single-org`; a query that is not an object, or whose `scopes` is not an array, throws the query guard's `MemoryQueryValidationError` first. In `multi-tenant`, a query whose five tenant ids are all absent, `null` or `""` throws {@link MemoryIdentityRequiredError}, and one naming an owner,
 * workspace, agent or session but no `orgId` throws {@link MemoryScopeError}. A store's `search` calls this first, with its `tenancy`, and searches the copy, before it reads. A Proxy query is copied in both from its property descriptors (`ownCopy`): a transparent Proxy searches as its target, and no `get` trap answer is searched with.
 */
export function memoryCallerQuery<Q extends MemoryQuery>(query: Q, tenancy?: MemoryTenancy): Q {
  const caller = predicatePairCaller(query); // Before the ordinary admission copy materializes enumerable getters.
  const multiTenant = resolveMemoryTenancy(tenancy) === "multi-tenant", copy: Record<string, unknown> = nodeTypes.isProxy(query) ? ownCopy(query as object) as Record<string, unknown> : { ...(query as object) }, scopes: unknown = copy["scopes"]; // a Proxy query: its own properties, never a get trap's answer (P-POLL B2 close-out repair)
  if (Array.isArray(scopes)) copy["scopes"] = Array.from(scopes, (scope: unknown) => memoryTenantFilter(scope, "the query's scope", "search", multiTenant)); else assertMemoryQuery((query !== null && typeof query === "object" ? copy : query) as unknown as MemoryQuery); // S4c repair: before the read
  inheritMultiTenantMemorySearch(scopes, copy); if (multiTenant) { requireMemoryTenant(copy, "search"); markMultiTenantMemorySearch(copy); } else memoryTenantFilterIds(copy, "search", false); // the admission law withholds org-less records from this copy
  pairCallers.set(copy, { caller, admitted: true }); const recapTenancy = memoryRecapTenancyOf(query, tenancy === undefined ? undefined : resolveMemoryTenancy(tenancy)); if (recapTenancy !== undefined) callerTenancies.set(copy, recapTenancy); // Keep negative verdicts too: another admission cannot upgrade one. the store's own tenancy, for its recap rows (round 2: a view's stricter one carries over).
  return copy as unknown as Q;
}

/**
 * One delete's options as the gate read them, once (S4b): the identity it acts for (a frozen copy of its five ids;
 * `undefined` for the administrator's call), whether it is the administrator's delete across tenants, the actor (a
 * frozen copy of its `agentId`, `userId` and `metadata`) and the store's tenancy. The gate decides from it, the store
 * re-checks inside its write lock from it, and the store writes its log entry from it
 * ({@link memoryDeleteAuditEntry}), so a getter cannot answer the check one way and the audit another. Only
 * {@link memoryAuditedDeleteCall} makes one. The actor's `agentId` and `userId` pass the one boundary when it is read (S4c round 3).
 */
export interface MemoryDeleteCall {
  readonly identity: MemoryScopeIdentity | undefined;
  readonly acrossTenants: boolean;
  readonly actor: MemoryOperationActor | undefined;
  readonly tenancy: MemoryTenancy;
}

/** The calls this gate read, so a hand-made object cannot pass for one. */
const READ_CALLS = new WeakSet<MemoryDeleteCall>();

/** Each of the five ids the identity holds itself, read once, into a frozen copy with no prototype that keeps what was given (`null` included). */
function frozenIdentity(identity: MemoryScopeIdentity | undefined): MemoryScopeIdentity | undefined {
  if (identity === undefined) {
    return undefined;
  }
  const copy = Object.create(null) as Record<string, unknown>; // an id only a prototype holds stays absent
  for (const field of IDENTITY_FIELDS) {
    const value: unknown = ownField(identity, field);
    if (value !== undefined) copy[field] = value;
  }
  return Object.freeze(copy) as MemoryScopeIdentity;
}

/** The actor's own `agentId`, `userId` and `metadata`, each read once, in a frozen copy with no prototype, the two ids a non-empty string or absent (S4c round 3; polish: `memoryNamedId`); any other value as given. */
function frozenActor(actor: unknown): MemoryOperationActor | undefined {
  if (actor === null || typeof actor !== "object") {
    return actor as MemoryOperationActor | undefined;
  }
  const copy = Object.create(null) as Record<string, unknown>;
  for (const field of ["agentId", "userId", "metadata"] as const) {
    const value: unknown = ownField(actor as MemoryOperationActor, field);
    if (value !== undefined) copy[field] = field === "metadata" ? value : memoryNamedId(value, `A memory delete compares its actor.${field}`); // S4c round 3: before the store is read (polish, ruling 117(2): a non-empty string)
  }
  return Object.freeze(copy) as MemoryOperationActor;
}

/**
 * Read one delete's options once and check what does not depend on the record: `allTenants` is `true`, `false` or
 * absent; `allTenants: true` is taken only where `takesAllTenants` (a store whose operation log records the delete) and
 * needs an actor; and without it, in a `multi-tenant` store, the call names a tenant: an identity with an id, and with its
 * `orgId` when it names an id below the organization. No identity, or none with an id, throws {@link MemoryIdentityRequiredError};
 * each other failure throws {@link MemoryScopeError}; an unknown `tenancy` throws a `TypeError`.
 */
function readMemoryDeleteCall(options: MemoryDeleteOptions | undefined, tenancy: unknown, takesAllTenants: boolean): MemoryDeleteCall {
  const mode = resolveMemoryTenancy(tenancy);
  const given = options !== null && typeof options === "object";
  const allTenants: unknown = given ? ownField(options, "allTenants") : undefined; // own only: never an inherited administrator's delete
  if (allTenants !== undefined && typeof allTenants !== "boolean") {
    throw new MemoryScopeError(`A delete's allTenants is true or false; it was given ${describeGiven(allTenants)}.`);
  }
  const identity = frozenIdentity(memoryCallerIdentity(options));
  const actor = frozenActor(given ? ownField(options, "actor") : undefined);
  const call: MemoryDeleteCall = Object.freeze({ identity, acrossTenants: allTenants === true, actor, tenancy: mode });
  if (call.acrossTenants) {
    if (!takesAllTenants) {
      throw new MemoryScopeError(
        "allTenants: true is the platform administrator's delete across organizations, and this store does not take it: it " +
          "keeps no operation log to record the delete in. Name the identity's orgId, or delete without an identity as the " +
          "administrator (in a multi-tenant store, through a single-org handle to the same data)."
      );
    }
    const named = (value: unknown): boolean => typeof value === "string" && value.length > 0;
    if (!named(actor?.agentId) && !named(actor?.userId)) {
      throw new MemoryScopeError(
        "allTenants: true needs an actor with an agentId or a userId: the store's operation log records who deleted across organizations."
      );
    }
  } else if (mode === "multi-tenant") {
    if (identity === undefined) {
      throw new MemoryIdentityRequiredError("delete");
    }
    requireMemoryTenant(identity, "delete");
  }
  if (identity !== undefined) memoryTenantFilterIds(identity, "delete", mode === "multi-tenant"); READ_CALLS.add(call); // S4c: a filter's or a single-org caller's ids
  return call;
}

/**
 * Read one delete's options, once, for a store whose operation log records every delete (the in-memory, file and core
 * SQLite stores), with the store's `tenancy`. It also takes the platform administrator's `allTenants: true`: with an
 * identity, the record goes when it is that identity's by its scope's binding ids, in any organization or none;
 * without one, any record. Throws as the gate refuses (see {@link MemoryScopeError} and
 * {@link MemoryIdentityRequiredError}). Decide each record with {@link memoryDeleteCallMayDelete} and write the delete's
 * log entry with {@link memoryDeleteAuditEntry}, both from it. Pass the delete's `id` third (S4c round 2): one that is not a primitive throws before the store is read, as an identity's id does.
 */
export function memoryAuditedDeleteCall(options: MemoryDeleteOptions | undefined, tenancy?: MemoryTenancy, id?: unknown): MemoryDeleteCall {
  const call = readMemoryDeleteCall(options, tenancy, true); memoryTenantFilter(id, "the delete's id", "delete", call.tenancy === "multi-tenant"); // S4c round 2: the id
  const capture = CAPTURING_DELETE_CALLS.getStore();
  if (capture !== undefined && options === capture.options && options !== null && typeof options === "object") capture.held.set(deleteCallKey(call.tenancy, id), call);
  return call;
}

/** The calls one wrapped delete's gate read, per tenancy and delete id: made for that delete alone and dropped when it ends. */
export type MemoryHeldDeleteCalls = Map<string, MemoryDeleteCall>;
/** Set while a wrapper around a store's `delete` runs the store's own `delete`: the options of that delete and the calls held for it. */
const CAPTURING_DELETE_CALLS = new AsyncLocalStorage<{ readonly options: unknown; readonly held: MemoryHeldDeleteCalls }>();
/** The holders of the wrapped deletes that are running, per options object: a probe for tests ({@link memoryHeldDeleteCallCount}). */
const RUNNING_HOLDERS = new WeakMap<object, Set<MemoryHeldDeleteCalls>>();

/**
 * Run `run` (a store's own `delete` with `options`) so that the call its gate reads from `options` is held for this delete alone, and
 * return its result with the holder. The wrapper takes the call with {@link memoryDeleteCallAfterStoreDelete} and drops the holder with
 * {@link memoryDiscardHeldDeleteCall} when its delete ends. Two deletes that share an options object and an id each hold their own call.
 */
export function memoryCaptureDeleteCall<T>(options: unknown, run: () => T): { readonly result: T; readonly held: MemoryHeldDeleteCalls } {
  const held: MemoryHeldDeleteCalls = new Map();
  if (options !== null && typeof options === "object") {
    const running = RUNNING_HOLDERS.get(options) ?? new Set<MemoryHeldDeleteCalls>();
    running.add(held);
    RUNNING_HOLDERS.set(options, running);
  }
  let started = false;
  try {
    const result = CAPTURING_DELETE_CALLS.run({ options, held }, run);
    started = true;
    return { result, held };
  } finally {
    if (!started) memoryDiscardHeldDeleteCall(options, held); // `run` threw before it returned: no wrapper will drop the holder
  }
}

/** Drop one wrapped delete's holder (from {@link memoryCaptureDeleteCall}) and any call it still holds: a wrapper calls it when its delete ends. */
export function memoryDiscardHeldDeleteCall(options: unknown, held: MemoryHeldDeleteCalls | undefined): void {
  if (held === undefined) return;
  held.clear();
  if (options === null || typeof options !== "object") return;
  const running = RUNNING_HOLDERS.get(options);
  if (running === undefined) return;
  running.delete(held);
  if (running.size === 0) RUNNING_HOLDERS.delete(options);
}
const deleteCallKey = (tenancy: MemoryTenancy, id: unknown): string => `${tenancy}\u0000${typeof id}:${String(id)}`;

/** How many delete calls the running wrapped deletes hold for `options` (0 when none, or when `options` is not an object). A probe for tests of the held-call bookkeeping. */
export function memoryHeldDeleteCallCount(options: unknown): number {
  if (options === null || typeof options !== "object") return 0;
  let count = 0;
  for (const held of RUNNING_HOLDERS.get(options) ?? []) count += held.size;
  return count;
}

/**
 * The delete call a store's `delete` read from `options` a moment earlier, taken from `held` (this delete's own holder, from
 * {@link memoryCaptureDeleteCall}) when the store's gate read one there; otherwise one read at the call. A wrapper that runs after the
 * store's own `delete` takes this, so the options are read once for the whole delete and a getter cannot answer the store one way and
 * the wrapper another. Call it right after the store's `delete` returns.
 */
export function memoryDeleteCallAfterStoreDelete(options: MemoryDeleteOptions | undefined, tenancy?: MemoryTenancy, id?: unknown, held?: MemoryHeldDeleteCalls): MemoryDeleteCall {
  const key = deleteCallKey(resolveMemoryTenancy(tenancy), id);
  const taken = held?.get(key);
  if (taken !== undefined) { held!.delete(key); return taken; }
  return memoryAuditedDeleteCall(options, tenancy, id);
}

/** Whether the delete `call` may remove `record` (`undefined` when the store holds no such id); `call` comes from the gate. */
export function memoryDeleteCallMayDelete(call: MemoryDeleteCall, record: MemoryRecord | undefined): boolean {
  if (!READ_CALLS.has(call)) {
    throw new TypeError("memoryDeleteCallMayDelete takes a call that memoryAuditedDeleteCall read.");
  }
  const { identity } = call;
  return identity === undefined || (record !== undefined && memoryCallerOwnsRecord(record, identity, call.acrossTenants, call.tenancy));
}

/**
 * The `actor` and `metadata` of the `record.delete` entry a store with an operation log writes for one delete, from the
 * `call` the gate read: the call's actor, as before, and for `allTenants: true` the audit,
 * `{ allTenants: true, deletedCount: 1, identity }` (`identity` the filter's string ids, when a filter was given), over
 * the actor's own `metadata`.
 */
export function memoryDeleteAuditEntry(call: MemoryDeleteCall): { readonly actor?: MemoryOperationActor; readonly metadata?: JsonObject } {
  if (!READ_CALLS.has(call)) {
    throw new TypeError("memoryDeleteAuditEntry takes a call that memoryAuditedDeleteCall read.");
  }
  const { identity } = call, actor = memoryOperationActor(call.actor, "delete"); // S4c round 3: the actor the entry records, through the one boundary
  if (!call.acrossTenants) {
    return actor !== undefined ? { actor } : {};
  }
  const filter =
    identity === undefined
      ? undefined
      : (Object.fromEntries(
          IDENTITY_FIELDS.flatMap((field) => {
            const value: unknown = ownField(identity, field);
            return typeof value === "string" ? [[field, value]] : [];
          })
        ) as JsonObject);
  return {
    ...(actor !== undefined ? { actor } : {}),
    metadata: { ...(actor?.metadata ?? {}), allTenants: true, deletedCount: 1, ...(filter !== undefined ? { identity: filter } : {}) }
  };
}

/**
 * The record one `put` writes, to a store of `tenancy` (S4b): a copy, each field read once, checked before the store writes.
 * Its scope and five tenant ids pass the one boundary first, in either tenancy (S4c repair): in a `single-org` store one that is
 * not a primitive throws the boundary's `TypeError`. In a `multi-tenant` one such a value, a scope that is not a string, a `global`
 * record, whatever `orgId` it names, and one whose `orgId` names no organization throw {@link MemoryScopeError} (`operation: "put"`). The ids its `metadata` holds that memory code reads (`memory-metadata-ids.ts`: `supersedes`, a provenance header's agent id and the rest) pass the boundary too, in either tenancy, with its `TypeError` (S4c round 3). A store's `put` calls this first, and writes the copy.
 */
export function memoryCallerRecord<R extends object>(record: R, tenancy?: MemoryTenancy): R {
  const multiTenant = resolveMemoryTenancy(tenancy) === "multi-tenant", copy = memoryRecordWithDeclaredIds(record) as { readonly [field: string]: unknown };
  // Its scope and five tenant ids, read once from the copy, pass the boundary (`memoryTenantPrimitive`) before any check.
  if (multiTenant) requireMemoryRecordOrganization(copy);
  else for (const field of ["scope", ...IDENTITY_FIELDS]) memoryTenantFilter(copy[field], `this record's ${field}`, "put", false);
  const metadata: unknown = memoryMetadataIds(copy["metadata"], "put"); return (metadata === copy["metadata"] ? copy : { ...copy, metadata }) as R; // S4c round 3: the ids its metadata holds that memory code reads (memory-metadata-ids.ts), in either tenancy, each read once
}

/**
 * The `metadata` of the entry a store with an operation log writes for the administrator's write of `records` (its
 * `restoreSnapshot`), as `{ metadata }` to spread into the entry, or `{}` for none (S4b, ruling 58(a)). In a `multi-tenant`
 * store no tenant's `put` writes a `global` record, so the entry names each one written, its scope read as JSON writes it (a
 * boxed `String` too): `globalRecordIds`, over `metadata`. Else `metadata` as given: the entry's own, or the actor's if none.
 */
export function memoryAdministratorWriteAudit(records: readonly MemoryRecord[], tenancy: MemoryTenancy | undefined, metadata: JsonObject | undefined): { readonly metadata?: JsonObject } {
  const globalRecordIds = resolveMemoryTenancy(tenancy) === "multi-tenant" ? records.filter((record) => JSON.stringify(record.scope) === '"global"').map((record) => record.id) : [];
  const audited = globalRecordIds.length > 0 ? { ...(metadata ?? {}), globalRecordIds } : metadata;
  return audited !== undefined ? { metadata: audited } : {};
}
// The own-property read (P-POLL B2). At the end so that no line above it moves (the docs cite this file by line number).
import { holdsField, ownCopy, ownField } from "../internal/own-fields.js";
// The Proxy check of a search query (P-POLL B2 close-out): a Proxy query is copied through its property descriptors, as the own-field reads read one.
import { types as nodeTypes } from "node:util";

// A checked query's binding is not a copyable property. Backend helpers may only consume
// a verdict that was captured at admission; never infer it from their supplied query.
const pairCallers = new WeakMap<object, { caller: string | undefined; admitted: boolean }>();

/** Diagnostic normalization preserves the original caller verdict but is not itself admission. */
export function diagnosticCallerQuery(query: MemoryQuery,
  normalize: (retrieval: MemoryQuery["retrieval"]) => NonNullable<MemoryQuery["retrieval"]>): MemoryQuery {
  const caller = predicatePairCaller(query);
  const copy = { ...query, retrieval: normalize(query.retrieval) };
  pairCallers.set(copy, { caller, admitted: false });
  return copy;
}

export function predicatePairCaller(query: MemoryQuery, admittedOnly = false): string | undefined {
  const previous = pairCallers.get(query);
  if ((admittedOnly && !previous?.admitted) || (previous && previous.caller === undefined)) return undefined;
  if (!query || typeof query !== "object" || nodeTypes.isProxy(query)) return undefined;
  const data = (object: object, key: string): unknown => {
    const d = Object.getOwnPropertyDescriptor(object, key);
    return d && Object.hasOwn(d, "value") ? d.value : undefined;
  };
  const text = data(query, "text");
  if (typeof text !== "string" || !text.startsWith("Did I ")) return undefined;
  const policy = data(query, "retrieval");
  if (!policy || typeof policy !== "object" || nodeTypes.isProxy(policy) || data(policy, "predicatePairRecall") !== true) return undefined;
  const owner = Object.getOwnPropertyDescriptor(query, "ownerId");
  return owner?.enumerable && Object.hasOwn(owner, "value") && typeof owner.value === "string" &&
    (!previous || owner.value === previous.caller) ? owner.value : undefined;
}

// S4c round 2: a held record whose scope or a tenant id is not a primitive is owned by no one, and a read reports it
// (`memory-held-tenant-ids.ts`). At the end, so that no line above moves; imports are hoisted either way.
import { memoryRecordHoldsNonPrimitiveTenantId, reportMemoryHeldTenantIds } from "./memory-held-tenant-ids.js";
// S4c round 3: the actor a delete's entry records and the ids a put's metadata holds pass the one boundary (`memory-call-ids.ts`,
// `memory-metadata-ids.ts`). At the end, so that no line above moves.
import { memoryOperationActor } from "./memory-call-ids.js";
import { memoryMetadataIds } from "./memory-metadata-ids.js";
// S4c polish: an actor's ids are non-empty strings or absent. At the end, so that no line above moves.
import { memoryNamedId } from "./memory-administrator-records.js";
// Lead ruling 318 (PPOLL-DECLARED-c): the copy a writer makes of a record keeps the tenancy ids the record declares.
import { declaredCopy } from "../internal/declared-copy.js";
/** The five tenancy ids of a memory record: the owner, organization, workspace, agent and session it is bound to. */
const MEMORY_RECORD_TENANCY_FIELDS = ["ownerId", "orgId", "workspaceId", "agentId", "sessionId"] as const;
/**
 * `{ ...record }`, with its `ownerId`, `orgId`, `workspaceId`, `agentId` and `sessionId` read once by `restrictingOwnField`
 * (internal/declared-copy.ts `declaredCopy`; lead ruling 318, PPOLL-DECLARED-c, on lead ruling 249). The copy is what
 * `createMemoryRecord` stores and what {@link memoryCallerRecord} checks in a `multi-tenant` store, so every shipped
 * store's `put` writes it. Before, `{ ...record }` left out an id only a Proxy's `get` trap answered, or that a Proxy
 * answered from a polluted `Object.prototype`, and the record was stored unowned or org-less, wider than it said: such
 * an id is now refused with a `TypeError` that names the record and the field, and nothing is stored. So is an id the
 * record lacks while its class's prototype (a getter) or an `Object.create` base holds it, which the spread left out: no
 * own id means no id, and the getter never runs.
 * A plain object, a class instance whose ids are own data properties and a transparent Proxy (a reactive or
 * Immer-style record) copy as `{ ...record }` copied them; an id no holder below `Object.prototype` holds is absent, so a
 * record with no owner (a session record) is stored as before.
 *
 * @throws TypeError when only a prototype of the record holds one of the five ids, or only a Proxy's traps answer one.
 */
export function memoryRecordWithDeclaredIds<R>(record: R): R {
  return declaredCopy(record, MEMORY_RECORD_TENANCY_FIELDS, "The memory record");
}

/** the tenancy of the store whose `search` admitted this very query object; a copy or another object has none. */
const callerTenancies = new WeakMap<object, MemoryTenancy>();
export function memoryCallerQueryTenancy(query: MemoryQuery): MemoryTenancy | undefined {
  return callerTenancies.get(query);
}
/**
 * round 2 (review #18970 R1): the tenancy a recap (session-summary) row is held to, the stricter of `tenancy` (the
 * searching store's, when it states it) and the one a `search` before it gave this very query object: a tenant view over
 * a store passes its own checked query on, so a `"multi-tenant"` view over a `"single-org"` store holds its recap rows to
 * `"multi-tenant"`. Only `"multi-tenant"` carries over; recap rows only, the admission law is the store's.
 */
export function memoryRecapTenancyOf(query: unknown, tenancy: MemoryTenancy | undefined): MemoryTenancy | undefined {
  return query !== null && typeof query === "object" && callerTenancies.get(query) === "multi-tenant" ? "multi-tenant" : tenancy;
}
/** round 2: `to`, a copy of the checked query `from` (a pinned clock), keeps `from`'s recap tenancy. */
export function memoryCallerQueryCopy<Q extends object>(from: object, to: Q): Q {
  const tenancy = callerTenancies.get(from);
  if (tenancy !== undefined) callerTenancies.set(to, tenancy);
  return to;
}
// an org-less record in a multi-tenant store is no organization's (`memory-org-less-records.ts`). At the end, so that no line above moves.
import { inheritMultiTenantMemorySearch, markMultiTenantMemorySearch, memoryOrgLessRecordWithheld } from "./memory-org-less-records.js";
// (security-0219): the administrator's three-argument visibility predicate, internal to the package (no entry point exports it). At the end, so that no line above moves.
import { memoryRecordVisibleToScopeIdentityAcrossTenants } from "../internal/scope-visibility-across-tenants.js";
