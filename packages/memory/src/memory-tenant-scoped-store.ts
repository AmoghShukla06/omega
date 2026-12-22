/**
 * A tenant's view of a memory store.
 *
 * A raw `MemoryStore` applies the tenant rule to `list()` and `delete(id)` only when the caller passes its
 * `identity`, and a third-party store may not apply it at all. The view applies the rule to every call
 * for one identity: it passes that identity to the store and checks every answer again itself. Every
 * method of the view uses the SAME fail-closed predicate recall uses
 * (`memoryRecordVisibleToScopeIdentity`), so the view can never disagree with search about who may see
 * a record.
 */
import { types } from "node:util";
import {
  MemoryIdentityRequiredError, MemoryScopeError,
  memoryCallerList, memoryCallerMayDelete, memoryCallerQuery, memoryCallerRecord, resolveMemoryTenancy,
  memoryRecordVisibleToScopeIdentity,
  type MemoryDeleteOptions, type MemoryTenancy, type MemoryTenancyOptions,
  type MemoryScopeIdentity,
  type MemoryStore,
  type MemoryStoreMutationOptions
} from "./stores/memory.js";
import {
  applyBoundedLiveWindow,
  validateBoundedLivePageOptions,
  type MemoryBoundedLiveOrder
} from "./stores/bounded-find-live.js";
import { MEMORY_SUPERSEDES_METADATA_KEY, memorySupersedesIds } from "./memory-supersession.js";
import type { JsonObject, MemoryQuery, MemoryRecord, MemoryScope, MemorySearchResult } from "./types.js";

/** Thrown by a tenant-scoped view's `put` when the record would belong to another tenant. */
export class MemoryTenantScopeError extends Error {
  readonly code = "MEMORY_TENANT_SCOPE";
  constructor(message: string) {
    super(message);
    this.name = "MemoryTenantScopeError";
  }
}

const IDENTITY_FIELDS = ["ownerId", "orgId", "workspaceId", "agentId", "sessionId"] as const;

const REFUSAL = "Refusing to write a memory record through a tenant view:";
const WRITTEN = " The record is stored, so a retry would store it again.";

/**
 * One copy of the record a view's `put` was handed (its fields read once, by {@link fieldsOnce}): its checks and the store
 * all read this copy, so a getter or a Proxy cannot answer a check with one value and the store with another. A record holding
 * a value that cannot be copied (a function, a symbol, a Proxy) is refused: the view could not check what the store reads.
 * So is a symbol-keyed property of the record as given (`original`), which the copy would drop where a store refuses it.
 */
function copyRecordOnce<T>(record: T, original: unknown = record): T {
  let symbolKey: string | undefined;
  let copy: T;
  try {
    symbolKey = firstSymbolKey(original, "record", new Set());
    copy = structuredClone(record);
  } catch (error) {
    throw notPlainData(`${REFUSAL} it is not plain data`, record, "record", error, "");
  }
  if (symbolKey !== undefined) {
    throw new TypeError(`${REFUSAL} ${symbolKey} is a symbol-keyed property, which a copy drops.`);
  }
  return copy;
}

/**
 * A copy of what the store answered, for the caller. A store whose records are not plain data (a Proxy record, a
 * record with a method) is off the contract, and its answer is not handed out: the view throws a `TypeError` that
 * names the record and, for `put`, says the store has written it.
 */
function copyAnswer<T>(answer: T, at: string, record: () => unknown, written: boolean): T {
  try {
    return structuredClone(answer);
  } catch (error) {
    const name = storedRecordName(record);
    throw written
      ? notPlainData(`The store wrote ${name}, but a tenant view cannot return it: it is not plain data`, answer, at, error, WRITTEN)
      : notPlainData(`A tenant view cannot return ${name} from the store: it is not plain data`, answer, at, error, "");
  }
}

function storedRecordName(record: () => unknown): string {
  try {
    const id = (record() as { id?: unknown } | null | undefined)?.id;
    return typeof id === "string" ? `memory record ${id}` : "a memory record with no id";
  } catch {
    return "a memory record whose id cannot be read";
  }
}

/**
 * The `TypeError` for a value `structuredClone` would not copy. It names where the value stops being plain data and
 * never the value there: the platform's `DataCloneError` repeats it, and for a function that is its source.
 */
function notPlainData(lead: string, value: unknown, at: string, error: unknown, tail: string): TypeError {
  if (!(error instanceof DOMException)) {
    // A getter or a Proxy trap threw while the value was read: that error is the cause.
    return new TypeError(`${lead} (reading ${at} to copy it threw).${tail}`, { cause: error });
  }
  return new TypeError(`${lead} (${uncopyableAt(value, at, new Set()) ?? `${at} holds a value a copy cannot hold`}).${tail}`);
}

/** Where `value` holds what a copy cannot, found through data properties only, so no getter or Proxy trap runs. */
function uncopyableAt(value: unknown, at: string, seen: Set<object>): string | undefined {
  if (typeof value === "function" || typeof value === "symbol") {
    return `${at} is a ${typeof value}`;
  }
  if (value === null || typeof value !== "object" || seen.has(value)) {
    return undefined;
  }
  const kind = types.isProxy(value)
    ? "Proxy"
    : types.isPromise(value)
      ? "Promise"
      : types.isWeakMap(value)
        ? "WeakMap"
        : types.isWeakSet(value)
          ? "WeakSet"
          : undefined;
  if (kind !== undefined) {
    return `${at} is a ${kind}`;
  }
  seen.add(value);
  // The keys a copy reads: own enumerable string keys. A Proxy has returned above, so listing them runs no trap.
  for (const key of Object.keys(value)) {
    const property = Reflect.getOwnPropertyDescriptor(value, key);
    const found = property !== undefined && "value" in property ? uncopyableAt(property.value, `${at}.${key}`, seen) : undefined;
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}

/**
 * The first symbol-keyed property in `value`. It is looked for through data properties only, so no getter runs:
 * the record is still read once, by the copy, and a value a getter returns is not looked into.
 */
function firstSymbolKey(value: unknown, at: string, seen: Set<object>): string | undefined {
  if (value === null || typeof value !== "object" || seen.has(value)) {
    return undefined;
  }
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key === "symbol") {
      return `${at}[${String(key)}]`;
    }
    const property = Reflect.getOwnPropertyDescriptor(value, key);
    const found = property !== undefined && "value" in property ? firstSymbolKey(property.value, `${at}.${key}`, seen) : undefined;
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}

/**
 * The ids the copy supersedes, read as the copy holds them and as a store that keeps records as JSON writes them.
 * JSON writes a boxed `String` link (`new String(id)`, from any realm) as the plain id, which `memorySupersedesIds`
 * does not count on the copy, so the check reads both. A link JSON cannot write is refused: it could not be checked.
 */
function supersedesIdsAsStored(record: Pick<MemoryRecord, "metadata">): string[] {
  const link: unknown = record.metadata?.[MEMORY_SUPERSEDES_METADATA_KEY];
  let stored: unknown;
  try {
    const text = JSON.stringify(link);
    stored = text === undefined ? undefined : (JSON.parse(text) as unknown);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new TypeError(`${REFUSAL} its metadata.${MEMORY_SUPERSEDES_METADATA_KEY} cannot be written as JSON (${reason}).`, { cause: error });
  }
  const asStored = memorySupersedesIds({ metadata: { [MEMORY_SUPERSEDES_METADATA_KEY]: stored } as JsonObject });
  return [...new Set([...memorySupersedesIds(record), ...asStored])];
}

/**
 * Wrap `store` so every call acts as `identity`:
 *
 * - `list(scope?)` returns only the records the identity may see;
 * - `delete(id)` resolves `false`, and deletes nothing, for a record that is not the identity's own: one it
 *   may not see (the same answer as for an unknown id, so the view does not reveal that the id exists), or a
 *   shared one it sees, such as a `global` record; an `identity` passed to either call is replaced by the view's own.
 *   It throws `MemoryScopeError` before reading the store, whatever the id, for `allTenants` (a view acts for one tenant), and for an `id` that is not a primitive (S4c round 2; `single-org`: the boundary's `TypeError`), as does `redactMemoryOperations`.
 *   In a `multi-tenant` view `list`, `search` and `delete` throw before reading the store for an identity naming no id (`MemoryIdentityRequiredError`) or an owner, workspace, agent or session but no `orgId` (`MemoryScopeError`);
 * - `search(query)` replaces the query's tenant ids with the identity's, so a caller cannot widen it;
 * - `put(record)` throws {@link MemoryTenantScopeError} for a record the identity could not read back; a `multi-tenant` view first throws `MemoryScopeError` for one that is `global`, names no `orgId`, or whose scope or a tenant id is not a primitive. Before that, a view whose own identity holds an id that is not a primitive refuses, as its `list`, `search` and `delete` do (`MemoryScopeError`, `single-org`: a `TypeError`).
 *   Unbound `global` records are shared; secondary bindings still restrict them like search does. It also throws
 *   for a record whose `metadata.supersedes` names any record that is not the identity's own (one its `delete`
 *   would refuse, an unknown id included), read as the record holds it and as JSON writes it (a boxed `String`
 *   counts): superseding withholds the named record from every recall that sees both; an identity whose `delete` is refused supersedes nothing.
 *   It reads the record once and checks and writes that copy; a record it cannot copy (one holding a function, a
 *   symbol value, a symbol-keyed property or a Proxy) is refused with a `TypeError`, after those `MemoryScopeError` checks.
 *
 * Every record `list`, `search` and `put` return is a copy: editing one changes nothing in the store, so a caller
 * cannot rebind a record it was handed and then delete it as its own. A store whose records are not plain data (a
 * Proxy record, a record with a method) gets a `TypeError` instead; `put`'s says it was written. A Proxy record's is named by no id.
 * Post-delete audit authority binds to the owner's exact delete operation, is single-use, and is revoked by restores or later id mutations. Whose records are the identity's own
 * follows `options.tenancy`, read once: by default the wrapped store's own `tenancy`, else `"single-org"` (`tenantViewTenancy`).
 */
export function createTenantScopedMemoryStore(store: MemoryStore, identity: MemoryScopeIdentity, options?: MemoryTenancyOptions): MemoryStore {
  identity = { ...identity };
  const tenancy = tenantViewTenancy(store, options), strictOrgLess = tenancy === "multi-tenant" && viewedStoreTenancy(store) !== "multi-tenant"; // lead steer: over a single-org store no org is proven
  const visible = (record: MemoryRecord): boolean => refuseProxyRecord(record) && memoryRecordVisibleToScopeIdentity(record, identity) && !(tenancy === "multi-tenant" && memoryOrgLessRecordWithheld(record, ownField(identity, "orgId"), strictOrgLess ? undefined : ownField(identity, "ownerId")));
  const deletable = (record: MemoryRecord): boolean => memoryCallerMayDelete(record, { identity }, tenancy);
  // Checked before the store is read, whatever the id (S4b): in a multi-tenant view an identity that names no id, or an owner, workspace,
  // agent or session but no `orgId`, deletes, redacts and supersedes nothing (the gate's refusal; `put` throws `MemoryTenantScopeError`).
  const mayDeleteAtAll = (putRefusal?: string): void => {
    try {
      memoryCallerMayDelete(undefined, { identity }, tenancy);
    } catch (error) {
      if (putRefusal === undefined || !(error instanceof MemoryScopeError || error instanceof MemoryIdentityRequiredError)) throw error;
      throw new MemoryTenantScopeError(`${putRefusal}through a tenant view a record supersedes only what the identity may delete. ${error.message}`);
    }
  };
  // A view acts for one tenant; allTenants is the administrator's, on the store. The options are read once (getters).
  const withoutAllTenants = (opts: MemoryDeleteOptions | undefined): Omit<MemoryDeleteOptions, "allTenants"> => {
    // Each own enumerable option once (getters), as `{ ...opts }`; an allTenants the options' own class or base object holds
    // counts as `opts.allTenants` did, and one only Object.prototype holds is absent (P-POLL B2, verify repair H4).
    const rest = ownCopy(opts) as { -readonly [K in keyof MemoryDeleteOptions]: MemoryDeleteOptions[K] };
    let allTenants: unknown;
    if (Object.hasOwn(rest, "allTenants")) {
      allTenants = rest.allTenants;
      delete rest.allTenants;
    } else if (opts !== undefined && opts !== null) {
      allTenants = ownField(opts, "allTenants");
    }
    if (allTenants === undefined || allTenants === false) return rest;
    throw new MemoryScopeError(
      "A tenant view acts for one tenant, so it does not take allTenants: the platform administrator deletes across " +
        "organizations on the store itself, which records the delete in its operation log."
    );
  };
  // Only the host's inner-store data capability counts, never identity/options/query fields or getters.
  let perSearchSelector = false;
  try {
    const capability = Object.getOwnPropertyDescriptor(store, "perSearchSelector");
    perSearchSelector = capability !== undefined && Object.hasOwn(capability, "value") && capability.value === true;
  } catch { /* Unsupported optional capability; ordinary search/admission errors still propagate. */ }
  const view: MemoryStore = {
    ...(perSearchSelector ? { perSearchSelector: true as const } : {}),
    async put(input: Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">, opts?: MemoryStoreMutationOptions) {
      memoryTenantFilterIds(identity, "put", tenancy === "multi-tenant"); opts = memoryActorOptions(opts, "put"); const record = copyRecordOnce(memoryCallerRecord(fieldsOnce(input), tenancy), input); // S4c: the view's own ids (repair) and the actor's (round 3), then the boundary and the gate, as every store's put; then the copy
      const probe = { ...record, id: "", createdAt: "", updatedAt: "" } as MemoryRecord;
      if (!visible(probe)) {
        throw new MemoryTenantScopeError(
          `Refusing to write a "${String(record.scope)}" record outside this tenant: the identity could not read it back.`
        );
      }
      // A record that supersedes another hides it from recall, so a tenant may supersede only what it may delete.
      // A shared record, another tenant's and an unknown id get the same refusal, so it does not reveal which an id is.
      const supersedes = supersedesIdsAsStored(record);
      if (supersedes.length > 0) {
        mayDeleteAtAll(`Refusing to write a record that supersedes ${supersedes.join(", ")}: `);
        const own = new Set((await tenantViewLookupByIds(store, identity, supersedes)).filter(deletable).map((candidate) => candidate.id));
        const foreign = supersedes.filter((id) => !own.has(id));
        if (foreign.length > 0) {
          throw new MemoryTenantScopeError(
            `Refusing to write a record that supersedes ${foreign.join(", ")}: ` +
              "through a tenant view a record supersedes only the identity's own records."
          );
        }
      }
      // The store may hand back the object it keeps (the in-memory and file stores do), so the caller gets a copy.
      const written = await store.put(record, opts);
      return copyAnswer(written, "record", () => written, true);
    },
    async search(query: MemoryQuery, selection?: Parameters<MemoryStore["search"]>[1]): Promise<MemorySearchResult[]> {
      const scoped: Record<string, unknown> = types.isProxy(query) ? { ...ownCopy(query) } : { ...query }; // a Proxy query: its own properties, never a get trap's answer (B2 close-out verify M1)
      for (const field of IDENTITY_FIELDS) {
        delete scoped[field];
        if (ownField(identity, field) !== undefined) { // the identity's own ids, defined so that no inherited setter takes one (P-POLL B2)
          Object.defineProperty(scoped, field, { value: ownField(identity, field), writable: true, enumerable: true, configurable: true });
        }
      }
      const bounded = memoryCallerQuery(scoped as unknown as MemoryQuery, tenancy); // multi-tenant: checked before the store is read
      return (await (selection === undefined || !perSearchSelector ? store.search(bounded) : store.search(bounded, selection)))
        .filter((result) => visible(result.record))
        .map((result) => copyAnswer(result, "result", () => result.record, false));
    },
    async list(scope?: MemoryScope): Promise<MemoryRecord[]> {
      return (await memoryCallerList({ identity }, async () => (await store.list(scope, { identity })).filter(refuseProxyRecord), tenancy, scope)).filter(visible).map((record) => copyAnswer(record, "record", () => record, false));
    },
    async delete(id: string, opts?: MemoryDeleteOptions): Promise<boolean> {
      const passed = memoryActorOptions(withoutAllTenants(opts), "delete"); memoryTenantFilter(id, "the delete's id", "delete", tenancy === "multi-tenant"); // S4c round 2: the id, before the store is read (round 3: the actor's ids)
      mayDeleteAtAll(); noteTenantViewDelete(view, id); // v3.8 H2 (R-2): every delete the view is asked for is noted, a refused or repeated one too, so a wrapper's re-verify is refused as its first verify is
      const target = (await tenantViewLookupByIds(store, identity, [id])).find((record) => record.id === id);
      if (target === undefined ? !(await tombstoneOwned(store, identity, deletable, id)) : !deletable(target)) { // a parked (tombstoned) copy of this tenant's own record is erased by the store's delete, which reaches the tombstone
        return false;
      }
      const finish = target === undefined ? undefined : await redactionSource?.capture(id, target);
      const deleted = await store.delete(id, { ...passed, identity }); // v3.8b (F3): the verify tells this view's delete from a wrapper it cannot resolve to the view (noted above, v3.8 H2 R-2)
      if (deleted && finish !== undefined) { const grant = await finish(); if (grant !== undefined) pendingRedactions.set(id, grant); }
      return deleted;
    }
  };
  // A grant is bound to this owner's exact delete operation and restore generation, never a bare id.
  const redactionSource = tenantRedactionSource(store, view, identity, tenancy);
  const pendingRedactions = new Map<string, RedactionGuard>();
  // Capabilities of the inner store that a receipt depends on stay reachable through the view.
  const inner = store as unknown as Record<string, unknown>;
  const extra = view as unknown as Record<string, unknown>;
  if (typeof inner["physicalErasureResidual"] === "function") {
    extra["physicalErasureResidual"] = () => (store as unknown as { physicalErasureResidual(): boolean }).physicalErasureResidual();
  }
  if (typeof inner["redactMemoryOperations"] === "function") {
    // Redaction rewrites the audit trail, so it is checked like a delete: for a record that is not this identity's
    // own it does nothing and answers 0, exactly as for an unknown id (it must neither scrub another tenant's or a
    // shared record's audit entries nor reveal, by a non-zero count, that an id it may not see exists).
    extra["redactMemoryOperations"] = async (id: string, opts?: GuardedOptions): Promise<number> => {
      memoryCallId(id, "redactMemoryOperations", "memoryId"); mayDeleteAtAll(); // S4c round 2: the id, before the store is read
      const pending = pendingRedactions.get(id); pendingRedactions.delete(id); // Single-use, including concurrent or failed attempts.
      const target = (await tenantViewLookupByIds(store, identity, [id])).find((record) => record.id === id);
      if (target === undefined ? pending === undefined : !deletable(target)) return 0;
      const guard = tenantLiveRedactionGuard(identity, tenancy, pending, tenantGuardFromOptions(opts));
      return (store as unknown as { redactMemoryOperations(id: string, opts: GuardedOptions): Promise<number> }).redactMemoryOperations(id, tenantGuardedOptions(guard));
    };
  }
  registerTenantErasureCheck(view, store, async (id) => {
    memoryCallId(id, "verifiablyDeleteMemory", "memoryId"); mayDeleteAtAll();
    const target = (await tenantViewLookupByIds(store, identity, [id])).find((record) => record.id === id);
    return target !== undefined ? deletable(target) : tombstoneOwned(store, identity, deletable, id);
  });
  noteErasureViewOrg(view, ownField(identity, "orgId"), store); return registerMemoryErasedDigestBacking(exposeTenantFindLive(exposeTenantTombstones(registerMemoryErasedDigestBacking(view, store), store, identity, deletable), store, identity, tenancy, visible), store); // a receipt of the view is digested under the wrapped store's key; v3.7 (C1): the verify places an org-less erased record by the view's own organization
}

/**
 * A view's tenancy, read once when it is created: `options.tenancy`, else the wrapped store's own `tenancy` (every shipped
 * store keeps the one it was created with), else `"single-org"`. The view decides `redactMemoryOperations` and `put`'s
 * supersedes links by itself, so it may not be looser than its store: `"single-org"` over a `"multi-tenant"` store throws
 * a `TypeError`, as does a value that is not a tenancy. A `"multi-tenant"` view over a `"single-org"` store is stricter, and allowed.
 */
function tenantViewTenancy(store: MemoryStore, options: MemoryTenancyOptions | undefined): MemoryTenancy {
  const given: unknown = options !== null && typeof options === "object" ? ownField(options, "tenancy") : undefined; // own (P-POLL B2)
  const kept: unknown = (store as { readonly tenancy?: unknown }).tenancy;
  const storeTenancy = kept === undefined ? undefined : resolveMemoryTenancy(kept);
  const tenancy = given === undefined ? (storeTenancy ?? "single-org") : resolveMemoryTenancy(given);
  if (tenancy === "single-org" && storeTenancy === "multi-tenant") {
    throw new TypeError(
      'A tenant view cannot be "single-org" over a "multi-tenant" store: it would let an identity that names no orgId ' +
        "redact or supersede what the store keeps from it. Leave tenancy out to take the store's."
    );
  }
  return tenancy;
}

// The own-property reads (P-POLL B2). At the end so that no line above it moves (the docs cite this file by line number).
import { ownCopy, ownField } from "./internal/own-fields.js";

/**
 * A record the store hands out as a Proxy (an ORM-style record) is not plain data, and a view returns copies of plain
 * data only (as before the close-out, a copy of a Proxy record is refused). `list` and `search` refuse it with a
 * `TypeError` before they read any field of it, rather than drop it in silence, so the message names no id (the id
 * would be the Proxy's answer); `delete` reads its tenancy through its property descriptors, as any record's (P-POLL B2).
 */
function refuseProxyRecord(record: unknown): true {
  if (types.isProxy(record)) {
    throw new TypeError("A tenant view cannot return a memory record from the store: it is not plain data (the record is a Proxy, whose tenancy a view never reads).");
  }
  return true;
}

/**
 * The record's own enumerable fields, each read once, as a copy reads them (S4c): `put`'s boundary and tenant gate
 * (`memoryCallerRecord`) check these before the copy check, and the copy is made from them, so no getter runs twice. A Proxy
 * or a function, which a copy refuses, is refused here with its `TypeError`; a value that is not an object is passed on.
 */
function fieldsOnce<T>(record: T): T {
  if (typeof record === "function" || (record !== null && typeof record === "object" && types.isProxy(record))) return copyRecordOnce(record);
  if (record === null || typeof record !== "object") return record;
  const fields: Record<string, unknown> = {};
  try {
    for (const key of Object.keys(record)) fields[key] = (record as Record<string, unknown>)[key];
  } catch (error) {
    throw notPlainData(`${REFUSAL} it is not plain data`, record, "record", error, "");
  }
  return fields as T;
}

// At the end, so that no line above moves (the docs cite this file by line number); imports are hoisted either way.
import { memoryTenantFilter, memoryTenantFilterIds } from "./stores/memory-tenant-refusals.js";
import { memoryCallId } from "./stores/memory-call-ids.js";
import { memoryActorOptions } from "./stores/memory-call-ids.js";
import { noteTenantViewDelete, registerTenantErasureCheck } from "./internal/tenant-erasure-check.js"; import { registerMemoryErasedDigestBacking } from "./stores/memory-audit-digests.js"; import { noteErasureViewOrg } from "./stores/memory-audit-erasure-copy.js";
import { tenantRedactionSource, tenantLiveRedactionGuard, tenantGuardedOptions, tenantGuardFromOptions, type GuardedOptions, type RedactionGuard } from "./internal/tenant-redaction-authority.js";

/** What a tombstone leaves of a record's tenancy (no content), shaped as a record so the view's own `deletable` test can decide it. */
interface ParkedTombstone { readonly id: string; readonly scope: MemoryScope; readonly ownerId?: string; readonly orgId?: string; readonly workspaceId?: string; readonly agentId?: string; readonly sessionId?: string; readonly tombstonedAt: string }
function parkedAsRecord(parked: ParkedTombstone): MemoryRecord {
  const { tombstonedAt, ...ids } = parked;
  return { ...ids, content: "", tags: [], importance: 0, metadata: {}, createdAt: tombstonedAt, updatedAt: tombstonedAt } as MemoryRecord;
}
async function parkedFor(store: MemoryStore, identity: MemoryScopeIdentity, deletable: (record: MemoryRecord) => boolean): Promise<ParkedTombstone[] | undefined> {
  const list = (store as unknown as { listTombstones?: unknown }).listTombstones;
  if (typeof list !== "function") return undefined;
  const parked = (await (list as (this: MemoryStore, options: { identity: MemoryScopeIdentity }) => Promise<ParkedTombstone[]>).call(store, { identity }));
  return parked.filter((t) => deletable(parkedAsRecord(t)));
}
/** Whether `id` is a tombstoned record this view's tenant owns (its tenant ids pass the view's own delete test). */
async function tombstoneOwned(store: MemoryStore, identity: MemoryScopeIdentity, deletable: (record: MemoryRecord) => boolean, id: string): Promise<boolean> {
  return ((await parkedFor(store, identity, deletable)) ?? []).some((t) => t.id === id);
}
/** A view over a store with a tombstone layer lists only its own tenant's tombstones (never their content), so an erase can verify them. */
function exposeTenantTombstones(view: MemoryStore, store: MemoryStore, identity: MemoryScopeIdentity, deletable: (record: MemoryRecord) => boolean): MemoryStore {
  if (typeof (store as unknown as { listTombstones?: unknown }).listTombstones === "function") {
    (view as unknown as Record<string, unknown>)["listTombstones"] = async () => ((await parkedFor(store, identity, deletable)) ?? []).map((t) => ({ ...(t as object) }));
  }
  return view;
}
// a multi-tenant view withholds an org-less record from an identity naming an organization. At the end, so that no line above moves.
import { memoryOrgLessRecordWithheld } from "./stores/memory-org-less-records.js";
/** The viewed store's own `tenancy` (lead steer): `"single-org"` when it keeps none, as `tenantViewTenancy` reads it. */
function viewedStoreTenancy(store: MemoryStore): MemoryTenancy {
  const kept: unknown = ownField(store as { readonly tenancy?: unknown }, "tenancy");
  return kept === undefined ? "single-org" : resolveMemoryTenancy(kept);
}

const TENANT_VIEW_FIND_LIVE_SYMBOL = Symbol.for("omega.memory.findLive");

interface TenantViewBoundedQueryInternal {
  readonly scope?: MemoryScope;
  readonly sessionId?: string;
  readonly content?: string;
  readonly trimmedContent?: string;
  readonly hasSessionDigest?: boolean;
  readonly ids?: readonly string[];
  readonly identity?: MemoryScopeIdentity;
  readonly allTenants?: boolean;
  readonly limit?: number;
  readonly offset?: number;
  readonly order?: MemoryBoundedLiveOrder;
}

/**
 * Forward the wrapped store's internal bounded candidate lookup (`omega.memory.findLive`) through a tenant view
 * strictly when the wrapped store exposes it, binding the view's own tenant identity on both the forwarded
 * query and the post-read visibility filter.
 */
function exposeTenantFindLive(
  view: MemoryStore,
  store: MemoryStore,
  identity: MemoryScopeIdentity,
  tenancy: MemoryTenancy,
  visible: (record: MemoryRecord) => boolean
): MemoryStore {
  const innerFindLive = (store as unknown as Record<symbol, unknown>)[TENANT_VIEW_FIND_LIVE_SYMBOL];
  if (typeof innerFindLive !== "function") return view;
  Object.defineProperty(view, TENANT_VIEW_FIND_LIVE_SYMBOL, Object.assign(Object.create(null), {
    configurable: true,
    value: async (query: TenantViewBoundedQueryInternal | undefined): Promise<MemoryRecord[]> => {
      const raw = (
        query !== null && typeof query === "object" ? (types.isProxy(query) ? ownCopy(query) : query) : {}
      ) as Record<string, unknown>;
      const allTenants = ownField(raw, "allTenants");
      if (allTenants !== undefined && allTenants !== false) {
        throw new MemoryScopeError("A tenant view acts for one tenant, so it does not take allTenants.");
      }
      const scope = ownField(raw, "scope") as MemoryScope | undefined;
      const sessionId = ownField(raw, "sessionId");
      const content = ownField(raw, "content");
      const trimmedContent = ownField(raw, "trimmedContent");
      const hasSessionDigest = ownField(raw, "hasSessionDigest");
      const ids = ownField(raw, "ids");
      const page = validateBoundedLivePageOptions(raw);
      if (sessionId !== undefined) memoryCallId(sessionId, "findLive", "sessionId");
      if (content !== undefined && typeof content !== "string") {
        throw new TypeError("A memory findLive compares content as a string.");
      }
      if (trimmedContent !== undefined && typeof trimmedContent !== "string") {
        throw new TypeError("A memory findLive compares trimmedContent as a string.");
      }
      if (hasSessionDigest !== undefined && typeof hasSessionDigest !== "boolean") {
        throw new TypeError("A memory findLive compares hasSessionDigest as a boolean.");
      }
      let validatedIds: readonly string[] | undefined;
      if (ids !== undefined) {
        if (!Array.isArray(ids)) {
          throw new TypeError("A memory findLive takes ids as an array of strings.");
        }
        for (const id of ids) memoryCallId(id, "findLive", "record id");
        validatedIds = [...(ids as readonly string[])];
      }
      const load = async (): Promise<MemoryRecord[]> => {
        const scopedQuery: TenantViewBoundedQueryInternal = {
          ...(scope !== undefined ? { scope } : {}),
          ...(sessionId !== undefined ? { sessionId: sessionId as string } : {}),
          ...(content !== undefined ? { content } : {}),
          ...(trimmedContent !== undefined ? { trimmedContent } : {}),
          ...(hasSessionDigest !== undefined ? { hasSessionDigest } : {}),
          ...(validatedIds !== undefined ? { ids: validatedIds } : {}),
          identity: { ...identity }
        };
        const found = await (
          innerFindLive as (this: MemoryStore, q: TenantViewBoundedQueryInternal) => Promise<readonly MemoryRecord[]>
        ).call(store, scopedQuery);
        return found.filter((record) => {
          if (!refuseProxyRecord(record)) return false;
          if (scope !== undefined && ownField(record, "scope") !== scope) return false;
          return true;
        });
      };
      const listed = (await memoryCallerList({ identity }, load, tenancy, scope))
        .filter(visible)
        .map((record) => copyAnswer(record, "record", () => record, false));
      return applyBoundedLiveWindow(listed, page);
    }
  }));
  return view;
}

async function tenantViewLookupByIds(
  store: MemoryStore,
  identity: MemoryScopeIdentity,
  ids: readonly string[]
): Promise<readonly MemoryRecord[]> {
  if (ids.length === 0) return [];
  const innerFindLive = (store as unknown as Record<symbol, unknown>)[TENANT_VIEW_FIND_LIVE_SYMBOL];
  if (typeof innerFindLive === "function") {
    const found = await (
      innerFindLive as (this: MemoryStore, q: TenantViewBoundedQueryInternal) => Promise<readonly MemoryRecord[]>
    ).call(store, { ids: [...ids], identity: { ...identity } });
    return found.filter(refuseProxyRecord);
  }
  return await store.list(undefined, { identity });
}
